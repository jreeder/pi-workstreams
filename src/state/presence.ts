import {
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import type { Workstream } from "../schema/model.ts";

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

interface PresenceFile {
  version: 1;
  sessions: Record<string, PresenceEntry>;
}

export interface PresenceRegistryOptions {
  presencePath?: string;
  staleMs?: number;
  isPidAlive?: (pid: number) => boolean;
  now?: () => number;
}

export interface ListPresenceOptions {
  workstreams?: Workstream[];
  cwdForSideAgents?: string;
  pruneDisk?: boolean;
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

export function getDefaultPresencePath(): string {
  return join(homedir(), ".pi", "agent", "workstream-presence.json");
}

export function defaultIsPidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    const code = (err as NodeJS.ErrnoException | undefined)?.code;
    // EPERM means the process exists but belongs to another user
    return code === "EPERM";
  }
}

function isPlainRecord(val: unknown): val is Record<string, unknown> {
  return Boolean(val) && Object.prototype.toString.call(val) === "[object Object]";
}

function loadPresenceFile(filePath: string): PresenceFile {
  if (!existsSync(filePath)) {
    return { version: 1, sessions: {} };
  }
  try {
    const parsed = JSON.parse(readFileSync(filePath, "utf8")) as Partial<PresenceFile>;
    if (parsed?.version === 1 && isPlainRecord(parsed.sessions)) {
      return { version: 1, sessions: parsed.sessions as Record<string, PresenceEntry> };
    }
  } catch {
    // Corrupted file; start clean
  }
  return { version: 1, sessions: {} };
}

function savePresenceFileAtomic(filePath: string, data: PresenceFile): void {
  try {
    mkdirSync(dirname(filePath), { recursive: true });
    const serialized = `${JSON.stringify(data, null, 2)}\n`;
    const tmpPath = `${filePath}.${process.pid}.${Math.random().toString(16).slice(2, 8)}.tmp`;
    writeFileSync(tmpPath, serialized, "utf8");
    try {
      renameSync(tmpPath, filePath);
    } catch {
      writeFileSync(filePath, serialized, "utf8");
      try {
        unlinkSync(tmpPath);
      } catch {
        // ignore
      }
    }
  } catch {
    // Best-effort presence write
  }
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

export class WorkstreamPresenceRegistry {
  private readonly presencePath: string;
  private readonly staleMs: number;
  private readonly isPidAlive: (pid: number) => boolean;
  private readonly now: () => number;

  constructor(options: PresenceRegistryOptions = {}) {
    this.presencePath = options.presencePath ?? getDefaultPresencePath();
    this.staleMs = options.staleMs ?? 5 * 60 * 1000;
    this.isPidAlive = options.isPidAlive ?? defaultIsPidAlive;
    this.now = options.now ?? (() => Date.now());
  }

  getPath(): string {
    return this.presencePath;
  }

  private isEntryLive(entry: PresenceEntry, nowMs: number): boolean {
    if (!entry.sessionId || !entry.slug || !entry.root) return false;
    if (!this.isPidAlive(entry.pid)) return false;
    const updatedMs = Date.parse(entry.updatedAt);
    if (Number.isFinite(updatedMs) && nowMs - updatedMs > this.staleMs) {
      return false;
    }
    return true;
  }

  private pruneInPlace(data: PresenceFile, nowMs: number): boolean {
    let changed = false;
    for (const [id, entry] of Object.entries(data.sessions)) {
      if (!entry || !this.isEntryLive(entry, nowMs)) {
        delete data.sessions[id];
        changed = true;
      }
    }
    return changed;
  }

  upsert(
    entry: Omit<PresenceEntry, "startedAt" | "updatedAt"> & {
      startedAt?: string;
      updatedAt?: string;
    },
  ): PresenceEntry {
    const nowMs = this.now();
    const nowIso = new Date(nowMs).toISOString();
    const data = loadPresenceFile(this.presencePath);
    this.pruneInPlace(data, nowMs);

    const existing = data.sessions[entry.sessionId];
    const normalized: PresenceEntry = {
      ...entry,
      root: resolve(entry.root),
      cwd: resolve(entry.cwd),
      startedAt: entry.startedAt ?? existing?.startedAt ?? nowIso,
      updatedAt: entry.updatedAt ?? nowIso,
    };
    data.sessions[entry.sessionId] = normalized;
    savePresenceFileAtomic(this.presencePath, data);
    return normalized;
  }

  remove(sessionId: string): void {
    if (!sessionId) return;
    const data = loadPresenceFile(this.presencePath);
    const pruned = this.pruneInPlace(data, this.now());
    const hadEntry = Object.prototype.hasOwnProperty.call(data.sessions, sessionId);
    if (hadEntry) {
      delete data.sessions[sessionId];
    }
    if (hadEntry || pruned) {
      savePresenceFileAtomic(this.presencePath, data);
    }
  }

  listForRoot(root: string, options: ListPresenceOptions = {}): PresenceEntry[] {
    const resolvedRoot = resolve(root);
    const nowMs = this.now();
    const nowIso = new Date(nowMs).toISOString();
    const data = loadPresenceFile(this.presencePath);
    const pruned = this.pruneInPlace(data, nowMs);
    if (pruned && options.pruneDisk !== false && existsSync(this.presencePath)) {
      savePresenceFileAtomic(this.presencePath, data);
    }

    const entries: PresenceEntry[] = [];
    const seenSideAgentIds = new Set<string>();
    const seenSessionIds = new Set<string>();

    for (const entry of Object.values(data.sessions)) {
      if (resolve(entry.root) !== resolvedRoot) continue;
      entries.push(entry);
      seenSessionIds.add(entry.sessionId);
      if (entry.sideAgentId) seenSideAgentIds.add(entry.sideAgentId);
    }

    const searchBase = options.cwdForSideAgents ?? dirname(resolvedRoot);
    const sideEntries = loadSideAgentPresenceEntries(
      resolvedRoot,
      options.workstreams,
      searchBase,
      seenSideAgentIds,
      seenSessionIds,
      nowIso,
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
