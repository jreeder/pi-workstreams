import {
  closeSync,
  existsSync,
  openSync,
  readdirSync,
  readFileSync,
  readSync,
  statSync,
} from "node:fs";
import { basename, join, resolve } from "node:path";
import { titleFromSlug } from "../config.ts";
import { stripComments } from "../review.ts";
import { parseFrontmatter, type FrontmatterData } from "./frontmatter.ts";
import type {
  IssueLink,
  IssueLinkRole,
  PhaseStatus,
  SchemaVersion,
  StatusEntry,
  TrackerConfig,
  Workstream,
  WorkstreamDirectoryState,
  WorkstreamFiles,
  WorkstreamLifecycle,
  WorkstreamPhase,
  WorkstreamProgress,
  WorkstreamTask,
  WorkstreamsProjectConfig,
} from "./model.ts";
import { validateWorkstream } from "./validator.ts";

const STATUS_TAIL_BYTES = 32 * 1024;
const IGNORED_INTERNAL_KEY_PREFIXES = new Set(["ADR", "TD", "RFC", "OI", "PR", "E", "G", "S", "P"]);

function readTextSafe(filePath: string): string | null {
  try {
    return readFileSync(filePath, "utf8");
  } catch {
    return null;
  }
}

/**
 * Read only the tail of a potentially large append-only file (such as a 200KB status.md).
 */
export function readTailUtf8(filePath: string, maxBytes = STATUS_TAIL_BYTES): string | null {
  let fd: number | null = null;
  try {
    const stat = statSync(filePath);
    if (stat.size <= maxBytes) {
      return readFileSync(filePath, "utf8");
    }
    fd = openSync(filePath, "r");
    const start = Math.max(0, stat.size - maxBytes);
    const length = stat.size - start;
    const buffer = Buffer.alloc(length);
    readSync(fd, buffer, 0, length, start);
    const text = buffer.toString("utf8");
    // Drop partial leading line when sliced mid-file
    const firstNewline = text.indexOf("\n");
    return firstNewline >= 0 ? text.slice(firstNewline + 1) : text;
  } catch {
    return null;
  } finally {
    if (fd !== null) {
      try {
        closeSync(fd);
      } catch {
        // ignore close error
      }
    }
  }
}

function asString(val: unknown): string | undefined {
  return typeof val === "string" && val.trim().length > 0 ? val.trim() : undefined;
}

function asStringArray(val: unknown): string[] {
  if (!Array.isArray(val)) return [];
  return val.filter((x): x is string => typeof x === "string" && x.trim().length > 0);
}

function extractInlineField(body: string, labels: string[]): string | undefined {
  const head = body.split("\n").slice(0, 35);
  for (const line of head) {
    for (const label of labels) {
      const re = new RegExp(`^\\*\\*${label}:?\\*\\*:?\\s*(.+)$`, "i");
      const m = line.trim().match(re);
      if (m?.[1]) {
        return m[1].trim().replace(/^`|`$/g, "");
      }
    }
  }
  return undefined;
}

function extractIsoDate(text: string | undefined): string | undefined {
  if (!text) return undefined;
  const m = text.match(/\b(\d{4}-\d{2}-\d{2})\b/);
  return m?.[1];
}

