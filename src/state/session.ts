import { watch, type FSWatcher } from "node:fs";
import { basename, resolve } from "node:path";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { buildDefaultConfigForRoot, discoverWorkstreamsConfig } from "../core/config.ts";
import { readReviewComments } from "../core/review.ts";
import type { Workstream, WorkstreamsProjectConfig } from "../core/schema/model.ts";
import { findWorkstreamBySlug, listWorkstreams } from "../core/schema/parser.ts";
import { runEndedAt, type ContextUse, type SessionStatus, type StatusCard, type WaitingFor } from "../core/status/cards.ts";
import { readProcessStart } from "../core/status/process.ts";
import { pruneReports } from "../core/status/reports.ts";
import { TrackerRegistry } from "../core/trackers/registry.ts";
import { formatWorktree, listWorktrees, type WorkstreamWorktree } from "../core/worktrees.ts";
import {
  WorkstreamPresenceRegistry,
  type PresenceEntry,
} from "../core/presence.ts";

export const WORKSTREAM_BIND_ENTRY_TYPE = "workstream-bind";
export const WORKSTREAM_CONTEXT_MESSAGE_TYPE = "workstream-context";

export interface WorkstreamBindEntryData {
  slug: string | null;
  root?: string;
  boundAt: string;
  carriedOver?: boolean;
}

export interface WorkstreamContextMessageDetails {
  slug: string | null;
  epochKey: string;
}

export interface SessionStoreSnapshot {
  config: WorkstreamsProjectConfig | null;
  boundSlug: string | null;
  activeWorkstream: Workstream | null;
  /** In the documents of the active workstream. */
  reviewCommentCount: number;
  workstreams: Workstream[];
  unsyncedCodeEdits: number;
}

type StoreListener = (snapshot: SessionStoreSnapshot) => void;

export function formatTailContextNotice(
  ws: Workstream,
  worktrees: WorkstreamWorktree[] = [],
  options: { reportsBack?: boolean } = {},
): string {
  const phaseBit =
    ws.progress.totalPhases > 0
      ? `${ws.progress.completedPhases}/${ws.progress.totalPhases} phases`
      : "no phases parsed";
  const taskBit =
    ws.progress.totalTasks > 0
      ? `${ws.progress.doneTasks}/${ws.progress.totalTasks} tasks (${ws.progress.percent}%)`
      : `${ws.progress.percent}%`;
  const lines = [
    `[Active Workstream] slug=${ws.slug} (${ws.schemaVersion}) path=${ws.files.dir}`,
    `Lifecycle: ${ws.lifecycle} | Progress: ${phaseBit}, ${taskBit}${ws.currentPhaseLabel ? ` | Current: ${ws.currentPhaseLabel}` : ""}`,
  ];
  if (ws.tracker?.parent) {
    lines.push(`Tracker: ${ws.tracker.provider} parent=${ws.tracker.parent}`);
  }
  if (ws.latestStatus) {
    lines.push(`Latest status (${ws.latestStatus.date}): ${ws.latestStatus.title}`);
  }
  if (ws.nextAction) {
    lines.push(`Next action: ${ws.nextAction}`);
  }
  if (worktrees.length > 0) {
    lines.push("Worktrees (change these repos only here, because other sessions use the shared checkouts):");
    lines.push(...worktrees.map((w) => `- ${formatWorktree(w)}`));
  }
  if (options.reportsBack) {
    lines.push(
      "Another session's agent started this one. It is told when a phase in plan.md is completed or a run fails, so check off tasks as soon as they are done. Use the `workstream` tool's `report` only when you are blocked.",
    );
  }
  lines.push(
    "Use the `workstream` tool (`inspect`, `check`, `log`, `handoff`, `sync`, `validate`) to keep workstream docs structured and in sync.",
  );
  return lines.join("\n");
}

