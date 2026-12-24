import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { startInBackground } from "../launch/start.ts";
import type { WorkstreamSessionStore } from "../state/session.ts";

export interface HandOffOptions {
  slug: string;
  task?: string;
  cwd: string;
  startedByAgent?: boolean;
  reportTo?: string;
}

/**
 * Opens a workstream in its own Pi session next to this one. If this session
 * works on it, it lets go first, because a workstream has one lead session.
 */
export async function handOffWorkstream(
  pi: ExtensionAPI,
  store: WorkstreamSessionStore,
  options: HandOffOptions,
): Promise<string> {
  let released = false;
  const release = () => {
    store.bind(pi, null);
    released = true;
  };
  try {
    const outcome = await startInBackground({ ...options, release });
    return released ? `${outcome} This session is no longer bound to it.` : outcome;
  } catch (err) {
    if (released) store.bind(pi, options.slug);
    throw err;
  }
}

/** `handOffWorkstream` for commands and the dashboard, which report to the user. */
export async function startFromPi(
  pi: ExtensionAPI,
  store: WorkstreamSessionStore,
  ctx: Pick<ExtensionContext, "cwd" | "ui">,
  slug: string,
  task?: string,
): Promise<void> {
  try {
    ctx.ui.notify(await handOffWorkstream(pi, store, { slug, task, cwd: ctx.cwd }), "info");
  } catch (err) {
    ctx.ui.notify(err instanceof Error ? err.message : String(err), "error");
  }
}
