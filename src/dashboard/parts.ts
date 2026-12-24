import { homedir } from "node:os";
import type { RowState } from "./model.ts";
import { Line } from "./text.ts";

/** The 16 basic colors, so that the terminal's theme decides how they look. */
export const STATE_STYLE: Record<RowState, { icon: string; label: string; color: number }> = {
  attention: { icon: "◆", label: "waiting", color: 33 },
  error: { icon: "✖", label: "error", color: 31 },
  failed: { icon: "✖", label: "failed", color: 31 },
  finished: { icon: "✓", label: "finished", color: 36 },
  working: { icon: "●", label: "working", color: 32 },
  starting: { icon: "◌", label: "starting", color: 36 },
  idle: { icon: "○", label: "idle", color: 39 },
  exited: { icon: "✖", label: "crashed", color: 35 },
  stopped: { icon: "·", label: "stopped", color: 90 },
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
