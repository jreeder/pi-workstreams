import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { homedir } from "node:os";

export interface TmuxTarget {
  /** Window id, unique on the server, such as `@12`. */
  id: string;
  session: string;
  /** Pane id, such as `%7`. Without it, the window's active pane is shown. */
  pane?: string;
}

export interface TmuxWindow extends TmuxTarget {
  /** Its command failed, and the window only stays open to show the error. */
  dead: boolean;
  /** Set on windows opened by `openWindow`, and empty on all others. */
  root: string;
  slug: string;
}

export interface OpenWindowInput {
  cwd: string;
  sessionName: string;
  root: string;
  slug: string;
  argv: string[];
}

function tmux(args: string[]): { ok: boolean; stdout: string; stderr: string } {
  // Without -u, tmux in a non-UTF-8 locale replaces tabs and non-ASCII characters in its output.
  const res = spawnSync("tmux", ["-u", ...args], { encoding: "utf8" });
  if (res.error) {
    const missing = (res.error as NodeJS.ErrnoException).code === "ENOENT";
    throw new Error(missing ? "tmux is not installed or not on PATH." : res.error.message);
  }
  return { ok: res.status === 0, stdout: res.stdout, stderr: res.stderr.trim() };
}

function rows(res: { ok: boolean; stdout: string }): string[][] {
  if (!res.ok) return []; // No server is running
  return res.stdout.split("\n").filter(Boolean).map((line) => line.split("\t"));
}

/** Windows opened by `openWindow` on the current tmux server. */
export function listWorkstreamWindows(): TmuxWindow[] {
  const format = "#{window_id}\t#{session_name}\t#{pane_dead}\t#{@ws_slug}\t#{@ws_root}";
  return rows(tmux(["list-windows", "-a", "-F", format]))
    .map(([id = "", session = "", dead = "", slug = "", root = ""]) => ({ id, session, dead: dead === "1", slug, root }))
    .filter((w) => w.slug !== "");
}

function contains(folder: string, path: string): boolean {
  return path === folder || path.startsWith(folder.endsWith("/") ? folder : `${folder}/`);
}

/**
 * The project's tmux session: the one that already holds its workstreams, or
 * else the one started in the closest folder at or above `cwd`. A session
 * started in the home folder or above only counts when this process runs in it.
 */
function findProjectSession(cwd: string, root: string): string | undefined {
  const sibling = listWorkstreamWindows().find((w) => w.root === root);
  if (sibling) return sibling.session;

  const pane = process.env.TMUX && process.env.TMUX_PANE;
  const current = pane ? tmux(["display-message", "-p", "-t", pane, "#{session_name}"]).stdout.trim() : "";
  return rows(tmux(["list-sessions", "-F", "#{session_name}\t#{session_path}"]))
    .map(([name = "", path = ""]) => ({ name, path, isCurrent: name === current }))
    .filter((s) => s.path !== "" && contains(s.path, cwd) && (s.isCurrent || !contains(s.path, homedir())))
    .sort((a, b) => b.path.length - a.path.length || Number(b.isCurrent) - Number(a.isCurrent))[0]?.name;
}

/** tmux replaces "." and ":" in session names, so a lookup by the original name would miss. */
function freeSessionName(wanted: string): string {
  const base = wanted.replace(/[.:]/g, "_");
  const taken = new Set(rows(tmux(["list-sessions", "-F", "#{session_name}"])).map(([name]) => name));
  let name = base;
  for (let i = 2; taken.has(name); i++) name = `${base}-${i}`;
  return name;
}

/**
 * Runs `argv` in a new background window of the project's session, and creates
 * that session if there is none. tmux runs several arguments directly, without
 * a shell, so they need no quoting.
 */
export function openWindow(input: OpenWindowInput): TmuxWindow {
  const existing = findProjectSession(input.cwd, input.root);
  const session = existing ?? freeSessionName(input.sessionName);
  // The final name may already be taken in this session, and targets must be unique.
  const temporaryName = `ws-${randomUUID()}`;
  const target = `=${session}:=${temporaryName}`;
  const create = existing ? ["new-window", "-d", "-t", `=${session}:`] : ["new-session", "-d", "-s", session];
  // One tmux call, so the window is never visible without its options.
  const res = tmux([
    ...[...create, "-P", "-F", "#{window_id}", "-n", temporaryName, "-c", input.cwd, "--"],
    ...input.argv.map(escapeSeparator),
    ...[";", "set-option", "-w", "-t", target, "@ws_slug", input.slug],
    ...[";", "set-option", "-w", "-t", target, "@ws_root", input.root],
    // Keeps the error on screen when the command fails; a normal exit still closes the window.
    ...[";", "set-option", "-w", "-t", target, "remain-on-exit", "failed"],
    ...[";", "rename-window", "-t", target, input.slug],
  ]);
  if (!res.ok) throw new Error(`tmux could not open a window: ${res.stderr}`);
  return { id: res.stdout.trim(), session, dead: false, root: input.root, slug: input.slug };
}

/** tmux treats an argument that ends in ";" as the end of a command. */
function escapeSeparator(arg: string): string {
  return arg.endsWith(";") ? `${arg.slice(0, -1)}\\;` : arg;
}

/** The output of a window whose command failed, or null while it runs. */
export function readFailure(window: TmuxWindow): string | null {
  const dead = tmux(["display-message", "-p", "-t", window.id, "#{pane_dead}"]);
  if (dead.ok && dead.stdout.trim() === "0") return null;
  return tmux(["capture-pane", "-p", "-S", "-", "-t", window.id]).stdout.trim();
}

export function closeWindow(window: TmuxWindow): void {
  tmux(["kill-window", "-t", window.id]);
}

/** The pane a process runs in, found through its parent processes, or undefined outside tmux. */
export function findPaneOfProcess(pid: number): TmuxTarget | undefined {
  const panes = new Map(
    rows(tmux(["list-panes", "-a", "-F", "#{pane_pid}\t#{pane_id}\t#{window_id}\t#{session_name}"])).map(
      ([panePid, pane, id = "", session = ""]) => [Number(panePid), { pane, id, session }],
    ),
  );
  const parents = new Map(
    spawnSync("ps", ["-axo", "pid=,ppid="], { encoding: "utf8" })
      .stdout.split("\n")
      .map((line) => line.trim().split(/\s+/).map(Number) as [number, number]),
  );
  for (let current: number | undefined = pid; current; current = parents.get(current)) {
    const pane = panes.get(current);
    if (pane) return pane;
  }
  return undefined;
}

function targetSpec(target: TmuxTarget): string {
  return `=${target.session}:${target.id}${target.pane ? `.${target.pane}` : ""}`;
}

/** Switches the tmux client this process runs in to the window. False outside tmux. */
export function switchToWindow(target: TmuxTarget): boolean {
  if (!process.env.TMUX) return false;
  return tmux(["switch-client", "-t", targetSpec(target)]).ok;
}

/** Shows the window in this terminal, and returns when the user detaches from it. */
export function attachWindow(target: TmuxTarget): void {
  if (switchToWindow(target)) return;
  const { TMUX: _stale, ...env } = process.env;
  const res = spawnSync("tmux", ["attach-session", "-t", targetSpec(target)], { stdio: "inherit", env });
  if (res.status !== 0) throw new Error(`tmux could not attach to ${target.session}.`);
}
