import { homedir } from "node:os";
import type { ContextUse } from "../core/status/cards.ts";
import type { RowState } from "./model.ts";
import { Line } from "./text.ts";

/** The 16 basic colors, so that the terminal's theme decides how they look. */
export const STATE_STYLE: Record<RowState, { icon: string; color: number }> = {
  attention: { icon: "◆", color: 33 },
  error: { icon: "✖", color: 31 },
  failed: { icon: "✖", color: 31 },
  finished: { icon: "✓", color: 36 },
  working: { icon: "●", color: 32 },
  starting: { icon: "◌", color: 36 },
  idle: { icon: "○", color: 39 },
  exited: { icon: "✖", color: 35 },
  stopped: { icon: "·", color: 90 },
};

export function formatAge(since: number | undefined, now: number): string {
  if (since === undefined) return "";
  const minutes = Math.max(0, Math.floor((now - since) / 60_000));
  if (minutes < 1) return "now";
  if (minutes < 60) return `${minutes}m`;
  if (minutes < 60 * 24) return `${Math.floor(minutes / 60)}h`;
  return `${Math.floor(minutes / (60 * 24))}d`;
}

export function shortenHome(path: string): string {
  const home = homedir();
  return path === home || path.startsWith(`${home}/`) ? `~${path.slice(home.length)}` : path;
}

export function progressBar(done: number, total: number, width: number, color: number): Line {
  const filled = total > 0 ? Math.round((done / total) * width) : 0;
  const line = new Line();
  if (filled > 0) line.add("━".repeat(filled), color);
  if (filled < width) line.add("─".repeat(width - filled), 90);
  return line;
}

/** With the limits and colors of Pi's own footer. */
export function describeContextUse({ tokens, window }: ContextUse): { percent: number; isHigh: boolean; color: number } {
  const percent = Math.round((tokens / window) * 100);
  return { percent, isHigh: percent > 70, color: percent > 90 ? 31 : percent > 70 ? 33 : 90 };
}
