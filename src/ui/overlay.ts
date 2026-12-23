import { existsSync, readFileSync } from "node:fs";
import type {
  ExtensionAPI,
  ExtensionCommandContext,
  ExtensionContext,
  Theme,
} from "@earendil-works/pi-coding-agent";
import {
  Key,
  matchesKey,
  truncateToWidth,
  visibleWidth,
  type Component,
  type TUI,
} from "@earendil-works/pi-tui";
import { saveProjectWorkstreamsRoot, slugify } from "../core/config.ts";
import type { RemoteIssue, TrackerDrift, Workstream, WorkstreamTask } from "../core/schema/model.ts";
import { countWarningOrErrorDrift } from "../core/schema/validator.ts";
import {
  appendStatusLog,
  createWorkstream,
  importRemoteChildrenToWorkstream,
  initWorkstreamsRoot,
  migrateWorkstreamToV1,
  reconcileRemoteDoneTasks,
  setPlanTaskChecked,
  syncWorkstreamDocs,
} from "../core/schema/writer.ts";
import { formatPresenceLabel, type PresenceEntry } from "../core/presence.ts";
import type { WorkstreamSessionStore } from "../state/session.ts";
import {
  collectWorkstreamIssueIds,
  draftStatusComment,
  type TrackerRuntime,
} from "../core/trackers/types.ts";
import { openAllProjectsDashboard } from "./all-projects.ts";
import { archiveAndCleanUp, describeArchive } from "./archive.ts";
import { userDialogs } from "./dialogs.ts";
import { startFromPi } from "./start.ts";
import { renderProgressBar } from "./widget.ts";

type ListScope = "active" | "completed";
type DetailTab = "plan" | "status" | "context" | "handoff" | "issues";

type OverlayAction =
  | { type: "close" }
  | { type: "bind"; slug: string }
  | { type: "detach" }
  | { type: "new" }
  | { type: "set_root" }
  | { type: "all_projects" }
  | { type: "log"; slug: string }
  | { type: "sync"; slug: string }
  | { type: "migrate"; slug: string }
  | { type: "archive"; slug: string }
  | { type: "start"; slug: string }
  | { type: "pull"; slug: string }
  | { type: "publish"; slug: string }
  | { type: "create_issue"; slug: string }
  | { type: "handoff_agent"; slug: string };

export interface FlatTaskRow {
  phaseLabel: string;
  task: WorkstreamTask;
  lineIndex: number;
  phaseHeadingLineIndex: number;
}

export interface DriftActionRow {
  drift: TrackerDrift;
  lineIndex: number;
}

export interface DetailTabRenderOptions {
  selectedTaskIdx: number;
  selectedDriftIdx?: number;
  focusPane: "list" | "detail";
  cachedIssues: ReadonlyMap<string, RemoteIssue>;
  trackerDriftCount?: number;
  trackerDrifts?: TrackerDrift[];
  presence?: PresenceEntry[];
  currentSessionId?: string | null;
}

export interface DetailTabRenderResult {
  lines: string[];
  tasks: FlatTaskRow[];
  driftRows: DriftActionRow[];
  selectedLineIndex: number | null;
  selectedContextStartLine: number | null;
}

export function computeViewportScroll(options: {
  currentScroll: number;
  totalLines: number;
  viewportRows: number;
  focusLineIndex: number | null;
  contextStartLine?: number | null;
}): number {
  const rows = Math.max(1, options.viewportRows);
  const maxScroll = Math.max(0, options.totalLines - rows);
  let scroll = Math.max(0, Math.min(options.currentScroll, maxScroll));

  const focus = options.focusLineIndex;
  if (focus !== null && focus >= 0 && focus < options.totalLines) {
    const ctxStart = options.contextStartLine;
    const hasNearbyContext =
      ctxStart !== null &&
      ctxStart !== undefined &&
      ctxStart >= 0 &&
      ctxStart <= focus &&
      focus - ctxStart <= 2;
    const topAnchor = hasNearbyContext ? ctxStart : focus;
    if (topAnchor < scroll) {
      scroll = topAnchor;
    }
    if (focus >= scroll + rows) {
      scroll = focus - rows + 1;
    }
    scroll = Math.max(0, Math.min(scroll, maxScroll));
  }

  return scroll;
}

function renderDetailDivider(
  width: number,
  scroll: number,
  viewportRows: number,
  totalLines: number,
  theme: Theme,
): string {
  if (totalLines <= viewportRows) {
    return theme.fg("border", "─".repeat(Math.max(1, width)));
  }
  const firstVisible = scroll + 1;
  const lastVisible = Math.min(totalLines, scroll + viewportRows);
  const arrows = `${scroll > 0 ? "↑" : ""}${scroll + viewportRows < totalLines ? "↓" : ""}`;
  const label = ` ${firstVisible}-${lastVisible}/${totalLines}${arrows ? ` ${arrows}` : ""} `;
  const ruleLen = Math.max(1, width - visibleWidth(label));
  return truncateToWidth(`${theme.fg("border", "─".repeat(ruleLen))}${theme.fg("dim", label)}`, width);
}

function padRightVisible(text: string, targetWidth: number): string {
  const clipped = truncateToWidth(text, targetWidth);
  const w = visibleWidth(clipped);
  return w < targetWidth ? `${clipped}${" ".repeat(targetWidth - w)}` : clipped;
}

function wrapPlainText(text: string, maxWidth: number): string[] {
  if (maxWidth <= 4) return [text.slice(0, Math.max(1, maxWidth))];
  const out: string[] = [];
  for (const rawLine of text.replace(/\r\n/g, "\n").split("\n")) {
    if (rawLine.length <= maxWidth) {
      out.push(rawLine);
      continue;
    }
    let remaining = rawLine;
    while (remaining.length > maxWidth) {
      let cut = remaining.lastIndexOf(" ", maxWidth);
      if (cut < Math.floor(maxWidth * 0.4)) cut = maxWidth;
      out.push(remaining.slice(0, cut));
      remaining = remaining.slice(cut).trimStart();
    }
    if (remaining.length > 0) out.push(remaining);
  }
  return out;
}

function readPreviewLines(filePath: string, maxLines: number): string[] {
  if (!existsSync(filePath)) return ["(file does not exist)"];
  try {
    const raw = readFileSync(filePath, "utf8").replace(/\r\n/g, "\n");
    return raw.split("\n").slice(0, maxLines);
  } catch {
    return ["(unable to read file)"];
  }
}

