import { existsSync, readFileSync, statSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import type { Workstream } from "./schema/model.ts";
import { StatusCardStore, type ListedStatusCard } from "./status/cards.ts";

export interface PresenceEntry {
  sessionId: string;
  pid: number;
  root: string;
  slug: string;
  cwd: string;
  branch?: string;
  sessionName?: string;
  kind: "session" | "side-agent";
  sideAgentId?: string;
  tmuxWindowIndex?: number;
  tmuxWindowId?: string;
  status?: string;
  startedAt: string;
  updatedAt: string;
}

export interface ListPresenceOptions {
  workstreams?: Workstream[];
  cwdForSideAgents?: string;
}

interface SideAgentRecordLite {
  id: string;
  childSessionId?: string;
  tmuxWindowId?: string;
  tmuxWindowIndex?: number;
  worktreePath?: string;
  branch?: string;
  task?: string;
  status?: string;
  startedAt?: string;
  updatedAt?: string;
}

interface SideAgentRegistryFileLite {
  version?: number;
  agents?: Record<string, SideAgentRecordLite>;
}

const TERMINAL_SIDE_AGENT_STATUSES = new Set(["done", "failed", "crashed"]);

function isPlainRecord(val: unknown): val is Record<string, unknown> {
  return Boolean(val) && Object.prototype.toString.call(val) === "[object Object]";
}

function findSideAgentsRegistryPath(startDir: string): string | null {
  let dir = resolve(startDir);
  const visited = new Set<string>();
  while (!visited.has(dir)) {
    visited.add(dir);
    const candidate = join(dir, ".pi", "side-agents", "registry.json");
    if (existsSync(candidate)) {
      try {
        if (statSync(candidate).isFile()) return candidate;
      } catch {
        // ignore
      }
    }
    const parent = dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  return null;
}

function scoreWorkstreamAgainstHaystack(slug: string, haystack: string): number {
  const lowerSlug = slug.toLowerCase();
  if (haystack.includes(lowerSlug)) {
    return 10 + lowerSlug.length;
  }
  const tokens = lowerSlug.split("-").filter((t) => t.length >= 3);
  if (tokens.length === 0) return 0;
  const hits = tokens.filter((t) => haystack.includes(t)).length;
  if (hits >= 2 || (hits === 1 && tokens.length === 1)) {
    return hits / tokens.length;
  }
  return 0;
}

function matchWorkstreamForSideAgent(
  workstreams: Workstream[],
  record: SideAgentRecordLite,
): string | null {
  const worktreeName = record.worktreePath ? basename(record.worktreePath) : "";
  const haystack = `${record.branch ?? ""} ${worktreeName} ${record.task ?? ""}`.toLowerCase();
  if (!haystack.trim()) return null;

  let bestSlug: string | null = null;
  let bestScore = 0;
  for (const ws of workstreams) {
    const score = scoreWorkstreamAgainstHaystack(ws.slug, haystack);
    if (score > bestScore) {
      bestScore = score;
      bestSlug = ws.slug;
    }
  }
  return bestSlug;
}

function loadSideAgentPresenceEntries(
  resolvedRoot: string,
  workstreams: Workstream[] | undefined,
  searchBase: string,
  seenSideAgentIds: ReadonlySet<string>,
  seenSessionIds: ReadonlySet<string>,
  nowIso: string,
): PresenceEntry[] {
  if (!workstreams || workstreams.length === 0) return [];
  const sideRegistryPath = findSideAgentsRegistryPath(searchBase);
  if (!sideRegistryPath) return [];

  let agents: Record<string, SideAgentRecordLite>;
  try {
    const raw = JSON.parse(readFileSync(sideRegistryPath, "utf8")) as SideAgentRegistryFileLite;
    agents = isPlainRecord(raw?.agents) ? (raw.agents as Record<string, SideAgentRecordLite>) : {};
  } catch {
    return [];
  }

  const out: PresenceEntry[] = [];
  for (const record of Object.values(agents)) {
    if (!record?.id) continue;
    if (seenSideAgentIds.has(record.id)) continue;
    if (record.childSessionId && seenSessionIds.has(record.childSessionId)) continue;
    if (record.status && TERMINAL_SIDE_AGENT_STATUSES.has(record.status)) continue;

    const matchedSlug = matchWorkstreamForSideAgent(workstreams, record);
    if (!matchedSlug) continue;

    out.push({
      sessionId: record.childSessionId ?? `side-agent:${record.id}`,
      pid: 0,
      root: resolvedRoot,
      slug: matchedSlug,
      cwd: record.worktreePath ? resolve(record.worktreePath) : dirname(sideRegistryPath),
      branch: record.branch,
      kind: "side-agent",
      sideAgentId: record.id,
      tmuxWindowId: record.tmuxWindowId,
      tmuxWindowIndex: record.tmuxWindowIndex,
      status: record.status,
      startedAt: record.startedAt ?? nowIso,
      updatedAt: record.updatedAt ?? nowIso,
    });
  }
  return out;
}

function cardToPresenceEntry(card: ListedStatusCard): PresenceEntry {
  return {
    sessionId: card.id,
    pid: card.pid,
    root: card.root,
    slug: card.workstream,
    cwd: card.cwd,
    branch: card.branch,
    sessionName: card.name,
    kind: card.sideAgentId ? "side-agent" : "session",
    sideAgentId: card.sideAgentId,
    status: card.status,
    startedAt: new Date(card.startedAt).toISOString(),
    updatedAt: new Date(card.lastActivity).toISOString(),
  };
}

/** Live sessions and pi-side-agents per workstream, for one workstreams root. */
export class WorkstreamPresenceRegistry {
  readonly cards: StatusCardStore;

  constructor(cards: StatusCardStore = new StatusCardStore()) {
    this.cards = cards;
  }

  listForRoot(root: string, options: ListPresenceOptions = {}): PresenceEntry[] {
    const resolvedRoot = resolve(root);
    const entries: PresenceEntry[] = [];
    const seenSideAgentIds = new Set<string>();
    const seenSessionIds = new Set<string>();

    for (const card of this.cards.list()) {
      if (card.status === "exited" || resolve(card.root) !== resolvedRoot) continue;
      entries.push(cardToPresenceEntry(card));
      seenSessionIds.add(card.id);
      if (card.sideAgentId) seenSideAgentIds.add(card.sideAgentId);
    }

    const sideEntries = loadSideAgentPresenceEntries(
      resolvedRoot,
      options.workstreams,
      options.cwdForSideAgents ?? dirname(resolvedRoot),
      seenSideAgentIds,
      seenSessionIds,
      new Date().toISOString(),
    );
    entries.push(...sideEntries);
    entries.sort((a, b) => a.startedAt.localeCompare(b.startedAt));
    return entries;
  }

  groupBySlug(root: string, options: ListPresenceOptions = {}): Map<string, PresenceEntry[]> {
    const map = new Map<string, PresenceEntry[]>();
    for (const entry of this.listForRoot(root, options)) {
      const list = map.get(entry.slug) ?? [];
      list.push(entry);
      map.set(entry.slug, list);
    }
    return map;
  }
}

export function formatPresenceLabel(entry: PresenceEntry, currentSessionId?: string | null): string {
  const isSelf = Boolean(currentSessionId && entry.sessionId === currentSessionId);
  const parts: string[] = [];
  if (entry.kind === "side-agent") {
    parts.push(`side:${entry.sideAgentId ?? entry.sessionId.slice(0, 8)}`);
    if (entry.status) parts.push(`[${entry.status}]`);
  } else {
    const name = entry.sessionName?.trim() || `pid:${entry.pid}`;
    parts.push(isSelf ? `${name} (this)` : name);
    if (!isSelf && entry.status && entry.status !== "idle") parts.push(`[${entry.status}]`);
  }
  if (entry.branch) {
    parts.push(`@${entry.branch}`);
  } else if (entry.cwd) {
    parts.push(basename(entry.cwd));
  }
  if (Number.isInteger(entry.tmuxWindowIndex)) {
    parts.push(`tmux#${entry.tmuxWindowIndex}`);
  }
  return parts.join(" ");
}