function extractH1Title(body: string, fallbackSlug: string): string {
  const m = body.match(/^#\s+(.+)$/m);
  if (!m?.[1]) return titleFromSlug(fallbackSlug);
  let raw = m[1].trim();
  raw = raw
    .replace(/\s+[—–-]\s+(?:Context|Execution Plan|Plan|Status Log|Handoff Notes?)$/i, "")
    .replace(/^(?:Context|Execution Plan|Plan|Status Log):\s*/i, "")
    .replace(/\s+Workstream$/i, "")
    .replace(/^`([^`]+)`$/, "$1")
    .trim();
  return raw || titleFromSlug(fallbackSlug);
}

export function extractInlineIssueKeys(text: string): string[] {
  const found = new Set<string>();
  // Match bracketed issue references NOT followed by '(' (which are Markdown links)
  const re = /\[([A-Z][A-Z0-9_]{1,15}-\d+|#\d+|[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+#\d+)\](?!\()/g;
  for (const match of text.matchAll(re)) {
    const key = match[1];
    if (!key) continue;
    if (key.includes("-")) {
      const prefix = key.split("-")[0] ?? "";
      if (IGNORED_INTERNAL_KEY_PREFIXES.has(prefix)) continue;
    }
    found.add(key);
  }
  return [...found];
}

function parseLifecycle(
  fmValue: string | undefined,
  dirState: WorkstreamDirectoryState,
  statusLines: Array<string | undefined>,
): WorkstreamLifecycle {
  const valid = new Set<WorkstreamLifecycle>([
    "active",
    "queued",
    "blocked",
    "ready-to-archive",
    "completed",
  ]);
  if (fmValue && valid.has(fmValue as WorkstreamLifecycle)) {
    return fmValue as WorkstreamLifecycle;
  }
  if (dirState === "completed") return "completed";
  const combined = statusLines.filter(Boolean).join(" ").toLowerCase();
  if (/\b(?:ready for.*archival|ready to archive|workstream archival)\b/.test(combined)) {
    return "ready-to-archive";
  }
  if (/\bblocked\b/.test(combined)) return "blocked";
  if (/\bqueued\b/.test(combined)) return "queued";
  return "active";
}

function parseTrackerConfig(data: FrontmatterData): TrackerConfig | undefined {
  const raw = data.tracker;
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
  const provider = asString(raw.provider);
  if (!provider) return undefined;
  return {
    provider,
    project: asString(raw.project),
    parent: asString(raw.parent),
    url: asString(raw.url),
  };
}

function parseIssueLinks(data: FrontmatterData): IssueLink[] {
  const raw = data.links;
  if (!Array.isArray(raw)) return [];
  const validRoles = new Set<IssueLinkRole>(["epic", "tracks", "blocks", "related", "child"]);
  const links: IssueLink[] = [];
  for (const item of raw) {
    if (!item || typeof item !== "object") continue;
    const obj = item as Record<string, unknown>;
    const id = asString(obj.id);
    if (!id) continue;
    const roleRaw = asString(obj.role);
    links.push({
      id,
      role: roleRaw && validRoles.has(roleRaw as IssueLinkRole) ? (roleRaw as IssueLinkRole) : undefined,
      url: asString(obj.url),
      title: asString(obj.title),
    });
  }
  return links;
}

function inferStatusFromText(text: string | undefined): PhaseStatus | undefined {
  if (!text) return undefined;
  const lower = text.toLowerCase();
  if (/\b(complete|completed|done|merged|passed|verified)\b/.test(lower) || text.includes("✅")) {
    return "completed";
  }
  if (/\b(blocked|waiting|queued)\b/.test(lower)) return "blocked";
  if (/\b(in progress|active|wip|running)\b/.test(lower)) return "in_progress";
  return undefined;
}

interface ParsedOverviewRow {
  numberLabel: string;
  title: string;
  statusText: string;
  status?: PhaseStatus;
}

function parsePhaseOverviewTable(body: string): ParsedOverviewRow[] {
  const lines = body.split("\n");
  const rows: ParsedOverviewRow[] = [];
  let inOverviewSection = false;
  let inTable = false;

  for (const line of lines) {
    const trimmed = line.trim();
    if (/^##\s+(?:Phase Overview|Phases)\b/i.test(trimmed)) {
      inOverviewSection = true;
      inTable = false;
      continue;
    }
    if (inOverviewSection && /^##\s+/.test(trimmed)) {
      break;
    }
    if (!inOverviewSection) continue;

    if (trimmed.startsWith("|")) {
      const cells = trimmed
        .slice(1, trimmed.endsWith("|") ? -1 : undefined)
        .split("|")
        .map((c) => c.trim());
      if (cells.length < 2) continue;
      if (cells.every((c) => /^:?-+:?$/.test(c))) {
        inTable = true;
        continue;
      }
      if (!inTable) continue;

      const clean = (s: string) => s.replace(/\*\*/g, "").replace(/`/g, "").trim();
      const first = clean(cells[0] ?? "");
      const second = clean(cells[1] ?? "");
      const last = clean(cells[cells.length - 1] ?? "");

      // Support both `| Phase | Name | ... | Status |` and `| # | Phase | ... |`
      let numberLabel = first;
      let title = second;
      if (/^phase\s+/i.test(first)) {
        const m = first.match(/^phase\s+([0-9]+(?:\.[0-9]+)?[A-Za-z]?)\s*(?:[—–:-]\s*(.*))?$/i);
        if (m) {
          numberLabel = m[1]!;
          if (m[2]?.trim()) {
            title = m[2].trim();
          }
        }
      }
      if (!numberLabel) continue;
      rows.push({
        numberLabel,
        title: title || `Phase ${numberLabel}`,
        statusText: last,
        status: inferStatusFromText(last),
      });
    } else if (inTable && trimmed.length > 0 && !trimmed.startsWith("<!--")) {
      inTable = false;
    }
  }

  return rows;
}

