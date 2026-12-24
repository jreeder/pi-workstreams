import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { createEventBus } from "@earendil-works/pi-coding-agent";
import { buildDefaultConfigForRoot, loadLaunchCommand, loadStartPrompt } from "../src/core/config.ts";
import { createWorkstream } from "../src/core/schema/writer.ts";
import { StatusCardStore } from "../src/core/status/cards.ts";
import { WorkstreamSessionStore } from "../src/state/session.ts";
import { ReportReceiver, ReportSender } from "../src/state/reports.ts";
import { registerWorkstreamTool } from "../src/tools.ts";

const cli = new URL("../bin/ws.js", import.meta.url).pathname;
const cardsModule = new URL("../src/core/status/cards.ts", import.meta.url).href;
const skip = spawnSync("tmux", ["-V"]).error ? "tmux is not installed" : false;

/** The agent's `workstream` tool in a session that runs inside this process, with `env` as its environment. */
function agentSession(t: TestContext, env: NodeJS.ProcessEnv, workspace: string, root: string) {
  const original = { ...process.env };
  const setEnv = (next: NodeJS.ProcessEnv) => {
    for (const name of Object.keys(process.env)) if (!(name in next)) delete process.env[name];
    Object.assign(process.env, next);
  };
  setEnv(env);
  const store = new WorkstreamSessionStore();
  store.setConfig(buildDefaultConfigForRoot(root, workspace));
  store.setSessionContext({
    cwd: workspace,
    sessionManager: { getSessionId: () => "parent" },
  } as unknown as ExtensionContext);
  t.after(() => {
    store.dispose();
    setEnv(original);
  });
  let execute: any;
  const pi = {
    events: createEventBus(),
    appendEntry: () => {},
    registerTool: (tool: any) => void (execute = tool.execute),
  } as unknown as ExtensionAPI;
  registerWorkstreamTool(pi, store, { sender: new ReportSender(pi), receiver: new ReportReceiver(pi) });
  const call = async (params: Record<string, unknown>, mode = "print"): Promise<string> =>
    (await execute("call", params, undefined, undefined, { cwd: workspace, hasUI: false, mode })).content[0].text;
  return { call, bound: () => store.getSnapshot().boundSlug };
}

/** A workspace with a private tmux server and a stand-in for Pi that records how it was started. */
async function setup(t: TestContext, launch: string[] = [], settings: Record<string, unknown> = {}) {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "ws-start-")));
  const workspace = join(dir, "my.space");
  const root = join(workspace, "workstreams");
  const agentDir = join(dir, "agent");
  const statusDir = join(dir, "status");
  const startedFile = join(dir, "started.json");
  mkdirSync(agentDir, { recursive: true });
  await createWorkstream(buildDefaultConfigForRoot(root, workspace), { slug: "alpha" });

  const fakePi = join(dir, "fake-pi.mjs");
  writeFileSync(
    fakePi,
    `import { writeFileSync } from "node:fs";
    const { StatusCardStore } = await import(${JSON.stringify(cardsModule)});
    const args = process.argv.slice(2);
    if (args.includes("--crash")) { console.error("bad config"); process.exit(3); }
    writeFileSync(${JSON.stringify(startedFile)}, JSON.stringify({ args, cwd: process.cwd(), env: process.env }));
    new StatusCardStore().write({ id: String(process.pid), pid: process.pid, startedAt: Date.now(), status: "idle",
      cwd: process.cwd(), root: ${JSON.stringify(root)}, workstream: args[args.indexOf("--workstream") + 1] });
    setInterval(() => {}, 1000);`,
  );
  writeFileSync(
    join(agentDir, "settings.json"),
    JSON.stringify({ workstreams: { launchCommand: [process.execPath, fakePi, ...launch], sessionManager: "tmux", ...settings } }),
  );

  const { TMUX: _tmux, TMUX_PANE: _pane, ...baseEnv } = process.env;
  const env = {
    ...baseEnv,
    NODE_OPTIONS: "",
    HOME: dir,
    TMUX_TMPDIR: dir,
    PI_CODING_AGENT_DIR: agentDir,
    PI_WS_STATUS_DIR: statusDir,
    PROJECT_KEY: "it's\n$SECRET",
    HERDR_PANE_ID: "parent-pane",
  };
  // The server already runs with another project's environment, as it usually does.
  const tmux = (...args: string[]) =>
    spawnSync("tmux", args, { encoding: "utf8", env: { ...baseEnv, HOME: dir, TMUX_TMPDIR: dir, OTHER_PROJECT_KEY: "leak" } });
  tmux("new-session", "-d", "-s", "other", "-c", dir);
  t.after(() => {
    tmux("kill-server");
    rmSync(dir, { recursive: true, force: true });
  });
  return {
    workspace,
    root,
    statusDir,
    env,
    tmux,
    launchDir: join(dir, ".pi", "ws", "launch"),
    ws: (...args: string[]) => spawnSync(process.execPath, [cli, ...args], { encoding: "utf8", cwd: workspace, env }),
    wsFrom: (extraEnv: Record<string, string>, ...args: string[]) =>
      spawnSync(process.execPath, [cli, ...args], { encoding: "utf8", cwd: workspace, env: { ...env, ...extraEnv } }),
    started: () =>
      JSON.parse(readFileSync(startedFile, "utf8")) as { args: string[]; cwd: string; env: Record<string, string> },
    hasStarted: () => existsSync(startedFile),
    windows: () => tmux("list-windows", "-a", "-F", "#{session_name}/#{window_name}").stdout.trim().split("\n").sort(),
  };
}

