import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { findHost } from "./host.ts";
import { findClosestPlacement } from "./placement.ts";
import type { ManagedWindow, OpenWindowInput, SessionManager, Target } from "./types.ts";

interface Pane {
  pane_id: string;
  tab_id: string;
  workspace_id: string;
  cwd?: string;
  tokens?: Record<string, string>;
}

interface Label {
  root: string;
  slug: string;
  script: string;
}

const TOKEN_LENGTH = 80; // herdr cuts longer values off
const METADATA_SOURCE = "pi-workstreams";

class HerdrError extends Error {}

/** herdr is often not on PATH when it was installed as an app, but its panes know where it is. */
function binary(): string {
  const path = process.env.HERDR_BIN_PATH;
  return path && existsSync(path) ? path : "herdr";
}

function run(args: string[]): string {
  const res = spawnSync(binary(), args, { encoding: "utf8" });
  if (res.error) {
    if ((res.error as NodeJS.ErrnoException).code === "ENOENT") {
      throw new HerdrError("herdr is not installed or not on PATH.");
    }
    throw res.error;
  }
  if (res.status === 0) return res.stdout;
  const output = `${res.stdout}${res.stderr}`.trim();
  let message: string | undefined;
  try {
    message = JSON.parse(output).error?.message;
  } catch {
    // Not every error is JSON
  }
  throw new HerdrError(`herdr: ${message ?? output}`);
}

function query<T>(args: string[]): T {
  return JSON.parse(run(args)).result as T;
}

/** Empty if herdr can't answer, so that a stopped or outdated herdr doesn't get in the way of the others. */
function listPanes(): Pane[] {
  try {
    return query<{ panes: Pane[] }>(["pane", "list"]).panes;
  } catch (err) {
    if (err instanceof HerdrError) return [];
    throw err;
  }
}

function workspaceLabel(id: string): string {
  try {
    return query<{ workspace: { label: string } }>(["workspace", "get", id]).workspace.label;
  } catch (err) {
    if (err instanceof HerdrError) return id; // It was just closed
    throw err;
  }
}

function encodeLabel(label: Label): string[] {
  const chunks = Buffer.from(JSON.stringify(label)).toString("base64url").match(new RegExp(`.{1,${TOKEN_LENGTH}}`, "g"));
  return (chunks ?? []).flatMap((chunk, i) => ["--token", `pi_ws_${i}=${chunk}`]);
}

function decodeLabel(tokens: Record<string, string> = {}): Label | undefined {
  let text = "";
  for (let i = 0; tokens[`pi_ws_${i}`] !== undefined; i++) text += tokens[`pi_ws_${i}`];
  if (!text) return undefined;
  try {
    return JSON.parse(Buffer.from(text, "base64url").toString("utf8")) as Label;
  } catch {
    return undefined;
  }
}

interface PaneProcesses {
  shell_pid: number;
  foreground_process_group_id?: number;
}

/** Undefined if the pane is gone. */
function readProcessesOf(pane: string): PaneProcesses | undefined {
  try {
    return query<{ process_info: PaneProcesses }>(["pane", "process-info", "--pane", pane]).process_info;
  } catch (err) {
    if (err instanceof HerdrError) return undefined;
    throw err;
  }
}

/** The command was typed into the pane's shell, so it has ended when the shell is back in the foreground. */
function hasFailed(pane: string, label: Label): boolean {
  if (existsSync(label.script)) return false; // The shell is still starting
  const processes = readProcessesOf(pane);
  return processes === undefined || processes.foreground_process_group_id === processes.shell_pid;
}

function findProjectWorkspace(cwd: string, root: string): string | undefined {
  const panes = listPanes();
  const sibling = panes.find((p) => decodeLabel(p.tokens)?.root === root);
  if (sibling) return sibling.workspace_id;
  const current = findHost().manager === "herdr" ? process.env.HERDR_WORKSPACE_ID : undefined;
  return findClosestPlacement(
    panes.map((p) => ({ id: p.workspace_id, folder: p.cwd ?? "", isCurrent: p.workspace_id === current })),
    cwd,
  );
}

function toTarget(pane: Pane): Target {
  return { manager: "herdr", id: pane.tab_id, pane: pane.pane_id, session: workspaceLabel(pane.workspace_id) };
}

function focus(target: Target): void {
  if (target.pane) {
    try {
      run(["agent", "focus", target.pane]);
      return;
    } catch {
      // herdr has not recognized Pi in this pane, so show its tab
    }
  }
  run(["tab", "focus", target.id]);
}

