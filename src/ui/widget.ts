import type { ExtensionUIContext, Theme } from "@earendil-works/pi-coding-agent";
import {
  truncateToWidth,
  type TUI,
  type TuiMouseEvent,
  type TuiMouseEventResult,
} from "@earendil-works/pi-tui";
import type { Workstream } from "../core/schema/model.ts";
import { countWarningOrErrorDrift } from "../core/schema/validator.ts";
import type { WorkstreamSessionStore } from "../state/session.ts";

export const WORKSTREAM_WIDGET_KEY = "pi-workstream-hud";
const HEADING_ROW = 0;

export function renderProgressBar(percent: number, width = 10): string {
  const clamped = Math.max(0, Math.min(100, percent));
  const filled = Math.round((clamped / 100) * width);
  const empty = Math.max(0, width - filled);
  return `${"█".repeat(filled)}${"░".repeat(empty)}`;
}

export function renderWorkstreamWidgetLines(
  ws: Workstream,
  options: {
    expanded: boolean;
    unsyncedCodeEdits: number;
    trackerDriftCount: number;
    reviewCommentCount?: number;
    activeSessionCount?: number;
    hasSideAgent?: boolean;
    toggleShortcutHint?: string;
    width: number;
    theme: Theme;
  },
): string[] {
  const {
    expanded,
    unsyncedCodeEdits,
    trackerDriftCount,
    reviewCommentCount = 0,
    activeSessionCount = 0,
    hasSideAgent = false,
    toggleShortcutHint = "Alt+Shift+W",
    width,
    theme,
  } = options;
  const bar = renderProgressBar(ws.progress.percent, 10);
  const caret = expanded ? "▾" : "▸";
  const phaseRatio =
    ws.progress.totalPhases > 0
      ? `${ws.progress.completedPhases}/${ws.progress.totalPhases} phases`
      : ws.lifecycle;
  const taskRatio =
    ws.progress.totalTasks > 0
      ? `(${ws.progress.doneTasks}/${ws.progress.totalTasks})`
      : `(${ws.progress.percent}%)`;

  const parentTag = ws.tracker?.parent ? ` ${theme.fg("muted", `[${ws.tracker.parent}]`)}` : "";
  const driftCount = countWarningOrErrorDrift(ws);
  const badges: string[] = [];
  if (activeSessionCount > 1 || hasSideAgent) {
    badges.push(theme.fg("accent", `${hasSideAgent ? "⚡" : "◉"}${activeSessionCount}`));
  }
  if (driftCount > 0) badges.push(theme.fg("warning", `⚠${driftCount}`));
  if (trackerDriftCount > 0) badges.push(theme.fg("warning", `⇅${trackerDriftCount}`));
  if (reviewCommentCount > 0) badges.push(theme.fg("accent", `✎${reviewCommentCount}`));
  if (unsyncedCodeEdits >= 3) badges.push(theme.fg("warning", "● unsynced"));

  const currentPhaseSummary = ws.progress.currentPhase
    ? `P${ws.progress.currentPhase.numberLabel}: ${ws.progress.currentPhase.title}`
    : ws.lifecycle;

  const badgeText = badges.length > 0 ? `  ${badges.join(" ")}` : "";
  const hint = toggleShortcutHint ? theme.fg("dim", ` (${toggleShortcutHint})`) : "";

  const headerLine = [
    theme.fg("accent", `${caret} `),
    theme.bold(ws.slug),
    parentTag,
    " ",
    theme.fg(ws.progress.percent === 100 ? "success" : "accent", `[${bar}]`),
    " ",
    theme.fg("text", `${phaseRatio} ${taskRatio}`),
    expanded ? "" : `  ${theme.fg("muted", currentPhaseSummary)}`,
    badgeText,
    hint,
  ].join("");

  if (!expanded) {
    return [truncateToWidth(headerLine, width)];
  }

  const lines: string[] = [truncateToWidth(headerLine, width)];

  // Row 2: Compact horizontal phase ribbon
  if (ws.phases.length > 0) {
    const chips = ws.phases.map((p) => {
      if (p.status === "completed") return theme.fg("success", `✓ P${p.numberLabel}`);
      if (p.status === "in_progress") return theme.fg("accent", theme.bold(`● P${p.numberLabel}`));
      if (p.status === "blocked") return theme.fg("error", `✖ P${p.numberLabel}`);
      return theme.fg("dim", `○ P${p.numberLabel}`);
    });
    const updatedTag = ws.updated ? theme.fg("dim", `  updated ${ws.updated}`) : "";
    lines.push(truncateToWidth(`  ${chips.join("  ")}${updatedTag}`, width));
  }

  // Row 3..N: Active phase open tasks (up to 3 items to keep widget compact)
  const current = ws.progress.currentPhase;
  if (current) {
    const ratio = current.totalCount > 0 ? ` (${current.doneCount}/${current.totalCount})` : "";
    let statusColor: "success" | "error" | "accent" = "accent";
    if (current.status === "completed") {
      statusColor = "success";
    } else if (current.status === "blocked") {
      statusColor = "error";
    }
    lines.push(
      truncateToWidth(
        `  ${theme.fg(statusColor, `Phase ${current.numberLabel} — ${current.title}`)}${theme.fg("muted", ratio)}`,
        width,
      ),
    );
    const openTasks = current.tasks.filter((t) => !t.checked);
    const shown = openTasks.slice(0, 3);
    for (const task of shown) {
      const idPrefix = task.id ? `${theme.fg("dim", task.id)} ` : "";
      lines.push(truncateToWidth(`    ${theme.fg("muted", "☐")} ${idPrefix}${task.text}`, width));
    }
    if (openTasks.length > shown.length) {
      lines.push(
        truncateToWidth(
          `    ${theme.fg("dim", `… +${openTasks.length - shown.length} more open item(s) (/ws for full plan)`)}`,
          width,
        ),
      );
    }
  }

  // Next action line
  if (ws.nextAction) {
    lines.push(
      truncateToWidth(`  ${theme.fg("accent", "Next:")} ${theme.fg("text", ws.nextAction)}`, width),
    );
  }

  // First drift warning if present
  const firstWarn = ws.drift.find((d) => d.severity === "error" || d.severity === "warning");
  if (firstWarn) {
    lines.push(
      truncateToWidth(
        `  ${theme.fg("warning", `⚠ ${firstWarn.file}:`)} ${theme.fg("muted", firstWarn.message)}`,
        width,
      ),
    );
  }

  return lines;
}