export function suggestWorkstreamForWorkspace(
  workstreams: Workstream[],
  cwd: string,
  gitBranch?: string,
): Workstream | null {
  const active = workstreams.filter((w) => w.dirState === "active");
  if (active.length === 0) return null;

  const haystack = `${basename(cwd)} ${gitBranch ?? ""}`.toLowerCase();
  if (!haystack.trim()) return null;

  let best: { ws: Workstream; score: number } | null = null;
  for (const ws of active) {
    const tokens = ws.slug.split("-").filter((t) => t.length >= 3);
    if (tokens.length === 0) continue;
    let hits = 0;
    for (const token of tokens) {
      if (haystack.includes(token)) hits++;
    }
    const score = hits / tokens.length;
    if (hits >= 2 || (hits === 1 && tokens.length === 1) || haystack.includes(ws.slug)) {
      const bonus = haystack.includes(ws.slug) ? 2 : score;
      if (!best || bonus > best.score) {
        best = { ws, score: bonus };
      }
    }
  }
  return best?.ws ?? null;
}

interface ResolvedBranchBind {
  id: string | null;
  data: WorkstreamBindEntryData | null;
  carriedViaSummaryId: string | null;
}

function parseBindEntryData(raw: unknown): WorkstreamBindEntryData {
  const obj = raw && typeof raw === "object" ? (raw as Record<string, unknown>) : {};
  return {
    slug: typeof obj.slug === "string" ? obj.slug : null,
    root: typeof obj.root === "string" ? obj.root : undefined,
    boundAt: typeof obj.boundAt === "string" ? obj.boundAt : "",
    carriedOver: obj.carriedOver === true,
  };
}

/**
 * Resolve the effective workstream binding along a session branch.
 * Walks entries chronologically and follows `branch_summary.fromId` pointers
 * (used by `pi-context` `context_compact` and summarized `/tree` continuations)
 * so bindings created after a compaction checkpoint survive compression, while
 * any later `workstream-bind` (including explicit detach `slug: null`) still wins.
 */
function resolveBindAlongBranch(
  sessionManager: ExtensionContext["sessionManager"],
  entries: ReturnType<ExtensionContext["sessionManager"]["getBranch"]>,
  visitedFromIds = new Set<string>(),
): ResolvedBranchBind {
  let resolved: ResolvedBranchBind = { id: null, data: null, carriedViaSummaryId: null };

  for (const entry of entries) {
    if (entry.type === "custom" && entry.customType === WORKSTREAM_BIND_ENTRY_TYPE) {
      resolved = {
        id: entry.id,
        data: parseBindEntryData(entry.data),
        carriedViaSummaryId: null,
      };
    } else if (
      entry.type === "branch_summary" &&
      entry.fromId &&
      entry.fromId !== "root" &&
      !visitedFromIds.has(entry.fromId)
    ) {
      visitedFromIds.add(entry.fromId);
      const originBranch = sessionManager.getBranch(entry.fromId);
      const originBind = resolveBindAlongBranch(sessionManager, originBranch, visitedFromIds);
      if (originBind.data) {
        resolved = {
          id: `${originBind.id ?? "origin"}->${entry.id}`,
          data: originBind.data,
          carriedViaSummaryId: entry.id,
        };
      }
    }
  }

  return resolved;
}

export interface SessionIdentity {
  sessionId: string;
  cwd: string;
  sessionName?: string;
  branch?: string;
  sideAgentId?: string;
  model?: string;
  sessionFile?: string;
  context?: ContextUse;
}

const EXITED_CARD_MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000;
const MAX_ACTIVITY_LENGTH = 120;
const MAX_ERROR_LENGTH = 300;
const MAX_RESULT_LENGTH = 4000;

/** What the session is doing, also while it is not bound to a workstream. */
export interface RunState extends Pick<StatusCard, "status" | "error" | "result"> {
  /** See `runEndedAt`. */
  endedAt?: number;
}

function readContextUse(ctx: ExtensionContext): ContextUse | undefined {
  const usage = ctx.getContextUsage?.();
  return usage && usage.tokens !== null ? { tokens: usage.tokens, window: usage.contextWindow } : undefined;
}

function shorten(text: string, length: number): string {
  return text.length > length ? `${text.slice(0, length - 1)}…` : text;
}

