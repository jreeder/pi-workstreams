import { basename, resolve } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { discoverWorkstreamsConfig, loadLaunchCommand } from "../core/config.ts";
import { findWorkstreamBySlug } from "../core/schema/parser.ts";
import { StatusCardStore, type ListedStatusCard } from "../core/status/cards.ts";
import { closeWindow, listWorkstreamWindows, openWindow, readFailure, type TmuxWindow } from "../mux/tmux.ts";
import { createLaunchScript } from "./environment.ts";

const READY_TIMEOUT_MS = 10_000;
const POLL_MS = 100;

export interface StartResult {
  window: TmuxWindow;
  alreadyRunning: boolean;
}

/** The live session that works on a workstream. Side agents don't count. */
function findLead(root: string, slug: string): ListedStatusCard | undefined {
  return new StatusCardStore()
    .list()
    .find((c) => c.status !== "exited" && !c.sideAgentId && c.workstream === slug && resolve(c.root) === root);
}

/**
 * Starts the lead session of a workstream in a background tmux window, with
 * this process's environment. Returns the existing window if it already runs.
 */
export function startWorkstream(options: { slug: string; prompt?: string; cwd: string }): StartResult {
  const cwd = resolve(options.cwd);
  const config = discoverWorkstreamsConfig(cwd);
  if (!config) throw new Error(`No workstreams directory found from ${cwd}.`);
  const ws = findWorkstreamBySlug(config, options.slug);
  if (!ws) throw new Error(`Workstream '${options.slug}' not found under ${config.root}.`);
  if (ws.dirState !== "active") throw new Error(`Workstream '${ws.slug}' is archived.`);
  const root = resolve(config.root);

  const previous = listWorkstreamWindows().find((w) => w.slug === ws.slug && w.root === root);
  if (previous && !previous.dead) {
    if (options.prompt) {
      throw new Error(`'${ws.slug}' is already running in tmux session ${previous.session}, so the prompt was not sent.`);
    }
    return { window: previous, alreadyRunning: true };
  }
  const lead = findLead(root, ws.slug);
  if (lead) {
    const where = lead.pid === process.pid ? "this Pi session" : `another Pi session (pid ${lead.pid}, ${lead.cwd})`;
    throw new Error(`'${ws.slug}' is already open in ${where}. Run /ws off there first.`);
  }
  if (previous) closeWindow(previous);

  const script = createLaunchScript([
    ...loadLaunchCommand(),
    ...["--workstream", ws.slug, "--name", ws.slug],
    ...(options.prompt ? ["--", options.prompt] : []),
  ]);
  try {
    const window = openWindow({ cwd, sessionName: basename(cwd), root, slug: ws.slug, argv: script.argv });
    return { window, alreadyRunning: false };
  } catch (err) {
    script.discard();
    throw err;
  }
}

/** Waits for a new session to report itself. False if it is still not ready, for example at the trust prompt. */
export async function waitUntilReady(window: TmuxWindow): Promise<boolean> {
  const deadline = Date.now() + READY_TIMEOUT_MS;
  while (Date.now() < deadline) {
    if (findLead(window.root, window.slug)) return true;
    const failure = readFailure(window);
    if (failure !== null) throw new Error(`Pi exited while starting '${window.slug}':\n${failure}`);
    await sleep(POLL_MS);
  }
  return false;
}

/** Starts a workstream in the background and says how it went, for callers that don't attach. */
export async function startInBackground(options: { slug: string; prompt?: string; cwd: string }): Promise<string> {
  const { window, alreadyRunning } = startWorkstream(options);
  const place = `tmux session ${window.session}`;
  if (alreadyRunning) return `'${window.slug}' is already running in ${place}.`;
  return (await waitUntilReady(window))
    ? `Started '${window.slug}' in ${place}.`
    : `Opened '${window.slug}' in ${place}, but Pi isn't ready yet. It may be waiting for an answer, such as project trust.`;
}
