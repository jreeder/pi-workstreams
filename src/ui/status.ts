import { basename } from "node:path";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { Workstream } from "../core/schema/model.ts";
import { countWarningOrErrorDrift } from "../core/schema/validator.ts";
import type { SessionStoreSnapshot, WorkstreamSessionStore } from "../state/session.ts";

export const WORKSTREAM_STATUS_KEY = "workstream";

export function formatFooterBadge(
  ws: Workstream | null,
  hasConfig: boolean,
  trackerDriftCount: number,
  theme: ExtensionContext["ui"]["theme"],
  reviewCommentCount = 0,
): string | undefined {
  if (!ws) {
    if (!hasConfig) return undefined;
    return theme.fg("dim", "◇ ws: none");
  }

  const shortSlug = ws.slug.length > 26 ? `${ws.slug.slice(0, 23)}…` : ws.slug;
  const parentTag = ws.tracker?.parent ? ` [${ws.tracker.parent}]` : "";
  const phaseNum = ws.progress.currentPhase ? `P${ws.progress.currentPhase.numberLabel}` : ws.lifecycle;
  let ratio = `${ws.progress.percent}%`;
  if (ws.progress.totalTasks > 0) {
    ratio = `${ws.progress.doneTasks}/${ws.progress.totalTasks}`;
  } else if (ws.progress.totalPhases > 0) {
    ratio = `${ws.progress.completedPhases}/${ws.progress.totalPhases}p`;
  }

  const allDone =
    ws.progress.totalPhases > 0 &&
    ws.progress.completedPhases === ws.progress.totalPhases &&
    (ws.progress.totalTasks === 0 || ws.progress.doneTasks === ws.progress.totalTasks);

  const driftCount = countWarningOrErrorDrift(ws);
  const parts: string[] = [
    theme.fg("accent", `◈ ${shortSlug}`),
    parentTag ? theme.fg("muted", parentTag) : "",
    theme.fg("dim", " · "),
    allDone ? theme.fg("success", `${phaseNum} ${ratio} ✓`) : theme.fg("text", `${phaseNum} ${ratio}`),
  ];

  if (driftCount > 0) {
    parts.push(theme.fg("warning", ` ⚠${driftCount}`));
  }
  if (trackerDriftCount > 0) {
    parts.push(theme.fg("warning", ` ⇅${trackerDriftCount}`));
  }

  if (reviewCommentCount > 0) {
    parts.push(theme.fg("accent", ` ✎${reviewCommentCount}`));
  }

  return parts.join("");
}

export function formatTerminalTitle(ws: Workstream | null, cwd: string): string {
  const repo = basename(cwd) || "pi";
  if (!ws) return `pi · ${repo}`;
  return `pi · ${repo} [${ws.slug}]`;
}

export function applyWorkstreamStatusAndTitle(
  ctx: ExtensionContext,
  store: WorkstreamSessionStore,
  snap: SessionStoreSnapshot = store.getSnapshot(),
): void {
  if (!ctx.hasUI) return;
  const trackerDriftCount = snap.activeWorkstream
    ? store.trackers.getCachedDrift(snap.activeWorkstream).length
    : 0;
  const badge = formatFooterBadge(
    snap.activeWorkstream,
    Boolean(snap.config),
    trackerDriftCount,
    ctx.ui.theme,
    snap.reviewCommentCount,
  );
  ctx.ui.setStatus(WORKSTREAM_STATUS_KEY, badge);
  if (snap.activeWorkstream) {
    ctx.ui.setTitle(formatTerminalTitle(snap.activeWorkstream, ctx.cwd));
  }
}