export class WorkstreamSessionStore {
  private config: WorkstreamsProjectConfig | null = null;
  private boundSlug: string | null = null;
  private activeWorkstream: Workstream | null = null;
  private reviewCommentCount = 0;
  private workstreams: Workstream[] = [];
  private lastEpochKey: string | null = null;
  private pendingTailNotice: { slug: string | null; epochKey: string } | null = null;
  private unsyncedCodeEdits = 0;
  private watcher: FSWatcher | null = null;
  private watcherTimer: ReturnType<typeof setTimeout> | null = null;
  private watchedDir: string | null = null;
  private sessionIdentity: SessionIdentity | null = null;
  private runState: Exclude<SessionStatus, "attention"> = "idle";
  private activity: string | undefined;
  private waitingFor: WaitingFor | undefined;
  private runError: string | undefined;
  private runResult: string | undefined;
  private finishedAt: number | undefined;
  private isSeen = false;
  private shownStatus: { status: SessionStatus; since: number } | undefined;
  private hasRunningSubagents = false;
  private lastWrittenCard: string | null = null;
  /** Called when the status card changes, and with undefined when the session has none. */
  onCardChange: ((card: Omit<StatusCard, "formatVersion" | "lastActivity"> | undefined) => void) | undefined;
  /** Called when the run state may have changed. */
  onRunState: ((state: RunState) => void) | undefined;
  /** Another session's agent started this one and gets reports from it. */
  reportsBack = false;
  private readonly processStart = readProcessStart(process.pid);
  private readonly processStartedAt = Math.round(Date.now() - process.uptime() * 1000);
  private readonly listeners = new Set<StoreListener>();
  readonly trackers: TrackerRegistry;
  readonly presence: WorkstreamPresenceRegistry;

  constructor(
    trackers: TrackerRegistry = new TrackerRegistry(),
    presence: WorkstreamPresenceRegistry = new WorkstreamPresenceRegistry(),
  ) {
    this.trackers = trackers;
    this.presence = presence;
  }

  setSessionContext(ctx: ExtensionContext, gitBranch?: string): void {
    const sm = ctx.sessionManager as Partial<ExtensionContext["sessionManager"]> | undefined;
    const sessionId =
      typeof sm?.getSessionId === "function"
        ? sm.getSessionId()
        : this.sessionIdentity?.sessionId;
    if (!sessionId) return;

    const previous = this.sessionIdentity;
    this.sessionIdentity = {
      sessionId,
      cwd: ctx.cwd,
      sessionName: typeof sm?.getSessionName === "function" ? sm.getSessionName() : previous?.sessionName,
      branch: gitBranch ?? previous?.branch,
      sideAgentId: process.env.PI_SIDE_AGENT_ID?.trim() || undefined,
      model: ctx.model?.id,
      sessionFile: typeof sm?.getSessionFile === "function" ? sm.getSessionFile() : undefined,
      context: readContextUse(ctx),
    };
    this.syncStatusCard();
  }

  setGitBranch(branch: string | undefined): void {
    if (!this.sessionIdentity) return;
    if (this.sessionIdentity.branch === branch) return;
    this.sessionIdentity = { ...this.sessionIdentity, branch };
    this.syncStatusCard();
  }

  getCurrentSessionId(): string | null {
    return this.sessionIdentity?.sessionId ?? null;
  }

  getPresenceBySlug(): Map<string, PresenceEntry[]> {
    if (!this.config) return new Map();
    return this.presence.groupBySlug(this.config.root, {
      workstreams: this.workstreams,
      cwdForSideAgents: this.sessionIdentity?.cwd,
    });
  }

  /** The prompt that is about to start a run. */
  setActivity(prompt: string): void {
    const firstLine = prompt.trim().split("\n", 1)[0]?.trim();
    if (!firstLine) return;
    this.activity = shorten(firstLine, MAX_ACTIVITY_LENGTH);
  }

  startRun(): void {
    this.runState = "working";
    this.runError = undefined;
    this.runResult = undefined;
    this.finishedAt = undefined;
    this.syncStatusCard();
  }

  /** `error` says why the run failed, `result` is the agent's last answer. An aborted run is not news to the user, who aborted it. */
  endRun(outcome: { error?: string; result?: string; aborted: boolean }): void {
    this.runState = outcome.error === undefined ? "idle" : "error";
    this.runError = outcome.error && shorten(outcome.error, MAX_ERROR_LENGTH);
    this.runResult = outcome.result && shorten(outcome.result, MAX_RESULT_LENGTH);
    if (this.runState === "idle" && !outcome.aborted) this.setFinished();
    this.syncStatusCard();
  }

