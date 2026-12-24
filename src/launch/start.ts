import { basename, resolve } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { discoverWorkstreamsConfig, loadLaunchCommand, loadStartPrompt } from "../core/config.ts";
import { findWorkstreamBySlug } from "../core/schema/parser.ts";
import { StatusCardStore, type ListedStatusCard } from "../core/status/cards.ts";
import { describePlace, listWorkstreamWindows, managerOf, selectManager, type ManagedWindow } from "../mux/index.ts";
import { createLaunchScript, withFolderEnvironment } from "./environment.ts";

const READY_TIMEOUT_MS = 10_000;
const POLL_MS = 100;

export interface StartResult {
  window: ManagedWindow;
  alreadyRunning: boolean;
}

/** The live session that works on a workstream. Side agents don't count. */
function findLead(root: string, slug: string): ListedStatusCard | undefined {
  return new StatusCardStore()
    .list()
    .find((c) => c.status !== "exited" && !c.sideAgentId && c.workstream === slug && resolve(c.root) === root);
}

export interface StartOptions {
  slug: string;
  /** What the session should do first. A text that starts with "/" is sent as it is. */
  task?: string;
  /** An agent asked for this session, so it always gets a task, and can't start sessions itself. */
  startedByAgent?: boolean;
  /** Id of the session that gets a report when the new one completes a phase or fails. */
  reportTo?: string;
  /** Makes this Pi session let go of the workstream. Without it, a workstream that this session works on is refused. */
  release?: () => void;
  /** The folder Pi starts in. */
  cwd: string;
  /** Load direnv for `cwd`, for callers that may run in another project's environment. */
  loadFolderEnvironment?: boolean;
}

/**
 * The first prompt, or undefined to leave the session waiting for the user.
 * With a configured start prompt, a session without a task picks up the workstream.
 */
function buildFirstPrompt(slug: string, options: StartOptions): string | undefined {
  if (options.task?.startsWith("/")) return options.task;
  const template = loadStartPrompt();
  if (!options.task && !template && !options.startedByAgent) return undefined;
  const task = options.task ?? `Pick up workstream ${slug} and start work on its next open task.`;
  if (!template) return task;
  // Pi splits a template's arguments like a shell, so quotes in a quoted task need escaping.
  return template.replace(/"\{\{task\}\}"|\{\{task\}\}/g, (match) =>
    match.startsWith('"') ? `"${task.replaceAll('"', '\\"')}"` : task,
  );
}

/**
 * Starts the lead session of a workstream in a background window, with
 * this process's environment. Returns the existing window if it already runs.
 */
export function startWorkstream(options: StartOptions): StartResult {
  const cwd = resolve(options.cwd);
  const config = discoverWorkstreamsConfig(cwd);
  if (!config) throw new Error(`No workstreams directory found from ${cwd}.`);
  const ws = findWorkstreamBySlug(config, options.slug);
  if (!ws) throw new Error(`Workstream '${options.slug}' not found under ${config.root}.`);
  if (ws.dirState !== "active") throw new Error(`Workstream '${ws.slug}' is archived.`);
  const root = resolve(config.root);

  const previous = listWorkstreamWindows().find((w) => w.slug === ws.slug && w.root === root);
  if (previous && !previous.dead) {
    if (options.task) {
      throw new Error(`'${ws.slug}' is already running in ${describePlace(previous)}, so the task was not sent.`);
    }
    return { window: previous, alreadyRunning: true };
  }
  const lead = findLead(root, ws.slug);
  if (lead?.pid === process.pid && options.release) {
    options.release();
  } else if (lead) {
    const where = lead.pid === process.pid ? "this Pi session" : `another Pi session (pid ${lead.pid}, ${lead.cwd})`;
    throw new Error(`'${ws.slug}' is already open in ${where}. Run /ws off there first.`);
  }

  const prompt = buildFirstPrompt(ws.slug, options);
  const pi = [
    ...loadLaunchCommand(),
    ...["--workstream", ws.slug, "--name", ws.slug],
    ...(prompt ? ["--", prompt] : []),
  ];
  const manager = selectManager();
  const script = createLaunchScript(options.loadFolderEnvironment ? withFolderEnvironment(pi, cwd) : pi, {
    manager: manager.kind,
    startedByAgent: options.startedByAgent,
    reportTo: options.reportTo,
  });
  try {
    if (previous) managerOf(previous).close(previous);
    const window = manager.open({ cwd, sessionName: basename(cwd), root, slug: ws.slug, script: script.path });
    return { window, alreadyRunning: false };
  } catch (err) {
    script.discard();
    throw err;
  }
}

/** Waits for a new session to report itself. False if it is still not ready, for example at the trust prompt. */
export async function waitUntilReady(window: ManagedWindow): Promise<boolean> {
  const deadline = Date.now() + READY_TIMEOUT_MS;
  while (Date.now() < deadline) {
    if (findLead(window.root, window.slug)) return true;
    const failure = managerOf(window).readFailure(window);
    if (failure !== null) throw new Error(`Pi exited while starting '${window.slug}':\n${failure}`);
    await sleep(POLL_MS);
  }
  return false;
}

/** Starts a workstream in the background and says how it went, for callers that don't attach. */
export async function startInBackground(options: StartOptions): Promise<string> {
  const { window, alreadyRunning } = startWorkstream(options);
  const place = describePlace(window);
  if (alreadyRunning) return `'${window.slug}' is already running in ${place}.`;
  const outcome = (await waitUntilReady(window))
    ? `Started '${window.slug}' in ${place}.`
    : `Opened '${window.slug}' in ${place}, but Pi isn't ready yet. It may be waiting for an answer, such as project trust.`;
  return options.reportTo ? `${outcome} You get a message here when it completes a phase of its plan or fails.` : outcome;
}