function parsePhaseHeading(trimmed: string): {
  level: 2 | 3;
  numberLabel: string;
  title: string;
  statusHint?: PhaseStatus;
  statusText?: string;
} | null {
  const m = trimmed.match(/^(#{2,3})\s+(.+)$/);
  if (!m) return null;
  const level = m[1]!.length as 2 | 3;
  const rawHeading = m[2]!.trim();

  // Match `Phase 0 — Title`, `Phase 1A: Title`, `Entry Gate (...)`, `Gate 1 — ...`
  const phaseMatch = rawHeading.match(
    /^(?:Phase|Gate)\s+([0-9]+(?:\.[0-9]+)?[A-Za-z]?|[A-Z])\s*(?:[—–:-]\s*(.+))?$/i,
  );
  const entryGateMatch = rawHeading.match(/^(Entry Gate)\s*(?:\((.+)\)|[—–:-]\s*(.+))?$/i);

  if (!phaseMatch && !entryGateMatch) return null;

  let numberLabel = "";
  let rest = "";
  if (phaseMatch) {
    numberLabel = phaseMatch[1]!;
    rest = (phaseMatch[2] ?? "").trim();
  } else if (entryGateMatch) {
    numberLabel = "Entry";
    rest = (entryGateMatch[2] ?? entryGateMatch[3] ?? "Entry Gate").trim();
  }

  // Separate trailing status marker like `— **Complete (`c6ead0f`)**` or `(COMPLETE — 2026-12-16)`
  let statusText: string | undefined;
  let cleanTitle = rest;
  const dashStatus = cleanTitle.match(/^(.+?)\s+[—–-]\s+\*\*(.+?)\*\*$/);
  if (dashStatus) {
    cleanTitle = dashStatus[1]!.trim();
    statusText = dashStatus[2]!.trim();
  } else {
    const parenStatus = cleanTitle.match(/^(.+?)\s+\((COMPLETE[^)]*|DONE[^)]*|BLOCKED[^)]*|IN PROGRESS[^)]*)\)$/i);
    if (parenStatus) {
      cleanTitle = parenStatus[1]!.trim();
      statusText = parenStatus[2]!.trim();
    }
  }

  cleanTitle = cleanTitle.replace(/\*\*/g, "").trim();
  const statusHint = inferStatusFromText(statusText ?? rawHeading);

  return {
    level,
    numberLabel,
    title: cleanTitle || `Phase ${numberLabel}`,
    statusHint,
    statusText,
  };
}