  /** The user is at this session's terminal. */
  markSeen(): void {
    if (this.isSeen || this.finishedAt === undefined || !this.sessionIdentity) return;
    this.isSeen = true;
    this.presence.cards.markSeen(this.sessionIdentity.sessionId);
  }

  private setFinished(): void {
    this.finishedAt = Date.now();
    this.isSeen = false;
  }

  setSubagentsRunning(running: boolean): void {
    if (running === this.hasRunningSubagents) return;
    this.hasRunningSubagents = running;
    // Their results are what the user waits for.
    if (!running && this.finishedAt !== undefined) this.setFinished();
    this.syncStatusCard();
  }

  startWaiting(prompt: { kind: string; title?: string }): void {
    // `custom` is also how full-screen views open. Outside a run, the user opened it themselves.
    if (prompt.kind === "custom" && this.runState !== "working") return;
    this.waitingFor = { kind: prompt.kind, title: prompt.title, since: Date.now() };
    this.syncStatusCard();
  }

  stopWaiting(): void {
    this.waitingFor = undefined;
    this.syncStatusCard();
  }

  pruneExitedCards(): void {
    this.presence.cards.pruneExited(EXITED_CARD_MAX_AGE_MS);
    pruneReports(EXITED_CARD_MAX_AGE_MS);
  }

  /** Write this session's card if it changed. Only sessions bound to a workstream have one. */
  private syncStatusCard(): void {
    if (!this.sessionIdentity) return;
    const { sessionId, sessionName, ...identity } = this.sessionIdentity;
    // An error stays visible: the user may have to act on it.
    const subagentsRunning = (this.runState === "idle" && this.hasRunningSubagents) || undefined;
    const status: SessionStatus = this.waitingFor ? "attention" : subagentsRunning ? "working" : this.runState;
    if (this.shownStatus?.status !== status) this.shownStatus = { status, since: Date.now() };
    const run = { status, statusSince: this.shownStatus.since, error: this.runError, finishedAt: this.finishedAt, result: this.runResult };
    this.onRunState?.({ status, error: run.error, result: run.result, endedAt: runEndedAt(run) });
    if (!this.boundSlug || !this.config) {
      this.presence.cards.remove(sessionId);
      this.lastWrittenCard = null;
      this.onCardChange?.(undefined);
      return;
    }
    const card = {
      ...identity,
      id: sessionId,
      name: sessionName,
      pid: process.pid,
      processStart: this.processStart,
      startedAt: this.processStartedAt,
      ...run,
      subagentsRunning,
      activity: this.activity,
      waitingFor: this.waitingFor,
      root: resolve(this.config.root),
      workstream: this.boundSlug,
    };
    const serialized = JSON.stringify(card);
    if (serialized === this.lastWrittenCard) return;
    this.presence.cards.write(card);
    this.lastWrittenCard = serialized;
    this.onCardChange?.(card);
  }

  subscribe(listener: StoreListener): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  getSnapshot(): SessionStoreSnapshot {
    return {
      config: this.config,
      boundSlug: this.boundSlug,
      activeWorkstream: this.activeWorkstream,
      reviewCommentCount: this.reviewCommentCount,
      workstreams: this.workstreams,
      unsyncedCodeEdits: this.unsyncedCodeEdits,
    };
  }

  private emit(): void {
    const snap = this.getSnapshot();
    for (const listener of this.listeners) {
      try {
        listener(snap);
      } catch {
        // Isolate listener failures
      }
    }
  }

  discover(cwd: string, explicitRoot?: string): WorkstreamsProjectConfig | null {
    if (explicitRoot) {
      this.config = buildDefaultConfigForRoot(explicitRoot, cwd);
    } else {
      this.config = discoverWorkstreamsConfig(cwd);
    }
    this.refreshFromDisk(false);
    return this.config;
  }

  setConfig(config: WorkstreamsProjectConfig): void {
    this.config = config;
    this.refreshFromDisk(true);
  }

