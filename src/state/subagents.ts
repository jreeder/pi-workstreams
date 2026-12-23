import { randomUUID } from "node:crypto";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

/** pi-subagents' event-bus RPC, described in its docs/extension-api.md. */
const REQUEST_EVENT = "subagents:rpc:v1:request";
const REPLY_EVENT_PREFIX = "subagents:rpc:v1:reply:";
const CHANGE_EVENTS = [
  "subagents:rpc:v1:ready",
  "subagent:jobs-changed",
  "subagent:async-started",
  "subagent:async-complete",
  "subagent:child-status",
  "subagent:process-terminal",
];
/** Change events come in bursts, and can precede the change itself. */
const REFRESH_DELAY_MS = 250;

export interface SubagentWatcher {
  /** Asks again soon, also without a change event. */
  refresh(): void;
  dispose(): void;
}

/**
 * Reports whether pi-subagents has subagents running for this session. Does
 * nothing when that package isn't installed, since nobody replies then.
 */
export function watchSubagents(
  events: ExtensionAPI["events"],
  onChange: (running: boolean) => void,
): SubagentWatcher {
  let timer: NodeJS.Timeout | undefined;
  let stopListening: (() => void) | undefined;

  const ask = () => {
    timer = undefined;
    // Drops an unanswered request, so a late reply can't overwrite a newer one.
    stopListening?.();
    const requestId = randomUUID();
    stopListening = events.on(`${REPLY_EVENT_PREFIX}${requestId}`, (reply) => {
      stopListening?.();
      stopListening = undefined;
      const active = (reply as { data?: { fleet?: { totalActive?: unknown } } } | undefined)?.data?.fleet?.totalActive;
      if (typeof active === "number") onChange(active > 0);
    });
    events.emit(REQUEST_EVENT, { version: 1, requestId, method: "status" });
  };
  const refresh = () => {
    if (timer) return;
    timer = setTimeout(ask, REFRESH_DELAY_MS);
    timer.unref();
  };

  const subscriptions = CHANGE_EVENTS.map((name) => events.on(name, refresh));
  return {
    refresh,
    dispose() {
      clearTimeout(timer);
      stopListening?.();
      for (const unsubscribe of subscriptions) unsubscribe();
    },
  };
}
