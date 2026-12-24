import { basename, dirname, resolve } from "node:path";
import type { Workstream, WorkstreamsProjectConfig } from "../core/schema/model.ts";
import type { ListedStatusCard } from "../core/status/cards.ts";
import type { ManagedWindow } from "../mux/index.ts";

/**
 * `finished`: idle, and the user has not looked at the session since its run ended.
 * `starting`: its window is open, but Pi has not reported in.
 * `failed`: Pi exited with an error, which its window still shows.
 * `stopped`: no session.
 */
export type RowState = ListedStatusCard["status"] | "finished" | "starting" | "failed" | "stopped";

export const STATE_LABEL: Record<RowState, string> = {
  attention: "waiting",
  error: "error",
  failed: "failed",
  finished: "finished",
  working: "working",
  starting: "starting",
  idle: "idle",
  exited: "crashed",
  stopped: "stopped",
};

export interface DashboardRow {
  /** Stays the same across refreshes. */
  key: string;
  projectDir: string;
  slug: string;
  state: RowState;
  sideAgentId?: string;
  doneTasks?: number;
  totalTasks?: number;
  /** Epoch ms since when the session is in this state. */
  since?: number;
  detail: string;
  pid?: number;
  window?: ManagedWindow;
  /** Where the session runs, if that is not the project folder. */
  folder?: string;
  workstream?: Workstream;
  card?: ListedStatusCard;
}

export interface DashboardModel {
  waiting: DashboardRow[];
  projects: Array<{ dir: string; rows: DashboardRow[] }>;
  /** Stopped workstreams that were left out. */
  hiddenStopped?: number;
}

export interface ProjectWorkstreams {
  config: WorkstreamsProjectConfig;
  /** Not archived. */
  workstreams: Workstream[];
}

const NEEDS_USER: ReadonlySet<RowState> = new Set(["attention", "error", "failed", "finished"]);

function describeSession(card: ListedStatusCard): string {
  if (card.status === "attention") return card.waitingFor?.title ?? "Waiting for your answer";
  if (card.status === "error" && card.error) return card.error;
  return [card.subagentsRunning && "Subagents running", card.activity].filter(Boolean).join(" · ");
}

function describeStopped(ws: Workstream): string {
  const phase = ws.currentPhaseLabel ?? "";
  return ws.lifecycle === "active" ? phase : [ws.lifecycle, phase].filter(Boolean).join(" · ");
}

function buildWorkstreamRows(
  projectDir: string,
  root: string,
  slug: string,
  ws: Workstream | undefined,
  cards: ListedStatusCard[],
  windows: ManagedWindow[],
): DashboardRow[] {
  const base = {
    projectDir,
    slug,
    doneTasks: ws?.progress.doneTasks,
    totalTasks: ws?.progress.totalTasks,
    workstream: ws,
  };
  const live = cards.filter((c) => c.status !== "exited");
  const rows: DashboardRow[] = live.map((card) => ({
    ...base,
    key: card.id,
    state: card.unseen ? "finished" : card.status,
    sideAgentId: card.sideAgentId,
    since: card.statusSince ?? card.lastActivity,
    detail: describeSession(card),
    pid: card.pid,
    folder: resolve(card.cwd) === resolve(projectDir) ? undefined : card.cwd,
    card,
  }));
  if (live.some((c) => !c.sideAgentId)) return rows;

  // No lead session: one row says why, and starts one.
  const lead = { ...base, key: `${root}\n${slug}` };
  const window = windows[0];
  const crashed = cards.filter((c) => c.status === "exited" && !c.sideAgentId).at(-1);
  if (window) {
    const detail = window.dead ? "Pi exited while starting" : "Pi isn't ready; it may be asking for project trust";
    rows.unshift({ ...lead, state: window.dead ? "failed" : "starting", detail, window });
  } else if (crashed) {
    rows.unshift({ ...lead, state: "exited", since: crashed.lastActivity, detail: describeSession(crashed), card: crashed });
  } else if (ws) {
    rows.unshift({ ...lead, state: "stopped", detail: describeStopped(ws) });
  }
  return rows;
}