function renderPlanTab(
  ws: Workstream,
  width: number,
  theme: Theme,
  options: DetailTabRenderOptions,
): DetailTabRenderResult {
  const lines: string[] = [];
  const tasks: FlatTaskRow[] = [];
  let selectedLineIndex: number | null = null;
  let selectedContextStartLine: number | null = null;

  if (ws.phases.length === 0) {
    lines.push(theme.fg("muted", "No phases or checklist tasks parsed from plan.md."));
  } else {
    for (const phase of ws.phases) {
      let icon = theme.fg("dim", "○");
      if (phase.status === "completed") icon = theme.fg("success", "✓");
      else if (phase.status === "in_progress") icon = theme.fg("accent", "●");
      else if (phase.status === "blocked") icon = theme.fg("error", "✖");

      const ratio = phase.totalCount > 0 ? ` (${phase.doneCount}/${phase.totalCount})` : "";
      const phaseHeadingLineIndex = lines.length;
      lines.push(
        truncateToWidth(
          `${icon} ${theme.bold(`Phase ${phase.numberLabel} — ${phase.title}`)}${theme.fg("muted", ratio)}`,
          width,
        ),
      );
      for (const task of phase.tasks) {
        const rowIdx = tasks.length;
        const lineIndex = lines.length;
        tasks.push({ phaseLabel: `P${phase.numberLabel}`, task, lineIndex, phaseHeadingLineIndex });
        const isSelected = options.focusPane === "detail" && rowIdx === options.selectedTaskIdx;
        if (isSelected) {
          selectedLineIndex = lineIndex;
          selectedContextStartLine = phaseHeadingLineIndex;
        }
        const cursor = isSelected ? theme.fg("accent", "▸ ") : "  ";
        const box = task.checked ? theme.fg("success", "☑") : theme.fg("muted", "☐");
        const idBit = task.id ? `${theme.fg("dim", task.id)} ` : "";
        const taskText = task.checked
          ? theme.fg("dim", theme.strikethrough(task.text))
          : theme.fg("text", task.text);
        lines.push(truncateToWidth(`  ${cursor}${box} ${idBit}${taskText}`, width));
      }
    }
  }

  if (ws.drift.length > 0) {
    lines.push("");
    lines.push(theme.fg("warning", theme.bold("Validation & Drift:")));
    for (const d of ws.drift.slice(0, 6)) {
      let color: "error" | "warning" | "dim" = "dim";
      if (d.severity === "error") color = "error";
      else if (d.severity === "warning") color = "warning";
      lines.push(truncateToWidth(`  ${theme.fg(color, `[${d.severity}]`)} ${d.file}: ${d.message}`, width));
    }
  }

  return { lines, tasks, driftRows: [], selectedLineIndex, selectedContextStartLine };
}

function renderStatusTab(ws: Workstream, width: number, theme: Theme): DetailTabRenderResult {
  const lines: string[] = [];
  if (ws.recentStatusEntries.length === 0) {
    lines.push(theme.fg("muted", "No dated entries found in status.md."));
  } else {
    for (const entry of [...ws.recentStatusEntries].reverse()) {
      lines.push(truncateToWidth(theme.fg("accent", theme.bold(`${entry.date} — ${entry.title}`)), width));
      for (const wrapped of wrapPlainText(entry.body, Math.max(10, width - 2)).slice(0, 12)) {
        lines.push(truncateToWidth(`  ${theme.fg("text", wrapped)}`, width));
      }
      lines.push("");
    }
  }
  return { lines, tasks: [], driftRows: [], selectedLineIndex: null, selectedContextStartLine: null };
}

function renderContextTab(
  ws: Workstream,
  width: number,
  theme: Theme,
  options: DetailTabRenderOptions,
): DetailTabRenderResult {
  const lines: string[] = [];
  const presence = options.presence ?? [];
  if (presence.length > 0) {
    lines.push(theme.fg("accent", theme.bold(`Active Sessions (${presence.length})`)));
    for (const entry of presence) {
      const icon = entry.kind === "side-agent" ? theme.fg("accent", "⚡") : theme.fg("success", "◉");
      const label = formatPresenceLabel(entry, options.currentSessionId);
      lines.push(truncateToWidth(`  ${icon} ${theme.fg("text", label)}`, width));
    }
    lines.push("");
  }
  if (ws.goalSummary) {
    lines.push(theme.fg("accent", theme.bold("Goal & Scope")));
    for (const w of wrapPlainText(ws.goalSummary, Math.max(10, width))) {
      lines.push(truncateToWidth(w, width));
    }
    lines.push("");
  }
  lines.push(theme.fg("dim", `File: ${ws.files.contextPath}`));
  lines.push("");
  for (const raw of readPreviewLines(ws.files.contextPath, 50)) {
    lines.push(truncateToWidth(theme.fg("muted", raw), width));
  }
  return { lines, tasks: [], driftRows: [], selectedLineIndex: null, selectedContextStartLine: null };
}

function renderHandoffTab(ws: Workstream, width: number, theme: Theme): DetailTabRenderResult {
  const lines: string[] = [];
  if (ws.nextAction) {
    lines.push(theme.fg("accent", theme.bold("Exact Next Action")));
    for (const w of wrapPlainText(ws.nextAction, Math.max(10, width))) {
      lines.push(truncateToWidth(w, width));
    }
    lines.push("");
  }
  if (ws.files.hasHandoff) {
    for (const raw of readPreviewLines(ws.files.handoffPath, 50)) {
      lines.push(truncateToWidth(theme.fg("muted", raw), width));
    }
  } else {
    lines.push(theme.fg("muted", "No handoff.md yet. Press 'h' to ask the agent to generate one."));
  }
  return { lines, tasks: [], driftRows: [], selectedLineIndex: null, selectedContextStartLine: null };
}

function formatDriftTag(drift: TrackerDrift, theme: Theme): string {
  if (drift.kind === "remote_done_local_open") return theme.fg("success", "[x:check]");
  if (drift.kind === "missing_local_child") return theme.fg("accent", "[i:import]");
  if (drift.kind === "local_done_remote_open") return theme.fg("warning", "[p:publish]");
  return theme.fg("dim", `[${drift.kind}]`);
}