function parseChecklistLine(line: string): { checked: boolean; id?: string; text: string } | null {
  const m = line.match(/^\s*(?:[-*+]|\d+\.)\s+\[([ xX])\]\s+(.+)$/);
  if (!m) return null;
  const checked = m[1]!.toLowerCase() === "x";
  let text = m[2]!.trim();
  let id: string | undefined;
  const idMatch = text.match(/^`([A-Za-z][A-Za-z0-9._-]*)`\s+(.+)$/);
  if (idMatch) {
    id = idMatch[1]!;
    text = idMatch[2]!.trim();
  }
  return { checked, id, text };
}

export function parsePlanMarkdown(planContent: string): {
  phases: WorkstreamPhase[];
  inlineIssueKeys: string[];
  hasManagedOverview: boolean;
} {
  const withMarkers = planContent.replace(/\r\n/g, "\n");
  const normalized = stripComments(withMarkers);
  const lines = normalized.split("\n");
  const overviewRows = parsePhaseOverviewTable(normalized);
  const overviewByNumber = new Map<string, ParsedOverviewRow>();
  for (const row of overviewRows) {
    overviewByNumber.set(row.numberLabel.toLowerCase(), row);
  }

  const phases: WorkstreamPhase[] = [];
  const allIssueKeys = new Set<string>();
  let currentPhase: WorkstreamPhase | null = null;
  let inCodeFence = false;
  let inPhaseDetailContainer = false;

  for (let idx = 0; idx < lines.length; idx++) {
    const line = lines[idx]!;
    const trimmed = line.trim();
    if (trimmed.startsWith("```")) {
      inCodeFence = !inCodeFence;
      continue;
    }
    if (inCodeFence) continue;

    if (/^##\s+(?:Phase Detail|Phased Task List)\b/i.test(trimmed)) {
      inPhaseDetailContainer = true;
      currentPhase = null;
      continue;
    }

    const heading = parsePhaseHeading(trimmed);
    if (heading) {
      // Treat ### Phase headings as top-level phases when inside `## Phase Detail` or when no ## Phase exists
      const isPhaseHeading =
        heading.level === 2 ||
        inPhaseDetailContainer ||
        !phases.some((p) => p.source === "section");
      if (isPhaseHeading) {
        const overview = overviewByNumber.get(heading.numberLabel.toLowerCase());
        const phase: WorkstreamPhase = {
          id: `P${heading.numberLabel}`,
          numberLabel: heading.numberLabel,
          title: heading.title,
          status: heading.statusHint ?? overview?.status ?? "pending",
          statusText: heading.statusText ?? overview?.statusText,
          tasks: [],
          doneCount: 0,
          totalCount: 0,
          headingLine: idx + 1,
          source: "section",
        };
        phases.push(phase);
        currentPhase = phase;
        continue;
      }
    }

    // Stop collecting tasks for a phase if a non-phase top-level H2 begins
    if (/^##\s+/.test(trimmed) && !heading) {
      currentPhase = null;
      inPhaseDetailContainer = false;
      continue;
    }

    if (!currentPhase) continue;

    const goalMatch = trimmed.match(/^\*\*Goal:?\*\*:?\s*(.+)$/i);
    if (goalMatch?.[1] && !currentPhase.goal) {
      currentPhase.goal = goalMatch[1].trim();
      continue;
    }
    const gateMatch = trimmed.match(/^\*\*Exit gate:?\*\*:?\s*(.+)$/i);
    if (gateMatch?.[1] && !currentPhase.exitGate) {
      currentPhase.exitGate = gateMatch[1].trim();
      continue;
    }

    const taskParsed = parseChecklistLine(line);
    if (taskParsed) {
      const issueKeys = extractInlineIssueKeys(taskParsed.text);
      for (const k of issueKeys) allIssueKeys.add(k);
      currentPhase.tasks.push({
        id: taskParsed.id,
        text: taskParsed.text,
        checked: taskParsed.checked,
        lineNumber: idx + 1,
        phaseIndex: phases.length - 1,
        issueKeys,
      });
    }
  }

  // Fallback: if no Phase sections exist, synthesize phases from overview table or top-level checkboxes
  if (phases.length === 0 && overviewRows.length > 0) {
    for (const row of overviewRows) {
      phases.push({
        id: `P${row.numberLabel}`,
        numberLabel: row.numberLabel,
        title: row.title,
        status: row.status ?? "pending",
        statusText: row.statusText,
        tasks: [],
        doneCount: row.status === "completed" ? 1 : 0,
        totalCount: 1,
        source: "table",
      });
    }
  } else if (phases.length === 0) {
    // Capture stray checklists (e.g. frontend-v2-api-alignment panel controls extraction)
    const strayTasks: WorkstreamTask[] = [];
    for (let idx = 0; idx < lines.length; idx++) {
      const taskParsed = parseChecklistLine(lines[idx]!);
      if (taskParsed) {
        const issueKeys = extractInlineIssueKeys(taskParsed.text);
        for (const k of issueKeys) allIssueKeys.add(k);
        strayTasks.push({
          id: taskParsed.id,
          text: taskParsed.text,
          checked: taskParsed.checked,
          lineNumber: idx + 1,
          phaseIndex: 0,
          issueKeys,
        });
      }
    }
    if (strayTasks.length > 0) {
      phases.push({
        id: "P1",
        numberLabel: "1",
        title: "Tasks",
        status: "pending",
        tasks: strayTasks,
        doneCount: 0,
        totalCount: strayTasks.length,
        source: "section",
      });
    }
  }

  // Finalize counts and statuses
  for (const phase of phases) {
    if (phase.source === "section") {
      phase.totalCount = phase.tasks.length;
      phase.doneCount = phase.tasks.filter((t) => t.checked).length;
      if (phase.totalCount > 0) {
        if (phase.doneCount === phase.totalCount) {
          phase.status = "completed";
        } else if (phase.doneCount > 0 && phase.status !== "completed" && phase.status !== "blocked") {
          phase.status = "in_progress";
        }
      }
    }
  }

  // Also scan any overview table rows missing from detailed sections (e.g. table-only future phases)
  if (overviewRows.length > phases.length) {
    const existingNums = new Set(phases.map((p) => p.numberLabel.toLowerCase()));
    for (const row of overviewRows) {
      if (!existingNums.has(row.numberLabel.toLowerCase())) {
        phases.push({
          id: `P${row.numberLabel}`,
          numberLabel: row.numberLabel,
          title: row.title,
          status: row.status ?? "pending",
          statusText: row.statusText,
          tasks: [],
          doneCount: 0,
          totalCount: 0,
          source: "table",
        });
      }
    }
  }

  // Also scan all plan text for inline keys not in checkboxes
  for (const k of extractInlineIssueKeys(normalized)) {
    allIssueKeys.add(k);
  }

  const hasManagedOverview =
    withMarkers.includes("<!-- workstream:phase-overview:begin -->") &&
    withMarkers.includes("<!-- workstream:phase-overview:end -->");

  return {
    phases,
    inlineIssueKeys: [...allIssueKeys],
    hasManagedOverview,
  };
}

