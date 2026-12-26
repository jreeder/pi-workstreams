import { existsSync } from "node:fs";
import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { basename, dirname, join, resolve } from "node:path";
import {
  loadTemplate,
  renderTemplate,
  slugify,
  titleFromSlug,
  todayIsoDate,
} from "../config.ts";
import { withFileLock } from "../file-lock.ts";
import { findReviewComments, stripComments } from "../review.ts";
import { parseFrontmatter, upsertFrontmatter, type FrontmatterData } from "./frontmatter.ts";
import type {
  FileMutationRunner,
  IssueLink,
  PhaseStatus,
  RemoteIssue,
  TrackerConfig,
  TrackerDrift,
  Workstream,
  WorkstreamLifecycle,
  WorkstreamPhase,
  WorkstreamTask,
  WorkstreamsProjectConfig,
} from "./model.ts";
import { findWorkstreamBySlug, listWorkstreams, parsePlanMarkdown } from "./parser.ts";
import { collectWorkstreamIssueIds } from "../trackers/types.ts";

const OVERVIEW_BEGIN = "<!-- workstream:phase-overview:begin -->";
const OVERVIEW_END = "<!-- workstream:phase-overview:end -->";
const ACTIVE_INDEX_BEGIN = "<!-- workstreams:begin -->";
const ACTIVE_INDEX_END = "<!-- workstreams:end -->";

const localQueues = new Map<string, Promise<unknown>>();
let hostMutationRunner: FileMutationRunner | null = null;

/**
 * Route writes through the host's own per-file queue. The Pi extension passes
 * `withFileMutationQueue`, so our writes serialize with Pi's edit/write tools.
 */
export function setHostMutationRunner(runner: FileMutationRunner | null): void {
  hostMutationRunner = runner;
}

export const defaultMutationRunner: FileMutationRunner = async (filePath, fn) => {
  const abs = resolve(filePath);
  if (hostMutationRunner) {
    return hostMutationRunner(abs, fn);
  }
  const prev = localQueues.get(abs) ?? Promise.resolve();
  const next = prev.then(fn, fn);
  localQueues.set(
    abs,
    next.then(
      () => undefined,
      () => undefined,
    ),
  );
  return next;
};

/** Every session updates the index, so its read-modify-write also has to exclude other processes. */
function mutateIndex(
  config: WorkstreamsProjectConfig,
  mutate: FileMutationRunner,
  fn: () => Promise<void>,
): Promise<void> {
  return mutate(config.indexFile, () => withFileLock(config.indexFile, fn));
}

/** Replaces the index in one step, because readers don't take the lock. */
async function writeIndex(config: WorkstreamsProjectConfig, content: string): Promise<void> {
  const tmpPath = join(dirname(config.indexFile), `.${basename(config.indexFile)}.${process.pid}.tmp`);
  await writeFile(tmpPath, content, "utf8");
  await rename(tmpPath, config.indexFile);
}

function escapeTableCell(text: string): string {
  return text.replace(/\\/g, "\\\\").replace(/\|/g, "\\|").replace(/\r?\n/g, " ").trim();
}

function formatPhaseStatusLabel(phase: WorkstreamPhase): string {
  if (phase.status === "completed") {
    return phase.totalCount > 0 ? `Complete (${phase.doneCount}/${phase.totalCount})` : "Complete";
  }
  if (phase.status === "blocked") {
    return phase.totalCount > 0 ? `Blocked (${phase.doneCount}/${phase.totalCount})` : "Blocked";
  }
  if (phase.status === "in_progress") {
    return phase.totalCount > 0 ? `In Progress (${phase.doneCount}/${phase.totalCount})` : "In Progress";
  }
  return phase.totalCount > 0 ? `Pending (${phase.doneCount}/${phase.totalCount})` : "Pending";
}

export function renderPhaseOverviewTable(phases: WorkstreamPhase[]): string {
  const lines = [
    "| Phase | Name | Progress | Status |",
    "| :--- | :--- | :--- | :--- |",
  ];
  for (const p of phases) {
    const progress = p.totalCount > 0 ? `${p.doneCount}/${p.totalCount}` : "—";
    lines.push(
      `| **${escapeTableCell(p.numberLabel)}** | **${escapeTableCell(p.title)}** | ${progress} | ${escapeTableCell(formatPhaseStatusLabel(p))} |`,
    );
  }
  return lines.join("\n");
}

function replaceManagedBlock(content: string, beginMarker: string, endMarker: string, replacement: string): string | null {
  const startIdx = content.indexOf(beginMarker);
  const endIdx = content.indexOf(endMarker);
  if (startIdx === -1 || endIdx === -1 || endIdx < startIdx) return null;
  const before = content.slice(0, startIdx + beginMarker.length);
  const after = content.slice(endIdx);
  return `${before}\n${replacement}\n${after}`;
}

function replaceInlineMetadataLine(body: string, label: string, newValue: string): string {
  const lines = body.replace(/\r\n/g, "\n").split("\n");
  const re = new RegExp(`^(\\*\\*${label}:?\\*\\*:?\\s*)(.+)$`, "i");
  for (let i = 0; i < Math.min(lines.length, 30); i++) {
    const m = lines[i]!.match(re);
    if (m) {
      lines[i] = `${m[1]}${newValue}`;
      return lines.join("\n");
    }
  }
  return lines.join("\n");
}

function buildPhaseSectionMarkdown(input: {
  numberLabel: string;
  title: string;
  goal?: string;
  tasks?: Array<{ id?: string; text: string; checked?: boolean; issueKey?: string }>;
  exitGate?: string;
}): string {
  const lines: string[] = [];
  lines.push(`## Phase ${input.numberLabel} — ${input.title}`);
  lines.push("");
  lines.push(`**Goal:** ${input.goal ?? `Deliver ${input.title}.`}`);
  lines.push("");
  const tasks = input.tasks && input.tasks.length > 0
    ? input.tasks
    : [{ id: `P${input.numberLabel}.1`, text: `Define and verify ${input.title} deliverables`, checked: false }];
  for (let i = 0; i < tasks.length; i++) {
    const t = tasks[i]!;
    const box = t.checked ? "x" : " ";
    const idPrefix = t.id ? `\`${t.id}\` ` : "";
    const issueSuffix = t.issueKey && !t.text.includes(`[${t.issueKey}]`) ? ` [${t.issueKey}]` : "";
    lines.push(`- [${box}] ${idPrefix}${t.text}${issueSuffix}`);
  }
  lines.push("");
  lines.push(`**Exit gate:** ${input.exitGate ?? `All Phase ${input.numberLabel} tasks verified and tests green.`}`);
  return lines.join("\n");
}

