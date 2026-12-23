import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { buildDefaultConfigForRoot } from "../src/core/config.ts";
import { listProjects, recordProject } from "../src/core/projects.ts";
import { listWorkstreams } from "../src/core/schema/parser.ts";
import { createWorkstream } from "../src/core/schema/writer.ts";
import type { ListedStatusCard } from "../src/core/status/cards.ts";
import { buildDashboard, type ProjectWorkstreams } from "../src/dashboard/model.ts";
import { renderDashboard } from "../src/dashboard/view.ts";

const cli = new URL("../bin/ws.js", import.meta.url).pathname;
const cardsModule = new URL("../src/core/status/cards.ts", import.meta.url).href;
const skip = spawnSync("tmux", ["-V"]).error ? "tmux is not installed" : false;
const hasDirenv = !spawnSync("direnv", ["version"]).error;

function makeCard(overrides: Partial<ListedStatusCard>): ListedStatusCard {
  return {
    formatVersion: 1,
    id: "sess",
    pid: 1,
    startedAt: 0,
    lastActivity: 0,
    status: "idle",
    cwd: "/p",
    root: "/p/workstreams",
    workstream: "alpha",
    ...overrides,
  };
}

async function makeProject(dir: string, slugs: string[]): Promise<ProjectWorkstreams> {
  const config = buildDefaultConfigForRoot(join(dir, "workstreams"), dir);
  for (const slug of slugs) await createWorkstream(config, { slug });
  return { config, workstreams: listWorkstreams(config, { includeCompleted: false }) };
}

function tempDir(t: TestContext, beforeRemove: (dir: string) => void = () => {}): string {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "ws-dash-")));
  t.after(() => {
    beforeRemove(dir);
    rmSync(dir, { recursive: true, force: true });
  });
  return dir;
}

test("sessions that need the user come first across projects, longest wait first", async (t) => {
  const dir = tempDir(t);
  const one = await makeProject(join(dir, "one"), ["alpha", "beta"]);
  const two = await makeProject(join(dir, "two"), ["alpha"]);
  const model = buildDashboard(
    [one, two],
    [
      makeCard({ id: "a", root: one.config.root, status: "attention", lastActivity: 200, waitingFor: { kind: "confirm", title: "Archive?", since: 200 } }),
      makeCard({ id: "b", root: two.config.root, status: "error", lastActivity: 100 }),
      makeCard({ id: "side", root: one.config.root, status: "working", sideAgentId: "ag-1" }),
    ],
    [],
  );
  assert.deepEqual(model.waiting.map((r) => [r.key, r.detail]), [["b", ""], ["a", "Archive?"]]);
  assert.deepEqual(
    model.projects.map((p) => [p.dir, p.rows.map((r) => `${r.slug}:${r.state}`)]),
    [[join(dir, "one"), ["alpha:working", "beta:stopped"]]],
  );
});

test("a workstream without a lead session says why", async (t) => {
  const project = await makeProject(tempDir(t), ["crashed", "failed", "starting", "stopped"]);
  const { root } = project.config;
  const window = { manager: "tmux" as const, id: "@1", session: "s", root };
  const model = buildDashboard(
    [project],
    [makeCard({ root, workstream: "crashed", status: "exited", activity: "Fix it" })],
    [
      { ...window, slug: "failed", dead: true },
      { ...window, slug: "starting", dead: false },
    ],
  );
  const states = [...model.waiting, ...model.projects[0]!.rows].map((r) => `${r.slug}:${r.state}`).sort();
  assert.deepEqual(states, ["crashed:exited", "failed:failed", "starting:starting", "stopped:stopped"]);
});

test("the view keeps the selected row visible and strips escape codes from session text", async (t) => {
  const project = await makeProject(tempDir(t), Array.from({ length: 30 }, (_, i) => `stream-${i}`));
  const { root } = project.config;
  const model = buildDashboard([project], [makeCard({ id: "evil", root, workstream: "stream-7", activity: "\x1b]0;owned\x07hi" })], []);
  const last = model.projects[0]!.rows.at(-1)!;
  const view = { footer: "keys", now: 0, height: 10 };
  const bottom = renderDashboard(model, { ...view, selectedKey: last.key });
  assert.equal(bottom.length, 10);
  assert.ok(bottom.some((l) => l.includes("▸") && l.includes(last.slug)));
  const top = renderDashboard(model, { ...view, selectedKey: "evil" }).join("\n");
  assert.ok(top.includes("hi") && !top.includes("\x1b]") && !top.includes("\x07"));
});

test("projects are remembered until their workstreams folder is gone", async (t) => {
  const dir = tempDir(t);
  const { config } = await makeProject(join(dir, "one"), ["alpha"]);
  recordProject(config);
  recordProject(config);
  const listed = () => listProjects().filter((p) => p.projectDir.startsWith(dir)).map((p) => p.projectDir);
  assert.deepEqual(listed(), [join(dir, "one")]);
  rmSync(config.root, { recursive: true });
  assert.deepEqual(listed(), []);
});

