import { mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { basename, delimiter, join } from "node:path";
import { PACKAGE_ROOT } from "../core/config.ts";
import { isProcessAlive, readProcessStart } from "../core/status/process.ts";
import { findPaneOfProcess, getPane, managerOf, type Target } from "../mux/index.ts";
import { createLaunchScript, shellQuote } from "./environment.ts";

const SIDE_PANE_COLUMNS = 44;

/** Runs this package's `ws`, which may not be on PATH. */
export function wsCommand(...args: string[]): string[] {
  // Pi can be a Bun executable, which can't run scripts.
  const node = process.versions.bun ? "node" : process.execPath;
  return [node, join(PACKAGE_ROOT, "bin", "ws.js"), ...args];
}

function registryDir(): string {
  return join(homedir(), ".pi", "ws", "side");
}

/** Makes this process known as a side pane. Returns what ends that. */
export function registerSidePane(): () => void {
  const path = join(registryDir(), String(process.pid));
  mkdirSync(registryDir(), { recursive: true, mode: 0o700 });
  writeFileSync(path, readProcessStart(process.pid) ?? "", { mode: 0o600 });
  return () => rmSync(path, { force: true });
}

/** Process ids of the side panes in the target's window. */
function findSidePanes(target: Target): number[] {
  let names: string[];
  try {
    names = readdirSync(registryDir());
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw err;
  }
  return names.map(Number).filter((pid) => {
    const path = join(registryDir(), String(pid));
    let start: string;
    try {
      start = readFileSync(path, "utf8");
    } catch {
      return false; // It was just closed
    }
    if (!isProcessAlive(pid, start)) {
      rmSync(path, { force: true });
      return false;
    }
    const pane = findPaneOfProcess(pid);
    return pane?.manager === target.manager && pane.id === target.id;
  });
}

export interface SidePaneOptions {
  /** Key of the row to start on. */
  selected?: string;
  filter?: string;
  focus?: boolean;
  /** Start it from the user's shell, for a caller whose environment lacks what the shell sets up. */
  throughShell?: boolean;
}

/** Opens `ws side` at the left of a pane, unless its window already has one. */
export function openSidePane(beside: Target, options: SidePaneOptions = {}): void {
  if (findSidePanes(beside).length > 0) return;
  let argv = wsCommand("side");
  if (options.selected !== undefined) argv.push(`--select=${options.selected}`);
  if (options.filter) argv.push(`--filter=${options.filter}`);
  const shell = process.env.SHELL ?? "";
  if (options.throughShell && ["bash", "zsh", "fish"].includes(basename(shell))) {
    argv = [shell, "-lic", `exec ${argv.map(shellQuote).join(" ")}`];
  }
  const script = createLaunchScript(argv, { manager: beside.manager });
  try {
    managerOf(beside).openBeside(beside, script.path, { columns: SIDE_PANE_COLUMNS, focus: options.focus ?? false });
  } catch (err) {
    script.discard();
    throw err;
  }
}

/**
 * Closes the side pane in a pane's window, or opens one next to that pane. For a
 * key of the session manager, whose PATH may lack its own command. `binDir` is
 * the folder of that command.
 */
export function toggleSidePane(paneName: string, binDir?: string): void {
  if (binDir) process.env.PATH = [process.env.PATH, binDir].filter(Boolean).join(delimiter);
  const pane = getPane(paneName);
  const open = findSidePanes(pane);
  for (const pid of open) process.kill(pid, "SIGTERM");
  if (open.length === 0) openSidePane(pane, { focus: true, throughShell: true });
}