function refreshPlanDerivedContent(rawPlan: string, updatedDate: string, lifecycleOverride?: WorkstreamLifecycle): string {
  const parsed = parseFrontmatter(rawPlan);
  const { phases } = parsePlanMarkdown(parsed.body);
  const currentPhase =
    phases.find((p) => p.status === "in_progress") ??
    phases.find((p) => p.status !== "completed") ??
    phases[phases.length - 1];
  const currentPhaseLabel = currentPhase
    ? `Phase ${currentPhase.numberLabel} — ${currentPhase.title}`
    : "";

  let nextBody = replaceInlineMetadataLine(parsed.body, "Last Updated", updatedDate);
  const table = renderPhaseOverviewTable(phases);
  const replaced = replaceManagedBlock(nextBody, OVERVIEW_BEGIN, OVERVIEW_END, table);
  if (replaced !== null) {
    nextBody = replaced;
  }

  if (parsed.hasFrontmatter) {
    const patch: FrontmatterData = { updated: updatedDate };
    if (currentPhaseLabel) patch.current_phase = currentPhaseLabel;
    if (lifecycleOverride) patch.lifecycle = lifecycleOverride;
    return upsertFrontmatter(
      `${rawPlan.slice(0, rawPlan.indexOf("\n---", 4) + 5)}${nextBody.startsWith("\n") ? nextBody : `\n${nextBody}`}`,
      patch,
    );
  }
  return nextBody;
}

export async function initWorkstreamsRoot(
  config: WorkstreamsProjectConfig,
  mutate: FileMutationRunner = defaultMutationRunner,
): Promise<void> {
  await mkdir(config.activeDir, { recursive: true });
  await mkdir(config.completedDir, { recursive: true });
  await mkdir(dirname(config.indexFile), { recursive: true });
  await mutateIndex(config, mutate, async () => {
    if (existsSync(config.indexFile)) return;
    const content = [
      "# Active Workstreams",
      "",
      "Concurrent active workstreams for this project.",
      "",
      "## Current active workstreams",
      "",
      ACTIVE_INDEX_BEGIN,
      "- *(none yet)*",
      ACTIVE_INDEX_END,
      "",
    ].join("\n");
    await writeIndex(config, content);
  });
}

function formatIndexBullet(ws: Workstream): string {
  const phaseBit = ws.progress.totalPhases > 0
    ? `${ws.progress.completedPhases}/${ws.progress.totalPhases} phases`
    : ws.lifecycle;
  const taskBit = ws.progress.totalTasks > 0
    ? `, ${ws.progress.doneTasks}/${ws.progress.totalTasks} tasks`
    : "";
  const parentBit = ws.tracker?.parent ? ` [${ws.tracker.parent}]` : "";
  let summary = ws.title;
  if (ws.goalSummary) {
    summary = ws.goalSummary.length > 140
      ? `${ws.goalSummary.slice(0, 137)}...`
      : ws.goalSummary;
  }
  return `- \`${ws.slug}\`${parentBit} — ${summary} (${ws.lifecycle}; ${phaseBit}${taskBit})`;
}

