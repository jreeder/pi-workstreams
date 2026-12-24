import { spawn } from "node:child_process";
import { once } from "node:events";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { openSidePane, wsCommand } from "../launch/side-pane.ts";
import { findPaneOfProcess } from "../mux/index.ts";

/** Runs `ws` in this terminal until it quits, and resolves to what went wrong, if anything. */
async function runShellDashboard(cwd: string): Promise<string | undefined> {
  const [node = "", ...args] = wsCommand("--once");
  const child = spawn(node, args, { cwd, stdio: ["inherit", "inherit", "pipe"] });
  let errors = "";
  child.stderr.setEncoding("utf8").on("data", (chunk: string) => (errors += chunk));
  try {
    const [code, signal] = (await once(child, "close")) as [number | null, NodeJS.Signals | null];
    return code === 0 ? undefined : errors.trim() || `ended with ${signal ?? `code ${code}`}`;
  } catch (err) {
    return err instanceof Error ? err.message : String(err);
  }
}

/**
 * Lends Pi's terminal to the dashboard of all projects. It is a separate process,
 * because only that can attach the terminal to a session elsewhere. Pi keeps working meanwhile.
 */
export async function openAllProjectsDashboard(ctx: ExtensionContext): Promise<void> {
  if (ctx.mode !== "tui") {
    ctx.ui.notify("The dashboard needs Pi's interactive mode. Run `ws` in a terminal instead.", "error");
    return;
  }
  // No `blocked` option: the session isn't waiting for an answer.
  const failure = await ctx.ui.custom<string | undefined>((tui, _theme, _keybindings, done) => {
    tui.stop();
    void runShellDashboard(ctx.cwd).then((result) => {
      tui.start();
      tui.requestRender(true);
      done(result);
    });
    return { render: () => [], invalidate: () => {} };
  });
  if (failure) ctx.ui.notify(`The dashboard failed: ${failure}`, "error");
}

/** Opens the side pane next to this session. */
export function openSidePaneFromPi(ctx: ExtensionContext): void {
  try {
    const pane = findPaneOfProcess(process.pid);
    if (!pane) throw new Error("This session does not run in tmux, herdr or Rex. Run `ws side` in a terminal next to it instead.");
    openSidePane(pane);
  } catch (err) {
    ctx.ui.notify(err instanceof Error ? err.message : String(err), "error");
  }
}
