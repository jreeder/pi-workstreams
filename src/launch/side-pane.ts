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

/** Opens `ws side` at the left of a pane. `start` is what it shows at first: the key of the selected row, and a filter. */
export function openSidePane(beside: Target, start: { selected?: string; filter?: string } = {}): void {
  const argv = wsCommand("side");
  if (start.selected !== undefined) argv.push(`--select=${start.selected}`);
  if (start.filter) argv.push(`--filter=${start.filter}`);
  const script = createLaunchScript(argv, { manager: beside.manager });
  try {
    managerOf(beside).openBeside(beside, script.path, SIDE_PANE_COLUMNS);
  } catch (err) {
    script.discard();
    throw err;
  }
}