function renderIssuesTab(
  ws: Workstream,
  width: number,
  theme: Theme,
  options: DetailTabRenderOptions,
): DetailTabRenderResult {
  const lines: string[] = [];
  const driftRows: DriftActionRow[] = [];
  let selectedLineIndex: number | null = null;
  let selectedContextStartLine: number | null = null;

  const ids = collectWorkstreamIssueIds(ws);
  const localIdSet = new Set(ids);
  if (ws.tracker) {
    const projectBit = ws.tracker.project ? ` (${ws.tracker.project})` : "";
    const parentBit = ws.tracker.parent ? ` · parent ${theme.bold(ws.tracker.parent)}` : "";
    lines.push(
      truncateToWidth(`${theme.fg("accent", "Tracker:")} ${ws.tracker.provider}${projectBit}${parentBit}`, width),
    );
    lines.push("");
  }

  if (ids.length === 0) {
    lines.push(theme.fg("muted", "No issues linked yet. Run `/ws link <ISSUE>` or press 'c' to create one."));
  } else {
    for (const id of ids) {
      const remote = options.cachedIssues.get(id);
      if (!remote) {
        lines.push(truncateToWidth(`  ${theme.bold(id)}  ${theme.fg("dim", "(not cached — press 'r' to pull)")}`, width));
        continue;
      }
      let statusColor: "success" | "accent" | "muted" = "muted";
      if (remote.statusCategory === "done") statusColor = "success";
      else if (remote.statusCategory === "in_progress") statusColor = "accent";
      lines.push(
        truncateToWidth(
          `  ${theme.bold(remote.id)}  ${theme.fg(statusColor, `[${remote.status}]`)}  ${remote.title}`,
          width,
        ),
      );
      if (remote.children && remote.children.length > 0) {
        for (const child of remote.children.slice(0, 12)) {
          const unlinkedTag = localIdSet.has(child.id) ? "" : theme.fg("warning", " (unlinked)");
          lines.push(
            truncateToWidth(
              `    └─ ${theme.fg("dim", child.id)} [${child.status}] ${child.title}${unlinkedTag}`,
              width,
            ),
          );
        }
      }
    }
  }

  const drifts = options.trackerDrifts ?? [];
  const driftCount = drifts.length > 0 ? drifts.length : (options.trackerDriftCount ?? 0);
  if (drifts.length > 0) {
    lines.push("");
    const sectionHeaderLine = lines.length;
    lines.push(theme.fg("warning", theme.bold(`Reconciliation & Drift (${drifts.length}):`)));
    const activeDriftIdx = options.selectedDriftIdx ?? 0;
    for (let i = 0; i < drifts.length; i++) {
      const drift = drifts[i]!;
      const lineIndex = lines.length;
      driftRows.push({ drift, lineIndex });
      const isSelected = options.focusPane === "detail" && i === activeDriftIdx;
      if (isSelected) {
        selectedLineIndex = lineIndex;
        selectedContextStartLine = i === 0 ? sectionHeaderLine : lineIndex;
      }
      const cursor = isSelected ? theme.fg("accent", "▸ ") : "  ";
      const tag = formatDriftTag(drift, theme);
      lines.push(truncateToWidth(`  ${cursor}${tag} ${theme.fg("text", drift.summary)}`, width));
    }
  } else if (driftCount > 0) {
    lines.push("");
    lines.push(theme.fg("warning", `⇅ ${driftCount} local/remote status mismatch(es) detected.`));
  }

  lines.push("");
  const doneCount = drifts.filter((d) => d.kind === "remote_done_local_open").length;
  const childCount = drifts.filter((d) => d.kind === "missing_local_child").length;
  const hintParts = ["r=pull", "p=publish", "c=create"];
  if (doneCount > 0) hintParts.unshift(`x=check done (${doneCount})`);
  if (childCount > 0) hintParts.unshift(`i=import child (${childCount})`);
  if (drifts.length > 0) hintParts.unshift("Space=apply selected");
  lines.push(truncateToWidth(theme.fg("dim", `Actions: ${hintParts.join("  ")}`), width));

  return { lines, tasks: [], driftRows, selectedLineIndex, selectedContextStartLine };
}

export function renderDetailTabContent(
  ws: Workstream,
  tab: DetailTab,
  width: number,
  theme: Theme,
  options: DetailTabRenderOptions,
): DetailTabRenderResult {
  if (tab === "plan") return renderPlanTab(ws, width, theme, options);
  if (tab === "status") return renderStatusTab(ws, width, theme);
  if (tab === "context") return renderContextTab(ws, width, theme, options);
  if (tab === "handoff") return renderHandoffTab(ws, width, theme);
  return renderIssuesTab(ws, width, theme, options);
}

export class WorkstreamDashboardComponent implements Component {
  private readonly tui: TUI;
  private readonly theme: Theme;
  private readonly store: WorkstreamSessionStore;
  private readonly done: (action: OverlayAction) => void;

  private scope: ListScope = "active";
  private tab: DetailTab = "plan";
  private focusPane: "list" | "detail" = "list";
  private selectedIndex = 0;
  private selectedTaskIdx = 0;
  private selectedDriftIdx = 0;
  private detailScroll = 0;
  private manualScrollOverride = false;
  private lastViewportRows = 13;
  private lastMaxScroll = 0;
  private statusNotice: string | null = null;
  private cachedTasks: FlatTaskRow[] = [];
  private cachedDrifts: DriftActionRow[] = [];

  constructor(
    tui: TUI,
    theme: Theme,
    store: WorkstreamSessionStore,
    done: (action: OverlayAction) => void,
  ) {
    this.tui = tui;
    this.theme = theme;
    this.store = store;
    this.done = done;

    const snap = store.getSnapshot();
    if (snap.boundSlug) {
      const bound = snap.workstreams.find((w) => w.slug === snap.boundSlug);
      if (bound) {
        this.scope = bound.dirState;
        const scoped = this.getScopedList();
        const idx = scoped.findIndex((w) => w.slug === snap.boundSlug);
        if (idx >= 0) this.selectedIndex = idx;
      }
    }
  }

  private getScopedList(): Workstream[] {
    return this.store.getSnapshot().workstreams.filter((w) => w.dirState === this.scope);
  }

  private getSelectedWorkstream(): Workstream | null {
    const list = this.getScopedList();
    if (list.length === 0) return null;
    this.selectedIndex = Math.max(0, Math.min(this.selectedIndex, list.length - 1));
    return list[this.selectedIndex] ?? null;
  }

  private getVisibleTabs(ws: Workstream | null): DetailTab[] {
    const base: DetailTab[] = ["plan", "status", "context", "handoff"];
    if (ws && (ws.tracker || ws.links.length > 0 || ws.inlineIssueKeys.length > 0)) {
      base.push("issues");
    }
    return base;
  }

  private resetDetailNavigation(): void {
    this.selectedTaskIdx = 0;
    this.selectedDriftIdx = 0;
    this.detailScroll = 0;
    this.manualScrollOverride = false;
  }

  invalidate(): void {
    // Stateless render reading store snapshot directly
  }

  private async toggleSelectedTask(): Promise<void> {
    const ws = this.getSelectedWorkstream();
    const row = this.cachedTasks[this.selectedTaskIdx];
    if (!ws || !row) return;
    try {
      const res = await setPlanTaskChecked(ws, { lineNumber: row.task.lineNumber }, "toggle");
      this.store.clearUnsyncedCounter();
      this.store.refreshFromDisk(true);
      this.statusNotice = `${res.checked ? "Checked" : "Unchecked"} ${row.task.id ?? `L${row.task.lineNumber}`}`;
    } catch (err) {
      this.statusNotice = `Error: ${err instanceof Error ? err.message : String(err)}`;
    }
    this.tui.requestRender();
  }

  private async reconcileDoneTasks(target: "selected" | "all"): Promise<void> {
    const snap = this.store.getSnapshot();
    const ws = this.getSelectedWorkstream();
    if (!snap.config || !ws) return;

    const allDrifts = this.store.trackers.getCachedDrift(ws);
    const selectedRow = this.cachedDrifts[this.selectedDriftIdx];
    let toApply: TrackerDrift[];
    if (target === "selected" && selectedRow?.drift.kind === "remote_done_local_open") {
      toApply = [selectedRow.drift];
    } else {
      toApply = allDrifts.filter((d) => d.kind === "remote_done_local_open");
    }

    if (toApply.length === 0) {
      this.statusNotice = "No remote-Done / local-open tasks to check off.";
      this.tui.requestRender();
      return;
    }

    try {
      const res = await reconcileRemoteDoneTasks(snap.config, ws, toApply);
      this.store.clearUnsyncedCounter();
      this.store.refreshFromDisk(true);
      const ids = res.checkedTasks.map((c) => c.taskId ?? c.issueId).join(", ");
      this.statusNotice =
        res.checkedTasks.length > 0
          ? `Checked ${res.checkedTasks.length} task(s) from remote Done: ${ids}`
          : "All remote-Done tasks are already checked locally.";
    } catch (err) {
      this.statusNotice = `Reconcile error: ${err instanceof Error ? err.message : String(err)}`;
    }
    this.tui.requestRender();
  }