export const herdr: SessionManager = {
  kind: "herdr",
  listWindows() {
    const labels = new Map<string, string>();
    return listPanes().flatMap((pane): ManagedWindow[] => {
      const label = decodeLabel(pane.tokens);
      if (!label) return [];
      const session = labels.get(pane.workspace_id) ?? workspaceLabel(pane.workspace_id);
      labels.set(pane.workspace_id, session);
      return [
        {
          ...{ manager: "herdr", id: pane.tab_id, pane: pane.pane_id, session },
          ...{ root: label.root, slug: label.slug, dead: hasFailed(pane.pane_id, label) },
        },
      ];
    });
  },

  open(input: OpenWindowInput) {
    const { cwd, root, slug, script } = input;
    const existing = findProjectWorkspace(cwd, root);
    const place = ["--cwd", cwd, "--no-focus"];
    const { root_pane: pane } = existing
      ? query<{ root_pane: Pane }>(["tab", "create", "--workspace", existing, "--label", slug, ...place])
      : query<{ root_pane: Pane }>(["workspace", "create", "--label", input.sessionName, ...place]);
    try {
      if (!existing) run(["tab", "rename", pane.tab_id, slug]);
      const label = encodeLabel({ root, slug, script });
      run(["pane", "report-metadata", pane.pane_id, "--source", METADATA_SOURCE, ...label]);
      // After an error the shell stays, and shows it. A normal exit closes the pane.
      run(["pane", "run", pane.pane_id, `/bin/sh '${script.replaceAll("'", `'\\''`)}' && exit`]);
    } catch (err) {
      run(["pane", "close", pane.pane_id]);
      throw err;
    }
    const session = existing ? workspaceLabel(existing) : input.sessionName;
    return { manager: "herdr", id: pane.tab_id, pane: pane.pane_id, session, root, slug, dead: false };
  },

  readFailure(window) {
    const pane = listPanes().find((p) => p.pane_id === window.pane);
    if (!pane) return "Its pane was closed.";
    const label = decodeLabel(pane.tokens);
    if (!label || !hasFailed(pane.pane_id, label)) return null;
    return run(["pane", "read", pane.pane_id, "--source", "recent-unwrapped"]).trim();
  },

  close(window) {
    if (window.pane) run(["pane", "close", window.pane]);
  },

  openBeside(target, script, { columns, focus }) {
    if (!target.pane) throw new Error("herdr did not say which pane to open the side pane next to.");
    const { layout } = query<{ layout: { focused_pane_id?: string; panes: Array<{ pane_id: string; rect: { width: number } }> } }>([
      ...["pane", "layout", "--pane", target.pane],
    ]);
    const width = layout.panes.find((p) => p.pane_id === target.pane)?.rect.width ?? columns * 3;
    // herdr only splits to the right, so the two change places afterwards.
    const { pane } = query<{ pane: Pane }>([
      ...["pane", "split", target.pane, "--direction", "right", "--no-focus"],
      ...["--ratio", Math.min(0.5, columns / width).toFixed(3)],
    ]);
    try {
      run(["pane", "swap", "--source-pane", pane.pane_id, "--target-pane", target.pane]);
      // The swap moves the focus to the new pane.
      if (!focus && layout.focused_pane_id === target.pane) run(["pane", "focus", "--direction", "right", "--pane", pane.pane_id]);
      run(["pane", "run", pane.pane_id, `/bin/sh '${script.replaceAll("'", `'\\''`)}'; exit`]);
    } catch (err) {
      run(["pane", "close", pane.pane_id]);
      throw err;
    }
  },

  getPane(id) {
    const pane = listPanes().find((p) => p.pane_id === id);
    return pane && toTarget(pane);
  },

  findPane(pids) {
    const pane = listPanes().find((p) => pids.includes(readProcessesOf(p.pane_id)?.shell_pid ?? -1));
    return pane && toTarget(pane);
  },

  switchTo: focus,

  attach(target) {
    focus(target);
    // herdr refuses to start inside herdr, also through a tmux in between.
    if (process.env.HERDR_ENV) throw new Error(`Selected in herdr workspace ${target.session}. Go to herdr to see it.`);
    const res = spawnSync(binary(), [], { stdio: "inherit" });
    if (res.status !== 0) throw new Error("herdr could not attach.");
  },
};