/** Sessions that need the user come first, longest wait first, and finished ones after those that are stuck. The rest are grouped by project folder. */
export function buildDashboard(
  projects: ProjectWorkstreams[],
  cards: ListedStatusCard[],
  windows: ManagedWindow[],
): DashboardModel {
  const groups = new Map<string, { dir: string; workstreams: Map<string, Workstream | undefined> }>();
  for (const { config, workstreams } of projects) {
    groups.set(resolve(config.root), {
      dir: config.projectDir,
      workstreams: new Map(workstreams.map((ws) => [ws.slug, ws])),
    });
  }
  // A session can also work on an archived workstream, or in a project that was not recorded.
  const running = [
    ...cards.filter((c) => c.status !== "exited").map((c) => ({ root: resolve(c.root), slug: c.workstream })),
    ...windows.map((w) => ({ root: resolve(w.root), slug: w.slug })),
  ];
  for (const { root, slug } of running) {
    const group = groups.get(root) ?? { dir: dirname(root), workstreams: new Map() };
    groups.set(root, group);
    if (!group.workstreams.has(slug)) group.workstreams.set(slug, undefined);
  }

  const waiting: DashboardRow[] = [];
  const grouped: DashboardModel["projects"] = [];
  for (const [root, { dir, workstreams }] of groups) {
    const rows = [...workstreams].flatMap(([slug, ws]) =>
      buildWorkstreamRows(
        dir,
        root,
        slug,
        ws,
        cards.filter((c) => c.workstream === slug && resolve(c.root) === root),
        windows.filter((w) => w.slug === slug && resolve(w.root) === root),
      ),
    );
    waiting.push(...rows.filter((r) => NEEDS_USER.has(r.state)));
    const others = rows.filter((r) => !NEEDS_USER.has(r.state));
    others.sort((a, b) => Number(a.state === "stopped") - Number(b.state === "stopped"));
    if (others.length > 0) grouped.push({ dir, rows: others });
  }
  waiting.sort((a, b) => Number(a.state === "finished") - Number(b.state === "finished") || (a.since ?? 0) - (b.since ?? 0));
  grouped.sort((a, b) => a.dir.localeCompare(b.dir));
  return { waiting, projects: grouped };
}

/** Keeps the rows that contain every word of the filter in their name, project folder or state. */
export function filterRows(model: DashboardModel, filter: string): DashboardModel {
  const words = filter.toLowerCase().split(/\s+/).filter(Boolean);
  const matches = (row: DashboardRow) => {
    const state = NEEDS_USER.has(row.state) ? `${STATE_LABEL[row.state]} needs you` : STATE_LABEL[row.state];
    const text = [row.slug, row.sideAgentId, basename(row.projectDir), state].join(" ").toLowerCase();
    return words.every((word) => text.includes(word));
  };
  return {
    waiting: model.waiting.filter(matches),
    projects: model.projects
      .map((p) => ({ dir: p.dir, rows: p.rows.filter(matches) }))
      .filter((p) => p.rows.length > 0),
    hiddenStopped: 0,
  };
}

/** Leaves out workstreams without a session, unless there is nothing else to show. */
export function hideStopped(model: DashboardModel): DashboardModel {
  const projects = model.projects
    .map((p) => ({ dir: p.dir, rows: p.rows.filter((r) => r.state !== "stopped") }))
    .filter((p) => p.rows.length > 0);
  if (model.waiting.length === 0 && projects.length === 0) return { ...model, hiddenStopped: 0 };
  const count = (list: DashboardModel["projects"]) => list.reduce((sum, p) => sum + p.rows.length, 0);
  return { waiting: model.waiting, projects, hiddenStopped: count(model.projects) - count(projects) };
}
