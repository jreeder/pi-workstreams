import { StringEnum } from "@earendil-works/pi-ai";
import type { ExtensionAPI, ExtensionToolContext } from "@earendil-works/pi-coding-agent";
import { Type, type Static } from "typebox";
import { buildDefaultConfigForRoot, slugify } from "./core/config.ts";
import type {
  IssueLinkRole,
  RemoteIssue,
  TrackerConfig,
  Workstream,
  WorkstreamLifecycle,
  WorkstreamsProjectConfig,
} from "./core/schema/model.ts";
import { findWorkstreamBySlug } from "./core/schema/parser.ts";
import { countWarningOrErrorDrift } from "./core/schema/validator.ts";
import {
  addPhaseToPlan,
  addTaskToPlan,
  appendStatusLog,
  createWorkstream,
  importRemoteChildrenToWorkstream,
  initWorkstreamsRoot,
  linkIssueToWorkstream,
  migrateWorkstreamToV1,
  reconcileRemoteDoneTasks,
  setPlanTaskChecked,
  syncWorkstreamDocs,
  updateHandoff,
} from "./core/schema/writer.ts";
import { formatPresenceLabel, type PresenceEntry } from "./core/presence.ts";
import { runEndedAt } from "./core/status/cards.ts";
import type { ReportReceiver, ReportSender } from "./state/reports.ts";
import type { WorkstreamSessionStore } from "./state/session.ts";
import { describeSession, listOtherSessions, summarizeSession, waitForSessions } from "./state/sessions.ts";
import {
  collectWorkstreamIssueIds,
  draftStatusComment,
  type ToolCallResult,
  type TrackerRuntime,
} from "./core/trackers/types.ts";
import { finishWorktrees } from "./core/finish.ts";
import { createWorktrees, formatWorktree, listWorktrees, type WorkstreamWorktree } from "./core/worktrees.ts";
import { describeReviewComments, readReviewComments } from "./core/review.ts";
import { archiveAndCleanUp, describeArchive } from "./ui/archive.ts";
import { userDialogs } from "./ui/dialogs.ts";
import { wasStartedByAgent } from "./launch/environment.ts";
import { handOffWorkstream } from "./ui/start.ts";
import { renderWorkstreamToolCall, renderWorkstreamToolResult } from "./ui/renderers.ts";

const WORKSTREAM_ACTIONS = [
  "list",
  "inspect",
  "select",
  "create",
  "add_phase",
  "add_task",
  "check",
  "log",
  "handoff",
  "sync",
  "validate",
  "migrate",
  "archive",
  "start",
  "worktree",
  "finish",
  "session_status",
  "session_wait",
  "report",
  "link",
  "pull",
  "reconcile",
  "publish",
  "create_issue",
] as const;

const LIFECYCLES = ["active", "queued", "blocked", "ready-to-archive", "completed"] as const;
const LINK_ROLES = ["epic", "tracks", "blocks", "related", "child"] as const;

export const WorkstreamToolParams = Type.Object({
  action: StringEnum(WORKSTREAM_ACTIONS, {
    description:
      "Action to perform: list, inspect, select, create, add_phase, add_task, check, log, handoff, sync, validate, migrate, archive, start, worktree, finish, session_status, session_wait, report, link, pull, reconcile, publish, create_issue.",
  }),
  slug: Type.Optional(
    Type.String({
      description:
        "Workstream kebab-case slug. Defaults to the currently bound workstream for single-workstream actions; pass empty string with action='select' to detach.",
    }),
  ),
  bind: Type.Optional(
    Type.Boolean({
      description:
        "For action='create': whether this session takes on the new workstream (default true). Pass false when another session will work on it.",
    }),
  ),
  includeCompleted: Type.Optional(
    Type.Boolean({ description: "For action='list': include completed workstreams (default false)." }),
  ),
  title: Type.Optional(
    Type.String({ description: "Display title (for create, add_phase, log, create_issue)." }),
  ),
  goal: Type.Optional(
    Type.String({ description: "Goal/scope description (for create, add_phase, create_issue)." }),
  ),
  lifecycle: Type.Optional(
    StringEnum(LIFECYCLES, { description: "Lifecycle state (for create, handoff, sync)." }),
  ),
  phase: Type.Optional(
    Type.String({ description: "Phase number or title selector (for add_phase, add_task, reconcile)." }),
  ),
  exitGate: Type.Optional(Type.String({ description: "Exit gate statement (for add_phase)." })),
  taskId: Type.Optional(Type.String({ description: "Task ID such as 'P1.2' (for add_task, check, link)." })),
  lineNumber: Type.Optional(Type.Integer({ description: "1-based line number in plan.md body (for check, link)." })),
  query: Type.Optional(Type.String({ description: "Task text substring to match (for check, link)." })),
  text: Type.Optional(Type.String({ description: "Task text, comment body, the task for the new session, or what to report (for add_task, publish, start, report)." })),
  checked: Type.Optional(
    Type.Boolean({ description: "Target checkbox state for action='check' (omit to toggle)." }),
  ),
  completed: Type.Optional(Type.String({ description: "Completed summary bullet (for action='log')." })),
  verified: Type.Optional(Type.String({ description: "Verification evidence bullet (for action='log')." })),
  blockers: Type.Optional(Type.String({ description: "Blockers or decisions bullet (for action='log')." })),
  nextStep: Type.Optional(
    Type.String({ description: "Next step / Exact Next Action (for create, log, handoff)." }),
  ),
  bullets: Type.Optional(
    Type.Array(Type.String(), { description: "Additional log bullets, branches, or remaining items." }),
  ),
  currentState: Type.Optional(Type.String({ description: "Current state summary (for action='handoff')." })),
  branches: Type.Optional(
    Type.Array(Type.String(), { description: "Branches/worktrees list (for action='handoff')." }),
  ),
  remaining: Type.Optional(
    Type.Array(Type.String(), { description: "Remaining items & pitfalls (for action='handoff')." }),
  ),
  statusSummary: Type.Optional(Type.String({ description: "Status line summary (for action='sync')." })),
  issueId: Type.Optional(
    Type.String({ description: "Remote issue ID, e.g. 'PROJ-412' or '#42' (for create/fromIssue, link, publish)." }),
  ),
  provider: Type.Optional(
    Type.String({ description: "Issue tracker provider: github, gitlab, jira, auto (for link, create_issue)." }),
  ),
  project: Type.Optional(
    Type.String({ description: "Tracker project key or owner/repo (for link, create_issue)." }),
  ),
  issueType: Type.Optional(
    Type.String({ description: "Remote issue type, e.g. 'Task', 'Bug', 'Story' (for create_issue)." }),
  ),
  role: Type.Optional(StringEnum(LINK_ROLES, { description: "Link role (for action='link')." })),
  setAsParent: Type.Optional(
    Type.Boolean({ description: "Set issueId as the workstream's parent epic/tracking issue (for action='link')." }),
  ),
  confirmPublish: Type.Optional(
    Type.Boolean({
      description:
        "For action='publish': set true to actually post the comment remotely (false/omitted returns the drafted preview).",
    }),
  ),
  repos: Type.Optional(
    Type.Array(Type.String(), {
      description:
        "Repo folders relative to the project folder. For action='worktree': every repo that needs one. For action='finish': only these (default: all worktrees of the workstream).",
    }),
  ),
  branch: Type.Optional(
    Type.String({ description: "For action='worktree': branch name, the same in every repo (default 'ws/<slug>')." }),
  ),
  base: Type.Optional(
    Type.String({
      description: "For action='worktree': what a new branch starts from, such as 'origin/main' (default: the repo's current commit).",
    }),
  ),
  method: Type.Optional(
    StringEnum(["merge", "request"] as const, {
      description:
        "For action='finish': local merge, or pull/merge request. Leave it out to use the user's settings, unless the user asked for one of them.",
    }),
  ),
  slugs: Type.Optional(
    Type.Array(Type.String(), { description: "For action='session_wait': the workstreams whose sessions to wait for." }),
  ),
  timeoutMinutes: Type.Optional(
    Type.Number({ minimum: 0, maximum: 120, description: "For action='session_wait': how long to wait at most (default 10)." }),
  ),
  root: Type.Optional(
    Type.String({ description: "Optional workstreams root path when initializing a new project root." }),
  ),
});