  private async importMissingChildren(target: "selected" | "all"): Promise<void> {
    const snap = this.store.getSnapshot();
    const ws = this.getSelectedWorkstream();
    if (!snap.config || !ws) return;

    const allDrifts = this.store.trackers.getCachedDrift(ws);
    const selectedRow = this.cachedDrifts[this.selectedDriftIdx];
    let children: RemoteIssue[];
    if (target === "selected" && selectedRow?.drift.kind === "missing_local_child") {
      children = [selectedRow.drift.remoteIssue];
    } else {
      children = allDrifts
        .filter((d) => d.kind === "missing_local_child")
        .map((d) => d.remoteIssue);
    }

    if (children.length === 0) {
      this.statusNotice = "No unlinked Epic children to import (press 'r' to pull first).";
      this.tui.requestRender();
      return;
    }

    try {
      const res = await importRemoteChildrenToWorkstream(snap.config, ws, children);
      this.store.clearUnsyncedCounter();
      this.store.refreshFromDisk(true);
      const ids = res.imported.map((item) => item.issueId).join(", ");
      this.statusNotice =
        res.imported.length > 0
          ? `Imported ${res.imported.length} child issue(s) into plan.md: ${ids}`
          : "Selected child issue(s) already present in plan.md.";
    } catch (err) {
      this.statusNotice = `Import error: ${err instanceof Error ? err.message : String(err)}`;
    }
    this.tui.requestRender();
  }

  private moveDetailCursor(delta: number): void {
    if (this.tab === "plan" && this.cachedTasks.length > 0) {
      this.movePlanCursor(delta);
      return;
    }
    if (this.tab === "issues" && this.cachedDrifts.length > 0) {
      this.moveIssuesCursor(delta);
      return;
    }
    this.detailScroll = Math.max(0, this.detailScroll + delta);
  }

  private movePlanCursor(delta: number): void {
    const lastIdx = this.cachedTasks.length - 1;
    const lastTask = this.cachedTasks[lastIdx];
    const minScrollForLast = lastTask
      ? Math.max(0, lastTask.lineIndex - this.lastViewportRows + 1)
      : 0;

    if (delta < 0) {
      if (this.manualScrollOverride && this.selectedTaskIdx === lastIdx && this.detailScroll > minScrollForLast) {
        this.detailScroll = Math.max(minScrollForLast, this.detailScroll + delta);
        if (this.detailScroll <= minScrollForLast) this.manualScrollOverride = false;
      } else {
        this.manualScrollOverride = false;
        this.selectedTaskIdx = Math.max(0, this.selectedTaskIdx + delta);
      }
      return;
    }

    if (this.selectedTaskIdx < lastIdx) {
      this.selectedTaskIdx = Math.min(lastIdx, this.selectedTaskIdx + delta);
      this.manualScrollOverride = false;
    } else if (this.detailScroll < this.lastMaxScroll) {
      this.detailScroll = Math.min(this.lastMaxScroll, this.detailScroll + delta);
      this.manualScrollOverride = true;
    }
  }

  private moveIssuesCursor(delta: number): void {
    const lastIdx = this.cachedDrifts.length - 1;
    if (delta < 0) {
      if (this.selectedDriftIdx > 0) {
        this.selectedDriftIdx = Math.max(0, this.selectedDriftIdx + delta);
        this.manualScrollOverride = false;
      } else if (this.detailScroll > 0) {
        this.detailScroll = Math.max(0, this.detailScroll + delta);
        this.manualScrollOverride = true;
      }
      return;
    }

    if (this.selectedDriftIdx < lastIdx) {
      this.selectedDriftIdx = Math.min(lastIdx, this.selectedDriftIdx + delta);
      this.manualScrollOverride = false;
    } else if (this.detailScroll < this.lastMaxScroll) {
      this.detailScroll = Math.min(this.lastMaxScroll, this.detailScroll + delta);
      this.manualScrollOverride = true;
    }
  }

  private handleBoundaryKey(toEnd: boolean, listLen: number): void {
    if (this.focusPane === "list") {
      if (listLen > 0) {
        this.selectedIndex = toEnd ? listLen - 1 : 0;
        this.resetDetailNavigation();
      }
      return;
    }
    if (this.tab === "plan" && this.cachedTasks.length > 0) {
      this.selectedTaskIdx = toEnd ? this.cachedTasks.length - 1 : 0;
      if (!toEnd) this.detailScroll = 0;
      this.manualScrollOverride = false;
      return;
    }
    if (this.tab === "issues" && this.cachedDrifts.length > 0) {
      this.selectedDriftIdx = toEnd ? this.cachedDrifts.length - 1 : 0;
      if (!toEnd) this.detailScroll = 0;
      this.manualScrollOverride = false;
      return;
    }
    this.detailScroll = toEnd ? this.lastMaxScroll : 0;
  }

  private handleSpaceAction(ws: Workstream | null): boolean {
    if (this.tab === "plan" && this.cachedTasks.length > 0) {
      if (this.focusPane === "list") {
        this.focusPane = "detail";
        this.tui.requestRender();
        return true;
      }
      void this.toggleSelectedTask();
      return true;
    }
    if (this.tab === "issues" && this.cachedDrifts.length > 0) {
      if (this.focusPane === "list") {
        this.focusPane = "detail";
        this.tui.requestRender();
        return true;
      }
      const row = this.cachedDrifts[this.selectedDriftIdx];
      if (!row) return true;
      if (row.drift.kind === "remote_done_local_open") {
        void this.reconcileDoneTasks("selected");
      } else if (row.drift.kind === "missing_local_child") {
        void this.importMissingChildren("selected");
      } else if (row.drift.kind === "local_done_remote_open" && ws) {
        this.done({ type: "publish", slug: ws.slug });
      }
      return true;
    }
    return false;
  }

  private handleShortcutKey(data: string, ws: Workstream | null): boolean {
    if (this.tab === "issues" && ws) {
      if (data === "x") {
        void this.reconcileDoneTasks(this.focusPane === "detail" ? "selected" : "all");
        return true;
      }
      if (data === "X") {
        void this.reconcileDoneTasks("all");
        return true;
      }
      if (data === "i") {
        void this.importMissingChildren(this.focusPane === "detail" ? "selected" : "all");
        return true;
      }
      if (data === "I") {
        void this.importMissingChildren("all");
        return true;
      }
    }

    if (data === "d") {
      this.done({ type: "detach" });
      return true;
    }
    if (data === "R") {
      this.done({ type: "set_root" });
      return true;
    }
    if (data === "A") {
      this.done({ type: "all_projects" });
      return true;
    }
    if (data === "n") {
      this.done({ type: "new" });
      return true;
    }
    if (!ws) return false;

    const map: Record<string, OverlayAction> = {
      l: { type: "log", slug: ws.slug },
      s: { type: "sync", slug: ws.slug },
      m: { type: "migrate", slug: ws.slug },
      h: { type: "handoff_agent", slug: ws.slug },
      r: { type: "pull", slug: ws.slug },
      p: { type: "publish", slug: ws.slug },
      c: { type: "create_issue", slug: ws.slug },
    };
    if (data === "a" && ws.dirState === "active") {
      this.done({ type: "archive", slug: ws.slug });
      return true;
    }
    if (data === "o" && ws.dirState === "active") {
      this.done({ type: "start", slug: ws.slug });
      return true;
    }
    const matched = map[data];
    if (matched) {
      this.done(matched);
      return true;
    }
    return false;
  }

