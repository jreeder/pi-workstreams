import { spawnSync } from "node:child_process";
import { mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { findHost } from "./host.ts";
import { findClosestPlacement } from "./placement.ts";
import type { ManagedWindow, OpenWindowInput, SessionManager, Target } from "./types.ts";

class RexError extends Error {}

interface Block {
  id: string;
  window: string;
  session: string;
  sessionLabel: string;
}

/** Rex can't store who opened a block, so it is kept in a file named after the block. */
interface WindowRecord {
  block: string;
  root: string;
  slug: string;
}

function run(args: string[]): string {
  const res = spawnSync("rex", ["--autostart=false", ...args], { encoding: "utf8", maxBuffer: 16 * 1024 * 1024 });
  if (res.error) {
    if ((res.error as NodeJS.ErrnoException).code === "ENOENT") throw new RexError("Rex is not installed or not on PATH.");
    throw res.error;
  }
  if (res.status === 0) return res.stdout;
  const [reason = ""] = res.stderr.trim().split("\n");
  throw new RexError(`Rex: ${reason.replace(/^Error: /, "")}`);
}

function query<T>(args: string[]): T {
  return JSON.parse(run([...args, "--json"])) as T;
}

/** The value, or the fallback if Rex can't answer. */
function orElse<T>(fallback: T, read: () => T): T {
  try {
    return read();
  } catch (err) {
    if (err instanceof RexError) return fallback;
    throw err;
  }
}

/** Every terminal of the server, or nothing if Rex can't answer. */
function listBlocks(): Block[] {
  interface View {
    windows: Array<{ window_id: string; layers: Array<{ blocks: Array<{ block_id: string; creator_name: string }> }> }>;
  }
  const { sessions } = orElse({ sessions: [] }, () =>
    query<{ sessions: Array<{ session_id: string; label: string }> }>(["session", "ls"]),
  );
  return sessions.flatMap(({ session_id: session, label }) => {
    const { windows } = orElse<View>({ windows: [] }, () => query<View>(["window", "ls", "-s", session]));
    return windows.flatMap(({ window_id: window, layers }) =>
      layers
        .flatMap((layer) => layer.blocks)
        .filter((block) => block.creator_name === "com.superlogical.terminal")
        .map((block) => ({ id: block.block_id, window, session, sessionLabel: label })),
    );
  });
}

interface NewWindow {
  window_id: string;
  block_ids: string[];
}

interface BlockProcesses {
  last_exit?: { exit_code: number } | null;
  /** On macOS, a login shell runs under `login`, and this is `login`. */
  child?: { pid: number; cwd?: string } | null;
  foreground?: { pid: number; cwd?: string } | null;
}

function readProcessesOf(block: Block): BlockProcesses {
  return orElse({}, () => JSON.parse(run(["block", "call", "-s", block.session, "-b", block.id, "process"])));
}

function recordsDir(): string {
  return join(homedir(), ".pi", "ws", "rex");
}

function recordPath(block: string): string {
  return join(recordsDir(), `${block.replace(/^block:/, "")}.json`);
}

function readRecords(): WindowRecord[] {
  let names: string[];
  try {
    names = readdirSync(recordsDir());
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw err;
  }
  return names.map((name) => JSON.parse(readFileSync(join(recordsDir(), name), "utf8")) as WindowRecord);
}

function writeRecord(record: WindowRecord): void {
  mkdirSync(recordsDir(), { recursive: true, mode: 0o700 });
  writeFileSync(recordPath(record.block), JSON.stringify(record));
}

function removeStaleRecords(blocks: Block[]): void {
  if (blocks.length === 0) return; // Rex may just not be running
  for (const { block } of readRecords()) {
    if (!blocks.some((b) => b.id === block)) rmSync(recordPath(block), { force: true });
  }
}

function toWindow(block: Block, { root, slug }: WindowRecord): ManagedWindow {
  const { last_exit: exit } = readProcessesOf(block);
  return { ...toTarget(block), root, slug, dead: exit !== undefined && exit !== null };
}

function toTarget(block: Block): Target {
  return { manager: "rex", id: block.window, session: block.sessionLabel, pane: block.id };
}

function findBlock(target: Target): Block | undefined {
  return listBlocks().find((b) => b.id === target.pane);
}

function findProjectSession(cwd: string, root: string, blocks: Block[]): string | undefined {
  const siblings = readRecords().filter((r) => r.root === root);
  const sibling = blocks.find((b) => siblings.some((r) => r.block === b.id));
  if (sibling) return sibling.session;
  const ownBlock = findHost().manager === "rex" ? process.env.REX_BLOCK : undefined;
  const current = blocks.find((b) => b.id === ownBlock)?.session;
  return findClosestPlacement(
    blocks.map((block) => {
      const { child, foreground } = readProcessesOf(block);
      return { id: block.session, folder: foreground?.cwd ?? child?.cwd ?? "", isCurrent: block.session === current };
    }),
    cwd,
  );
}

/** Selects the target, and brings the Rex app to it if it shows another session. */
function show(target: Target): void {
  const block = findBlock(target);
  if (!block) throw new Error(`The Rex terminal in ${target.session} was closed.`);
  run(["focus", block.id, "-s", block.session]);
  const ownBlock = findHost().manager === "rex" ? process.env.REX_BLOCK : undefined;
  if (ownBlock && listBlocks().find((b) => b.id === ownBlock)?.session === block.session) return;
  try {
    run(["do", "session.select", `session_id=${block.session}`, `window_id=${block.window}`]);
  } catch (err) {
    if (!(err instanceof RexError)) throw err;
    throw new Error(
      `Selected in Rex session ${block.sessionLabel}, but the app did not switch to it. ` +
        `That needs one open Rex app with Remote Control on. (${err.message})`,
    );
  }
}

export const rex: SessionManager = {
  kind: "rex",

  listWindows() {
    const records = readRecords();
    if (records.length === 0) return [];
    return listBlocks().flatMap((block) => {
      const record = records.find((r) => r.block === block.id);
      return record ? [toWindow(block, record)] : [];
    });
  },

  open({ cwd, root, slug, script, sessionName }: OpenWindowInput) {
    const blocks = listBlocks();
    removeStaleRecords(blocks);
    const existing = findProjectSession(cwd, root, blocks);
    // Rex keeps the terminal open if the command fails, and closes it after a normal exit.
    const command = ["--cwd", cwd, "--shell", "none", "--json", "--", "/bin/sh", script];
    const output = existing
      ? run(["window", "new", slug, "-s", existing, "--focus=false", ...command])
      : run(["new", sessionName, "--window", slug, ...command]);
    const created = JSON.parse(output) as NewWindow & { initial_windows?: NewWindow[] };
    const { window_id: id, block_ids: ids } = created.initial_windows?.[0] ?? created;
    const [pane = ""] = ids;
    writeRecord({ block: pane, root, slug });
    const session = blocks.find((b) => b.session === existing)?.sessionLabel ?? sessionName;
    return { manager: "rex", id, session, pane, root, slug, dead: false };
  },

  readFailure(window) {
    const block = findBlock(window);
    if (!block) return "Its terminal was closed.";
    if (!readProcessesOf(block).last_exit) return null;
    return run(["capture", "-s", block.session, "-b", block.id, "--trim"]).trim();
  },

  close(window) {
    const block = findBlock(window);
    if (block) run(["block", "close", "-s", block.session, block.id]);
  },

  openBeside(target, script, { columns, focus }) {
    const block = findBlock(target);
    if (!block) throw new RexError(`The Rex terminal in ${target.session} was closed.`);
    const size = JSON.parse(run(["block", "call", "-s", block.session, "-b", block.id, "size"])) as { columns: number };
    const percent = Math.max(1, Math.min(50, Math.round((columns / size.columns) * 100)));
    run([
      ...["split", "-s", block.session, "-b", block.id, "--split=left", "--ratio", String(percent)],
      ...[`--focus=${focus}`, "--shell", "none", "--", "/bin/sh", script],
    ]);
  },

  getPane(id) {
    const block = listBlocks().find((b) => b.id === id);
    return block && toTarget(block);
  },

  findPane(pids) {
    const block = listBlocks().find((b) => {
      const { child, foreground } = readProcessesOf(b);
      return [child, foreground].some((p) => p && pids.includes(p.pid));
    });
    return block && toTarget(block);
  },

  switchTo: show,

  // Rex has no client for terminals, so this can only bring up its app.
  attach: show,
};
