import { homedir } from "node:os";
import { basename } from "node:path";
import type { DashboardModel, DashboardRow, RowState } from "./model.ts";

export interface ViewState {
  selectedKey: string | undefined;
  /** The last line: a message, or the prompt being typed. */
  footer: string;
  now: number;
  height: number;
}

const STATE_STYLE: Record<RowState, { icon: string; label: string; color: number }> = {
  attention: { icon: "◆", label: "waiting", color: 33 },
  error: { icon: "✖", label: "error", color: 31 },
  failed: { icon: "✖", label: "failed", color: 31 },
  working: { icon: "●", label: "working", color: 32 },
  starting: { icon: "◌", label: "starting", color: 36 },
  idle: { icon: "○", label: "idle", color: 39 },
  exited: { icon: "✖", label: "crashed", color: 35 },
  stopped: { icon: "·", label: "", color: 90 },
};

const MAX_SLUG_WIDTH = 32;

function style(code: number, text: string): string {
  return `\x1b[${code}m${text}\x1b[0m`;
}

/** Titles and prompts come from files and models, so they must not reach the terminal as escape codes. */
export function plainText(text: string): string {
  return text.replace(/[\x00-\x1f\x7f-\x9f]+/g, " ").trim();
}

function pad(text: string, width: number): string {
  return text.length > width ? `${text.slice(0, width - 1)}…` : text.padEnd(width);
}

function formatAge(since: number | undefined, now: number): string {
  if (since === undefined) return "";
  const minutes = Math.max(0, Math.floor((now - since) / 60_000));
  if (minutes < 1) return "now";
  if (minutes < 60) return `${minutes}m`;
  if (minutes < 60 * 24) return `${Math.floor(minutes / 60)}h`;
  return `${Math.floor(minutes / (60 * 24))}d`;
}

function shortenHome(path: string): string {
  const home = homedir();
  return path === home || path.startsWith(`${home}/`) ? `~${path.slice(home.length)}` : path;
}

function renderRow(row: DashboardRow, options: { selected: boolean; slugWidth: number; now: number; showProject: boolean }): string {
  const { icon, label, color } = STATE_STYLE[row.state];
  const name = plainText(row.sideAgentId ? `${row.slug} ↳${row.sideAgentId}` : row.slug);
  const progress = row.totalTasks ? `${row.doneTasks}/${row.totalTasks}` : "";
  const detail = plainText(row.detail);
  const line = [
    options.selected ? style(36, "▸") : " ",
    style(color, `${icon} ${pad(label, 8)}`),
    options.selected ? style(1, pad(name, options.slugWidth)) : pad(name, options.slugWidth),
    progress.padStart(6),
    formatAge(row.since, options.now).padStart(4),
    options.showProject ? `${style(90, plainText(basename(row.projectDir)))}  ${detail}` : style(90, detail),
  ];
  return line.join(" ");
}

/** One string per terminal line, at most `height`. Long lines are left for the terminal to cut off. */
export function renderDashboard(model: DashboardModel, view: ViewState): string[] {
  const all = [...model.waiting, ...model.projects.flatMap((p) => p.rows)];
  const names = all.map((r) => (r.sideAgentId ? `${r.slug} ↳${r.sideAgentId}` : r.slug).length);
  const slugWidth = Math.min(MAX_SLUG_WIDTH, Math.max(0, ...names));
  const body: string[] = [];
  let selectedLine = 0;
  const addRows = (rows: DashboardRow[], showProject: boolean) => {
    for (const row of rows) {
      const selected = row.key === view.selectedKey;
      if (selected) selectedLine = body.length;
      body.push(renderRow(row, { selected, slugWidth, now: view.now, showProject }));
    }
  };

  if (model.waiting.length > 0) {
    body.push(style(1, `Needs you (${model.waiting.length})`));
    addRows(model.waiting, true);
    body.push("");
  }
  for (const project of model.projects) {
    body.push(style(1, plainText(shortenHome(project.dir))));
    addRows(project.rows, false);
    body.push("");
  }
  if (all.length === 0) {
    body.push("No workstreams found yet. A project appears here once Pi or ws has run in its folder.");
  }

  const bodyHeight = Math.max(1, view.height - 2);
  const start = Math.max(0, Math.min(selectedLine - Math.floor(bodyHeight / 2), body.length - bodyHeight));
  const visible = body.slice(start, start + bodyHeight);
  while (visible.length < bodyHeight) visible.push("");
  return [...visible, "", view.footer].slice(-view.height);
}