export async function updateActiveIndexEntry(
  config: WorkstreamsProjectConfig,
  slug: string,
  entryBullet: string | null,
  mutate: FileMutationRunner = defaultMutationRunner,
): Promise<void> {
  await mkdir(dirname(config.indexFile), { recursive: true });
  if (!existsSync(config.indexFile)) {
    await initWorkstreamsRoot(config, mutate);
  }

  await mutateIndex(config, mutate, async () => {
    const current = await readFile(config.indexFile, "utf8");
    const hasMarkers = current.includes(ACTIVE_INDEX_BEGIN) && current.includes(ACTIVE_INDEX_END);

    if (hasMarkers) {
      const activeList = listWorkstreams(config, { includeCompleted: false });
      const lines: string[] = [];
      let replaced = false;
      for (const item of activeList) {
        if (item.slug === slug) {
          if (entryBullet !== null) {
            lines.push(entryBullet);
          }
          replaced = true;
        } else {
          lines.push(formatIndexBullet(item));
        }
      }
      if (!replaced && entryBullet !== null) {
        lines.push(entryBullet);
      }
      const blockBody = lines.length > 0 ? lines.join("\n") : "- *(none yet)*";
      const next = replaceManagedBlock(current, ACTIVE_INDEX_BEGIN, ACTIVE_INDEX_END, blockBody);
      if (next !== null) {
        await writeIndex(config, next);
        return;
      }
    }

    // Legacy active/README.md without managed markers: surgically update only the single matching bullet
    const lines = current.replace(/\r\n/g, "\n").split("\n");
    const slugPattern = new RegExp(`^\\s*-\\s+\`${slug.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\``);
    const existingIdx = lines.findIndex((l) => slugPattern.test(l));

    if (entryBullet === null) {
      if (existingIdx !== -1) {
        lines.splice(existingIdx, 1);
        await writeIndex(config, lines.join("\n"));
      }
      return;
    }

    if (existingIdx !== -1) {
      lines[existingIdx] = entryBullet;
      await writeIndex(config, lines.join("\n"));
      return;
    }

    // Insert after `## Current active workstreams` bullets if present, else append
    const headerIdx = lines.findIndex((l) => /^##\s+Current active workstreams\b/i.test(l.trim()));
    if (headerIdx !== -1) {
      let insertAt = headerIdx + 1;
      while (insertAt < lines.length && !/^##\s+/.test(lines[insertAt]!.trim())) {
        insertAt++;
      }
      // Step back over trailing blank lines before next heading
      while (insertAt > headerIdx + 1 && lines[insertAt - 1]!.trim() === "") {
        insertAt--;
      }
      lines.splice(insertAt, 0, entryBullet);
      await writeIndex(config, lines.join("\n"));
      return;
    }

    const sep = current.endsWith("\n") ? "" : "\n";
    await writeIndex(config, `${current}${sep}${entryBullet}\n`);
  });
}

export interface CreateWorkstreamInput {
  slug: string;
  title?: string;
  goal?: string;
  lifecycle?: WorkstreamLifecycle;
  phases?: Array<{
    numberLabel?: string;
    title: string;
    goal?: string;
    tasks?: Array<{ id?: string; text: string; checked?: boolean; issueKey?: string }>;
    exitGate?: string;
  }>;
  repos?: string[];
  tracker?: TrackerConfig;
  links?: IssueLink[];
  nextAction?: string;
}

export async function createWorkstream(
  config: WorkstreamsProjectConfig,
  input: CreateWorkstreamInput,
  mutate: FileMutationRunner = defaultMutationRunner,
): Promise<Workstream> {
  const slug = slugify(input.slug);
  if (!slug) {
    throw new Error(`Invalid workstream slug: "${input.slug}"`);
  }
  const existing = findWorkstreamBySlug(config, slug);
  if (existing) {
    throw new Error(`Workstream "${slug}" already exists under ${existing.dirState}/`);
  }

  await initWorkstreamsRoot(config, mutate);

  const date = todayIsoDate();
  const title = input.title?.trim() || titleFromSlug(slug);
  const lifecycle: WorkstreamLifecycle = input.lifecycle ?? "active";
  const goal = input.goal?.trim() || `Define scope, design decisions, and deliverables for ${title}.`;
  const phaseInputs = input.phases && input.phases.length > 0
    ? input.phases
    : [
        {
          numberLabel: "0",
          title: "Scope & Baseline",
          goal: "Verify repository baseline, constraints, and acceptance criteria.",
          tasks: [
            { id: "P0.1", text: "Document baseline findings and scope boundaries in context.md" },
            { id: "P0.2", text: "Confirm exit gates and verification plan" },
          ],
          exitGate: "Scope, baseline, and phase plan approved.",
        },
        {
          numberLabel: "1",
          title: "Implementation & Verification",
          goal: "Implement planned deliverables and verify behavior.",
          tasks: [
            { id: "P1.1", text: "Implement core changes" },
            { id: "P1.2", text: "Run unit and integration validation" },
          ],
          exitGate: "All automated checks pass and docs are synced.",
        },
      ];

  const normalizedPhases: WorkstreamPhase[] = phaseInputs.map((p, idx) => {
    const num = p.numberLabel ?? String(idx + 1);
    const tasks: WorkstreamTask[] = (p.tasks ?? []).map((t, tIdx) => ({
      id: t.id ?? `P${num}.${tIdx + 1}`,
      text: t.issueKey && !t.text.includes(`[${t.issueKey}]`) ? `${t.text} [${t.issueKey}]` : t.text,
      checked: Boolean(t.checked),
      lineNumber: 0,
      phaseIndex: idx,
      issueKeys: t.issueKey ? [t.issueKey] : [],
    }));
    const done = tasks.filter((t) => t.checked).length;
    const total = tasks.length || 1;
    let status: PhaseStatus = "pending";
    if (done === total && tasks.length > 0) {
      status = "completed";
    } else if (done > 0) {
      status = "in_progress";
    }
    return {
      id: `P${num}`,
      numberLabel: num,
      title: p.title,
      status,
      goal: p.goal,
      exitGate: p.exitGate,
      tasks,
      doneCount: done,
      totalCount: tasks.length,
      source: "section",
    };
  });

  const phaseSections = phaseInputs
    .map((p, idx) =>
      buildPhaseSectionMarkdown({
        numberLabel: p.numberLabel ?? String(idx + 1),
        title: p.title,
        goal: p.goal,
        tasks: p.tasks,
        exitGate: p.exitGate,
      }),
    )
    .join("\n\n---\n\n");

  const overviewTable = renderPhaseOverviewTable(normalizedPhases);
  const firstPhase = normalizedPhases[0];
  const currentPhase = firstPhase ? `Phase ${firstPhase.numberLabel} — ${firstPhase.title}` : "Phase 1";
  const nextAction = input.nextAction?.trim() || `Begin ${currentPhase}.`;

  const vars: Record<string, string> = {
    slug,
    title,
    lifecycle,
    date,
    goal,
    current_phase: currentPhase,
    status_line: `${lifecycle} — ${currentPhase}`,
    phase_overview_table: overviewTable,
    phase_sections: phaseSections,
    next_action: nextAction,
  };

  const wsDir = join(config.activeDir, slug);
  await mkdir(join(wsDir, "records"), { recursive: true });

  let contextContent = renderTemplate(loadTemplate("context.md", config), vars);
  const contextPatch: FrontmatterData = {};
  if (input.repos && input.repos.length > 0) contextPatch.repos = input.repos;
  if (input.tracker) {
    const trackerMap: Record<string, string> = { provider: input.tracker.provider };
    if (input.tracker.project) trackerMap.project = input.tracker.project;
    if (input.tracker.parent) trackerMap.parent = input.tracker.parent;
    if (input.tracker.url) trackerMap.url = input.tracker.url;
    contextPatch.tracker = trackerMap;
  }
  if (input.links && input.links.length > 0) {
    contextPatch.links = input.links.map((l) => {
      const entry: Record<string, string> = { id: l.id };
      if (l.role) entry.role = l.role;
      if (l.url) entry.url = l.url;
      if (l.title) entry.title = l.title;
      return entry;
    });
  }
  if (Object.keys(contextPatch).length > 0) {
    contextContent = upsertFrontmatter(contextContent, contextPatch);
  }

  const planContent = renderTemplate(loadTemplate("plan.md", config), vars);
  const statusContent = renderTemplate(loadTemplate("status.md", config), vars);
  const handoffContent = renderTemplate(loadTemplate("handoff.md", config), vars);
  const recordsReadme = renderTemplate(loadTemplate("records-readme.md", config), vars);

  await Promise.all([
    mutate(join(wsDir, "context.md"), () => writeFile(join(wsDir, "context.md"), contextContent, "utf8")),
    mutate(join(wsDir, "plan.md"), () => writeFile(join(wsDir, "plan.md"), planContent, "utf8")),
    mutate(join(wsDir, "status.md"), () => writeFile(join(wsDir, "status.md"), statusContent, "utf8")),
    mutate(join(wsDir, "handoff.md"), () => writeFile(join(wsDir, "handoff.md"), handoffContent, "utf8")),
    mutate(join(wsDir, "records", "README.md"), () =>
      writeFile(join(wsDir, "records", "README.md"), recordsReadme, "utf8"),
    ),
  ]);

  const created = findWorkstreamBySlug(config, slug);
  if (!created) {
    throw new Error(`Failed to reload newly created workstream "${slug}"`);
  }
  await updateActiveIndexEntry(config, slug, formatIndexBullet(created), mutate);
  return findWorkstreamBySlug(config, slug) ?? created;
}

export interface AppendStatusLogInput {
  title: string;
  completed?: string;
  verified?: string;
  blockers?: string;
  nextStep?: string;
  bullets?: string[];
  date?: string;
}

export async function appendStatusLog(
  ws: Workstream,
  input: AppendStatusLogInput,
  mutate: FileMutationRunner = defaultMutationRunner,
): Promise<string> {
  const date = input.date ?? todayIsoDate();
  const lines: string[] = [];
  lines.push(`## ${date} — ${input.title.trim()}`);
  lines.push("");
  if (input.completed) lines.push(`- **Completed:** ${input.completed.trim()}`);
  if (input.verified) lines.push(`- **Verified:** ${input.verified.trim()}`);
  if (input.blockers) lines.push(`- **Blockers / Decisions:** ${input.blockers.trim()}`);
  if (input.bullets) {
    for (const b of input.bullets) {
      const t = b.trim();
      if (t) lines.push(`- ${t}`);
    }
  }
  if (input.nextStep) lines.push(`- **Next step:** ${input.nextStep.trim()}`);
  if (lines.length === 2) {
    lines.push("- **Completed:** Progress logged.");
  }
  const entry = lines.join("\n");

  await mutate(ws.files.statusPath, async () => {
    let existing = "";
    if (existsSync(ws.files.statusPath)) {
      existing = await readFile(ws.files.statusPath, "utf8");
    } else {
      existing = `# ${ws.title} — Status Log\n\nAppend-only progress log for \`${ws.slug}\`.\n`;
    }
    const trimmedEnd = existing.trimEnd();
    await writeFile(ws.files.statusPath, `${trimmedEnd}\n\n${entry}\n`, "utf8");
  });

  return entry;
}

export interface AddPhaseInput {
  numberLabel?: string;
  title: string;
  goal?: string;
  tasks?: Array<{ id?: string; text: string; issueKey?: string }>;
  exitGate?: string;
}

export async function addPhaseToPlan(
  ws: Workstream,
  input: AddPhaseInput,
  mutate: FileMutationRunner = defaultMutationRunner,
): Promise<string> {
  const date = todayIsoDate();
  const nextNum =
    input.numberLabel ??
    String(
      ws.phases.reduce((max, p) => {
        const n = Number.parseInt(p.numberLabel, 10);
        return Number.isFinite(n) && n >= max ? n + 1 : max;
      }, 1),
    );
  const section = buildPhaseSectionMarkdown({
    numberLabel: nextNum,
    title: input.title.trim(),
    goal: input.goal,
    tasks: input.tasks,
    exitGate: input.exitGate,
  });

  await mutate(ws.files.planPath, async () => {
    const raw = await readFile(ws.files.planPath, "utf8");
    const appended = `${raw.trimEnd()}\n\n---\n\n${section}\n`;
    const refreshed = refreshPlanDerivedContent(appended, date);
    await writeFile(ws.files.planPath, refreshed, "utf8");
  });

  return `Phase ${nextNum} — ${input.title.trim()}`;
}

export interface AddTaskInput {
  phase?: string;
  id?: string;
  text: string;
  issueKey?: string;
  checked?: boolean;
}

function matchPhaseIndex(phases: WorkstreamPhase[], selector: string | undefined): number {
  if (phases.length === 0) return -1;
  if (!selector) {
    const activeIdx = phases.findIndex((p) => p.status === "in_progress" || p.status !== "completed");
    return activeIdx >= 0 ? activeIdx : phases.length - 1;
  }
  const needle = selector.trim().toLowerCase().replace(/^phase\s+/, "").replace(/^p(?=\d)/, "");
  const exact = phases.findIndex(
    (p) =>
      p.numberLabel.toLowerCase() === needle ||
      p.id.toLowerCase() === selector.trim().toLowerCase(),
  );
  if (exact >= 0) return exact;
  return phases.findIndex((p) => p.title.toLowerCase().includes(needle));
}

export async function addTaskToPlan(
  ws: Workstream,
  input: AddTaskInput,
  mutate: FileMutationRunner = defaultMutationRunner,
): Promise<{ phaseId: string; taskLine: string }> {
  const date = todayIsoDate();
  const phaseIdx = matchPhaseIndex(ws.phases, input.phase);
  if (phaseIdx < 0) {
    throw new Error(`No matching phase found for "${input.phase ?? "current"}" in ${ws.slug}/plan.md`);
  }
  const phase = ws.phases[phaseIdx]!;
  if (!phase.headingLine) {
    throw new Error(`Phase ${phase.numberLabel} is table-only and has no Markdown section in plan.md`);
  }

  const taskId = input.id ?? `P${phase.numberLabel}.${phase.tasks.length + 1}`;
  const issueSuffix = input.issueKey && !input.text.includes(`[${input.issueKey}]`) ? ` [${input.issueKey}]` : "";
  const box = input.checked ? "x" : " ";
  const taskLine = `- [${box}] \`${taskId}\` ${input.text.trim()}${issueSuffix}`;

  await mutate(ws.files.planPath, async () => {
    const raw = await readFile(ws.files.planPath, "utf8");
    const parsed = parseFrontmatter(raw);
    const lines = parsed.body.split("\n");
    const fmLineOffset = parsed.hasFrontmatter
      ? raw.slice(0, raw.indexOf("\n---", 4) + 5).split("\n").length - 1
      : 0;
    const uncommented = stripComments(parsed.body).split("\n");
    const headingIdx = Math.max(0, phase.headingLine! - 1);

    // Find insertion point: right after the last task in this phase, or before `**Exit gate:**` / next heading
    let insertIdx = headingIdx + 1;
    let lastTaskIdx = -1;
    while (insertIdx < lines.length) {
      const t = uncommented[insertIdx]!.trim();
      if (/^#{2,3}\s+/.test(t) || t === "---") break;
      if (/^\*\*Exit gate:?\*\*/i.test(t)) break;
      if (/^\s*(?:[-*+]|\d+\.)\s+\[[ xX]\]/.test(uncommented[insertIdx]!)) {
        lastTaskIdx = insertIdx;
      }
      insertIdx++;
    }
    const targetIdx = lastTaskIdx >= 0 ? lastTaskIdx + 1 : insertIdx;
    lines.splice(targetIdx, 0, taskLine);

    const rebuiltBody = lines.join("\n");
    const combined = parsed.hasFrontmatter
      ? `${raw.slice(0, raw.indexOf("\n---", 4) + 5)}${rebuiltBody.startsWith("\n") ? rebuiltBody : `\n${rebuiltBody}`}`
      : rebuiltBody;
    void fmLineOffset;
    const refreshed = refreshPlanDerivedContent(combined, date);
    await writeFile(ws.files.planPath, refreshed, "utf8");
  });

  return { phaseId: phase.id, taskLine };
}

export interface TaskSelector {
  lineNumber?: number;
  taskId?: string;
  query?: string;
}

export async function setPlanTaskChecked(
  ws: Workstream,
  selector: TaskSelector,
  checked: boolean | "toggle",
  mutate: FileMutationRunner = defaultMutationRunner,
): Promise<{ task: WorkstreamTask; checked: boolean }> {
  const allTasks = ws.phases.flatMap((p) => p.tasks);
  let target: WorkstreamTask | undefined;

  if (selector.lineNumber !== undefined) {
    target = allTasks.find((t) => t.lineNumber === selector.lineNumber);
  }
  if (!target && selector.taskId) {
    const idLower = selector.taskId.trim().toLowerCase();
    target = allTasks.find((t) => t.id?.toLowerCase() === idLower);
  }
  if (!target && selector.query) {
    const q = selector.query.trim().toLowerCase();
    target =
      allTasks.find((t) => t.text.toLowerCase() === q) ??
      allTasks.find((t) => t.text.toLowerCase().includes(q));
  }
  if (!target) {
    throw new Error(
      `Task not found in ${ws.slug}/plan.md (selector: ${JSON.stringify(selector)})`,
    );
  }

  const nextChecked = checked === "toggle" ? !target.checked : checked;
  const date = todayIsoDate();

  await mutate(ws.files.planPath, async () => {
    const raw = await readFile(ws.files.planPath, "utf8");
    const parsed = parseFrontmatter(raw);
    const lines = parsed.body.split("\n");
    const idx = target!.lineNumber - 1;
    if (idx < 0 || idx >= lines.length) {
      throw new Error(`Line ${target!.lineNumber} out of range in ${ws.slug}/plan.md`);
    }
    const line = lines[idx]!;
    const replaced = line.replace(/^(\s*(?:[-*+]|\d+\.)\s+\[)[ xX](\]\s+.*)$/, `$1${nextChecked ? "x" : " "}$2`);
    if (replaced === line && target!.checked !== nextChecked) {
      throw new Error(`Line ${target!.lineNumber} is not a markdown checklist item`);
    }
    lines[idx] = replaced;
    const rebuiltBody = lines.join("\n");
    const combined = parsed.hasFrontmatter
      ? `${raw.slice(0, raw.indexOf("\n---", 4) + 5)}${rebuiltBody.startsWith("\n") ? rebuiltBody : `\n${rebuiltBody}`}`
      : rebuiltBody;
    const refreshed = refreshPlanDerivedContent(combined, date);
    await writeFile(ws.files.planPath, refreshed, "utf8");
  });

  return { task: target, checked: nextChecked };
}

export interface UpdateHandoffInput {
  currentState: string;
  branches?: string[];
  remaining?: string[];
  nextAction: string;
  lifecycle?: WorkstreamLifecycle;
}

export async function updateHandoff(
  ws: Workstream,
  input: UpdateHandoffInput,
  mutate: FileMutationRunner = defaultMutationRunner,
): Promise<void> {
  const date = todayIsoDate();
  const lifecycle = input.lifecycle ?? ws.lifecycle;
  const branchesBlock =
    input.branches && input.branches.length > 0
      ? input.branches.map((b) => `- ${b.trim()}`).join("\n")
      : "- None recorded.";
  const remainingBlock =
    input.remaining && input.remaining.length > 0
      ? input.remaining.map((r) => `- ${r.trim()}`).join("\n")
      : "- None.";

  const content = [
    "---",
    "schema: workstream/v1",
    `slug: ${ws.slug}`,
    `name: "${ws.title.replace(/\\/g, "\\\\").replace(/"/g, '\\"')}"`,
    `updated: ${date}`,
    "---",
    "",
    `# ${ws.title} — Handoff Notes`,
    "",
    `**Last Updated:** ${date}`,
    `**Lifecycle:** ${lifecycle}`,
    "",
    "---",
    "",
    "## Current State",
    "",
    input.currentState.trim(),
    "",
    "## Branches & Worktrees",
    "",
    branchesBlock,
    "",
    "## Remaining Items & Pitfalls",
    "",
    remainingBlock,
    "",
    "## Exact Next Action",
    "",
    input.nextAction.trim(),
    "",
  ].join("\n");

  await mutate(ws.files.handoffPath, async () => {
    // The user's review comments must outlast the text that they are about.
    const previous = existsSync(ws.files.handoffPath) ? await readFile(ws.files.handoffPath, "utf8") : "";
    const comments = findReviewComments(previous, "handoff.md").map((c) => `\n${c.raw}\n`);
    await writeFile(ws.files.handoffPath, content + comments.join(""), "utf8");
  });
}

export async function syncWorkstreamDocs(
  config: WorkstreamsProjectConfig,
  ws: Workstream,
  options: { lifecycle?: WorkstreamLifecycle; statusSummary?: string } = {},
  mutate: FileMutationRunner = defaultMutationRunner,
): Promise<{ updatedFiles: string[]; workstream: Workstream }> {
  const date = todayIsoDate();
  const allDone =
    ws.progress.totalPhases > 0 &&
    ws.progress.completedPhases === ws.progress.totalPhases &&
    (ws.progress.totalTasks === 0 || ws.progress.doneTasks === ws.progress.totalTasks);
  let nextLifecycle: WorkstreamLifecycle = ws.lifecycle;
  if (options.lifecycle) {
    nextLifecycle = options.lifecycle;
  } else if (ws.dirState === "completed") {
    nextLifecycle = "completed";
  } else if (allDone && ws.lifecycle === "active") {
    nextLifecycle = "ready-to-archive";
  }

  const summary =
    options.statusSummary ??
    (ws.progress.currentPhase
      ? `${nextLifecycle} — Phase ${ws.progress.currentPhase.numberLabel}: ${ws.progress.currentPhase.title} (${ws.progress.doneTasks}/${ws.progress.totalTasks} tasks)`
      : nextLifecycle);

  const updatedFiles: string[] = [];

  if (ws.files.hasPlan) {
    await mutate(ws.files.planPath, async () => {
      const raw = await readFile(ws.files.planPath, "utf8");
      let next = refreshPlanDerivedContent(raw, date, nextLifecycle);
      const parsed = parseFrontmatter(next);
      const bodyWithStatus = replaceInlineMetadataLine(parsed.body, "Status", summary);
      next = parsed.hasFrontmatter
        ? `${next.slice(0, next.indexOf("\n---", 4) + 5)}${bodyWithStatus.startsWith("\n") ? bodyWithStatus : `\n${bodyWithStatus}`}`
        : bodyWithStatus;
      await writeFile(ws.files.planPath, next, "utf8");
    });
    updatedFiles.push("plan.md");
  }

  if (ws.files.hasContext) {
    await mutate(ws.files.contextPath, async () => {
      const raw = await readFile(ws.files.contextPath, "utf8");
      const parsed = parseFrontmatter(raw);
      let nextBody = replaceInlineMetadataLine(parsed.body, "Last Updated", date);
      nextBody = replaceInlineMetadataLine(nextBody, "Status", summary);
      nextBody = replaceInlineMetadataLine(nextBody, "Lifecycle", nextLifecycle);
      const next = parsed.hasFrontmatter
        ? upsertFrontmatter(
            `${raw.slice(0, raw.indexOf("\n---", 4) + 5)}${nextBody.startsWith("\n") ? nextBody : `\n${nextBody}`}`,
            { updated: date, lifecycle: nextLifecycle },
          )
        : nextBody;
      await writeFile(ws.files.contextPath, next, "utf8");
    });
    updatedFiles.push("context.md");
  }

  if (ws.files.hasHandoff) {
    await mutate(ws.files.handoffPath, async () => {
      const raw = await readFile(ws.files.handoffPath, "utf8");
      const parsed = parseFrontmatter(raw);
      let nextBody = replaceInlineMetadataLine(parsed.body, "Last Updated", date);
      nextBody = replaceInlineMetadataLine(nextBody, "Lifecycle", nextLifecycle);
      const next = parsed.hasFrontmatter
        ? upsertFrontmatter(
            `${raw.slice(0, raw.indexOf("\n---", 4) + 5)}${nextBody.startsWith("\n") ? nextBody : `\n${nextBody}`}`,
            { updated: date },
          )
        : nextBody;
      await writeFile(ws.files.handoffPath, next, "utf8");
    });
    updatedFiles.push("handoff.md");
  }

  const reloaded = findWorkstreamBySlug(config, ws.slug) ?? ws;
  if (reloaded.dirState === "active") {
    await updateActiveIndexEntry(config, reloaded.slug, formatIndexBullet(reloaded), mutate);
    updatedFiles.push("active/README.md");
  }

  return {
    updatedFiles,
    workstream: findWorkstreamBySlug(config, ws.slug) ?? reloaded,
  };
}

export async function migrateWorkstreamToV1(
  config: WorkstreamsProjectConfig,
  ws: Workstream,
  mutate: FileMutationRunner = defaultMutationRunner,
): Promise<{ migratedFiles: string[]; workstream: Workstream }> {
  const date = ws.updated ?? todayIsoDate();
  const migratedFiles: string[] = [];

  if (ws.files.hasContext) {
    await mutate(ws.files.contextPath, async () => {
      const raw = await readFile(ws.files.contextPath, "utf8");
      const patch: FrontmatterData = {
        schema: "workstream/v1",
        slug: ws.slug,
        name: ws.title,
        lifecycle: ws.lifecycle,
        updated: date,
      };
      if (ws.created) patch.created = ws.created;
      if (ws.repos.length > 0) patch.repos = ws.repos;
      await writeFile(ws.files.contextPath, upsertFrontmatter(raw, patch), "utf8");
    });
    migratedFiles.push("context.md");
  }

  if (ws.files.hasPlan) {
    await mutate(ws.files.planPath, async () => {
      const raw = await readFile(ws.files.planPath, "utf8");
      const parsed = parseFrontmatter(raw);
      const { phases, hasManagedOverview } = parsePlanMarkdown(parsed.body);
      let body = parsed.body;
      if (!hasManagedOverview && phases.length > 0) {
        const overviewBlock = [
          "## Phase Overview",
          "",
          OVERVIEW_BEGIN,
          renderPhaseOverviewTable(phases),
          OVERVIEW_END,
          "",
        ].join("\n");
        // Insert right after the first `---` divider or right before first `## ` heading
        const h2Idx = body.search(/^##\s+/m);
        if (h2Idx > 0) {
          body = `${body.slice(0, h2Idx)}${overviewBlock}\n${body.slice(h2Idx)}`;
        } else {
          body = `${body.trimEnd()}\n\n${overviewBlock}`;
        }
      }
      const patch: FrontmatterData = {
        schema: "workstream/v1",
        slug: ws.slug,
        name: ws.title,
        lifecycle: ws.lifecycle,
        updated: date,
      };
      if (ws.currentPhaseLabel) patch.current_phase = ws.currentPhaseLabel;
      const next = upsertFrontmatter(
        parsed.hasFrontmatter
          ? `${raw.slice(0, raw.indexOf("\n---", 4) + 5)}${body.startsWith("\n") ? body : `\n${body}`}`
          : body,
        patch,
      );
      await writeFile(ws.files.planPath, next, "utf8");
    });
    migratedFiles.push("plan.md");
  }

  if (ws.files.hasStatus) {
    await mutate(ws.files.statusPath, async () => {
      const raw = await readFile(ws.files.statusPath, "utf8");
      const parsed = parseFrontmatter(raw);
      if (!parsed.hasFrontmatter || parsed.data.schema !== "workstream/v1") {
        await writeFile(
          ws.files.statusPath,
          upsertFrontmatter(raw, { schema: "workstream/v1", slug: ws.slug, name: ws.title }),
          "utf8",
        );
      }
    });
    migratedFiles.push("status.md");
  }

  if (ws.files.hasHandoff) {
    await mutate(ws.files.handoffPath, async () => {
      const raw = await readFile(ws.files.handoffPath, "utf8");
      await writeFile(
        ws.files.handoffPath,
        upsertFrontmatter(raw, {
          schema: "workstream/v1",
          slug: ws.slug,
          name: ws.title,
          updated: ws.handoffUpdated ?? date,
        }),
        "utf8",
      );
    });
    migratedFiles.push("handoff.md");
  }

  return {
    migratedFiles,
    workstream: findWorkstreamBySlug(config, ws.slug) ?? ws,
  };
}

export async function archiveWorkstream(
  config: WorkstreamsProjectConfig,
  ws: Workstream,
  mutate: FileMutationRunner = defaultMutationRunner,
): Promise<Workstream> {
  if (ws.dirState === "completed") {
    throw new Error(`Workstream "${ws.slug}" is already archived in completed/`);
  }
  const destDir = join(config.completedDir, ws.slug);
  if (existsSync(destDir)) {
    throw new Error(`Destination ${destDir} already exists`);
  }

  await syncWorkstreamDocs(config, ws, { lifecycle: "completed" }, mutate);
  await mkdir(config.completedDir, { recursive: true });
  await rename(ws.files.dir, destDir);
  await updateActiveIndexEntry(config, ws.slug, null, mutate);

  const archived = findWorkstreamBySlug(config, ws.slug);
  if (!archived) {
    throw new Error(`Failed to reload archived workstream "${ws.slug}"`);
  }
  return archived;
}

export async function linkIssueToWorkstream(
  config: WorkstreamsProjectConfig,
  ws: Workstream,
  input: {
    issue: IssueLink;
    tracker?: TrackerConfig;
    setAsParent?: boolean;
    taskSelector?: TaskSelector;
  },
  mutate: FileMutationRunner = defaultMutationRunner,
): Promise<Workstream> {
  const date = todayIsoDate();

  if (ws.files.hasContext) {
    await mutate(ws.files.contextPath, async () => {
      const raw = await readFile(ws.files.contextPath, "utf8");
      const existingLinks = [...ws.links];
      const idx = existingLinks.findIndex((l) => l.id === input.issue.id);
      if (idx >= 0) {
        existingLinks[idx] = { ...existingLinks[idx]!, ...input.issue };
      } else {
        existingLinks.push(input.issue);
      }

      const patch: FrontmatterData = {
        schema: "workstream/v1",
        slug: ws.slug,
        name: ws.title,
        lifecycle: ws.lifecycle,
        updated: date,
        links: existingLinks.map((l) => {
          const obj: Record<string, string> = { id: l.id };
          if (l.role) obj.role = l.role;
          if (l.url) obj.url = l.url;
          if (l.title) obj.title = l.title;
          return obj;
        }),
      };

      let nextTracker: TrackerConfig | undefined;
      if (input.tracker) {
        nextTracker = { ...ws.tracker, ...input.tracker };
      } else if (ws.tracker) {
        nextTracker = { ...ws.tracker };
      }
      if (nextTracker) {
        if (input.setAsParent || input.issue.role === "epic") {
          nextTracker.parent = input.issue.id;
        }
        const tMap: Record<string, string> = { provider: nextTracker.provider };
        if (nextTracker.project) tMap.project = nextTracker.project;
        if (nextTracker.parent) tMap.parent = nextTracker.parent;
        if (nextTracker.url) tMap.url = nextTracker.url;
        patch.tracker = tMap;
      }

      await writeFile(ws.files.contextPath, upsertFrontmatter(raw, patch), "utf8");
    });
  }

  if (input.taskSelector && ws.files.hasPlan) {
    const allTasks = ws.phases.flatMap((p) => p.tasks);
    const { lineNumber, taskId, query } = input.taskSelector;
    let target: WorkstreamTask | undefined;
    if (typeof lineNumber === "number") {
      target = allTasks.find((t) => t.lineNumber === lineNumber);
    }
    if (!target && taskId) {
      target = allTasks.find((t) => t.id?.toLowerCase() === taskId.toLowerCase());
    }
    if (!target && query) {
      target = allTasks.find((t) => t.text.toLowerCase().includes(query.toLowerCase()));
    }

    if (target && !target.issueKeys.includes(input.issue.id)) {
      await mutate(ws.files.planPath, async () => {
        const raw = await readFile(ws.files.planPath, "utf8");
        const parsed = parseFrontmatter(raw);
        const lines = parsed.body.split("\n");
        const lineIdx = target.lineNumber - 1;
        if (lineIdx >= 0 && lineIdx < lines.length && !lines[lineIdx]!.includes(`[${input.issue.id}]`)) {
          lines[lineIdx] = `${lines[lineIdx]!.trimEnd()} [${input.issue.id}]`;
          const rebuilt = lines.join("\n");
          const combined = parsed.hasFrontmatter
            ? `${raw.slice(0, raw.indexOf("\n---", 4) + 5)}${rebuilt.startsWith("\n") ? rebuilt : `\n${rebuilt}`}`
            : rebuilt;
          await writeFile(ws.files.planPath, combined, "utf8");
        }
      });
    }
  }

  return findWorkstreamBySlug(config, ws.slug) ?? ws;
}

export async function reconcileRemoteDoneTasks(
  config: WorkstreamsProjectConfig,
  ws: Workstream,
  drifts: TrackerDrift[],
  mutate: FileMutationRunner = defaultMutationRunner,
): Promise<{ checkedTasks: Array<{ issueId: string; taskId?: string; lineNumber: number }>; workstream: Workstream }> {
  const candidates = drifts.filter(
    (d): d is TrackerDrift & { localTask: NonNullable<TrackerDrift["localTask"]> } =>
      d.kind === "remote_done_local_open" && Boolean(d.localTask) && !d.localTask!.checked,
  );
  if (candidates.length === 0 || !ws.files.hasPlan) {
    return { checkedTasks: [], workstream: ws };
  }

  const byLine = new Map<number, { issueId: string; taskId?: string }>();
  for (const d of candidates) {
    if (!byLine.has(d.localTask.lineNumber)) {
      byLine.set(d.localTask.lineNumber, { issueId: d.issueId, taskId: d.localTask.taskId });
    }
  }

  const checkedTasks: Array<{ issueId: string; taskId?: string; lineNumber: number }> = [];
  const date = todayIsoDate();

  await mutate(ws.files.planPath, async () => {
    const raw = await readFile(ws.files.planPath, "utf8");
    const parsed = parseFrontmatter(raw);
    const lines = parsed.body.split("\n");
    let modified = false;

    for (const [lineNumber, meta] of byLine.entries()) {
      const idx = lineNumber - 1;
      if (idx < 0 || idx >= lines.length) continue;
      const line = lines[idx]!;
      const replaced = line.replace(/^(\s*(?:[-*+]|\d+\.)\s+\[) (\]\s+.*)$/, "$1x$2");
      if (replaced !== line) {
        lines[idx] = replaced;
        modified = true;
        checkedTasks.push({ issueId: meta.issueId, taskId: meta.taskId, lineNumber });
      }
    }

    if (!modified) return;
    const rebuiltBody = lines.join("\n");
    const combined = parsed.hasFrontmatter
      ? `${raw.slice(0, raw.indexOf("\n---", 4) + 5)}${rebuiltBody.startsWith("\n") ? rebuiltBody : `\n${rebuiltBody}`}`
      : rebuiltBody;
    const refreshed = refreshPlanDerivedContent(combined, date);
    await writeFile(ws.files.planPath, refreshed, "utf8");
  });

  const reloaded = findWorkstreamBySlug(config, ws.slug) ?? ws;
  return { checkedTasks, workstream: reloaded };
}

export async function importRemoteChildrenToWorkstream(
  config: WorkstreamsProjectConfig,
  ws: Workstream,
  children: RemoteIssue[],
  options: { phase?: string } = {},
  mutate: FileMutationRunner = defaultMutationRunner,
): Promise<{
  imported: Array<{ issueId: string; phaseId: string; taskLine: string }>;
  skipped: string[];
  workstream: Workstream;
}> {
  let current = findWorkstreamBySlug(config, ws.slug) ?? ws;
  const existingKeys = new Set<string>(collectWorkstreamIssueIds(current));
  const toImport: RemoteIssue[] = [];
  const skipped: string[] = [];

  for (const child of children) {
    if (existingKeys.has(child.id)) {
      skipped.push(child.id);
      continue;
    }
    existingKeys.add(child.id);
    toImport.push(child);
  }

  if (toImport.length === 0) {
    return { imported: [], skipped, workstream: current };
  }

  const imported: Array<{ issueId: string; phaseId: string; taskLine: string }> = [];
  const hasSectionPhase = current.phases.some((p) => Boolean(p.headingLine));

  if (!hasSectionPhase && current.files.hasPlan) {
    const phaseTitle = "Imported Tracker Issues";
    await addPhaseToPlan(
      current,
      {
        title: phaseTitle,
        goal: "Deliver child issues imported from the linked parent tracker.",
        tasks: toImport.map((child) => ({
          text: child.title,
          issueKey: child.id,
        })),
      },
      mutate,
    );
    current = findWorkstreamBySlug(config, ws.slug) ?? current;
    const createdPhase = current.phases[current.phases.length - 1];
    for (const child of toImport) {
      const matchingTask = createdPhase?.tasks.find((t) => t.issueKeys.includes(child.id));
      if (child.statusCategory === "done" && matchingTask) {
        await setPlanTaskChecked(current, { lineNumber: matchingTask.lineNumber }, true, mutate);
        current = findWorkstreamBySlug(config, ws.slug) ?? current;
      }
      imported.push({
        issueId: child.id,
        phaseId: createdPhase?.id ?? "P1",
        taskLine: matchingTask ? `- [${child.statusCategory === "done" ? "x" : " "}] ${matchingTask.text}` : child.title,
      });
    }
  } else if (current.files.hasPlan) {
    for (const child of toImport) {
      const added = await addTaskToPlan(
        current,
        {
          phase: options.phase,
          text: child.title,
          issueKey: child.id,
          checked: child.statusCategory === "done",
        },
        mutate,
      );
      imported.push({ issueId: child.id, phaseId: added.phaseId, taskLine: added.taskLine });
      current = findWorkstreamBySlug(config, ws.slug) ?? current;
    }
  }

  for (const child of toImport) {
    current = await linkIssueToWorkstream(
      config,
      current,
      {
        issue: {
          id: child.id,
          role: "child",
          url: child.url,
          title: child.title,
        },
        tracker: current.tracker ? undefined : { provider: child.provider },
      },
      mutate,
    );
  }

  return { imported, skipped, workstream: current };
}
