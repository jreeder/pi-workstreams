import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { findClosestPlacement } from "./placement.ts";
import type { ManagedWindow, OpenWindowInput, SessionManager, Target } from "./types.ts";

function run(args: string[]): { ok: boolean; stdout: string; stderr: string } {
  // Without -u, tmux in a non-UTF-8 locale replaces tabs and non-ASCII characters in its output.
  const res = spawnSync("tmux", ["-u", ...args], { encoding: "utf8" });
  if (res.error) {
    // Not an exception, because sessions can also run in herdr, in Rex or in a plain terminal.
    if ((res.error as NodeJS.ErrnoException).code === "ENOENT") {
      return { ok: false, stdout: "", stderr: "tmux is not installed or not on PATH." };
    }
    throw res.error;
  }
  return { ok: res.status === 0, stdout: res.stdout, stderr: res.stderr.trim() };
}

function rows(res: { ok: boolean; stdout: string }): string[][] {
  if (!res.ok) return []; // No server is running
  return res.stdout.split("\n").filter(Boolean).map((line) => line.split("\t"));
}

/** By pane, because a window can also hold a side pane or one that the user opened. */
function listWindows(): ManagedWindow[] {
  const format = "#{window_id}\t#{pane_id}\t#{session_name}\t#{pane_dead}\t#{@ws_slug}\t#{@ws_root}";
  return rows(run(["list-panes", "-a", "-F", format]))
    .map(([id = "", pane = "", session = "", dead = "", slug = "", root = ""]) => ({ manager: "tmux" as const, id, pane, session, dead: dead === "1", slug, root }))
    .filter((w) => w.slug !== "");
}

/** The session that already holds the project's workstreams, or else the one started closest to `cwd`. */
function findProjectSession(cwd: string, root: string): string | undefined {
  const sibling = listWindows().find((w) => w.root === root);
  if (sibling) return sibling.session;

  const pane = process.env.TMUX && process.env.TMUX_PANE;
  const current = pane ? run(["display-message", "-p", "-t", pane, "#{session_name}"]).stdout.trim() : "";
  const sessions = rows(run(["list-sessions", "-F", "#{session_name}\t#{session_path}"]));
  return findClosestPlacement(
    sessions.map(([id = "", folder = ""]) => ({ id, folder, isCurrent: id === current })),
    cwd,
  );
}

/** tmux replaces "." and ":" in session names, so a lookup by the original name would miss. */
function freeSessionName(wanted: string): string {
  const base = wanted.replace(/[.:]/g, "_");
  const taken = new Set(rows(run(["list-sessions", "-F", "#{session_name}"])).map(([name]) => name));
  let name = base;
  for (let i = 2; taken.has(name); i++) name = `${base}-${i}`;
  return name;
}

/** tmux runs several arguments directly, without a shell, so they need no quoting. */
function open(input: OpenWindowInput): ManagedWindow {
  const existing = findProjectSession(input.cwd, input.root);
  const session = existing ?? freeSessionName(input.sessionName);
  // The final name may already be taken in this session, and targets must be unique.
  const temporaryName = `ws-${randomUUID()}`;
  const target = `=${session}:=${temporaryName}`;
  const create = existing ? ["new-window", "-d", "-t", `=${session}:`] : ["new-session", "-d", "-s", session];
  // One tmux call, so the window is never visible without its options.
  const res = run([
    ...[...create, "-P", "-F", "#{window_id}\t#{pane_id}", "-n", temporaryName, "-c", input.cwd, "--"],
    ...["/bin/sh", input.script],
    ...[";", "set-option", "-p", "-t", target, "@ws_slug", input.slug],
    ...[";", "set-option", "-p", "-t", target, "@ws_root", input.root],
    // Keeps the error on screen when the command fails; a normal exit still closes the window.
    ...[";", "set-option", "-p", "-t", target, "remain-on-exit", "failed"],
    ...[";", "rename-window", "-t", target, input.slug],
  ]);
  if (!res.ok) throw new Error(`tmux could not open a window: ${res.stderr}`);
  const [id = "", pane = ""] = res.stdout.trim().split("\t");
  return { manager: "tmux", id, pane, session, dead: false, root: input.root, slug: input.slug };
}

function targetSpec(target: Target): string {
  return `=${target.session}:${target.id}${target.pane ? `.${target.pane}` : ""}`;
}

export const tmux: SessionManager = {
  kind: "tmux",
  listWindows,
  open,

  readFailure(window) {
    const dead = run(["display-message", "-p", "-t", window.pane ?? window.id, "#{pane_dead}"]);
    if (dead.ok && dead.stdout.trim() === "0") return null;
    return run(["capture-pane", "-p", "-S", "-", "-t", window.pane ?? window.id]).stdout.trim();
  },

  close(window) {
    run(["kill-pane", "-t", window.pane ?? window.id]);
  },

  openBeside(target, script, { columns, focus }) {
    const res = run([
      ...["split-window", ...(focus ? [] : ["-d"]), "-h", "-b", "-l", String(columns), "-t", target.pane ?? target.id],
      ...["--", "/bin/sh", script],
    ]);
    if (!res.ok) throw new Error(`tmux could not open the side pane: ${res.stderr}`);
  },

  getPane(id) {
    const [row] = rows(run(["display-message", "-p", "-t", id, "#{pane_id}\t#{window_id}\t#{session_name}"]));
    const [pane, window = "", session = ""] = row ?? [];
    return pane ? { manager: "tmux", id: window, session, pane } : undefined;
  },

  findPane(pids) {
    const format = "#{pane_pid}\t#{pane_id}\t#{window_id}\t#{session_name}";
    const row = rows(run(["list-panes", "-a", "-F", format])).find(([pid]) => pids.includes(Number(pid)));
    if (!row) return undefined;
    const [, pane, id = "", session = ""] = row;
    return { manager: "tmux", id, session, pane };
  },

  switchTo(target) {
    const res = run(["switch-client", "-t", targetSpec(target)]);
    if (!res.ok) throw new Error(`tmux could not show ${target.session}: ${res.stderr}`);
  },

  attach(target) {
    const { TMUX: _stale, ...env } = process.env;
    const res = spawnSync("tmux", ["attach-session", "-t", targetSpec(target)], { stdio: "inherit", env });
    if (res.status !== 0) throw new Error(`tmux could not attach to ${target.session}.`);
  },
};
