#!/usr/bin/env node
import { parseArgs } from "node:util";
import { discoverWorkstreamsConfig } from "../core/config.ts";
import { recordProject } from "../core/projects.ts";
import { runDashboard } from "../dashboard/app.ts";
import { startInBackground, startWorkstream } from "../launch/start.ts";
import { attachWindow } from "../mux/tmux.ts";

const USAGE = `Usage: ws
       ws start <slug> [prompt] [-d]

ws shows the workstreams and Pi sessions of every project on this machine.

ws start opens a Pi session for a workstream, in a window of this folder's
tmux session. If it is already running, it goes to it.

  -d, --detach  Leave it in the background
  -h, --help    Show this help`;

async function main(): Promise<void> {
  const { values, positionals } = parseArgs({
    allowPositionals: true,
    options: {
      detach: { type: "boolean", short: "d" },
      help: { type: "boolean", short: "h" },
    },
  });
  if (values.help) {
    console.log(USAGE);
    return;
  }
  const project = discoverWorkstreamsConfig(process.cwd());
  if (project) recordProject(project);

  const [command, slug, ...prompt] = positionals;
  const interactive = process.stdin.isTTY === true && process.stdout.isTTY === true;
  if (command === undefined && interactive) {
    await runDashboard();
    process.exit(); // Don't wait for a session that is still starting
  }
  if (command !== "start" || !slug) throw new Error(USAGE);
  const options = { slug, prompt: prompt.join(" ").trim() || undefined, cwd: process.cwd() };
  if (values.detach || !interactive) {
    console.log(await startInBackground(options));
  } else {
    attachWindow(startWorkstream(options).window);
  }
}

main().catch((err: unknown) => {
  console.error(err instanceof Error ? err.message : String(err));
  process.exitCode = 1;
});