  reconstructFromBranch(
    ctx: ExtensionContext,
    options: { pi?: ExtensionAPI } = {},
  ): void {
    let latestCompactionId: string | null = null;
    let latestBranchSummaryId: string | null = null;
    let lastNoticeEpoch: string | null = null;

    const branch = ctx.sessionManager.getBranch();
    const resolved = resolveBindAlongBranch(ctx.sessionManager, branch);
    const latestBindId = resolved.id;
    let latestBind = resolved.data;

    for (const entry of branch) {
      if (entry.type === "compaction") {
        latestCompactionId = entry.id;
      } else if (entry.type === "branch_summary") {
        latestBranchSummaryId = entry.id;
      } else if (
        entry.type === "custom_message" &&
        entry.customType === WORKSTREAM_CONTEXT_MESSAGE_TYPE
      ) {
        const details = entry.details as Partial<WorkstreamContextMessageDetails> | undefined;
        if (typeof details?.epochKey === "string") {
          lastNoticeEpoch = details.epochKey;
        }
      }
    }

    // Persist carried-over binding onto the new continuation branch when landing on
    // a fresh `branch_summary` leaf so future reloads/forks see it directly.
    const leaf = branch[branch.length - 1];
    if (
      options.pi &&
      latestBind &&
      latestBind.slug !== null &&
      resolved.carriedViaSummaryId !== null &&
      leaf?.type === "branch_summary" &&
      leaf.id === resolved.carriedViaSummaryId
    ) {
      latestBind = {
        slug: latestBind.slug,
        root: latestBind.root,
        boundAt: latestBind.boundAt || new Date().toISOString(),
        carriedOver: true,
      };
      options.pi.appendEntry(WORKSTREAM_BIND_ENTRY_TYPE, latestBind);
    }

    if (latestBind?.root && (!this.config || resolve(this.config.root) !== resolve(latestBind.root))) {
      this.config = buildDefaultConfigForRoot(latestBind.root, ctx.cwd);
    } else if (!this.config) {
      this.config = discoverWorkstreamsConfig(ctx.cwd);
    }

    this.boundSlug = latestBind?.slug ?? null;
    this.unsyncedCodeEdits = 0;
    this.refreshFromDisk(false);

    const summaryEpoch = latestBranchSummaryId ?? latestCompactionId ?? "0";
    const epochKey = `${this.boundSlug ?? "none"}@${latestBindId ?? "init"}#${summaryEpoch}`;
    this.lastEpochKey = lastNoticeEpoch;
    if (this.boundSlug && epochKey !== lastNoticeEpoch) {
      this.pendingTailNotice = { slug: this.boundSlug, epochKey };
    } else {
      this.pendingTailNotice = null;
    }

    this.setSessionContext(ctx);
    this.syncWatcher();
    this.emit();
  }

  bind(pi: ExtensionAPI, slug: string | null): Workstream | null {
    if (slug !== null && !this.config) {
      throw new Error("No workstreams directory discovered in this workspace. Run /ws init or /ws new first.");
    }
    let resolvedWs: Workstream | null = null;
    if (slug !== null && this.config) {
      resolvedWs = findWorkstreamBySlug(this.config, slug);
      if (!resolvedWs) {
        throw new Error(`Workstream "${slug}" not found under ${this.config.root}`);
      }
    }

    const previousSlug = this.boundSlug;
    this.boundSlug = resolvedWs?.slug ?? null;
    this.activeWorkstream = resolvedWs;
    this.unsyncedCodeEdits = 0;

    const nowIso = new Date().toISOString();
    const entryData: WorkstreamBindEntryData = {
      slug: this.boundSlug,
      root: this.config?.root,
      boundAt: nowIso,
    };
    pi.appendEntry(WORKSTREAM_BIND_ENTRY_TYPE, entryData);

    const epochKey = `${this.boundSlug ?? "none"}@${nowIso}`;
    if (this.boundSlug) {
      this.pendingTailNotice = { slug: this.boundSlug, epochKey };
    } else if (previousSlug) {
      this.pendingTailNotice = { slug: null, epochKey };
    } else {
      this.pendingTailNotice = null;
    }

    this.refreshFromDisk(false);
    this.syncStatusCard();
    this.syncWatcher();
    this.emit();
    return this.activeWorkstream;
  }

  markCompacted(compactionEntryId: string): void {
    if (!this.boundSlug) return;
    const epochKey = `${this.boundSlug}@compact#${compactionEntryId}`;
    if (epochKey !== this.lastEpochKey) {
      this.pendingTailNotice = { slug: this.boundSlug, epochKey };
    }
  }

