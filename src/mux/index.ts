import { loadSessionManager } from "../core/config.ts";
import { herdr } from "./herdr.ts";
import { findHost } from "./host.ts";
import { rex } from "./rex.ts";
import { tmux } from "./tmux.ts";
import type { ManagedWindow, SessionManager, SessionManagerKind, Target } from "./types.ts";

export type { ManagedWindow, SessionManager, SessionManagerKind, Target } from "./types.ts";

const PLACE_NAMES: Record<SessionManagerKind, string> = {
  tmux: "tmux session",
  herdr: "herdr workspace",
  rex: "Rex session",
};

const MANAGERS: Record<SessionManagerKind, SessionManager> = { tmux, herdr, rex };

export function managerOf(target: Target): SessionManager {
  return MANAGERS[target.manager];
}

/** Where new windows open: the user's choice, or what this process runs in, or else tmux. */
export function selectManager(): SessionManager {
  return MANAGERS[loadSessionManager() ?? findHost().manager ?? "tmux"];
}

/** Windows opened for workstreams, in every session manager. */
export function listWorkstreamWindows(): ManagedWindow[] {
  return Object.values(MANAGERS).flatMap((manager) => manager.listWindows());
}

export function describePlace(target: Target): string {
  return `${PLACE_NAMES[target.manager]} ${target.session}`;
}

/** The pane a process runs in, or undefined outside a session manager. */
export function findPaneOfProcess(pid: number): Target | undefined {
  const { manager, pids } = findHost(pid);
  return manager && MANAGERS[manager].findPane(pids);
}

/** Finds a pane by its manager and the id that this manager gave it, such as `tmux:%3`. */
export function getPane(name: string): Target {
  const [, kind = "", id = ""] = /^([^:]*):(.*)$/.exec(name) ?? [];
  if (!Object.hasOwn(MANAGERS, kind)) throw new Error(`"${name}" is not a pane. Give it as tmux:ID, herdr:ID or rex:ID.`);
  const pane = MANAGERS[kind as SessionManagerKind].getPane(id);
  if (!pane) throw new Error(`There is no pane ${id} in ${kind}.`);
  return pane;
}

/** Shows the target without taking over this terminal. False if this process runs somewhere else. */
export function switchToWindow(target: Target): boolean {
  if (findHost().manager !== target.manager) return false;
  managerOf(target).switchTo(target);
  return true;
}

/** Shows the target, in this terminal if needed. It then returns when the user detaches. */
export function attachWindow(target: Target): void {
  if (!switchToWindow(target)) managerOf(target).attach(target);
}
