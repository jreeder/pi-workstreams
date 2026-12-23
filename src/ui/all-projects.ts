import { spawn } from "node:child_process";
import { once } from "node:events";
import { join } from "node:path";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { PACKAGE_ROOT } from "../core/config.ts";

/** Runs `ws` in this terminal until it quits, and resolves to what went wrong, if anything. */
async function runShellDashboard(cwd: string): Promise<string | undefined> {
  // Pi can be a Bun executable, which can't run scripts.
  const node = process.versions.bun ? "node" : process.execPath;
  const child = spawn(node, [join(PACKAGE_ROOT, "bin", "ws.js"), "--once"], { cwd, stdio: ["inherit", "inherit", "pipe"] });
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
