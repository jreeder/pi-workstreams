import { resolve } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import type { ListedStatusCard, StatusCardStore } from "../core/status/cards.ts";

const POLL_MS = 500;
/** How long a session must be in a state before a wait ends. Longer than the gap between a run and its follow-up. */
const SETTLE_MS = 5000;

const STATE_TEXT: Record<ListedStatusCard["status"], string> = {
  working: "working",
  idle: "idle",
  attention: "waiting for the user",
  error: "stopped with an error",
  exited: "crashed",
};

function formatDuration(ms: number): string {
  const minutes = Math.floor(ms / 60_000);
  if (minutes < 1) return `${Math.max(0, Math.floor(ms / 1000))}s`;
  return minutes < 60 ? `${minutes}m` : `${Math.floor(minutes / 60)}h ${minutes % 60}m`;
}

/** One line on what a session is doing. */
export function summarizeSession(card: ListedStatusCard): string {
  const state = card.status === "idle" && card.finishedAt !== undefined ? "finished" : STATE_TEXT[card.status];
  const since = card.status === "exited" ? card.lastActivity : card.statusSince;
  return [
    `\`${card.workstream}\`${card.sideAgentId ? ` (side agent ${card.sideAgentId})` : ""}: ${state}`,
    since !== undefined && `for ${formatDuration(Date.now() - since)}`,
    card.subagentsRunning && "(subagents running)",
    card.activity && `· prompt: ${card.activity}`,
  ]
    .filter(Boolean)
    .join(" ");
}

/** `summarizeSession`, with what the session asks, why it failed, or its last answer. */
export function describeSession(card: ListedStatusCard): string {
  const lines = [summarizeSession(card)];
  if (card.status === "attention") lines.push(`Question to the user: ${card.waitingFor?.title ?? "unknown"}`);
  if (card.status === "error" && card.error) lines.push(`Error: ${card.error}`);
  if (card.status !== "working" && card.result) lines.push("Last answer:", card.result);
  return lines.join("\n");
}

/** Sessions on workstreams under `root`, without the one that asks. */
export function listOtherSessions(cards: StatusCardStore, root: string, ownId: string | null): ListedStatusCard[] {
  return cards.list().filter((c) => c.id !== ownId && resolve(c.root) === resolve(root));
}

/** The session that works on a workstream. Side agents don't count, and a crashed one only if there is no other. */
function findLead(sessions: ListedStatusCard[], slug: string): ListedStatusCard | undefined {
  const leads = sessions.filter((c) => c.workstream === slug && !c.sideAgentId);
  return leads.find((c) => c.status !== "exited") ?? leads.at(-1);
}

export interface WaitResult {
  slug: string;
  /** Undefined if the session was closed or let go of the workstream. */
  card?: ListedStatusCard;
}

export interface WaitOptions {
  slugs: string[];
  list: () => ListedStatusCard[];
  timeoutMs: number;
  signal?: AbortSignal;
  settleMs?: number;
}

/**
 * Waits until every session has stopped working, or until one of them needs
 * help: it waits for the user, failed, or is gone.
 */
export async function waitForSessions(options: WaitOptions): Promise<{ results: WaitResult[]; timedOut: boolean }> {
  const { slugs, list, timeoutMs, signal, settleMs = SETTLE_MS } = options;
  const atStart = list();
  const missing = slugs.filter((slug) => !findLead(atStart, slug));
  if (missing.length > 0) throw new Error(`No session is open on ${missing.map((s) => `'${s}'`).join(", ")}.`);

  const deadline = Date.now() + timeoutMs;
  const lastFound = new Map<string, number>();
  while (true) {
    const sessions = list();
    const now = Date.now();
    const results = slugs.map((slug): WaitResult => ({ slug, card: findLead(sessions, slug) }));
    const stopped = results.filter(({ slug, card }) => {
      if (card) lastFound.set(slug, now);
      if (card?.status === "exited") return true;
      if (card?.status === "working") return false;
      // Without a card, it may only be reloading.
      return now - ((card ? card.statusSince : lastFound.get(slug)) ?? 0) >= settleMs;
    });
    const needsHelp = stopped.some(({ card }) => card?.status !== "idle");
    if (needsHelp || stopped.length === slugs.length) return { results, timedOut: false };
    if (now >= deadline) return { results, timedOut: true };
    await sleep(Math.min(POLL_MS, deadline - now), undefined, { signal });
  }
}