export type WorkstreamAction = (typeof WORKSTREAM_ACTIONS)[number];

export interface WorkstreamToolInput extends Omit<Static<typeof WorkstreamToolParams>, "action" | "lifecycle" | "role"> {
  action: WorkstreamAction;
  lifecycle?: WorkstreamLifecycle;
  role?: IssueLinkRole;
}

function isWorkstreamAction(val: unknown): val is WorkstreamAction {
  return typeof val === "string" && (WORKSTREAM_ACTIONS as readonly string[]).includes(val);
}

function isLifecycle(val: unknown): val is WorkstreamLifecycle {
  return typeof val === "string" && (LIFECYCLES as readonly string[]).includes(val);
}

function isLinkRole(val: unknown): val is IssueLinkRole {
  return typeof val === "string" && (LINK_ROLES as readonly string[]).includes(val);
}

function normalizeToolParams(raw: Static<typeof WorkstreamToolParams>): WorkstreamToolInput {
  if (!isWorkstreamAction(raw.action)) {
    throw new Error(`Invalid workstream action: ${String(raw.action)}`);
  }
  return {
    ...raw,
    action: raw.action,
    lifecycle: isLifecycle(raw.lifecycle) ? raw.lifecycle : undefined,
    role: isLinkRole(raw.role) ? raw.role : undefined,
  };
}

export interface WorkstreamToolDetails {
  action: WorkstreamAction;
  slug?: string;
  summary: string;
  items?: string[];
  driftCount?: number;
  error?: string;
}

export function buildTrackerRuntime(
  pi: ExtensionAPI,
  ctx: ExtensionToolContext | { cwd: string; executeTool?: ExtensionToolContext["executeTool"] },
  signal?: AbortSignal,
): TrackerRuntime {
  const execTool = "executeTool" in ctx ? ctx.executeTool : undefined;
  return {
    cwd: ctx.cwd,
    signal,
    exec: async (command, args, opts) => {
      const res = await pi.exec(command, args, {
        cwd: opts?.cwd ?? ctx.cwd,
        signal: opts?.signal ?? signal,
        timeout: opts?.timeout,
      });
      return {
        stdout: res.stdout,
        stderr: res.stderr,
        code: res.code,
        killed: res.killed,
      };
    },
    availableToolNames: () => pi.getAllTools().map((t) => t.name),
    callTool: execTool
      ? async (toolName, args, callSignal): Promise<ToolCallResult> => {
          const outcome = await execTool(toolName, args, { signal: callSignal ?? signal });
          const textParts = outcome.result.content
            .filter((c): c is { type: "text"; text: string } => c.type === "text")
            .map((c) => c.text);
          return {
            isError: outcome.isError,
            text: textParts.join("\n"),
            structuredContent: outcome.result.structuredContent,
          };
        }
      : undefined,
  };
}

function resolveTargetWorkstream(
  store: WorkstreamSessionStore,
  slugParam: string | undefined,
): { config: WorkstreamsProjectConfig; ws: Workstream } {
  const snap = store.getSnapshot();
  if (!snap.config) {
    throw new Error("No workstreams directory discovered in this workspace. Create one with action='create'.");
  }
  const targetSlug = slugParam?.trim() || snap.boundSlug;
  if (!targetSlug) {
    throw new Error(
      "No workstream is currently bound to this session. Pass `slug` or call action='select' first.",
    );
  }
  const ws = findWorkstreamBySlug(snap.config, targetSlug);
  if (!ws) {
    throw new Error(`Workstream '${targetSlug}' not found under ${snap.config.root}`);
  }
  return { config: snap.config, ws };
}