  handleInput(data: string): void {
    const list = this.getScopedList();
    const ws = this.getSelectedWorkstream();

    if (matchesKey(data, Key.escape) || data === "q") {
      this.done({ type: "close" });
      return;
    }

    if (matchesKey(data, Key.tab)) {
      this.scope = this.scope === "active" ? "completed" : "active";
      this.selectedIndex = 0;
      this.resetDetailNavigation();
      this.focusPane = "list";
      this.statusNotice = null;
      this.tui.requestRender();
      return;
    }

    if (matchesKey(data, Key.right) || data === "L") {
      this.focusPane = "detail";
      this.manualScrollOverride = false;
      this.tui.requestRender();
      return;
    }
    if (matchesKey(data, Key.left) || data === "H") {
      this.focusPane = "list";
      this.tui.requestRender();
      return;
    }

    if (data >= "1" && data <= "5") {
      const target = this.getVisibleTabs(ws)[Number(data) - 1];
      if (target) {
        this.tab = target;
        this.resetDetailNavigation();
        this.tui.requestRender();
      }
      return;
    }

    if (matchesKey(data, Key.up) || data === "k") {
      if (this.focusPane === "list") {
        if (list.length > 0) {
          this.selectedIndex = (this.selectedIndex - 1 + list.length) % list.length;
          this.resetDetailNavigation();
        }
      } else {
        this.moveDetailCursor(-1);
      }
      this.tui.requestRender();
      return;
    }

    if (matchesKey(data, Key.down) || data === "j") {
      if (this.focusPane === "list") {
        if (list.length > 0) {
          this.selectedIndex = (this.selectedIndex + 1) % list.length;
          this.resetDetailNavigation();
        }
      } else {
        this.moveDetailCursor(1);
      }
      this.tui.requestRender();
      return;
    }

    if (matchesKey(data, Key.pageUp) || matchesKey(data, Key.pageDown)) {
      const isDown = matchesKey(data, Key.pageDown);
      const step = Math.max(1, this.lastViewportRows - 2);
      if (this.focusPane === "list" && list.length > 0) {
        this.selectedIndex = isDown
          ? Math.min(list.length - 1, this.selectedIndex + 5)
          : Math.max(0, this.selectedIndex - 5);
        this.resetDetailNavigation();
      } else {
        this.moveDetailCursor(isDown ? step : -step);
      }
      this.tui.requestRender();
      return;
    }

    if (matchesKey(data, Key.home) || matchesKey(data, Key.end)) {
      this.handleBoundaryKey(matchesKey(data, Key.end), list.length);
      this.tui.requestRender();
      return;
    }

    if (data === " " && this.handleSpaceAction(ws)) {
      return;
    }

    if (matchesKey(data, Key.enter) && ws) {
      this.done({ type: "bind", slug: ws.slug });
      return;
    }

    this.handleShortcutKey(data, ws);
  }

  private renderFooterHints(): string {
    const theme = this.theme;
    const items =
      this.tab === "issues"
        ? [
            theme.fg("accent", "Space") + theme.fg("dim", ":apply"),
            theme.fg("accent", "x/X") + theme.fg("dim", ":done"),
            theme.fg("accent", "i/I") + theme.fg("dim", ":import"),
            theme.fg("accent", "r") + theme.fg("dim", ":pull"),
            theme.fg("accent", "p") + theme.fg("dim", ":pub"),
            theme.fg("accent", "c") + theme.fg("dim", ":issue"),
            theme.fg("accent", "←/→") + theme.fg("dim", ":pane"),
            theme.fg("accent", "1-5") + theme.fg("dim", ":tab"),
            theme.fg("accent", "Esc") + theme.fg("dim", ":close"),
          ]
        : [
            theme.fg("accent", "⏎") + theme.fg("dim", ":bind"),
            theme.fg("accent", "o") + theme.fg("dim", ":open"),
            theme.fg("accent", "Space") + theme.fg("dim", ":check"),
            theme.fg("accent", "←/→") + theme.fg("dim", ":pane"),
            theme.fg("accent", "1-5") + theme.fg("dim", ":tab"),
            theme.fg("accent", "Tab") + theme.fg("dim", ":scope"),
            theme.fg("accent", "n") + theme.fg("dim", ":new"),
            theme.fg("accent", "R") + theme.fg("dim", ":root"),
            theme.fg("accent", "A") + theme.fg("dim", ":all projects"),
            theme.fg("accent", "l") + theme.fg("dim", ":log"),
            theme.fg("accent", "s") + theme.fg("dim", ":sync"),
            theme.fg("accent", "m") + theme.fg("dim", ":v1"),
            theme.fg("accent", "a") + theme.fg("dim", ":arch"),
            theme.fg("accent", "d") + theme.fg("dim", ":off"),
            theme.fg("accent", "Esc") + theme.fg("dim", ":quit"),
          ];
    return items.join(" ");
  }