test("ws start runs Pi in tmux with the prompt intact, and does not start it twice", { skip }, async (t) => {
  const { ws, started, windows, workspace } = await setup(t);
  const prompt = `Fix "it"; don't expand $HOME;`;
  const first = ws("start", "alpha", prompt);
  assert.equal(first.status, 0, first.stderr);
  assert.match(first.stdout, /^Started 'alpha' in tmux session my_space\.$/m);
  assert.deepEqual(started().args, ["--workstream", "alpha", "--name", "alpha", "--", prompt]);
  assert.equal(started().cwd, workspace);

  const second = ws("start", "alpha");
  assert.equal(second.status, 0, second.stderr);
  assert.match(second.stdout, /already running/);
  const third = ws("start", "alpha", "another prompt");
  assert.equal(third.status, 1);
  assert.match(third.stderr, /task was not sent/);
  assert.deepEqual(windows().filter((w) => !w.startsWith("other/")), ["my_space/alpha"]);
});

test("the start prompt wraps the task, however long, and picks up the workstream without one", { skip }, async (t) => {
  const { ws, started, tmux } = await setup(t, [], { startPrompt: '/orchestrator "{{task}}"' });
  const task = `Fix "it"\n${"x".repeat(50_000)} $& {{task}}`;
  const first = ws("start", "alpha", task);
  assert.equal(first.status, 0, first.stderr);
  assert.equal(started().args.at(-1), `/orchestrator "${task.replaceAll('"', '\\"')}"`);

  tmux("kill-session", "-t", "my_space");
  ws("start", "alpha");
  assert.match(started().args.at(-1)!, /^\/orchestrator "Pick up workstream alpha /);
  tmux("kill-session", "-t", "my_space");
  ws("start", "alpha", "/other do it");
  assert.equal(started().args.at(-1), "/other do it");
});

test("an agent can create a workstream and hand it to a new session", { skip }, async (t) => {
  const { env, workspace, root, started, windows } = await setup(t);
  const { call, bound } = agentSession(t, env, workspace, root);

  await call({ action: "create", slug: "beta", bind: false });
  assert.equal(bound(), null);
  assert.match(await call({ action: "start", slug: "beta", text: "Do it" }), /^Started 'beta' in tmux session my_space\.$/);
  assert.equal(started().args.at(-1), "Do it");
  assert.equal(started().env.PI_WS_REPORT_TO, undefined, "A session that ends with its run can't get a report");
  await call({ action: "create", slug: "gamma", bind: false });
  assert.match(await call({ action: "start", slug: "gamma" }, "tui"), /You get a message here/);
  assert.equal(started().env.PI_WS_REPORT_TO, "parent");
  assert.ok(windows().includes("my_space/beta"));

  process.env.PI_WS_STARTED_BY_AGENT = started().env.PI_WS_STARTED_BY_AGENT;
  await assert.rejects(call({ action: "start", slug: "alpha" }), /started by an agent/);
});

test("a session lets go of the workstream it hands over, but not if the start fails", { skip }, async (t) => {
  const { env, workspace, root, started } = await setup(t);
  const { call, bound } = agentSession(t, env, workspace, root);
  await call({ action: "select", slug: "alpha" });
  assert.match(await call({ action: "start", slug: "alpha" }), /Started 'alpha'.*no longer bound/);
  assert.equal(bound(), null);
  assert.match(started().args.at(-1)!, /^Pick up workstream alpha /);

  await call({ action: "create", slug: "beta" });
  assert.equal(bound(), "beta");
  writeFileSync(join(env.PI_CODING_AGENT_DIR, "settings.json"), JSON.stringify({ workstreams: { launchCommand: ["false"], sessionManager: "tmux" } }));
  await assert.rejects(call({ action: "start", slug: "beta" }), /Pi exited while starting 'beta'/);
  assert.equal(bound(), "beta");
});

test("a new session gets the caller's environment, not the tmux server's or the caller's terminal", { skip }, async (t) => {
  const { ws, started, launchDir } = await setup(t);
  const res = ws("start", "alpha");
  assert.equal(res.status, 0, res.stderr);
  const { env } = started();
  assert.equal(env.PROJECT_KEY, "it's\n$SECRET");
  assert.equal(env.OTHER_PROJECT_KEY, undefined);
  assert.equal(env.HERDR_PANE_ID, undefined);
  assert.ok(env.TMUX_PANE, "The session must know its own pane");
  assert.deepEqual(readdirSync(launchDir), [], "The file with the environment must be gone");
});

test("all workstreams of a project share its tmux session, wherever they are started from", { skip }, async (t) => {
  const { ws, wsFrom, tmux, windows, workspace, root } = await setup(t);
  await createWorkstream(buildDefaultConfigForRoot(root, workspace), { slug: "beta" });
  tmux("new-session", "-d", "-s", "project", "-c", workspace);
  const otherProject = join(workspace, "..", "other-project");
  mkdirSync(otherProject);
  tmux("new-session", "-d", "-s", "other-project", "-c", otherProject);
  const insideOtherProject = {
    TMUX: tmux("display-message", "-p", "-t", "other-project:", "#{socket_path},#{pid},0").stdout.trim(),
    TMUX_PANE: tmux("display-message", "-p", "-t", "other-project:", "#{pane_id}").stdout.trim(),
  };

  assert.match(wsFrom(insideOtherProject, "start", "alpha").stdout, /in tmux session project\./);
  assert.match(ws("start", "beta", "-d").stdout, /in tmux session project/);
  assert.deepEqual(windows().filter((w) => /alpha|beta/.test(w)), ["project/alpha", "project/beta"]);
});

test("a project without a tmux session gets one, and its next workstream joins it", { skip }, async (t) => {
  const { ws, windows, workspace, root } = await setup(t);
  await createWorkstream(buildDefaultConfigForRoot(root, workspace), { slug: "beta" });
  ws("start", "alpha");
  ws("start", "beta");
  assert.deepEqual(windows().filter((w) => /alpha|beta/.test(w)), ["my_space/alpha", "my_space/beta"]);
});

test("a session started in the home folder is used only from inside it", { skip }, async (t) => {
  const { ws, wsFrom, tmux } = await setup(t);
  const insideHome = {
    TMUX: tmux("display-message", "-p", "-t", "other:", "#{socket_path},#{pid},0").stdout.trim(),
    TMUX_PANE: tmux("display-message", "-p", "-t", "other:", "#{pane_id}").stdout.trim(),
  };
  assert.match(ws("start", "alpha").stdout, /in tmux session my_space\./);
  tmux("kill-session", "-t", "my_space");
  assert.match(wsFrom(insideHome, "start", "alpha").stdout, /in tmux session other\./);
});

test("ws start reports the output of a Pi that fails to start", { skip }, async (t) => {
  const { ws, windows } = await setup(t, ["--crash"]);
  const res = ws("start", "alpha");
  assert.equal(res.status, 1);
  assert.match(res.stderr, /bad config/);
  ws("start", "alpha");
  assert.equal(windows().filter((w) => w.endsWith("/alpha")).length, 1, "A retry replaces the failed window");
});

test("ws start refuses a workstream that is open elsewhere or does not exist", { skip }, async (t) => {
  const { ws, root, statusDir, hasStarted } = await setup(t);
  assert.match(ws("start", "missing").stderr, /not found/);
  new StatusCardStore({ dir: statusDir }).write({
    id: "elsewhere",
    pid: process.pid,
    startedAt: Date.now(),
    status: "idle",
    cwd: "/elsewhere",
    root,
    workstream: "alpha",
  });
  const res = ws("start", "alpha");
  assert.equal(res.status, 1);
  assert.match(res.stderr, new RegExp(`already open in another Pi session \\(pid ${process.pid}, /elsewhere\\)`));
  assert.equal(hasStarted(), false);
});

test("the launch command defaults to pi and rejects anything but a list of strings", () => {
  const agentDir = mkdtempSync(join(tmpdir(), "ws-launch-"));
  try {
    assert.deepEqual(loadLaunchCommand(agentDir), ["pi"]);
    writeFileSync(join(agentDir, "settings.json"), JSON.stringify({ workstreams: { launchCommand: "direnv exec . pi" } }));
    assert.throws(() => loadLaunchCommand(agentDir), /array of strings/);
  } finally {
    rmSync(agentDir, { recursive: true, force: true });
  }
});

test("a start prompt without a place for the task is rejected", () => {
  const agentDir = mkdtempSync(join(tmpdir(), "ws-prompt-"));
  try {
    assert.equal(loadStartPrompt(agentDir), undefined);
    writeFileSync(join(agentDir, "settings.json"), JSON.stringify({ workstreams: { startPrompt: "/orchestrator" } }));
    assert.throws(() => loadStartPrompt(agentDir), /\{\{task\}\}/);
  } finally {
    rmSync(agentDir, { recursive: true, force: true });
  }
});