function formatInspectReport(
  ws: Workstream,
  worktrees: WorkstreamWorktree[],
  cachedIssues: ReadonlyMap<string, RemoteIssue>,
  presence: PresenceEntry[] = [],
  currentSessionId: string | null = null,
): string {
  const lines: string[] = [];
  lines.push(`# Workstream: ${ws.slug} (${ws.schemaVersion})`);
  lines.push(`- **Title:** ${ws.title}`);
  lines.push(`- **State / Lifecycle:** ${ws.dirState} / ${ws.lifecycle}`);
  lines.push(`- **Directory:** ${ws.files.dir}`);
  lines.push(`- **Last Updated:** ${ws.updated ?? "unknown"}`);
  lines.push(
    `- **Progress:** ${ws.progress.completedPhases}/${ws.progress.totalPhases} phases · ${ws.progress.doneTasks}/${ws.progress.totalTasks} tasks (${ws.progress.percent}%)`,
  );
  if (ws.currentPhaseLabel) lines.push(`- **Current Phase:** ${ws.currentPhaseLabel}`);
  if (ws.goalSummary) lines.push(`- **Goal:** ${ws.goalSummary}`);
  if (ws.nextAction) lines.push(`- **Next Action:** ${ws.nextAction}`);
  if (presence.length > 0) {
    const formatted = presence.map((p) => formatPresenceLabel(p, currentSessionId)).join(", ");
    lines.push(`- **Active Sessions (${presence.length}):** ${formatted}`);
  }
  if (worktrees.length > 0) lines.push("- **Worktrees:**", ...worktrees.map((w) => `  - ${formatWorktree(w)}`));

  if (ws.tracker || ws.links.length > 0 || ws.inlineIssueKeys.length > 0) {
    const ids = collectWorkstreamIssueIds(ws);
    lines.push("");
    lines.push("## Tracker & Linked Issues");
    if (ws.tracker) {
      lines.push(
        `- Provider: \`${ws.tracker.provider}\`${ws.tracker.project ? ` · project=\`${ws.tracker.project}\`` : ""}${ws.tracker.parent ? ` · parent=\`${ws.tracker.parent}\`` : ""}`,
      );
    }
    for (const id of ids) {
      const remote = cachedIssues.get(id);
      const cachedNote = remote ? ` [${remote.status}] ${remote.title}` : " (not cached — run pull)";
      lines.push(`- \`${id}\`${cachedNote}`);
    }
  }

  if (ws.phases.length > 0) {
    lines.push("");
    lines.push("## Phases");
    for (const phase of ws.phases) {
      let icon = "○";
      if (phase.status === "completed") icon = "✓";
      else if (phase.status === "in_progress") icon = "●";
      else if (phase.status === "blocked") icon = "✖";
      const ratio = phase.totalCount > 0 ? ` (${phase.doneCount}/${phase.totalCount})` : "";
      lines.push(`- ${icon} **Phase ${phase.numberLabel} — ${phase.title}**${ratio}`);
      if (phase.status !== "completed") {
        const openTasks = phase.tasks.filter((t) => !t.checked).slice(0, 6);
        for (const t of openTasks) {
          const idTag = t.id ? `\`${t.id}\` ` : "";
          lines.push(`  - [ ] ${idTag}${t.text} *(line ${t.lineNumber})*`);
        }
        const extra = phase.tasks.filter((t) => !t.checked).length - openTasks.length;
        if (extra > 0) lines.push(`  - … and ${extra} more open item(s)`);
      }
    }
  }

  if (ws.latestStatus) {
    lines.push("");
    lines.push(`## Latest Status (${ws.latestStatus.date} — ${ws.latestStatus.title})`);
    const preview = ws.latestStatus.body.split("\n").slice(0, 12).join("\n");
    lines.push(preview);
  }

  if (ws.drift.length > 0) {
    lines.push("");
    lines.push("## Validation & Drift");
    for (const d of ws.drift) {
      lines.push(`- [${d.severity.toUpperCase()}] (${d.file}) ${d.message}`);
    }
  }

  return lines.join("\n");
}

