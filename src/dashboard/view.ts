import { basename } from "node:path";
import { renderDetails } from "./details.ts";
import type { DashboardModel, DashboardRow, RowState } from "./model.ts";
import { formatAge, progressBar, shortenHome, STATE_STYLE } from "./parts.ts";
import { fit, Line, plainText, textWidth, truncate, wrap } from "./text.ts";

export interface ViewState {
  selectedKey: string | undefined;
  /** Show what is known about the selected row. */
  details: boolean;
  /** The last line: a message, or the prompt being typed. Without it, the keys. */
  footer: string | undefined;
  now: number;
  width: number;
  height: number;
  /** Two lines per row and no frame, whatever the width. */
  narrow?: boolean;
}

/** Below this, there is no room for the list and the details next to each other. */
const NARROW_BELOW = 100;
const LIST_WIDTH_WITH_DETAILS = 47;
const MAX_SLUG_WIDTH = 32;

interface Body {
  lines: Line[];
  /** First and last line of the selected row. */
  selected: [number, number];
}

function rowName(row: DashboardRow): string {
  return plainText(row.sideAgentId ? `${row.slug} ↳${row.sideAgentId}` : row.slug);
}

function countStates(model: DashboardModel): Array<{ states: RowState[]; text: string; count: number }> {
  const rows = [...model.waiting, ...model.projects.flatMap((p) => p.rows)];
  const count = (...states: RowState[]) => rows.filter((r) => states.includes(r.state)).length;
  return [
    { states: ["attention"] as RowState[], text: "need you", count: model.waiting.length },
    { states: ["working"] as RowState[], text: "working", count: count("working", "starting") },
    { states: ["idle"] as RowState[], text: "idle", count: count("idle") },
  ].filter((c) => c.count > 0);
}

function renderKeys(view: ViewState, hiddenStopped: number | undefined): string {
  const keys: Array<[string, string]> = [
    ["⏎", "go"],
    ["␣", view.details ? "close" : "details"],
    ["o", "start"],
    ...(hiddenStopped === 0 ? [] : [["s", hiddenStopped ? "all" : "running"] as [string, string]]),
    ["q", "quit"],
  ];
  const line = new Line();
  for (const [key, text] of keys) {
    const gap = line.width === 0 ? " " : "  ";
    if (line.width + gap.length + key.length + 1 + text.length > view.width) break;
    line.add(gap).add(key, 36).add(` ${text}`, 90);
  }
  return line.toString();
}

/** One line per row. In a list narrower than the terminal, only what identifies it. */
function renderWideRow(
  row: DashboardRow,
  options: { selected: boolean; slugWidth: number; width: number; now: number; compact: boolean; showProject: boolean },
): Line {
  const { icon, label, color } = STATE_STYLE[row.state];
  const { selected, compact, width } = options;
  const quiet = row.state === "stopped";
  const line = new Line().add(selected ? "▌" : " ", 36).add(" ").add(icon, color).add(" ");
  if (!compact) line.add(fit(label, 9), color);
  const bar = row.totalTasks ? progressBar(row.doneTasks ?? 0, row.totalTasks, compact ? 8 : 10, quiet ? 90 : color) : new Line();
  const age = formatAge(row.since, options.now);
  if (compact) {
    line.add(fit(rowName(row), width - line.width - 15), ...(selected ? [1] : quiet ? [90] : []));
    return line.add(" ").append(bar).to(width - 1 - age.length).add(age, 90);
  }
  line.add(fit(rowName(row), options.slugWidth), ...(selected ? [1] : quiet ? [90] : [])).add("  ");
  const start = line.width;
  line.append(bar).to(start + 10);
  line.add((row.totalTasks ? `${row.doneTasks}/${row.totalTasks}` : "").padStart(8), 90).add(age.padStart(6), color).add("   ");
  if (options.showProject) line.add(`${plainText(basename(row.projectDir))}  `, 90);
  const detail = truncate(plainText(row.detail), width - line.width - 1);
  return row.state === "idle" || quiet ? line.add(detail, 90) : line.add(detail);
}

