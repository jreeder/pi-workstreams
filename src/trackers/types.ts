import type {
  RemoteIssue,
  TrackerConfig,
  TrackerDrift,
  Workstream,
} from "../schema/model.ts";

export interface ExecCommandResult {
  stdout: string;
  stderr: string;
  code: number;
  killed?: boolean;
}

export type TrackerExecFn = (
  command: string,
  args: string[],
  options?: { cwd?: string; signal?: AbortSignal; timeout?: number },
) => Promise<ExecCommandResult>;

export interface ToolCallResult {
  isError?: boolean;
  text: string;
  structuredContent?: unknown;
}

export type TrackerToolCaller = (
  toolName: string,
  args: Record<string, unknown>,
  signal?: AbortSignal,
) => Promise<ToolCallResult>;

export interface TrackerRuntime {
  cwd: string;
  exec: TrackerExecFn;
  callTool?: TrackerToolCaller;
  availableToolNames?: () => string[];
  signal?: AbortSignal;
}

export interface CreateRemoteIssueInput {
  title: string;
  description?: string;
  issueType?: string;
  parentId?: string;
  project?: string;
  labels?: string[];
}

export interface IssueTrackerAdapter {
  readonly id: string;
  readonly label: string;
  canHandle(issueId: string, config?: TrackerConfig): boolean;
  isAvailable(runtime: TrackerRuntime): Promise<boolean>;
  getIssue(issueId: string, config: TrackerConfig | undefined, runtime: TrackerRuntime): Promise<RemoteIssue>;
  getChildren?(
    parentId: string,
    config: TrackerConfig | undefined,
    runtime: TrackerRuntime,
  ): Promise<RemoteIssue[]>;
  createIssue(
    input: CreateRemoteIssueInput,
    config: TrackerConfig | undefined,
    runtime: TrackerRuntime,
  ): Promise<RemoteIssue>;
  postComment(
    issueId: string,
    body: string,
    config: TrackerConfig | undefined,
    runtime: TrackerRuntime,
  ): Promise<{ url?: string; message: string }>;
  transitionIssue?(
    issueId: string,
    targetStatus: string,
    config: TrackerConfig | undefined,
    runtime: TrackerRuntime,
  ): Promise<{ status: string }>;
}

export function classifyStatusCategory(status: string): RemoteIssue["statusCategory"] {
  const lower = status.trim().toLowerCase();
  if (/^(done|closed|resolved|complete|completed|merged|won't do|cancelled|canceled)$/.test(lower)) {
    return "done";
  }
  if (/(in progress|doing|review|testing|active|started|wip|blocked)/.test(lower)) {
    return "in_progress";
  }
  if (/(open|to do|todo|backlog|new|queued|selected|triaged|reopened)/.test(lower)) {
    return "todo";
  }
  return "unknown";
}

export function collectWorkstreamIssueIds(ws: Workstream): string[] {
  const ids = new Set<string>();
  if (ws.tracker?.parent) ids.add(ws.tracker.parent);
  for (const link of ws.links) ids.add(link.id);
  for (const key of ws.inlineIssueKeys) ids.add(key);
  return [...ids];
}

export function computeTrackerDrift(
  ws: Workstream,
  issuesById: ReadonlyMap<string, RemoteIssue>,
): TrackerDrift[] {
  const drifts: TrackerDrift[] = [];
  const allTasks = ws.phases.flatMap((phase) =>
    phase.tasks.map((task) => ({ phase, task })),
  );

  const localKeys = new Set<string>(collectWorkstreamIssueIds(ws));

  for (const { phase, task } of allTasks) {
    for (const key of task.issueKeys) {
      const remote = issuesById.get(key);
      if (!remote) continue;
      if (remote.statusCategory === "done" && !task.checked) {
        drifts.push({
          issueId: key,
          kind: "remote_done_local_open",
          localTask: {
            phaseId: phase.id,
            taskId: task.id,
            text: task.text,
            lineNumber: task.lineNumber,
            checked: task.checked,
          },
          remoteIssue: remote,
          summary: `${key} is '${remote.status}' remotely, but local task (${task.id ?? `L${task.lineNumber}`}) is unchecked`,
        });
      } else if (
        task.checked &&
        (remote.statusCategory === "todo" || remote.statusCategory === "in_progress")
      ) {
        drifts.push({
          issueId: key,
          kind: "local_done_remote_open",
          localTask: {
            phaseId: phase.id,
            taskId: task.id,
            text: task.text,
            lineNumber: task.lineNumber,
            checked: task.checked,
          },
          remoteIssue: remote,
          summary: `Local task (${task.id ?? `L${task.lineNumber}`}) is checked, but ${key} is still '${remote.status}' remotely`,
        });
      }
    }
  }

  // Check if parent epic has child issues not tracked locally
  const parentId = ws.tracker?.parent;
  const parent = parentId ? issuesById.get(parentId) : undefined;
  if (parent?.children) {
    for (const child of parent.children) {
      if (!localKeys.has(child.id)) {
        drifts.push({
          issueId: child.id,
          kind: "missing_local_child",
          remoteIssue: child,
          summary: `Child issue ${child.id} (${child.status}: ${child.title}) under ${parent.id} is not referenced in plan.md`,
        });
      }
    }
  }

  return drifts;
}

export function draftStatusComment(ws: Workstream): string {
  const lines: string[] = [];
  lines.push(`### Workstream Update: \`${ws.slug}\``);
  lines.push("");
  const phaseBit =
    ws.progress.totalPhases > 0
      ? `${ws.progress.completedPhases}/${ws.progress.totalPhases} phases`
      : "—";
  const taskBit =
    ws.progress.totalTasks > 0
      ? `${ws.progress.doneTasks}/${ws.progress.totalTasks} tasks (${ws.progress.percent}%)`
      : `${ws.progress.percent}%`;
  lines.push(`- **Lifecycle:** ${ws.lifecycle}`);
  lines.push(`- **Progress:** ${phaseBit} · ${taskBit}`);
  if (ws.currentPhaseLabel) {
    lines.push(`- **Current Phase:** ${ws.currentPhaseLabel}`);
  }
  if (ws.latestStatus) {
    lines.push(`- **Latest Milestone (${ws.latestStatus.date}):** ${ws.latestStatus.title}`);
    if (ws.latestStatus.completed) {
      lines.push(`  - Completed: ${ws.latestStatus.completed}`);
    }
    if (ws.latestStatus.verified) {
      lines.push(`  - Verified: ${ws.latestStatus.verified}`);
    }
    if (ws.latestStatus.blockers) {
      lines.push(`  - Blockers / Decisions: ${ws.latestStatus.blockers}`);
    }
  }
  if (ws.nextAction) {
    lines.push(`- **Next Action:** ${ws.nextAction}`);
  }
  return lines.join("\n");
}