test("from the dashboard, a session starts with its own project's environment", { skip }, async (t) => {
  // Needs the socket in the folder to reach the server.
  const home = tempDir(t, (dir) => run(dir, "tmux", "kill-server"));
  const folders = { here: join(home, "here"), there: join(home, "there") };
  await makeProject(folders.here, ["alpha"]);
  const there = await makeProject(folders.there, ["beta"]);
  const agentDir = join(home, "agent");
  const startedFile = join(home, "started.json");
  mkdirSync(agentDir);
  const fakePi = join(home, "fake-pi.mjs");
  writeFileSync(
    fakePi,
    `import { writeFileSync } from "node:fs";
    const { StatusCardStore } = await import(${JSON.stringify(cardsModule)});
    writeFileSync(${JSON.stringify(startedFile)}, JSON.stringify({ args: process.argv.slice(2), key: process.env.PROJECT_KEY, cwd: process.cwd() }));
    new StatusCardStore().write({ id: "beta", pid: process.pid, startedAt: Date.now(), status: "working", activity: "Busy now",
      cwd: process.cwd(), root: ${JSON.stringify(there.config.root)}, workstream: "beta" });
    setInterval(() => {}, 1000);`,
  );
  writeFileSync(
    join(agentDir, "settings.json"),
    JSON.stringify({ workstreams: { launchCommand: [process.execPath, fakePi] } }),
  );
  const { TMUX: _tmux, TMUX_PANE: _pane, PI_WS_STATUS_DIR: _status, ...baseEnv } = process.env;
  const env: NodeJS.ProcessEnv = { ...baseEnv, NODE_OPTIONS: "", HOME: home, TMUX_TMPDIR: home, PI_CODING_AGENT_DIR: agentDir };
  const run = (cwd: string, command: string, ...args: string[]) => spawnSync(command, args, { cwd, env, encoding: "utf8" });
  // Remembers the other project, as a Pi session in it would.
  run(folders.there, process.execPath, cli, "start", "missing");

  const launcher = hasDirenv ? ["direnv", "exec", folders.here] : [];
  if (hasDirenv) {
    for (const [name, folder] of Object.entries(folders)) {
      writeFileSync(join(folder, ".envrc"), `export PROJECT_KEY=${name}\n`);
      run(folder, "direnv", "allow", folder);
    }
  }
  run(folders.here, "tmux", "new-session", "-d", "-s", "here", "-x", "120", "-y", "20", "--", ...launcher, process.execPath, cli);
  const screen = () => run(home, "tmux", "capture-pane", "-p", "-t", "here:0").stdout;
  const waitFor = async (what: string, check: () => boolean) => {
    for (let i = 0; i < 100; i++) {
      if (check()) return;
      await sleep(100);
    }
    assert.fail(`Timed out waiting for ${what}:\n${screen()}`);
  };
  const type = (...keys: string[]) => run(home, "tmux", "send-keys", "-t", "here:0", ...keys);

  await waitFor("both projects", () => /~\/here[^]*alpha[^]*~\/there[^]*beta/.test(screen()));
  type("Down", "o");
  await waitFor("the prompt input", () => screen().includes("Task for beta"));
  type("-l", "Do it");
  await waitFor("the typed prompt", () => screen().includes("Do it"));
  type("Enter");
  await waitFor("the running session", () => /working\s+beta.*Busy now/.test(screen()));
  assert.ok(existsSync(startedFile));
  const started = JSON.parse(readFileSync(startedFile, "utf8")) as { args: string[]; key?: string; cwd: string };
  assert.equal(started.args.at(-1), "Do it");
  assert.equal(started.cwd, folders.there);
  if (hasDirenv) assert.equal(started.key, "there");

  type("q");
  await waitFor("the dashboard to quit", () => run(home, "tmux", "has-session", "-t", "here").status !== 0);
});

test("a dashboard opened from a Pi session goes back to it when its own row is chosen", { skip }, async (t) => {
  const home = tempDir(t, () => run("kill-server"));
  const project = join(home, "proj");
  const { config } = await makeProject(project, ["alpha"]);
  const { TMUX: _tmux, TMUX_PANE: _pane, PI_WS_STATUS_DIR: _status, ...baseEnv } = process.env;
  const env = { ...baseEnv, NODE_OPTIONS: "", HOME: home, TMUX_TMPDIR: home };
  const run = (...args: string[]) => spawnSync("tmux", args, { cwd: project, env, encoding: "utf8" }).stdout;
  const session = join(home, "session.mjs");
  writeFileSync(
    session,
    `import { spawnSync } from "node:child_process";
    const { StatusCardStore } = await import(${JSON.stringify(cardsModule)});
    new StatusCardStore().write({ id: "alpha", pid: process.pid, startedAt: Date.now(), status: "idle",
      cwd: process.cwd(), root: ${JSON.stringify(config.root)}, workstream: "alpha" });
    const { status } = spawnSync(process.execPath, [${JSON.stringify(cli)}, "--once"], { stdio: "inherit" });
    console.log("back in the session, status " + status);
    setInterval(() => {}, 1000);`,
  );
  run("new-session", "-d", "-s", "here", "-x", "120", "-y", "20", "--", process.execPath, session);
  const waitFor = async (text: RegExp) => {
    for (let i = 0; i < 100; i++) {
      if (text.test(run("capture-pane", "-p", "-t", "here:0"))) return;
      await sleep(100);
    }
    assert.fail(`Timed out waiting for ${text}:\n${run("capture-pane", "-p", "-t", "here:0")}`);
  };
  await waitFor(/idle\s+alpha/);
  run("send-keys", "-t", "here:0", "Enter");
  await waitFor(/back in the session, status 0/);
});
