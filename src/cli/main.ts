import { parseArgs } from "node:util";
import { discoverWorkstreamsConfig } from "../core/config.ts";
import { recordProject } from "../core/projects.ts";
import { runDashboard } from "../dashboard/app.ts";
import { startInBackground, startWorkstream } from "../launch/start.ts";
import { attachWindow } from "../mux/index.ts";

const USAGE = `Usage: ws [--once]
       ws side
       ws start <slug> [task] [-d]

ws shows the workstreams and Pi sessions of every project on this machine.

ws side shows them in two lines each, for a narrow pane that you keep open.
Enter then shows the session next to it.

ws start opens a Pi session for a workstream, in the tmux session,
herdr workspace or Rex session of this folder. If it is already running, it
goes to it.

  -d, --detach  Leave it in the background
      --once    Quit the dashboard after switching to a session
  -h, --help    Show this help`;

async function main(): Promise<void> {
  const { values, positionals } = parseArgs({
    allowPositionals: true,
    options: {
      detach: { type: "boolean", short: "d" },
      once: { type: "boolean" },
      select: { type: "string" },
      filter: { type: "string" },
      help: { type: "boolean", short: "h" },
    },
  });
  if (values.help) {
    console.log(USAGE);
    return;
  }
  const project = discoverWorkstreamsConfig(process.cwd());
  if (project) recordProject(project);

  const [command, slug, ...task] = positionals;
  const interactive = process.stdin.isTTY === true && process.stdout.isTTY === true;
  if ((command === undefined || command === "side") && interactive) {
    await runDashboard({
      once: values.once === true,
      side: command === "side",
      selected: values.select,
      filter: values.filter,
    });
    process.exit(); // Don't wait for a session that is still starting
  }
  if (command !== "start" || !slug) throw new Error(USAGE);
  const options = { slug, task: task.join(" ").trim() || undefined, cwd: process.cwd() };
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
