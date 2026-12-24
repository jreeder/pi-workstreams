import { mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { isProcessAlive } from "./process.ts";

export const STATUS_CARD_FORMAT_VERSION = 1;

/** `attention` means the session is blocked until the user answers a prompt. */
export type SessionStatus = "working" | "idle" | "attention" | "error";

/** How much of the model's context window the conversation takes up. */
export interface ContextUse {
  tokens: number;
  window: number;
}

export interface WaitingFor {
  kind: string;
  title?: string;
  /** Epoch ms. */
  since: number;
}

/**
 * One live Pi session, stored as `<dir>/<id>.json` and written only by that
 * session. Field names follow pi-king's session-status format where they mean
 * the same thing.
 */
export interface StatusCard {
  formatVersion: typeof STATUS_CARD_FORMAT_VERSION;
  id: string;
  name?: string;
  pid: number;
  /** See `readProcessStart`. */
  processStart?: string;
  /** Epoch ms when the process started. */
  startedAt: number;
  /** Epoch ms of the last change to this card. */
  lastActivity: number;
  status: SessionStatus;
  /** Epoch ms when `status` last changed. */
  statusSince?: number;
  /** First line of the prompt that started the latest run. */
  activity?: string;
  waitingFor?: WaitingFor;
  /** Why the last run failed, with `status` "error". */
  error?: string;
  /** The agent's last answer in the latest run, once that ended. Shortened if it is long. */
  result?: string;
  /** Epoch ms when the last run ended on its own, with its subagents. Not set after an abort or a restart. */
  finishedAt?: number;
  /** The session's own run is over, but its subagents still work. `status` is then `working`. */
  subagentsRunning?: boolean;
  cwd: string;
  branch?: string;
  model?: string;
  /** Updated after every turn. Not set until the model has answered, also after a compaction. */
  context?: ContextUse;
  sessionFile?: string;
  /** Workstreams root directory. */
  root: string;
  workstream: string;
  sideAgentId?: string;
}

/** A card as read back: `exited` when its process is gone. */
export interface ListedStatusCard extends Omit<StatusCard, "status"> {
  status: SessionStatus | "exited";
  /** Idle, and the user has not looked at the session since `finishedAt`. */
  unseen?: boolean;
}

/** When the session's last run ended, if it finished or failed. */
export function runEndedAt(card: Pick<ListedStatusCard, "status" | "finishedAt" | "statusSince">): number | undefined {
  if (card.status === "error") return card.statusSince;
  return card.status === "idle" ? card.finishedAt : undefined;
}

export interface StatusCardStoreOptions {
  dir?: string;
  isAlive?: (pid: number, processStart?: string) => boolean;
  now?: () => number;
}

/**
 * Every session and the dashboard must agree on this path, so it does not
 * follow the per-process PI_CODING_AGENT_DIR. PI_WS_STATUS_DIR is for tests
 * and sandboxes, and must then be set for every participant.
 */
export function getDefaultStatusDir(): string {
  return process.env.PI_WS_STATUS_DIR?.trim() || join(homedir(), ".pi", "ws", "status");
}

function parseCard(raw: string): StatusCard | null {
  let card: Partial<StatusCard> | null;
  try {
    card = JSON.parse(raw) as Partial<StatusCard> | null;
  } catch {
    return null;
  }
  const valid =
    card?.formatVersion === STATUS_CARD_FORMAT_VERSION &&
    typeof card.id === "string" &&
    typeof card.pid === "number" &&
    typeof card.startedAt === "number" &&
    typeof card.lastActivity === "number" &&
    typeof card.status === "string" &&
    typeof card.cwd === "string" &&
    typeof card.root === "string" &&
    typeof card.workstream === "string";
  return valid ? (card as StatusCard) : null;
}

export class StatusCardStore {
  readonly dir: string;
  private readonly isAlive: (pid: number, processStart?: string) => boolean;
  private readonly now: () => number;

  constructor(options: StatusCardStoreOptions = {}) {
    this.dir = options.dir ?? getDefaultStatusDir();
    this.isAlive = options.isAlive ?? isProcessAlive;
    this.now = options.now ?? Date.now;
  }

  private seenPathFor(id: string): string {
    return join(this.dir, `${encodeURIComponent(id)}.seen`);
  }

  private pathFor(id: string): string {
    return join(this.dir, `${encodeURIComponent(id)}.json`);
  }

  /** Best effort: a session must keep working when its card can't be written. */
  write(card: Omit<StatusCard, "formatVersion" | "lastActivity">): void {
    const full: StatusCard = {
      ...card,
      formatVersion: STATUS_CARD_FORMAT_VERSION,
      lastActivity: this.now(),
    };
    const path = this.pathFor(card.id);
    const tmpPath = `${path}.${process.pid}.tmp`;
    try {
      mkdirSync(this.dir, { recursive: true, mode: 0o700 });
      writeFileSync(tmpPath, `${JSON.stringify(full, null, 2)}\n`, { encoding: "utf8", mode: 0o600 });
      renameSync(tmpPath, path);
    } catch {
      this.removeFile(tmpPath);
    }
  }

  remove(id: string): void {
    this.removeFile(this.pathFor(id));
    this.removeFile(this.seenPathFor(id));
  }

  /**
   * Records that the user looked at a session. A separate file, because only
   * the session writes its card, and a dashboard has to say this too.
   */
  markSeen(id: string): void {
    try {
      writeFileSync(this.seenPathFor(id), String(this.now()), { encoding: "utf8", mode: 0o600 });
    } catch {
      // Best effort, as in write()
    }
  }

  private isUnseen(card: StatusCard): boolean {
    if (card.status !== "idle" || card.finishedAt === undefined) return false;
    try {
      return Number(readFileSync(this.seenPathFor(card.id), "utf8")) < card.finishedAt;
    } catch {
      return true; // Never looked at
    }
  }

  private removeFile(path: string): void {
    try {
      rmSync(path, { force: true });
    } catch {
      // Best effort, as in write()
    }
  }

  /** All readable cards, oldest process first. Crashed sessions are listed as `exited`. */
  list(): ListedStatusCard[] {
    let files: string[];
    try {
      files = readdirSync(this.dir).filter((f) => f.endsWith(".json"));
    } catch {
      return [];
    }
    const cards: ListedStatusCard[] = [];
    for (const file of files) {
      let raw: string;
      try {
        raw = readFileSync(join(this.dir, file), "utf8");
      } catch {
        continue; // Its session exited between readdir and read
      }
      const card = parseCard(raw);
      if (!card) continue;
      if (!this.isAlive(card.pid, card.processStart)) cards.push({ ...card, status: "exited" });
      else cards.push(this.isUnseen(card) ? { ...card, unseen: true } : card);
    }
    return cards.sort((a, b) => a.startedAt - b.startedAt || a.id.localeCompare(b.id));
  }

  /** Delete cards of sessions that crashed and have not changed for `maxAgeMs`. */
  pruneExited(maxAgeMs: number): void {
    for (const card of this.list()) {
      if (card.status === "exited" && this.now() - card.lastActivity > maxAgeMs) this.remove(card.id);
    }
  }
}