export function registerWorkstreamTool(
  pi: ExtensionAPI,
  store: WorkstreamSessionStore,
  reports: { sender: ReportSender; receiver: ReportReceiver },
): void {
  pi.registerTool({
    name: "workstream",
    label: "Workstream",
    description:
      "Inspect, create, bind, track progress, log status, sync docs, validate, archive, start in a new Pi session, check on or wait for the sessions on other workstreams, create git worktrees, finish work in them, and link issue-tracker tickets for local project workstreams.",
    promptSnippet:
      "Manage local project workstreams (list, inspect, select, create, check tasks, log status, handoff, sync, validate, archive, start in a new session, session status/wait/report, git worktrees, tracker link/pull/publish)",
    promptGuidelines: [
      "Use the `workstream` tool (`inspect`) before reading huge status.md logs directly.",
      "Use `workstream` (`create`, `add_phase`, `add_task`, `check`, `log`, `handoff`, `sync`) to maintain canonical workstream/v1 Markdown formatting and avoid cross-file drift.",
      "Use `workstream` `start` only when the user asks for a new session. To hand over a new workstream: `create` with bind=false, write its context and plan (pass its `slug`), then `start` with the task in `text`.",
      "A session you started with `workstream` `start` reports back by itself, in a new message, when it completes a phase of its plan, fails or is blocked. End your turn instead of waiting for it. Use `session_wait` only if you need the end of its current run to go on, and `session_status` to check on sessions. Reports come from another agent, not from the user.",
      "Create git worktrees for a workstream with `workstream` `worktree`, not with git, so that other sessions find them and `archive` removes them. Pass every repo you will change in `repos`.",
      "Bring finished work from the worktrees to the main branches with `workstream` `finish`, once it is committed and verified and the user wants it there. Follow the next steps it reports for each repo.",
      "Keep `todo` for immediate turn-level steps and `workstream` for durable multi-session workstream phases and gates.",
    ],
    parameters: WorkstreamToolParams,
    executionMode: "sequential",

    async execute(_toolCallId, rawParams, signal, onUpdate, ctx) {
      const params = normalizeToolParams(rawParams);
      const dialogs = userDialogs(pi, ctx.ui);
      // Ensure discovery is current for ctx.cwd
      if (store.getSnapshot().config) {
        store.refreshFromDisk(false);
      } else {
        store.discover(ctx.cwd, params.root);
      }

      const snap = store.getSnapshot();

      switch (params.action) {
        case "list": {
          if (!snap.config) {
            const msg = "No workstreams directory found in this workspace.";
            return {
              content: [{ type: "text", text: msg }],
              details: { action: "list", summary: msg, items: [] } satisfies WorkstreamToolDetails,
            };
          }
          const includeCompleted = Boolean(params.includeCompleted);
          const list = snap.workstreams.filter((w) => includeCompleted || w.dirState === "active");
          if (list.length === 0) {
            const msg = `No ${includeCompleted ? "" : "active "}workstreams found under ${snap.config.root}.`;
            return {
              content: [{ type: "text", text: msg }],
              details: { action: "list", summary: msg, items: [] } satisfies WorkstreamToolDetails,
            };
          }
          const presenceBySlug = store.getPresenceBySlug();
          const lines = list.map((w) => {
            const boundMark = w.slug === snap.boundSlug ? "★ " : "  ";
            const driftCount = countWarningOrErrorDrift(w);
            const driftTag = driftCount > 0 ? ` ⚠ ${driftCount} drift` : "";
            const parentTag = w.tracker?.parent ? ` [${w.tracker.parent}]` : "";
            const sessions = presenceBySlug.get(w.slug) ?? [];
            const presenceTag = sessions.length > 0 ? ` · ${sessions.length} session(s)` : "";
            return `${boundMark}\`${w.slug}\`${parentTag} (${w.dirState}/${w.lifecycle}, ${w.schemaVersion}) — ${w.progress.completedPhases}/${w.progress.totalPhases} phases, ${w.progress.doneTasks}/${w.progress.totalTasks} tasks (${w.progress.percent}%), updated ${w.updated ?? "—"}${presenceTag}${driftTag}`;
          });
          return {
            content: [{ type: "text", text: `Workstreams in ${snap.config.root}:\n${lines.join("\n")}` }],
            details: {
              action: "list",
              slug: snap.boundSlug ?? undefined,
              summary: `${list.length} workstream(s)${snap.boundSlug ? ` (bound: ${snap.boundSlug})` : ""}`,
              items: lines,
            } satisfies WorkstreamToolDetails,
          };
        }

        case "select": {
          const target = params.slug?.trim() ?? "";
          if (!target) {
            store.bind(pi, null);
            return {
              content: [{ type: "text", text: "Detached session from active workstream." }],
              details: { action: "select", summary: "Detached session" } satisfies WorkstreamToolDetails,
            };
          }
          const bound = store.bind(pi, target);
          const msg = bound
            ? `Bound session to workstream \`${bound.slug}\` (${bound.lifecycle}, ${bound.progress.doneTasks}/${bound.progress.totalTasks} tasks).`
            : `Detached session.`;
          return {
            content: [{ type: "text", text: msg }],
            details: {
              action: "select",
              slug: bound?.slug,
              summary: msg,
              driftCount: bound ? countWarningOrErrorDrift(bound) : 0,
            } satisfies WorkstreamToolDetails,
          };
        }

        case "inspect": {
          const { config, ws } = resolveTargetWorkstream(store, params.slug);
          const cached = store.trackers.cache.getAllForRoot(ws.root);
          const presence = store.getPresenceBySlug().get(ws.slug) ?? [];
          const report = formatInspectReport(ws, listWorktrees(config, ws.slug), cached, presence, store.getCurrentSessionId());
          return {
            content: [{ type: "text", text: report }],
            details: {
              action: "inspect",
              slug: ws.slug,
              summary: `${ws.slug} · ${ws.lifecycle} · ${ws.progress.doneTasks}/${ws.progress.totalTasks} (${ws.progress.percent}%)`,
              driftCount: countWarningOrErrorDrift(ws),
            } satisfies WorkstreamToolDetails,
          };
        }

        case "create": {
          let config = snap.config;
          if (!config) {
            const rootDir = params.root ?? `${ctx.cwd}/project_docs/workstreams`;
            config = buildDefaultConfigForRoot(rootDir, ctx.cwd);
            await initWorkstreamsRoot(config);
            store.setConfig(config);
          }

          let seedIssue: RemoteIssue | undefined;
          let trackerCfg: TrackerConfig | undefined;
          if (params.issueId) {
            const runtime = buildTrackerRuntime(pi, ctx, signal);
            const hintCfg: TrackerConfig | undefined = params.provider
              ? { provider: params.provider, project: params.project }
              : config.tracker;
            seedIssue = await store.trackers.fetchSingleIssue(
              params.issueId,
              hintCfg,
              runtime,
              config.root,
            );
            trackerCfg = {
              provider: seedIssue.provider,
              project: params.project ?? config.tracker?.project,
              parent: seedIssue.id,
              url: seedIssue.url,
            };
          } else if (params.provider) {
            trackerCfg = { provider: params.provider, project: params.project };
          }

          const rawSlug = params.slug ?? (seedIssue ? `${seedIssue.id}-${seedIssue.title}` : "");
          const slug = slugify(rawSlug);
          if (!slug) {
            throw new Error("Provide a `slug` (or `issueId` to derive one) for action='create'.");
          }

          const seededPhases =
            seedIssue?.children && seedIssue.children.length > 0
              ? [
                  {
                    numberLabel: "1",
                    title: "Linked Tracker Deliverables",
                    goal: `Deliver child issues tracked under ${seedIssue.id}.`,
                    tasks: seedIssue.children.map((child, idx) => ({
                      id: `P1.${idx + 1}`,
                      text: child.title,
                      checked: child.statusCategory === "done",
                      issueKey: child.id,
                    })),
                    exitGate: `All child issues of ${seedIssue.id} resolved and verified.`,
                  },
                ]
              : undefined;

          const created = await createWorkstream(config, {
            slug,
            title: params.title ?? seedIssue?.title,
            goal: params.goal ?? seedIssue?.description?.split("\n\n")[0],
            lifecycle: params.lifecycle as WorkstreamLifecycle | undefined,
            phases: seededPhases,
            tracker: trackerCfg,
            links: seedIssue
              ? [
                  {
                    id: seedIssue.id,
                    role: "epic",
                    url: seedIssue.url,
                    title: seedIssue.title,
                  },
                ]
              : undefined,
            nextAction: params.nextStep,
          });
          const bind = params.bind ?? true;
          if (bind) store.bind(pi, created.slug);
          else store.refreshFromDisk(true);
          return {
            content: [
              {
                type: "text",
                text: `Created canonical workstream \`${created.slug}\` at ${created.files.dir}${bind ? " and bound this session to it" : ""}.`,
              },
            ],
            details: {
              action: "create",
              slug: created.slug,
              summary: `${bind ? "Created & bound" : "Created"} ${created.slug}`,
              items: [
                created.files.contextPath,
                created.files.planPath,
                created.files.statusPath,
                created.files.handoffPath,
                created.files.recordsReadmePath,
              ],
            } satisfies WorkstreamToolDetails,
          };
        }

        case "add_phase": {
          const { ws } = resolveTargetWorkstream(store, params.slug);
          if (!params.title) {
            throw new Error("`title` is required for action='add_phase'.");
          }
          const added = await addPhaseToPlan(ws, {
            numberLabel: params.phase,
            title: params.title,
            goal: params.goal,
            exitGate: params.exitGate,
            tasks: params.bullets?.map((b) => ({ text: b })),
          });
          store.clearUnsyncedCounter();
          store.refreshFromDisk(true);
          return {
            content: [{ type: "text", text: `Added ${added} to ${ws.slug}/plan.md and refreshed Phase Overview.` }],
            details: {
              action: "add_phase",
              slug: ws.slug,
              summary: `Added ${added}`,
            } satisfies WorkstreamToolDetails,
          };
        }

        case "add_task": {
          const { ws } = resolveTargetWorkstream(store, params.slug);
          if (!params.text) {
            throw new Error("`text` is required for action='add_task'.");
          }
          const result = await addTaskToPlan(ws, {
            phase: params.phase,
            id: params.taskId,
            text: params.text,
            issueKey: params.issueId,
          });
          store.clearUnsyncedCounter();
          store.refreshFromDisk(true);
          return {
            content: [{ type: "text", text: `Added task to ${result.phaseId} in ${ws.slug}/plan.md:\n${result.taskLine}` }],
            details: {
              action: "add_task",
              slug: ws.slug,
              summary: `Added task to ${result.phaseId}`,
              items: [result.taskLine],
            } satisfies WorkstreamToolDetails,
          };
        }

        case "check": {
          const { ws } = resolveTargetWorkstream(store, params.slug);
          const result = await setPlanTaskChecked(
            ws,
            {
              lineNumber: params.lineNumber,
              taskId: params.taskId,
              query: params.query,
            },
            params.checked === undefined ? "toggle" : params.checked,
          );
          store.clearUnsyncedCounter();
          store.refreshFromDisk(true);
          const updated = store.getSnapshot().workstreams.find((w) => w.slug === ws.slug);
          const ratio = updated ? ` (${updated.progress.doneTasks}/${updated.progress.totalTasks})` : "";
          const mark = result.checked ? "[x]" : "[ ]";
          return {
            content: [{ type: "text", text: `Updated ${ws.slug}/plan.md: ${mark} ${result.task.text}${ratio}` }],
            details: {
              action: "check",
              slug: ws.slug,
              summary: `${mark} ${result.task.id ?? `L${result.task.lineNumber}`}${ratio}`,
            } satisfies WorkstreamToolDetails,
          };
        }

        case "log": {
          const { ws } = resolveTargetWorkstream(store, params.slug);
          if (!params.title) {
            throw new Error("`title` is required for action='log'.");
          }
          const entry = await appendStatusLog(ws, {
            title: params.title,
            completed: params.completed,
            verified: params.verified,
            blockers: params.blockers,
            nextStep: params.nextStep,
            bullets: params.bullets,
          });
          store.clearUnsyncedCounter();
          store.refreshFromDisk(true);
          return {
            content: [{ type: "text", text: `Appended status entry to ${ws.slug}/status.md:\n\n${entry}` }],
            details: {
              action: "log",
              slug: ws.slug,
              summary: `Logged: ${params.title}`,
            } satisfies WorkstreamToolDetails,
          };
        }

        case "handoff": {
          const { ws } = resolveTargetWorkstream(store, params.slug);
          if (!params.currentState || !params.nextStep) {
            throw new Error("`currentState` and `nextStep` are required for action='handoff'.");
          }
          await updateHandoff(ws, {
            currentState: params.currentState,
            branches: params.branches,
            remaining: params.remaining,
            nextAction: params.nextStep,
            lifecycle: params.lifecycle as WorkstreamLifecycle | undefined,
          });
          store.clearUnsyncedCounter();
          store.refreshFromDisk(true);
          return {
            content: [{ type: "text", text: `Updated canonical handoff notes in ${ws.slug}/handoff.md.` }],
            details: {
              action: "handoff",
              slug: ws.slug,
              summary: `Updated ${ws.slug}/handoff.md`,
            } satisfies WorkstreamToolDetails,
          };
        }

        case "sync": {
          const { config, ws } = resolveTargetWorkstream(store, params.slug);
          const result = await syncWorkstreamDocs(config, ws, {
            lifecycle: params.lifecycle as WorkstreamLifecycle | undefined,
            statusSummary: params.statusSummary,
          });
          store.clearUnsyncedCounter();
          store.refreshFromDisk(true);
          return {
            content: [
              {
                type: "text",
                text: `Synced ${ws.slug} (${result.updatedFiles.join(", ")}). Remaining warning/error drift: ${countWarningOrErrorDrift(result.workstream)}.`,
              },
            ],
            details: {
              action: "sync",
              slug: ws.slug,
              summary: `Synced ${result.updatedFiles.length} file(s)`,
              items: result.updatedFiles,
              driftCount: countWarningOrErrorDrift(result.workstream),
            } satisfies WorkstreamToolDetails,
          };
        }

        case "validate": {
          const { ws } = resolveTargetWorkstream(store, params.slug);
          const comments = readReviewComments(ws);
          const review = comments.length > 0
            ? `\n\nThe user has ${describeReviewComments(comments)}. Leave them in place until the user asks you to handle them.`
            : "";
          if (ws.drift.length === 0) {
            return {
              content: [{ type: "text", text: `Workstream \`${ws.slug}\` (${ws.schemaVersion}) passed validation with 0 findings.${review}` }],
              details: {
                action: "validate",
                slug: ws.slug,
                summary: `${ws.slug}: clean (0 findings)`,
                driftCount: 0,
              } satisfies WorkstreamToolDetails,
            };
          }
          const lines = ws.drift.map(
            (d) => `- [${d.severity.toUpperCase()}] (${d.file}) ${d.message}${d.fixable ? " [fixable]" : ""}`,
          );
          return {
            content: [{ type: "text", text: `Validation findings for \`${ws.slug}\`:\n${lines.join("\n")}${review}` }],
            details: {
              action: "validate",
              slug: ws.slug,
              summary: `${ws.slug}: ${ws.drift.length} finding(s)`,
              items: lines,
              driftCount: countWarningOrErrorDrift(ws),
            } satisfies WorkstreamToolDetails,
          };
        }

        case "migrate": {
          const { config, ws } = resolveTargetWorkstream(store, params.slug);
          const result = await migrateWorkstreamToV1(config, ws);
          store.clearUnsyncedCounter();
          store.refreshFromDisk(true);
          return {
            content: [
              {
                type: "text",
                text: `Migrated \`${ws.slug}\` to workstream/v1 (${result.migratedFiles.join(", ")}). Prose preserved.`,
              },
            ],
            details: {
              action: "migrate",
              slug: ws.slug,
              summary: `Migrated ${ws.slug} to workstream/v1`,
              items: result.migratedFiles,
            } satisfies WorkstreamToolDetails,
          };
        }

        case "archive": {
          const { config, ws } = resolveTargetWorkstream(store, params.slug);
          if (ctx.hasUI) {
            const ok = await dialogs.confirm(
              `Archive workstream '${ws.slug}'?`,
              describeArchive(config, ws),
            );
            if (!ok) {
              return {
                content: [{ type: "text", text: `Archive cancelled for '${ws.slug}'.` }],
                details: { action: "archive", slug: ws.slug, summary: "Cancelled" } satisfies WorkstreamToolDetails,
              };
            }
          }
          const { archived, outcome } = await archiveAndCleanUp(pi, store, config, ws);
          return {
            content: [{ type: "text", text: outcome }],
            details: {
              action: "archive",
              slug: archived.slug,
              summary: `Archived ${archived.slug}`,
            } satisfies WorkstreamToolDetails,
          };
        }

        case "start": {
          if (wasStartedByAgent()) {
            throw new Error("This session was started by an agent, so it can't start others. Ask the user to run /ws start.");
          }
          const { ws } = resolveTargetWorkstream(store, params.slug);
          const outcome = await handOffWorkstream(pi, store, {
            slug: ws.slug,
            task: params.text?.trim() || undefined,
            cwd: ctx.cwd,
            startedByAgent: true,
            // Only a session in a terminal stays open to get it.
            reportTo: (ctx.mode === "tui" && store.getCurrentSessionId()) || undefined,
          });
          return {
            content: [{ type: "text", text: outcome }],
            details: { action: "start", slug: ws.slug, summary: outcome } satisfies WorkstreamToolDetails,
          };
        }

        case "worktree": {
          const { config, ws } = resolveTargetWorkstream(store, params.slug);
          if (ws.dirState !== "active") throw new Error(`Workstream '${ws.slug}' is archived.`);
          if (!params.repos?.length) throw new Error("`repos` is required for action='worktree'.");
          const { worktrees, failures } = await createWorktrees(config, ws.slug, {
            repos: params.repos,
            branch: params.branch?.trim() || undefined,
            base: params.base?.trim() || undefined,
          });
          const failed = failures.map((f) => `- ${f.repo}: ${f.reason}`);
          if (worktrees.length === 0) throw new Error(`No worktree was created:\n${failed.join("\n")}`);
          const lines = [
            `Worktrees for '${ws.slug}'. Change these repos only here:`,
            ...worktrees.map((w) => `- ${formatWorktree(w)}, ${w.origin}`),
            ...(failed.length > 0 ? ["Failed:", ...failed] : []),
          ];
          return {
            content: [{ type: "text", text: lines.join("\n") }],
            details: {
              action: "worktree",
              slug: ws.slug,
              summary: `${ws.slug} · ${worktrees.length} worktree(s)${failed.length > 0 ? `, ${failed.length} failed` : ""}`,
              items: [...worktrees.map(formatWorktree), ...failed],
            } satisfies WorkstreamToolDetails,
          };
        }

        case "finish": {
          const { config, ws } = resolveTargetWorkstream(store, params.slug);
          const results = await finishWorktrees(config, ws, {
            repos: params.repos,
            method: params.method === "merge" || params.method === "request" ? params.method : undefined,
          });
          const done = results.filter((r) => r.state === "done").length;
          return {
            content: [{ type: "text", text: results.map((r) => `- ${r.repo} [${r.state}]: ${r.message}`).join("\n") }],
            details: {
              action: "finish",
              slug: ws.slug,
              summary: `${ws.slug} · ${done}/${results.length} repo(s) finished`,
            } satisfies WorkstreamToolDetails,
          };
        }

        case "session_status": {
          if (!snap.config) throw new Error("No workstreams directory found in this workspace.");
          const slug = params.slug?.trim() ? resolveTargetWorkstream(store, params.slug).ws.slug : undefined;
          const sessions = listOtherSessions(store.presence.cards, snap.config.root, store.getCurrentSessionId()).filter(
            (c) => !slug || c.workstream === slug,
          );
          if (slug) for (const card of sessions) reports.receiver.markKnown(card.id, runEndedAt(card));
          const summary = `${sessions.length} other session(s)${slug ? ` on ${slug}` : ""}`;
          const text = sessions.map((c) => (slug ? describeSession(c) : `- ${summarizeSession(c)}`)).join(slug ? "\n\n" : "\n");
          return {
            content: [{ type: "text", text: text || `No other session is open${slug ? ` on '${slug}'` : ""}.` }],
            details: { action: "session_status", slug, summary } satisfies WorkstreamToolDetails,
          };
        }

        case "session_wait": {
          const requested = params.slugs?.length ? params.slugs : params.slug ? [params.slug] : [];
          if (requested.length === 0) throw new Error("`slugs` is required for action='session_wait'.");
          const targets = requested.map((slug) => resolveTargetWorkstream(store, slug));
          const slugs = [...new Set(targets.map((t) => t.ws.slug))];
          const { root } = targets[0]!.config;
          onUpdate?.({
            content: [],
            details: { action: "session_wait", summary: `Waiting for ${slugs.join(", ")}` } satisfies WorkstreamToolDetails,
          });
          const { results, timedOut } = await reports.receiver.holdWhile(async () => {
            const outcome = await waitForSessions({
              slugs,
              list: () => listOtherSessions(store.presence.cards, root, store.getCurrentSessionId()),
              timeoutMs: (params.timeoutMinutes ?? 10) * 60_000,
              signal,
            });
            for (const { card } of outcome.results) if (card) reports.receiver.markKnown(card.id, runEndedAt(card));
            return outcome;
          });
          const text = results.map(({ slug, card }) => (card ? describeSession(card) : `\`${slug}\`: its session was closed or let go of it`));
          if (timedOut) text.unshift("Timed out. The sessions keep running.");
          return {
            content: [{ type: "text", text: text.join("\n\n") }],
            details: {
              action: "session_wait",
              summary: `${timedOut ? "Timed out waiting for" : "Waited for"} ${slugs.join(", ")}`,
            } satisfies WorkstreamToolDetails,
          };
        }

        case "report": {
          const text = params.text?.trim();
          if (!text) throw new Error("`text` is required for action='report'.");
          reports.sender.report(text);
          const msg = "Reported to the session that started this one. If it is closed, it gets the report when it is resumed.";
          return {
            content: [{ type: "text", text: msg }],
            details: { action: "report", summary: "Reported to the session that started this one" } satisfies WorkstreamToolDetails,
          };
        }

        case "link": {
          const { config, ws } = resolveTargetWorkstream(store, params.slug);
          if (!params.issueId) {
            throw new Error("`issueId` is required for action='link'.");
          }
          const tracker: TrackerConfig | undefined = params.provider
            ? { provider: params.provider, project: params.project }
            : undefined;
          const hasTaskSelector =
            params.lineNumber !== undefined || Boolean(params.taskId) || Boolean(params.query);
          await linkIssueToWorkstream(config, ws, {
            issue: {
              id: params.issueId.trim(),
              role: (params.role as IssueLinkRole | undefined) ?? (params.setAsParent ? "epic" : "tracks"),
              title: params.title,
            },
            tracker,
            setAsParent: params.setAsParent,
            taskSelector: hasTaskSelector
              ? { lineNumber: params.lineNumber, taskId: params.taskId, query: params.query }
              : undefined,
          });
          store.refreshFromDisk(true);
          return {
            content: [{ type: "text", text: `Linked issue \`${params.issueId.trim()}\` to workstream \`${ws.slug}\`.` }],
            details: {
              action: "link",
              slug: ws.slug,
              summary: `Linked ${params.issueId.trim()} -> ${ws.slug}`,
            } satisfies WorkstreamToolDetails,
          };
        }

        case "pull": {
          const { ws } = resolveTargetWorkstream(store, params.slug);
          const runtime = buildTrackerRuntime(pi, ctx, signal);
          const result = await store.trackers.pullWorkstreamIssues(ws, runtime);
          store.refreshFromDisk(true);
          const lines: string[] = [];
          lines.push(`Pulled ${result.fetched.length} issue(s) for \`${ws.slug}\`.`);
          for (const issue of result.fetched) {
            const childInfo = issue.children ? ` (${issue.children.length} children)` : "";
            lines.push(`- \`${issue.id}\` [${issue.status}] ${issue.title}${childInfo}`);
          }
          if (result.drift.length > 0) {
            lines.push("");
            lines.push("Reconciliation drift:");
            for (const d of result.drift) {
              lines.push(`- [${d.kind}] ${d.summary}`);
            }
          }
          if (result.errors.length > 0) {
            lines.push("");
            lines.push("Errors:");
            for (const e of result.errors) {
              lines.push(`- \`${e.issueId}\`: ${e.error}`);
            }
          }
          return {
            content: [{ type: "text", text: lines.join("\n") }],
            details: {
              action: "pull",
              slug: ws.slug,
              summary: `Pulled ${result.fetched.length} issue(s), ${result.drift.length} drift`,
              driftCount: result.drift.length,
            } satisfies WorkstreamToolDetails,
          };
        }

        case "reconcile": {
          const { config, ws } = resolveTargetWorkstream(store, params.slug);
          const allDrifts = store.trackers.getCachedDrift(ws);
          if (allDrifts.length === 0) {
            return {
              content: [
                {
                  type: "text",
                  text: `No cached tracker drift for \`${ws.slug}\` (run action='pull' first to refresh remote statuses).`,
                },
              ],
              details: {
                action: "reconcile",
                slug: ws.slug,
                summary: "No cached drift",
                driftCount: 0,
              } satisfies WorkstreamToolDetails,
            };
          }

          const filterId = params.issueId?.trim();
          const scopedDrifts = filterId ? allDrifts.filter((d) => d.issueId === filterId) : allDrifts;
          const doneDrifts = scopedDrifts.filter((d) => d.kind === "remote_done_local_open");
          const childDrifts = scopedDrifts.filter((d) => d.kind === "missing_local_child");
          const remoteOpenDrifts = scopedDrifts.filter((d) => d.kind === "local_done_remote_open");

          const lines: string[] = [];
          let currentWs = ws;
          let checkedCount = 0;
          let importedCount = 0;

          if (doneDrifts.length > 0) {
            const res = await reconcileRemoteDoneTasks(config, currentWs, doneDrifts);
            currentWs = res.workstream;
            checkedCount = res.checkedTasks.length;
            if (checkedCount > 0) {
              lines.push(
                `Checked ${checkedCount} local task(s) from remote Done: ${res.checkedTasks.map((c) => c.taskId ?? c.issueId).join(", ")}`,
              );
            }
          }

          if (childDrifts.length > 0) {
            const res = await importRemoteChildrenToWorkstream(
              config,
              currentWs,
              childDrifts.map((d) => d.remoteIssue),
              { phase: params.phase },
            );
            currentWs = res.workstream;
            importedCount = res.imported.length;
            if (importedCount > 0) {
              lines.push(
                `Imported ${importedCount} unlinked Epic child issue(s) into plan.md: ${res.imported.map((i) => `${i.issueId} (${i.phaseId})`).join(", ")}`,
              );
            }
          }

          if (remoteOpenDrifts.length > 0) {
            lines.push(
              `${remoteOpenDrifts.length} local-done/remote-open mismatch(es) remain (use action='publish' to post an update remotely).`,
            );
          }

          if (lines.length === 0) {
            lines.push(`No applicable drift entries matched for \`${ws.slug}\`.`);
          }

          store.clearUnsyncedCounter();
          store.refreshFromDisk(true);
          const remainingDrift = store.trackers.getCachedDrift(currentWs).length;
          return {
            content: [{ type: "text", text: lines.join("\n") }],
            details: {
              action: "reconcile",
              slug: ws.slug,
              summary: `Checked ${checkedCount}, imported ${importedCount}`,
              driftCount: remainingDrift,
            } satisfies WorkstreamToolDetails,
          };
        }

        case "publish": {
          const { ws } = resolveTargetWorkstream(store, params.slug);
          const targetIssueId = params.issueId?.trim() ?? ws.tracker?.parent ?? ws.links[0]?.id;
          if (!targetIssueId) {
            throw new Error(
              `No target issue found for '${ws.slug}'. Pass \`issueId\` or link a parent issue first.`,
            );
          }
          const body = params.text?.trim() || draftStatusComment(ws);
          if (!params.confirmPublish) {
            return {
              content: [
                {
                  type: "text",
                  text: `Draft comment for \`${targetIssueId}\` (not posted — re-call with \`confirmPublish: true\` after user confirmation):\n\n${body}`,
                },
              ],
              details: {
                action: "publish",
                slug: ws.slug,
                summary: `Preview comment for ${targetIssueId}`,
              } satisfies WorkstreamToolDetails,
            };
          }
          if (ctx.hasUI) {
            const approved = await dialogs.confirm(
              `Post status comment to ${targetIssueId}?`,
              body.slice(0, 300),
            );
            if (!approved) {
              return {
                content: [{ type: "text", text: `Cancelled posting comment to ${targetIssueId}.` }],
                details: { action: "publish", slug: ws.slug, summary: "Cancelled" } satisfies WorkstreamToolDetails,
              };
            }
          }
          const runtime = buildTrackerRuntime(pi, ctx, signal);
          const posted = await store.trackers.postComment(targetIssueId, body, ws.tracker, runtime);
          return {
            content: [
              {
                type: "text",
                text: `${posted.message}${posted.url ? ` (${posted.url})` : ""}`,
              },
            ],
            details: {
              action: "publish",
              slug: ws.slug,
              summary: posted.message,
            } satisfies WorkstreamToolDetails,
          };
        }

        case "create_issue": {
          const { config, ws } = resolveTargetWorkstream(store, params.slug);
          if (!params.title) {
            throw new Error("`title` is required for action='create_issue'.");
          }
          if (ctx.hasUI) {
            const ok = await dialogs.confirm(
              "Create remote issue?",
              `Title: ${params.title}\nWorkstream: ${ws.slug}`,
            );
            if (!ok) {
              return {
                content: [{ type: "text", text: "Issue creation cancelled." }],
                details: { action: "create_issue", slug: ws.slug, summary: "Cancelled" } satisfies WorkstreamToolDetails,
              };
            }
          }
          const runtime = buildTrackerRuntime(pi, ctx, signal);
          const trackerCfg: TrackerConfig | undefined = params.provider
            ? { ...ws.tracker, provider: params.provider, project: params.project ?? ws.tracker?.project }
            : ws.tracker;
          const created = await store.trackers.createRemoteIssue(
            {
              title: params.title,
              description: params.goal ?? `Follow-up tracked from workstream \`${ws.slug}\`.`,
              issueType: params.issueType,
              parentId: ws.tracker?.parent,
              project: params.project ?? ws.tracker?.project,
            },
            trackerCfg,
            runtime,
            config.root,
          );
          await linkIssueToWorkstream(config, ws, {
            issue: { id: created.id, role: "related", url: created.url, title: created.title },
            tracker: { provider: created.provider, project: params.project ?? ws.tracker?.project },
          });
          store.refreshFromDisk(true);
          return {
            content: [
              {
                type: "text",
                text: `Created remote issue \`${created.id}\` (${created.title})${created.url ? ` — ${created.url}` : ""} and linked it to \`${ws.slug}\`.`,
              },
            ],
            details: {
              action: "create_issue",
              slug: ws.slug,
              summary: `Created ${created.id}`,
            } satisfies WorkstreamToolDetails,
          };
        }

        default: {
          throw new Error(`Unsupported workstream action: ${String(params.action)}`);
        }
      }
    },

    renderCall(args, theme, context) {
      return renderWorkstreamToolCall(
        args as Partial<WorkstreamToolInput>,
        theme,
        context,
      );
    },

    renderResult(result, options, theme, context) {
      return renderWorkstreamToolResult(
        result as { content: typeof result.content; details: WorkstreamToolDetails },
        options,
        theme,
        context,
      );
    },
  });
}