  render(width: number): string[] {
    const theme = this.theme;
    const snap = this.store.getSnapshot();
    const presenceBySlug = this.store.getPresenceBySlug();
    const currentSessionId = this.store.getCurrentSessionId();
    const innerWidth = Math.max(20, width - 2);
    const activeCount = snap.workstreams.filter((w) => w.dirState === "active").length;
    const completedCount = snap.workstreams.filter((w) => w.dirState === "completed").length;

    const border = (s: string) => theme.fg("border", s);
    const boxLine = (content: string) => `${border("│")}${padRightVisible(content, innerWidth)}${border("│")}`;

    const scopeTabs =
      this.scope === "active"
        ? `${theme.fg("accent", theme.bold(`[Active (${activeCount})]`))} ${theme.fg("dim", `Completed (${completedCount})`)}`
        : `${theme.fg("dim", `Active (${activeCount})`)} ${theme.fg("accent", theme.bold(`[Completed (${completedCount})]`))}`;
    const rootLabel = snap.config ? snap.config.root : "(no workstreams root — press 'R' to set root)";
    const titleLeft = ` Workstreams `;
    const headerContent = ` ${theme.fg("accent", theme.bold("Workstreams"))}  ${theme.fg("dim", rootLabel)}`;
    const topFill = Math.max(0, innerWidth - visibleWidth(titleLeft));
    const lines: string[] = [
      truncateToWidth(
        `${border("┌")}${border("─")}${theme.fg("accent", theme.bold(titleLeft))}${border("─".repeat(Math.max(0, topFill - 1)))}${border("┐")}`,
        width,
      ),
      boxLine(`${padRightVisible(headerContent, Math.max(10, innerWidth - visibleWidth(scopeTabs) - 2))} ${scopeTabs} `),
      `${border("├")}${border("─".repeat(innerWidth))}${border("┤")}`,
    ];

    const list = this.getScopedList();
    const selectedWs = this.getSelectedWorkstream();
    const visibleTabs = this.getVisibleTabs(selectedWs);
    if (!visibleTabs.includes(this.tab)) {
      this.tab = "plan";
    }

    const termRows = this.tui.terminal?.rows;
    const chromeRows = this.statusNotice ? 8 : 7;
    const bodyHeight =
      termRows && termRows > 0
        ? Math.max(12, Math.min(28, Math.floor(termRows * 0.85) - chromeRows))
        : 16;
    const twoPane = innerWidth >= 78;

    if (twoPane) {
      const leftWidth = Math.max(28, Math.min(36, Math.floor(innerWidth * 0.34)));
      // Columns inside outer │...│: " " + leftWidth + " │ " + rightWidth + " " => leftWidth + rightWidth + 5 === innerWidth
      const rightWidth = Math.max(20, innerWidth - leftWidth - 5);
      const leftLines = this.renderLeftList(list, snap.boundSlug, presenceBySlug, leftWidth, bodyHeight);
      const selectedPresence = selectedWs ? (presenceBySlug.get(selectedWs.slug) ?? []) : [];
      const rightLines = this.renderRightDetail(
        selectedWs,
        visibleTabs,
        selectedPresence,
        currentSessionId,
        rightWidth,
        bodyHeight,
      );

      for (let i = 0; i < bodyHeight; i++) {
        const l = padRightVisible(leftLines[i] ?? "", leftWidth);
        const r = padRightVisible(rightLines[i] ?? "", rightWidth);
        lines.push(`${border("│")} ${l} ${border("│")} ${r} ${border("│")}`);
      }
    } else {
      const listHeight = Math.min(6, Math.max(3, list.length * 2));
      const leftLines = this.renderLeftList(list, snap.boundSlug, presenceBySlug, innerWidth - 2, listHeight);
      for (const l of leftLines) {
        lines.push(boxLine(` ${l}`));
      }
      lines.push(`${border("├")}${border("─".repeat(innerWidth))}${border("┤")}`);
      const selectedPresence = selectedWs ? (presenceBySlug.get(selectedWs.slug) ?? []) : [];
      const rightLines = this.renderRightDetail(
        selectedWs,
        visibleTabs,
        selectedPresence,
        currentSessionId,
        innerWidth - 2,
        10,
      );
      for (const r of rightLines) {
        lines.push(boxLine(` ${r}`));
      }
    }

    lines.push(`${border("├")}${border("─".repeat(innerWidth))}${border("┤")}`);
    if (this.statusNotice) {
      lines.push(boxLine(` ${theme.fg("accent", this.statusNotice)}`));
    }
    lines.push(boxLine(` ${this.renderFooterHints()}`));
    lines.push(`${border("└")}${border("─".repeat(innerWidth))}${border("┘")}`);

    return lines.map((l) => truncateToWidth(l, width));
  }

  private renderLeftList(
    list: Workstream[],
    boundSlug: string | null,
    presenceBySlug: ReadonlyMap<string, PresenceEntry[]>,
    width: number,
    maxRows: number,
  ): string[] {
    const theme = this.theme;
    const heading =
      this.focusPane === "list"
        ? theme.fg("accent", theme.bold(`${this.scope.toUpperCase()} WORKSTREAMS`))
        : theme.fg("muted", `${this.scope.toUpperCase()} WORKSTREAMS`);
    const lines: string[] = [truncateToWidth(heading, width)];

    if (list.length === 0) {
      lines.push(theme.fg("dim", `(no ${this.scope} workstreams)`));
      return lines;
    }

    const itemsPerView = Math.max(1, Math.floor((maxRows - 1) / 2));
    const start = Math.max(
      0,
      Math.min(this.selectedIndex - Math.floor(itemsPerView / 2), list.length - itemsPerView),
    );
    const slice = list.slice(start, start + itemsPerView);

    for (let i = 0; i < slice.length; i++) {
      const ws = slice[i]!;
      const realIdx = start + i;
      const isSelected = realIdx === this.selectedIndex;
      const isBound = ws.slug === boundSlug;
      const cursor = isSelected ? theme.fg("accent", "▸ ") : "  ";
      let icon = theme.fg("muted", "○ ");
      if (isBound) icon = theme.fg("accent", "★ ");
      else if (ws.lifecycle === "blocked") icon = theme.fg("error", "✖ ");
      const slugStyled = isSelected ? theme.bold(ws.slug) : ws.slug;
      lines.push(truncateToWidth(`${cursor}${icon}${slugStyled}`, width));

      const bar = renderProgressBar(ws.progress.percent, 8);
      const driftCount = countWarningOrErrorDrift(ws);
      const driftBit = driftCount > 0 ? theme.fg("warning", ` ⚠${driftCount}`) : "";
      const activeSessions = presenceBySlug.get(ws.slug) ?? [];
      const hasSideAgent = activeSessions.some((e) => e.kind === "side-agent");
      let presenceBit = "";
      if (activeSessions.length > 0 && (!isBound || activeSessions.length > 1 || hasSideAgent)) {
        const badgeIcon = hasSideAgent ? "⚡" : "◉";
        presenceBit = theme.fg("accent", ` ${badgeIcon}${activeSessions.length}`);
      }
      const phaseBit = ws.progress.currentPhase ? `P${ws.progress.currentPhase.numberLabel}` : ws.lifecycle;
      const ratio =
        ws.progress.totalTasks > 0
          ? `${ws.progress.doneTasks}/${ws.progress.totalTasks}`
          : `${ws.progress.percent}%`;
      const barColor = ws.progress.percent === 100 ? "success" : "muted";
      lines.push(
        truncateToWidth(
          `    ${theme.fg("dim", phaseBit)} ${theme.fg(barColor, bar)} ${theme.fg("dim", ratio)}${presenceBit}${driftBit}`,
          width,
        ),
      );
    }

    return lines;
  }