function renderNarrowRow(row: DashboardRow, options: { selected: boolean; width: number; now: number }): Line[] {
  const { icon, color } = STATE_STYLE[row.state];
  const { selected, width } = options;
  const age = formatAge(row.since, options.now);
  const edge = () => new Line().add(selected ? "▌" : " ", 36).add(" ");
  const first = edge().add(icon, color).add(" ");
  first.add(truncate(rowName(row), width - first.width - age.length - 2), ...(row.state === "stopped" ? [90] : [1]));
  first.to(width - 1 - age.length).add(age, color === 39 ? 90 : color);
  const text = [plainText(basename(row.projectDir)), plainText(row.detail)].filter(Boolean).join(" · ");
  const isQuestion = row.state === "attention" && row.detail;
  const second = edge().add("  ");
  second.add(truncate(isQuestion ? plainText(row.detail) : text, width - second.width - 1), isQuestion ? color : 90);
  return [first, second];
}

function renderList(model: DashboardModel, view: ViewState, width: number, compact: boolean): Body {
  const all = [...model.waiting, ...model.projects.flatMap((p) => p.rows)];
  const slugWidth = Math.min(MAX_SLUG_WIDTH, Math.max(0, ...all.map((r) => textWidth(rowName(r)))));
  const body: Body = { lines: [], selected: [0, 0] };
  const addSection = (title: string, codes: number[], rows: DashboardRow[], showProject: boolean) => {
    if (body.lines.length > 0) body.lines.push(new Line());
    body.lines.push(new Line().add(" ").add(truncate(title, width - 2), ...codes));
    for (const row of rows) {
      const selected = row.key === view.selectedKey;
      if (selected) body.selected = [body.lines.length, body.lines.length];
      body.lines.push(renderWideRow(row, { selected, slugWidth, width, now: view.now, compact, showProject }));
    }
  };
  if (model.waiting.length > 0) addSection("Needs you", [1, 33], model.waiting, true);
  for (const project of model.projects) addSection(plainText(shortenHome(project.dir)), [90], project.rows, false);
  return body;
}

/** For the narrow list, which names the project on every row. */
function groupByUrgency(model: DashboardModel): DashboardRow[][] {
  const others = model.projects.flatMap((p) => p.rows);
  const isBusy = (row: DashboardRow) => row.state === "working" || row.state === "starting";
  return [model.waiting, others.filter(isBusy), others.filter((r) => !isBusy(r))];
}

function renderNarrowList(model: DashboardModel, view: ViewState, width: number): Body {
  const groups = groupByUrgency(model).filter((g) => g.length > 0);
  const body: Body = { lines: [], selected: [0, 0] };
  for (const [i, group] of groups.entries()) {
    if (i > 0) body.lines.push(new Line().add("─".repeat(width), 90));
    for (const [j, row] of group.entries()) {
      if (j > 0) body.lines.push(new Line());
      const selected = row.key === view.selectedKey;
      if (selected) body.selected = [body.lines.length, body.lines.length + 1];
      body.lines.push(...renderNarrowRow(row, { selected, width, now: view.now }));
    }
  }
  return body;
}

/** Exactly `height` lines, with the selected row in view. */
function scroll({ lines, selected }: Body, height: number): Line[] {
  const middle = Math.floor((selected[0] + selected[1]) / 2);
  const start = Math.max(0, Math.min(middle - Math.floor(height / 2), lines.length - height));
  const visible = lines.slice(start, start + height);
  while (visible.length < height) visible.push(new Line());
  return visible;
}

function frame(title: Line, note: Line, content: Line[], width: number, color: number): Line[] {
  const edge = (left: string, label: Line, right: string) =>
    new Line().add(`${left}─`, color).append(label).to(width - 1, "─", color).add(right, color);
  return [
    edge("╭", title, "╮"),
    ...content.map((line) => new Line().add("│", color).append(line).to(width - 1).add("│", color)),
    edge("╰", note, "╯"),
  ];
}

function renderHiddenCount(model: DashboardModel): string {
  return model.hiddenStopped ? `${model.hiddenStopped} stopped hidden` : "";
}