  /**
   * Cache-safe tail notice consumer called from `before_agent_start`.
   * Returns a single compact custom message ONLY when binding changed or after compaction,
   * never mutating the system prompt so prompt cache prefixes stay 100% intact.
   */
  consumePendingTailNotice(): {
    customType: string;
    content: string;
    display: boolean;
    details: WorkstreamContextMessageDetails;
  } | null {
    if (this.config && !this.config.autoInjectContext) {
      this.pendingTailNotice = null;
      return null;
    }
    const pending = this.pendingTailNotice;
    if (!pending) return null;
    this.pendingTailNotice = null;
    this.lastEpochKey = pending.epochKey;

    if (pending.slug === null) {
      return {
        customType: WORKSTREAM_CONTEXT_MESSAGE_TYPE,
        content: "[Active Workstream] Session detached from workstream.",
        display: false,
        details: { slug: null, epochKey: pending.epochKey },
      };
    }

    this.refreshFromDisk(false);
    if (!this.activeWorkstream) return null;
    return {
      customType: WORKSTREAM_CONTEXT_MESSAGE_TYPE,
      content: formatTailContextNotice(
        this.activeWorkstream,
        this.config ? listWorktrees(this.config, this.activeWorkstream.slug) : [],
        { reportsBack: this.reportsBack },
      ),
      display: false,
      details: { slug: this.activeWorkstream.slug, epochKey: pending.epochKey },
    };
  }

  refreshFromDisk(emitUpdate = true): void {
    if (!this.config) {
      this.workstreams = [];
      this.activeWorkstream = null;
      this.reviewCommentCount = 0;
      if (emitUpdate) this.emit();
      return;
    }
    this.workstreams = listWorkstreams(this.config, { includeCompleted: true });
    if (this.boundSlug) {
      this.activeWorkstream =
        this.workstreams.find((w) => w.slug === this.boundSlug) ??
        findWorkstreamBySlug(this.config, this.boundSlug);
    } else {
      this.activeWorkstream = null;
    }
    this.reviewCommentCount = this.activeWorkstream ? readReviewComments(this.activeWorkstream).length : 0;
    if (emitUpdate) this.emit();
  }

  recordFileTouch(absPath: string): void {
    if (!this.config) return;
    const resolvedRoot = resolve(this.config.root);
    const resolvedPath = resolve(absPath);
    if (resolvedPath === resolvedRoot || resolvedPath.startsWith(`${resolvedRoot}/`)) {
      this.unsyncedCodeEdits = 0;
      this.refreshFromDisk(true);
      return;
    }
    if (this.boundSlug) {
      this.unsyncedCodeEdits += 1;
      if (this.unsyncedCodeEdits === 3) {
        this.emit();
      }
    }
  }

  clearUnsyncedCounter(): void {
    if (this.unsyncedCodeEdits !== 0) {
      this.unsyncedCodeEdits = 0;
      this.emit();
    }
  }

  private syncWatcher(): void {
    const targetDir = this.activeWorkstream?.files.dir ?? null;
    if (targetDir === this.watchedDir) return;
    this.stopWatcher();
    if (!targetDir) return;
    try {
      this.watchedDir = targetDir;
      this.watcher = watch(targetDir, { persistent: false }, () => {
        if (this.watcherTimer) clearTimeout(this.watcherTimer);
        this.watcherTimer = setTimeout(() => {
          this.watcherTimer = null;
          this.refreshFromDisk(true);
        }, 200);
        this.watcherTimer.unref?.();
      });
      this.watcher.on("error", () => {
        this.stopWatcher();
      });
    } catch {
      this.stopWatcher();
    }
  }

  stopWatcher(): void {
    if (this.watcherTimer) {
      clearTimeout(this.watcherTimer);
      this.watcherTimer = null;
    }
    if (this.watcher) {
      try {
        this.watcher.close();
      } catch {
        // ignore
      }
      this.watcher = null;
    }
    this.watchedDir = null;
  }

  dispose(): void {
    if (this.sessionIdentity) {
      this.presence.cards.remove(this.sessionIdentity.sessionId);
      // Prompt-end events can still arrive after shutdown and must not recreate the card.
      this.sessionIdentity = null;
    }
    this.stopWatcher();
    this.listeners.clear();
  }
}