  private renderRightDetail(
    ws: Workstream | null,
    tabs: DetailTab[],
    presence: PresenceEntry[],
    currentSessionId: string | null,
    width: number,
    maxRows: number,
  ): string[] {
    const theme = this.theme;
    if (!ws) {
      this.cachedTasks = [];
      this.cachedDrifts = [];
      const hasConfig = Boolean(this.store.getSnapshot().config);
      return hasConfig
        ? [
            theme.fg("muted", "No workstream selected."),
            "",
            theme.fg("dim", "Press 'n' to create a new canonical workstream, or 'R' to change the root folder."),
          ]
        : [
            theme.fg("muted", "No workstreams root configured for this directory."),
            "",
            theme.fg("dim", "Press 'R' to set or initialize a workstreams root folder (saves to .pi/workstreams.json)."),
            theme.fg("dim", "Press 'n' to create a new workstream (will also prompt for root if unset)."),
          ];
    }

    const lines: string[] = [];
    const schemaTag = ws.schemaVersion === "workstream/v1" ? theme.fg("success", "v1") : theme.fg("dim", "legacy");
    const updatedBit = ws.updated ? theme.fg("dim", ` (${ws.updated})`) : "";
    lines.push(
      truncateToWidth(
        `${theme.bold(ws.slug)}  ${theme.fg("accent", `[${ws.lifecycle.toUpperCase()}]`)}  ${schemaTag}${updatedBit}`,
        width,
      ),
    );

    if (presence.length > 0) {
      const labels = presence.map((e) => formatPresenceLabel(e, currentSessionId)).join(" · ");
      lines.push(
        truncateToWidth(
          `${theme.fg("accent", `◉ ${presence.length}`)} ${theme.fg("dim", labels)}`,
          width,
        ),
      );
    }

    const tabLabels: Record<DetailTab, string> = {
      plan: "Plan",
      status: "Status",
      context: "Context",
      handoff: "Handoff",
      issues: "Issues",
    };
    const cachedIssues = this.store.trackers.cache.getAllForRoot(ws.root);
    const trackerDrifts = this.store.trackers.getCachedDrift(ws);
    const tabBar = tabs
      .map((t, i) => {
        const suffix = t === "issues" && trackerDrifts.length > 0 ? ` ⇅${trackerDrifts.length}` : "";
        const label = `${i + 1} ${tabLabels[t]}${suffix}`;
        return t === this.tab
          ? theme.fg("accent", theme.bold(`[${label}]`))
          : theme.fg("dim", ` ${label} `);
      })
      .join(" ");
    lines.push(truncateToWidth(tabBar, width));

    const detail = renderDetailTabContent(ws, this.tab, width, theme, {
      selectedTaskIdx: this.selectedTaskIdx,
      selectedDriftIdx: this.selectedDriftIdx,
      focusPane: this.focusPane,
      cachedIssues,
      trackerDriftCount: trackerDrifts.length,
      trackerDrifts,
      presence,
      currentSessionId,
    });
    this.cachedTasks = detail.tasks;
    this.cachedDrifts = detail.driftRows;

    let focusLineIndex = detail.selectedLineIndex;
    let focusContextStart = detail.selectedContextStartLine;
    if (this.cachedTasks.length > 0) {
      const clampedIdx = Math.max(0, Math.min(this.selectedTaskIdx, this.cachedTasks.length - 1));
      if (clampedIdx !== this.selectedTaskIdx) {
        this.selectedTaskIdx = clampedIdx;
        if (this.focusPane === "detail" && this.tab === "plan") {
          const row = this.cachedTasks[clampedIdx];
          focusLineIndex = row?.lineIndex ?? null;
          focusContextStart = row?.phaseHeadingLineIndex ?? null;
        }
      }
    }
    if (this.cachedDrifts.length > 0) {
      const clampedIdx = Math.max(0, Math.min(this.selectedDriftIdx, this.cachedDrifts.length - 1));
      if (clampedIdx !== this.selectedDriftIdx) {
        this.selectedDriftIdx = clampedIdx;
        if (this.focusPane === "detail" && this.tab === "issues") {
          const row = this.cachedDrifts[clampedIdx];
          focusLineIndex = row?.lineIndex ?? null;
          focusContextStart = row?.lineIndex ?? null;
        }
      }
    }

    const viewportRows = Math.max(1, maxRows - (lines.length + 1));
    const maxScroll = Math.max(0, detail.lines.length - viewportRows);
    const effectiveScroll = computeViewportScroll({
      currentScroll: this.detailScroll,
      totalLines: detail.lines.length,
      viewportRows,
      focusLineIndex: this.manualScrollOverride ? null : focusLineIndex,
      contextStartLine: this.manualScrollOverride ? null : focusContextStart,
    });
    this.detailScroll = effectiveScroll;
    this.lastViewportRows = viewportRows;
    this.lastMaxScroll = maxScroll;

    lines.push(renderDetailDivider(width, effectiveScroll, viewportRows, detail.lines.length, theme));

    for (const l of detail.lines.slice(effectiveScroll, effectiveScroll + viewportRows)) {
      lines.push(truncateToWidth(l, width));
    }

    return lines;
  }
}

