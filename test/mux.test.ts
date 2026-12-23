import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { buildDefaultConfigForRoot, loadSessionManager } from "../src/core/config.ts";
import { createWorkstream } from "../src/core/schema/writer.ts";
import { findHost } from "../src/mux/host.ts";

const cli = new URL("../bin/ws.js", import.meta.url).pathname;
const cardsModule = new URL("../src/core/status/cards.ts", import.meta.url).href;
const skip = spawnSync("herdr", ["--version"]).error ? "herdr is not installed" : false;

/** A process tree given from the innermost process outwards. */
function hostOf(...commands: string[]) {
  const processes = commands.map((command, i) => ({ pid: i + 10, parent: i + 11, command }));
  return findHost(10, processes);
}

test("the innermost session manager is the host, whatever is around it", () => {
  assert.equal(hostOf("node", "bash", "tmux: server", "systemd").manager, "tmux");
  assert.equal(hostOf("node", "zsh", "/opt/homebrew/bin/tmux", "/sbin/launchd").manager, "tmux");
  assert.equal(hostOf("node", "bash", "tmux: server", "bash", "herdr").manager, "tmux");
  // The herdr server stays a child of the client that started it.
  assert.equal(hostOf("node", "bash", "herdr", "herdr", "bash", "tmux: server").manager, "herdr");
  assert.equal(hostOf("node", "zsh", "/usr/bin/login", "tmuxinator").manager, undefined);
  assert.deepEqual(hostOf("node", "bash", "herdr").pids, [10, 11]);
});

test("the session manager setting accepts only known names", () => {
  const agentDir = mkdtempSync(join(tmpdir(), "ws-manager-"));
  const configure = (sessionManager: string) =>
    writeFileSync(join(agentDir, "settings.json"), JSON.stringify({ workstreams: { sessionManager } }));
  try {
    assert.equal(loadSessionManager(agentDir), undefined);
    configure("auto");
    assert.equal(loadSessionManager(agentDir), undefined);
    configure("herdr");
    assert.equal(loadSessionManager(agentDir), "herdr");
    configure("screen");
    assert.throws(() => loadSessionManager(agentDir), /must be "auto"/);
  } finally {
    rmSync(agentDir, { recursive: true, force: true });
  }
});

test("a session started from a herdr pane opens as a tab of the same workspace", { skip }, async (t) => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "ws-herdr-")));
  const project = join(dir, "it's a project");
  const root = join(project, "workstreams");
  const agentDir = join(dir, "agent");
  const startedFile = join(dir, "started.json");
  mkdirSync(agentDir);
  await createWorkstream(buildDefaultConfigForRoot(root, project), { slug: "alpha" });
  await createWorkstream(buildDefaultConfigForRoot(root, project), { slug: "beta" });
  const fakePi = join(dir, "fake-pi.mjs");
  writeFileSync(
    fakePi,
    `import { writeFileSync } from "node:fs";
    const { StatusCardStore } = await import(${JSON.stringify(cardsModule)});
    const args = process.argv.slice(2);
    const slug = args[args.indexOf("--workstream") + 1];
    if (slug === "beta") { console.error("bad config"); process.exit(3); }
    writeFileSync(${JSON.stringify(startedFile)}, JSON.stringify({ args, cwd: process.cwd(), env: process.env }));
    new StatusCardStore().write({ id: slug, pid: process.pid, startedAt: Date.now(), status: "idle",
      cwd: process.cwd(), root: ${JSON.stringify(root)}, workstream: slug });
    process.once("SIGUSR1", () => process.exit(0));
    setInterval(() => {}, 1000);`,
  );
  writeFileSync(
    join(agentDir, "settings.json"),
    JSON.stringify({ workstreams: { launchCommand: [process.execPath, fakePi] } }),
  );

  const outer = Object.fromEntries(Object.entries(process.env).filter(([name]) => !/^(HERDR|TMUX)/.test(name)));
  const env = {
    ...outer,
    ...{ NODE_OPTIONS: "", HOME: dir, XDG_CONFIG_HOME: join(dir, "config"), SHELL: "/bin/sh", TMUX_TMPDIR: dir },
    ...{ HERDR_SOCKET_PATH: join(dir, "herdr.sock"), PI_CODING_AGENT_DIR: agentDir, PI_WS_STATUS_DIR: join(dir, "status") },
  };
  const herdr = (...args: string[]) => spawnSync("herdr", args, { encoding: "utf8", env });
  const query = (...args: string[]) => JSON.parse(herdr(...args).stdout).result;
  const waitFor = async (what: string, check: () => boolean) => {
    for (let i = 0; i < 100; i++) {
      if (check()) return;
      await sleep(100);
    }
    assert.fail(`Timed out waiting for ${what}`);
  };
  const server = spawn("herdr", ["server"], { env, stdio: "ignore" });
  t.after(async () => {
    herdr("server", "stop");
    server.kill();
    if (server.exitCode === null && server.signalCode === null) await new Promise((done) => server.once("exit", done));
    rmSync(dir, { recursive: true, force: true });
  });
  await waitFor("the herdr server", () => herdr("pane", "list").status === 0);
  query("workspace", "create", "--cwd", dir, "--label", "elsewhere");
  const parent = query("workspace", "create", "--cwd", project, "--label", "proj").root_pane;

  let runs = 0;
  const ws = async (args: string, variables = "") => {
    const output = join(dir, `output-${runs++}`);
    const command = `${variables} '${process.execPath}' '${cli}' ${args} > '${output}' 2>&1; echo "exit $?" >> '${output}'`;
    herdr("pane", "run", parent.pane_id, command);
    await waitFor(`ws ${args}`, () => existsSync(output) && /^exit \d+$/m.test(readFileSync(output, "utf8")));
    return readFileSync(output, "utf8");
  };
  const tabs = () => query("tab", "list", "--workspace", parent.workspace_id).tabs.map((tab: { label: string }) => tab.label);

  // A tmux around herdr must not matter, even if its variables get through.
  assert.match(await ws("start alpha 'Do it' -d", "TMUX=/outer,1,0 TMUX_PANE=%0 PROJECT_KEY=mine"), /^Started 'alpha' in herdr workspace proj\.\nexit 0$/m);
  const started = JSON.parse(readFileSync(startedFile, "utf8"));
  assert.equal(started.args.at(-1), "Do it");
  assert.equal(started.cwd, project);
  assert.equal(started.env.PROJECT_KEY, "mine");
  assert.equal(started.env.TMUX, undefined);
  assert.notEqual(started.env.HERDR_PANE_ID, parent.pane_id);
  assert.ok(tabs().includes("alpha"));
  assert.match(await ws("start alpha -d"), /already running in herdr workspace proj/);
  assert.deepEqual(readdirSync(join(dir, ".pi", "ws", "launch")), []);

  assert.match(await ws("start beta -d"), /Pi exited while starting 'beta':[^]*bad config[^]*exit 1/);
  await ws("start beta -d");
  assert.equal(tabs().filter((label: string) => label === "beta").length, 1, "A retry replaces the failed tab");

  const card = JSON.parse(readFileSync(join(dir, "status", "alpha.json"), "utf8"));
  process.kill(card.pid, "SIGUSR1");
  await waitFor("the tab to close after a normal exit", () => !tabs().includes("alpha"));
});