/** The rows in the order they are drawn, for moving the selection. */
export function selectableRows(model: DashboardModel, view: Pick<ViewState, "narrow" | "width">): DashboardRow[] {
  return isNarrow(view) ? groupByUrgency(model).flat() : [...model.waiting, ...model.projects.flatMap((p) => p.rows)];
}

function isNarrow(view: Pick<ViewState, "narrow" | "width">): boolean {
  return view.narrow === true || view.width < NARROW_BELOW;
}

function renderNarrow(model: DashboardModel, view: ViewState, selected: DashboardRow | undefined): Line[] {
  const { width } = view;
  const height = Math.max(1, view.height - 3);
  if (view.details && selected) {
    const title = new Line().add(" ").add(truncate(rowName(selected), width - 2), 1);
    const details = renderDetails(selected, width - 2, view.now).map((l) => new Line().add(" ").append(l));
    return [title, new Line().add("─".repeat(width), 90), ...scroll({ lines: details, selected: [0, 0] }, height)];
  }
  const header = new Line().add(" ");
  for (const { states, count } of countStates(model)) {
    const { icon, color } = STATE_STYLE[states[0]!];
    header.add(`${icon} ${count}`, 1, color).add("   ");
  }
  const hidden = renderHiddenCount(model);
  if (header.width + hidden.length < width) header.to(width - 1 - hidden.length).add(hidden, 90);
  return [header, new Line().add("─".repeat(width), 90), ...scroll(renderNarrowList(model, view, width), height)];
}

function renderWide(model: DashboardModel, view: ViewState, selected: DashboardRow | undefined): Line[] {
  const height = Math.max(1, view.height - 3);
  const open = view.details && selected !== undefined;
  const listWidth = open ? LIST_WIDTH_WITH_DETAILS : view.width;
  const title = new Line().add(" ").add("Workstreams", 1).add(" ");
  if (!open) {
    const counts = new Line().add(" ");
    for (const { states, text, count } of countStates(model)) counts.add(`${count} ${text} `, STATE_STYLE[states[0]!].color).add(" ");
    title.to(listWidth - 4 - counts.width, "─", 90).append(counts);
  }
  const hidden = renderHiddenCount(model);
  const note = hidden ? new Line().add(` ${hidden} `, 90) : new Line();
  const list = scroll(renderList(model, view, listWidth - 2, open), height);
  const left = frame(title, note, list, listWidth, 90);
  if (!open) return left;

  const width = view.width - listWidth - 1;
  const inner = width - 6;
  const name = new Line().add(" ").add(truncate(rowName(selected), inner), 1).add(" ");
  const folder = plainText(shortenHome(selected.projectDir));
  if (name.width + folder.length + 6 < width) name.to(width - 6 - folder.length, "─", 36).add(` ${folder} `, 90);
  const details = renderDetails(selected, inner, view.now).map((l) => new Line().add("  ").append(l));
  const right = frame(name, new Line(), scroll({ lines: [new Line(), ...details], selected: [0, 0] }, height), width, 36);
  return left.map((line, i) => line.add(" ").append(right[i]!));
}

/** One string per terminal line, `height` in all. */
export function renderDashboard(model: DashboardModel, view: ViewState): string[] {
  const rows = selectableRows(model, view);
  const selected = rows.find((r) => r.key === view.selectedKey);
  // A message can be longer than a side pane is wide.
  const footer = view.footer === undefined ? [renderKeys(view, model.hiddenStopped)] : wrap(view.footer, view.width, 4);
  const height = view.height - footer.length + 1;
  if (rows.length === 0) {
    const text = "No workstreams found yet. A project appears here once Pi or ws has run in its folder.";
    const intro = wrap(text, view.width, 4);
    return [...intro, ...Array.from({ length: Math.max(0, height - 1 - intro.length) }, () => ""), ...footer].slice(-view.height);
  }
  const body = { ...view, height };
  const lines = isNarrow(view) ? renderNarrow(model, body, selected) : renderWide(model, body, selected);
  return [...lines.map(String), ...footer].slice(-view.height);
}