function buildOverlayTrackerRuntime(pi: ExtensionAPI, ctx: ExtensionContext): TrackerRuntime {
  return {
    cwd: ctx.cwd,
    exec: async (command, args, opts) => {
      const res = await pi.exec(command, args, {
        cwd: opts?.cwd ?? ctx.cwd,
        signal: opts?.signal,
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
  };
}

export async function openWorkstreamDashboard(
  pi: ExtensionAPI,
  store: WorkstreamSessionStore,
  ctx: ExtensionContext | ExtensionCommandContext,
): Promise<void> {
  if (ctx.mode !== "tui") {
    const snap = store.getSnapshot();
    const msg = snap.activeWorkstream
      ? `Active workstream: ${snap.activeWorkstream.slug} (${snap.activeWorkstream.lifecycle}, ${snap.activeWorkstream.progress.doneTasks}/${snap.activeWorkstream.progress.totalTasks})`
      : "No workstream bound (interactive overlay requires TUI mode).";
    ctx.ui.notify(msg, "info");
    return;
  }

  store.refreshFromDisk(false);

  const dialogs = userDialogs(pi, ctx.ui);
  const action = await dialogs.custom<OverlayAction>(
    (tui, theme, _kb, done) => new WorkstreamDashboardComponent(tui, theme, store, done),
    {
      overlay: true,
      overlayOptions: {
        width: "92%",
        minWidth: 60,
        maxHeight: "88%",
        anchor: "center",
        margin: 1,
      },
      blocked: { kind: "question", message: "Workstreams dashboard" },
    },
  );

  if (!action || action.type === "close") return;

  const snap = store.getSnapshot();

  switch (action.type) {
    case "all_projects":
      await openAllProjectsDashboard(ctx);
      return;

    case "bind": {
      const ws = store.bind(pi, action.slug);
      if (ws) ctx.ui.notify(`Bound session to ${ws.slug}`, "info");
      return;
    }

    case "detach": {
      store.bind(pi, null);
      ctx.ui.notify("Detached session from workstream", "info");
      return;
    }

    case "set_root": {
      const defaultSuggestion = snap.config?.root ?? "workstreams";
      const rootInput = await dialogs.input(
        "Workstreams root folder (relative to cwd or absolute):",
        defaultSuggestion,
      );
      if (!rootInput?.trim()) return;
      const saved = saveProjectWorkstreamsRoot(ctx.cwd, rootInput.trim());
      if (!existsSync(saved.config.root)) {
        const createNow = await dialogs.confirm(
          `Create '${saved.config.root}'?`,
          "Folder does not exist yet. Initialize active/, completed/, and active/README.md?",
        );
        if (createNow) {
          await initWorkstreamsRoot(saved.config);
        }
      }
      store.setConfig(saved.config);
      ctx.ui.notify(
        `Workstreams root set to ${saved.config.root} (saved in ${saved.configPath})`,
        "info",
      );
      return;
    }

    case "new": {
      let cfg = snap.config;
      if (!cfg) {
        const rootInput = await dialogs.input(
          "Workstreams root folder (relative to cwd or absolute):",
          "workstreams",
        );
        if (!rootInput?.trim()) return;
        const saved = saveProjectWorkstreamsRoot(ctx.cwd, rootInput.trim());
        await initWorkstreamsRoot(saved.config);
        store.setConfig(saved.config);
        cfg = saved.config;
      }
      const slugInput = await dialogs.input("New workstream slug (kebab-case):", "my-workstream");
      if (!slugInput?.trim()) return;
      const slug = slugify(slugInput);
      if (!slug) {
        ctx.ui.notify(`Invalid slug: ${slugInput}`, "error");
        return;
      }
      const goal = await dialogs.input("Goal / scope (optional):", "");
      try {
        const created = await createWorkstream(cfg, {
          slug,
          goal: goal?.trim() || undefined,
        });
        store.bind(pi, created.slug);
        ctx.ui.notify(`Created & bound '${created.slug}'`, "info");
      } catch (err) {
        ctx.ui.notify(err instanceof Error ? err.message : String(err), "error");
      }
      return;
    }

    case "log": {
      const ws = snap.workstreams.find((w) => w.slug === action.slug);
      if (!ws) return;
      const note = await dialogs.input(`Append status entry to ${ws.slug}/status.md:`, "");
      if (!note?.trim()) return;
      await appendStatusLog(ws, { title: note.trim(), completed: note.trim() });
      store.clearUnsyncedCounter();
      store.refreshFromDisk(true);
      ctx.ui.notify(`Logged status entry to ${ws.slug}/status.md`, "info");
      return;
    }

    case "sync": {
      const ws = snap.workstreams.find((w) => w.slug === action.slug);
      if (!snap.config || !ws) return;
      const res = await syncWorkstreamDocs(snap.config, ws);
      store.clearUnsyncedCounter();
      store.refreshFromDisk(true);
      ctx.ui.notify(`Synced ${ws.slug} (${res.updatedFiles.join(", ")})`, "info");
      return;
    }

    case "migrate": {
      const ws = snap.workstreams.find((w) => w.slug === action.slug);
      if (!snap.config || !ws) return;
      const ok = await dialogs.confirm(
        `Migrate '${ws.slug}' to workstream/v1?`,
        "Adds canonical YAML frontmatter and managed Phase Overview markers while preserving prose.",
      );
      if (!ok) return;
      const res = await migrateWorkstreamToV1(snap.config, ws);
      store.refreshFromDisk(true);
      ctx.ui.notify(`Migrated ${ws.slug} (${res.migratedFiles.join(", ")})`, "info");
      return;
    }

    case "archive": {
      const ws = snap.workstreams.find((w) => w.slug === action.slug);
      if (!snap.config || !ws) return;
      const ok = await dialogs.confirm(
        `Archive '${ws.slug}'?`,
        describeArchive(snap.config, ws),
      );
      if (!ok) return;
      const { outcome } = await archiveAndCleanUp(pi, store, snap.config, ws);
      ctx.ui.notify(outcome, "info");
      return;
    }

    case "start": {
      const task = await dialogs.input(`Task for '${action.slug}' (optional):`, "");
      if (task === undefined) return;
      await startFromPi(pi, store, ctx, action.slug, task.trim() || undefined);
      return;
    }

    case "handoff_agent": {
      const prompt = `Refresh the workstream docs for \`${action.slug}\`: update \`handoff.md\` via \`workstream({ action: "handoff", ... })\`, log any milestone to \`status.md\`, and run \`workstream({ action: "sync" })\`.`;
      if (ctx.isIdle()) {
        pi.sendUserMessage(prompt);
      } else {
        pi.sendUserMessage(prompt, { deliverAs: "followUp" });
      }
      ctx.ui.notify(`Queued doc refresh & handoff for ${action.slug}`, "info");
      return;
    }

    case "pull": {
      const ws = snap.workstreams.find((w) => w.slug === action.slug);
      if (!ws) return;
      if (ws.tracker?.provider === "jira") {
        const prompt = `Run \`workstream({ action: "pull", slug: "${ws.slug}" })\` to pull Jira issue statuses via the MCP bridge and report drift.`;
        if (ctx.isIdle()) pi.sendUserMessage(prompt);
        else pi.sendUserMessage(prompt, { deliverAs: "followUp" });
        ctx.ui.notify(`Queued Jira pull for ${ws.slug}`, "info");
        return;
      }
      const runtime = buildOverlayTrackerRuntime(pi, ctx);
      const res = await store.trackers.pullWorkstreamIssues(ws, runtime);
      store.refreshFromDisk(true);
      ctx.ui.notify(
        `Pulled ${res.fetched.length} issue(s) · ${res.drift.length} drift · ${res.errors.length} error(s)`,
        res.errors.length > 0 ? "warning" : "info",
      );
      return;
    }

    case "publish": {
      const ws = snap.workstreams.find((w) => w.slug === action.slug);
      if (!ws) return;
      const targetId = ws.tracker?.parent ?? ws.links[0]?.id;
      if (!targetId) {
        ctx.ui.notify("No linked issue on this workstream. Run `/ws link <ISSUE>` first.", "warning");
        return;
      }
      const edited = await dialogs.editor(`Status comment for ${targetId}:`, draftStatusComment(ws));
      if (!edited?.trim()) return;
      const adapter = store.trackers.resolveAdapter(targetId, ws.tracker);
      if (adapter?.id === "jira") {
        const prompt = `Post this reviewed comment to \`${targetId}\` via \`workstream({ action: "publish", slug: "${ws.slug}", issueId: "${targetId}", confirmPublish: true, text: ... })\`:\n\n${edited.trim()}`;
        if (ctx.isIdle()) pi.sendUserMessage(prompt);
        else pi.sendUserMessage(prompt, { deliverAs: "followUp" });
        ctx.ui.notify(`Queued reviewed Jira comment for ${targetId}`, "info");
        return;
      }
      try {
        const runtime = buildOverlayTrackerRuntime(pi, ctx);
        const posted = await store.trackers.postComment(targetId, edited.trim(), ws.tracker, runtime);
        ctx.ui.notify(posted.message, "info");
      } catch (err) {
        ctx.ui.notify(err instanceof Error ? err.message : String(err), "error");
      }
      return;
    }

    case "create_issue": {
      const ws = snap.workstreams.find((w) => w.slug === action.slug);
      if (!ws) return;
      const title = await dialogs.input("Follow-up issue title:", "");
      if (!title?.trim()) return;
      const prompt = `Use \`workstream({ action: "create_issue", slug: "${ws.slug}", title: ${JSON.stringify(title.trim())} })\` to create and link a remote follow-up issue.`;
      if (ctx.isIdle()) pi.sendUserMessage(prompt);
      else pi.sendUserMessage(prompt, { deliverAs: "followUp" });
      ctx.ui.notify(`Queued issue creation for ${ws.slug}`, "info");
      return;
    }
  }
}
