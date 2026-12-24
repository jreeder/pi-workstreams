import type { Workstream, WorkstreamPhase } from "../core/schema/model.ts";
import type { ContextUse } from "../core/status/cards.ts";
import { STATE_LABEL, type DashboardRow, type RowState } from "./model.ts";
import { describeContextUse, formatAge, progressBar, STATE_STYLE } from "./parts.ts";
import { fit, Line, plainText, truncate, wrap } from "./text.ts";

const PHASE_ICONS: Record<WorkstreamPhase["status"], { icon: string; color: number }> = {
  completed: { icon: "✓", color: 32 },
  in_progress: { icon: "●", color: 33 },
  blocked: { icon: "✖", color: 31 },
  pending: { icon: "○", color: 90 },
};
const MAX_PHASES = 7;

const HEADLINES: Partial<Record<RowState, string>> = {
  attention: "Waiting for you",
  error: "The last run failed",
  failed: "Pi did not start",
  finished: "Finished, and you haven't looked yet",
  exited: "The session crashed",
  stopped: "No session",
};

function heading(text: string): Line {
  return new Line().add(text, 1, 36);
}

/** The phases around the current one, when there are too many. */
function visiblePhases(phases: WorkstreamPhase[]): { phases: WorkstreamPhase[]; before: number; after: number } {
  const current = phases.findIndex((p) => p.status !== "completed");
  const start = Math.max(0, Math.min((current === -1 ? phases.length : current) - 2, phases.length - MAX_PHASES));
  const shown = phases.slice(start, start + MAX_PHASES);
  return { phases: shown, before: start, after: phases.length - start - shown.length };
}

function renderPlan(ws: Workstream, width: number): Line[] {
  const { doneTasks, totalTasks } = ws.progress;
  const count = totalTasks > 0 ? `${doneTasks} of ${totalTasks} tasks` : "no tasks yet";
  const title = heading("Plan").add("  ");
  const barWidth = Math.min(30, width - title.width - count.length - 2);
  if (totalTasks > 0 && barWidth >= 5) title.append(progressBar(doneTasks, totalTasks, barWidth, 32)).add("  ");
  const lines = [title.add(count, 90)];
  const { phases, before, after } = visiblePhases(ws.phases);
  if (before > 0) lines.push(new Line().add(`  ${before} earlier`, 90));
  for (const phase of phases) {
    const { icon, color } = PHASE_ICONS[phase.status];
    const ratio = phase.totalCount > 0 ? `${phase.doneCount}/${phase.totalCount}` : "";
    const name = fit(plainText(`${phase.numberLabel}  ${phase.title}`), width - 5 - ratio.length);
    const line = new Line().add("  ").add(icon, color).add(" ");
    lines.push((phase.status === "in_progress" ? line.add(name, 1) : line.add(name, 90)).add(" ").add(ratio, 90));
  }
  if (after > 0) lines.push(new Line().add(`  ${after} later`, 90));
  return lines;
}

function formatTokens(tokens: number): string {
  if (tokens < 1000) return String(tokens);
  return tokens < 1_000_000 ? `${Math.round(tokens / 1000)}k` : `${Number((tokens / 1_000_000).toFixed(1))}M`;
}

function renderContext(context: ContextUse, width: number): Line {
  const { percent, color } = describeContextUse(context);
  const line = new Line().add("  ").add("context  ", 90).add(`${percent}%`, ...(color === 90 ? [] : [color]));
  const amount = `  ${formatTokens(context.tokens)} of ${formatTokens(context.window)}`;
  return line.width + amount.length <= width ? line.add(amount, 90) : line;
}

function renderSection(title: string, text: string | undefined, width: number): Line[] {
  const plain = plainText(text ?? "");
  if (!plain) return [];
  return [new Line(), heading(title), ...wrap(plain, width - 2, 3).map((l) => new Line().add(`  ${l}`))];
}

/** What is known about the selected row, most urgent first. */
export function renderDetails(row: DashboardRow, width: number, now: number): Line[] {
  const { icon, color } = STATE_STYLE[row.state];
  const age = formatAge(row.since, now);
  const title = truncate(`${icon} ${HEADLINES[row.state] ?? STATE_LABEL[row.state]}`, width - age.length - 3);
  const lines = [new Line().add("▌ ", color).add(title, 1, color).to(width - age.length).add(age, color)];
  for (const text of wrap(plainText(row.detail), width - 2, 5)) lines.push(new Line().add("▌ ", color).add(text));
  if (row.state === "attention") lines.push(new Line().add("▌ ", color).add("⏎ opens the session to answer", 90));

  const ws = row.workstream;
  if (ws) {
    lines.push(new Line(), ...renderPlan(ws, width));
    lines.push(...renderSection("Next", ws.nextAction, width));
    const latest = ws.latestStatus;
    if (latest) lines.push(...renderSection(`Last update ${plainText(latest.date)}`, latest.title || latest.body, width));
  }

  const card = row.card;
  if (card) {
    const facts: Array<[string, string | undefined]> = [
      ["prompt", card.activity],
      ["model", card.model],
      ["branch", card.branch],
      ["folder", row.folder],
      ["running", card.status === "exited" ? undefined : formatAge(card.startedAt, now)],
    ];
    lines.push(new Line(), heading("Session"));
    if (card.context) lines.push(renderContext(card.context, width));
    for (const [name, value] of facts) {
      if (value) lines.push(new Line().add("  ").add(name.padEnd(9), 90).add(truncate(plainText(value), width - 11)));
    }
  }
  return lines;
}