export class WorkstreamWidgetController {
  private uiCtx: ExtensionUIContext | undefined;
  private tui: TUI | undefined;
  private registered = false;
  private expanded = false;
  private placement: "belowEditor" | "aboveEditor" = "belowEditor";
  private readonly store: WorkstreamSessionStore;
  private readonly toggleShortcutHint: string;

  constructor(store: WorkstreamSessionStore, toggleShortcutHint = "Alt+Shift+W") {
    this.store = store;
    this.toggleShortcutHint = toggleShortcutHint;
  }

  setUICtx(ctx: ExtensionUIContext | undefined, placement: "belowEditor" | "aboveEditor" = "belowEditor"): void {
    if (ctx !== this.uiCtx || placement !== this.placement) {
      if (this.uiCtx && this.registered) {
        this.uiCtx.setWidget(WORKSTREAM_WIDGET_KEY, undefined);
      }
      this.uiCtx = ctx;
      this.placement = placement;
      this.registered = false;
      this.tui = undefined;
    }
  }

  toggleExpanded(): void {
    this.expanded = !this.expanded;
    this.update();
  }

  isExpanded(): boolean {
    return this.expanded;
  }

  update(): void {
    if (!this.uiCtx) return;
    const snap = this.store.getSnapshot();
    const ws = snap.activeWorkstream;

    if (!ws) {
      if (this.registered) {
        this.uiCtx.setWidget(WORKSTREAM_WIDGET_KEY, undefined);
        this.registered = false;
        this.tui = undefined;
      }
      return;
    }

    const desiredPlacement = snap.config?.widgetPlacement ?? this.placement;
    if (desiredPlacement !== this.placement && this.registered) {
      this.uiCtx.setWidget(WORKSTREAM_WIDGET_KEY, undefined);
      this.registered = false;
      this.tui = undefined;
    }
    this.placement = desiredPlacement;

    if (this.registered) {
      this.tui?.requestRender();
    } else {
      this.uiCtx.setWidget(
        WORKSTREAM_WIDGET_KEY,
        (tui, factoryTheme) => {
          this.tui = tui;
          return {
            render: (width: number) => {
              const latest = this.store.getSnapshot();
              if (!latest.activeWorkstream) return [];
              const trackerDriftCount = this.store.trackers.getCachedDrift(latest.activeWorkstream).length;
              const activeSessions = this.store.getPresenceBySlug().get(latest.activeWorkstream.slug) ?? [];
              return renderWorkstreamWidgetLines(latest.activeWorkstream, {
                expanded: this.expanded,
                unsyncedCodeEdits: latest.unsyncedCodeEdits,
                trackerDriftCount,
                reviewCommentCount: latest.reviewCommentCount,
                activeSessionCount: activeSessions.length,
                hasSideAgent: activeSessions.some((e) => e.kind === "side-agent"),
                toggleShortcutHint: this.toggleShortcutHint,
                width,
                theme: this.uiCtx?.theme ?? factoryTheme,
              });
            },
            invalidate: () => {
              // Stateless render; reads live snapshot and theme on every frame.
            },
            handleMouse: (event: TuiMouseEvent): TuiMouseEventResult | undefined => {
              if (event.type !== "click" || event.button !== "left") return undefined;
              if (event.shift || event.alt || event.ctrl) return undefined;
              if (event.y !== HEADING_ROW) return undefined;
              this.toggleExpanded();
              return { handled: true };
            },
          };
        },
        { placement: this.placement },
      );
      this.registered = true;
    }
  }

  clear(): void {
    if (this.uiCtx && this.registered) {
      this.uiCtx.setWidget(WORKSTREAM_WIDGET_KEY, undefined);
    }
    this.registered = false;
    this.tui = undefined;
  }
}
