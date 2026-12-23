#!/usr/bin/env node
import { parseArgs } from "node:util";
import { startInBackground, startWorkstream } from "../launch/start.ts";
import { attachWindow } from "../mux/tmux.ts";

const USAGE = `Usage: ws start <slug> [prompt] [-d]

Start a Pi session for a workstream, in a window of this folder's tmux
session. If it is already running, go to it.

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
  const [command, slug, ...prompt] = positionals;
  if (command !== "start" || !slug) throw new Error(USAGE);
  const options = { slug, prompt: prompt.join(" ").trim() || undefined, cwd: process.cwd() };
  if (values.detach || !process.stdin.isTTY || !process.stdout.isTTY) {
    console.log(await startInBackground(options));
  } else {
    attachWindow(startWorkstream(options).window);
  }
}

main().catch((err: unknown) => {
  console.error(err instanceof Error ? err.message : String(err));
  process.exitCode = 1;
});
