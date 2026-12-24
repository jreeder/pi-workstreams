import { join } from "node:path";
import { PACKAGE_ROOT } from "../core/config.ts";
import { managerOf, type Target } from "../mux/index.ts";
import { createLaunchScript } from "./environment.ts";

const SIDE_PANE_COLUMNS = 44;

/** Runs this package's `ws`, which may not be on PATH. */
export function wsCommand(...args: string[]): string[] {
  // Pi can be a Bun executable, which can't run scripts.
  const node = process.versions.bun ? "node" : process.execPath;
  return [node, join(PACKAGE_ROOT, "bin", "ws.js"), ...args];
}

/** Opens `ws side` at the left of a pane. `selected` is the key of the row to start on. */
export function openSidePane(beside: Target, selected?: string): void {
  const argv = wsCommand("side", ...(selected === undefined ? [] : [`--select=${selected}`]));
  const script = createLaunchScript(argv, { manager: beside.manager });
  try {
    managerOf(beside).openBeside(beside, script.path, SIDE_PANE_COLUMNS);
  } catch (err) {
    script.discard();
    throw err;
  }
}