export function parseStatusTail(tailText: string, maxEntries = 6): StatusEntry[] {
  const normalized = tailText.replace(/\r\n/g, "\n");
  const lines = normalized.split("\n");
  const entries: StatusEntry[] = [];
  let current: { date: string; title: string; bodyLines: string[] } | null = null;

  for (const line of lines) {
    const m = line.match(/^##\s+(\d{4}-\d{2}-\d{2})(?:\s+[—–:-]+\s*(.+))?$/);
    if (m) {
      if (current) {
        entries.push(finalizeStatusEntry(current));
      }
      current = {
        date: m[1]!,
        title: (m[2] ?? "Update").trim(),
        bodyLines: [],
      };
      continue;
    }
    if (current) {
      current.bodyLines.push(line);
    }
  }
  if (current) {
    entries.push(finalizeStatusEntry(current));
  }

  return entries.slice(-maxEntries);
}

function finalizeStatusEntry(raw: { date: string; title: string; bodyLines: string[] }): StatusEntry {
  const body = raw.bodyLines.join("\n").trim();
  const extractBullet = (label: string): string | undefined => {
    const re = new RegExp(`^-\\s+\\*\\*${label}:?\\*\\*:?\\s*(.+)$`, "im");
    const m = body.match(re);
    return m?.[1]?.trim();
  };
  return {
    date: raw.date,
    title: raw.title,
    body,
    completed: extractBullet("Completed"),
    verified: extractBullet("Verified"),
    blockers: extractBullet("Blockers(?:\\s*/\\s*Decisions)?"),
    nextStep: extractBullet("Next step"),
  };
}

function extractSectionFirstParagraph(body: string, headingPattern: RegExp): string | undefined {
  const lines = body.replace(/\r\n/g, "\n").split("\n");
  let inside = false;
  const collected: string[] = [];
  for (const line of lines) {
    const trimmed = line.trim();
    if (/^##\s+/.test(trimmed)) {
      if (inside) break;
      if (headingPattern.test(trimmed)) {
        inside = true;
      }
      continue;
    }
    if (!inside) continue;
    if (trimmed === "---") break;
    if (trimmed.length === 0) {
      if (collected.length > 0) break;
      continue;
    }
    if (/^###\s+/.test(trimmed)) break;
    collected.push(trimmed);
  }
  const joined = collected.join(" ").trim();
  return joined.length > 0 ? joined : undefined;
}

function computeProgress(phases: WorkstreamPhase[]): WorkstreamProgress {
  let doneTasks = 0;
  let totalTasks = 0;
  let completedPhases = 0;
  for (const p of phases) {
    doneTasks += p.doneCount;
    totalTasks += p.totalCount;
    if (p.status === "completed") completedPhases++;
  }
  const totalPhases = phases.length;
  let percent = 0;
  if (totalTasks > 0) {
    percent = Math.round((doneTasks / totalTasks) * 100);
  } else if (totalPhases > 0) {
    percent = Math.round((completedPhases / totalPhases) * 100);
  }

  const currentPhase =
    phases.find((p) => p.status === "in_progress") ??
    phases.find((p) => p.status !== "completed") ??
    phases[phases.length - 1];

  return {
    doneTasks,
    totalTasks,
    completedPhases,
    totalPhases,
    percent,
    currentPhase,
  };
}

function parseActiveReadmeSlugs(indexFile: string): Set<string> {
  const text = readTextSafe(indexFile);
  if (!text) return new Set();
  const slugs = new Set<string>();
  const re = /`([a-z0-9][a-z0-9-]{1,63})`/g;
  for (const m of text.matchAll(re)) {
    if (m[1]) slugs.add(m[1]);
  }
  return slugs;
}

export function parseWorkstreamDirectory(
  config: WorkstreamsProjectConfig,
  dirPath: string,
  dirState: WorkstreamDirectoryState,
  activeReadmeSlugs?: Set<string>,
): Workstream {
  const slug = basename(dirPath);
  const files: WorkstreamFiles = {
    dir: dirPath,
    contextPath: join(dirPath, "context.md"),
    planPath: join(dirPath, "plan.md"),
    statusPath: join(dirPath, "status.md"),
    handoffPath: join(dirPath, "handoff.md"),
    recordsDir: join(dirPath, "records"),
    recordsReadmePath: join(dirPath, "records", "README.md"),
    hasContext: existsSync(join(dirPath, "context.md")),
    hasPlan: existsSync(join(dirPath, "plan.md")),
    hasStatus: existsSync(join(dirPath, "status.md")),
    hasHandoff: existsSync(join(dirPath, "handoff.md")),
    hasRecords: existsSync(join(dirPath, "records")),
  };

  const rawContext = files.hasContext ? readTextSafe(files.contextPath) : null;
  const rawPlan = files.hasPlan ? readTextSafe(files.planPath) : null;
  const rawHandoff = files.hasHandoff ? readTextSafe(files.handoffPath) : null;
  const tailStatus = files.hasStatus ? readTailUtf8(files.statusPath) : null;

  const ctxFm = rawContext ? parseFrontmatter(rawContext) : { data: {}, body: "", hasFrontmatter: false };
  const planFm = rawPlan ? parseFrontmatter(rawPlan) : { data: {}, body: "", hasFrontmatter: false };
  const handoffFm = rawHandoff ? parseFrontmatter(rawHandoff) : { data: {}, body: "", hasFrontmatter: false };

  const schemaVersion: SchemaVersion =
    asString(planFm.data.schema) === "workstream/v1" ||
    asString(ctxFm.data.schema) === "workstream/v1"
      ? "workstream/v1"
      : "legacy";

  const title =
    asString(ctxFm.data.name) ??
    asString(ctxFm.data.title) ??
    asString(planFm.data.name) ??
    asString(planFm.data.title) ??
    (rawPlan ? extractH1Title(planFm.body, slug) : undefined) ??
    (rawContext ? extractH1Title(ctxFm.body, slug) : undefined) ??
    titleFromSlug(slug);

  const contextStatusText =
    asString(ctxFm.data.status) ?? extractInlineField(ctxFm.body, ["Status", "Lifecycle"]);
  const planStatusText =
    asString(planFm.data.status) ?? extractInlineField(planFm.body, ["Status", "Lifecycle"]);
  const handoffStatusText =
    asString(handoffFm.data.status) ?? extractInlineField(handoffFm.body, ["Status", "Lifecycle"]);

  const contextUpdated =
    extractIsoDate(asString(ctxFm.data.updated)) ??
    extractIsoDate(extractInlineField(ctxFm.body, ["Last Updated", "Updated"]));
  const planUpdated =
    extractIsoDate(asString(planFm.data.updated)) ??
    extractIsoDate(extractInlineField(planFm.body, ["Last Updated", "Updated"]));
  const handoffUpdated =
    extractIsoDate(asString(handoffFm.data.updated)) ??
    extractIsoDate(extractInlineField(handoffFm.body, ["Last Updated", "Updated"]));
  const created =
    extractIsoDate(asString(ctxFm.data.created)) ??
    extractIsoDate(extractInlineField(ctxFm.body, ["Created"]));

  const parsedPlan = rawPlan
    ? parsePlanMarkdown(planFm.body)
    : { phases: [], inlineIssueKeys: [], hasManagedOverview: false };
  const progress = computeProgress(parsedPlan.phases);
  const recentStatusEntries = tailStatus ? parseStatusTail(tailStatus) : [];
  const latestStatus = recentStatusEntries[recentStatusEntries.length - 1];

  const dates = [contextUpdated, planUpdated, handoffUpdated, latestStatus?.date].filter(
    (d): d is string => Boolean(d),
  );
  dates.sort((a, b) => a.localeCompare(b));
  const updated = dates[dates.length - 1];

  const lifecycle = parseLifecycle(
    asString(planFm.data.lifecycle) ?? asString(ctxFm.data.lifecycle),
    dirState,
    [planStatusText, handoffStatusText, contextStatusText],
  );

  const currentPhaseLabel =
    asString(planFm.data.current_phase) ??
    (progress.currentPhase
      ? `Phase ${progress.currentPhase.numberLabel}: ${progress.currentPhase.title}`
      : undefined);

  const goalSummary = rawContext
    ? extractSectionFirstParagraph(stripComments(ctxFm.body), /^##\s+(?:Goal(?:\s*&\s*Scope)?|Scope|Overview)\b/i)
    : undefined;

  const handoffNextAction = rawHandoff
    ? extractSectionFirstParagraph(stripComments(handoffFm.body), /^##\s+(?:Exact Next Action|Next Action|Next Steps?)\b/i)
    : undefined;
  const nextAction = handoffNextAction ?? latestStatus?.nextStep;

  const tracker = parseTrackerConfig(ctxFm.data) ?? parseTrackerConfig(planFm.data) ?? config.tracker;
  const links = parseIssueLinks(ctxFm.data);
  const repos = asStringArray(ctxFm.data.repos);

  const indexedSlugs = activeReadmeSlugs ?? parseActiveReadmeSlugs(config.indexFile);
  const indexedInActiveReadme = dirState === "completed" || indexedSlugs.has(slug);

  const ws: Workstream = {
    slug,
    title,
    dirState,
    lifecycle,
    schemaVersion,
    created,
    updated,
    contextUpdated,
    planUpdated,
    handoffUpdated,
    contextStatusText,
    planStatusText,
    handoffStatusText,
    currentPhaseLabel,
    goalSummary,
    nextAction,
    repos,
    tracker,
    links,
    inlineIssueKeys: parsedPlan.inlineIssueKeys,
    phases: parsedPlan.phases,
    progress,
    recentStatusEntries,
    latestStatus,
    indexedInActiveReadme,
    drift: [],
    files,
    root: config.root,
  };

  ws.drift = validateWorkstream(ws, {
    rawContext,
    rawPlan,
    rawHandoff,
    hasManagedOverview: parsedPlan.hasManagedOverview,
  });

  return ws;
}

export function listWorkstreams(
  config: WorkstreamsProjectConfig,
  options: { includeCompleted?: boolean } = {},
): Workstream[] {
  const includeCompleted = options.includeCompleted ?? true;
  const activeReadmeSlugs = parseActiveReadmeSlugs(config.indexFile);
  const results: Workstream[] = [];
  const resolvedCompletedDir = resolve(config.completedDir);

  const scanDir = (dir: string, state: WorkstreamDirectoryState) => {
    if (!existsSync(dir)) return;
    let entries: string[];
    try {
      entries = readdirSync(dir);
    } catch {
      return;
    }
    for (const name of entries) {
      if (name.startsWith(".")) continue;
      const full = join(dir, name);
      if (state === "active" && resolve(full) === resolvedCompletedDir) continue;
      try {
        if (!statSync(full).isDirectory()) continue;
      } catch {
        continue;
      }
      results.push(parseWorkstreamDirectory(config, full, state, activeReadmeSlugs));
    }
  };

  scanDir(config.activeDir, "active");
  if (includeCompleted) {
    scanDir(config.completedDir, "completed");
  }

  // Sort: active before completed, then newest `updated` first, then alphabetical slug
  results.sort((a, b) => {
    if (a.dirState !== b.dirState) return a.dirState === "active" ? -1 : 1;
    const da = a.updated ?? "";
    const db = b.updated ?? "";
    if (da !== db) return db.localeCompare(da);
    return a.slug.localeCompare(b.slug);
  });

  return results;
}

export function findWorkstreamBySlug(
  config: WorkstreamsProjectConfig,
  slug: string,
): Workstream | null {
  const activePath = join(config.activeDir, slug);
  if (existsSync(activePath)) {
    try {
      if (statSync(activePath).isDirectory()) {
        return parseWorkstreamDirectory(config, activePath, "active");
      }
    } catch {
      // fall through
    }
  }
  const completedPath = join(config.completedDir, slug);
  if (existsSync(completedPath)) {
    try {
      if (statSync(completedPath).isDirectory()) {
        return parseWorkstreamDirectory(config, completedPath, "completed");
      }
    } catch {
      // fall through
    }
  }
  return null;
}
