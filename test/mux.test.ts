import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { buildDefaultConfigForRoot, loadSessionManager } from "../src/core/config.ts";
import { createWorkstream } from "../src/core/schema/writer.ts";
import { findHost } from "../src/mux/host.ts";

const cli = new URL("../bin/ws.js", import.meta.url).pathname;
const cardsModule = new URL("../src/core/status/cards.ts", import.meta.url).href;

interface ManagerUnderTest {
  /** Runs the server until it is stopped. */
  serve: string[];
  stop: string[];
  /** Fails while the server isn't ready. */
  ping: string[];
  place: string;
  /** Opens another folder and then the project, and returns the project's shell. */
  createProject(run: (...args: string[]) => string, other: string, project: string): { pane: string; session: string };
  type(pane: string, command: string): string[];
  listLabels(run: (...args: string[]) => string, session: string): string[];
  paneVariable: string;
  /** Moves down one row and presses Enter. */
  goDown(pane: string): string[];
  read(run: (...args: string[]) => string, pane: string): string;
  /** The panes of a pane's window, from left to right. */
  panesNextTo(run: (...args: string[]) => string, pane: string): string[];
}

const MANAGERS: Record<string, ManagerUnderTest> = {
  herdr: {
    serve: ["server"],
    stop: ["server", "stop"],
    ping: ["pane", "list"],
    place: "herdr workspace proj",
    createProject(run, other, project) {
      run("workspace", "create", "--cwd", other, "--label", "elsewhere");
      const { root_pane: pane } = JSON.parse(run("workspace", "create", "--cwd", project, "--label", "proj")).result;
      return { pane: pane.pane_id, session: pane.workspace_id };
    },
    type: (pane, command) => ["pane", "run", pane, command],
    listLabels: (run, session) =>
      JSON.parse(run("tab", "list", "--workspace", session)).result.tabs.map((tab: { label: string }) => tab.label),
    paneVariable: "HERDR_PANE_ID",
    goDown: (pane) => ["pane", "send-keys", pane, "j", "enter"],
    read: (run, pane) => run("pane", "read", pane, "--source", "visible"),
    panesNextTo(run, pane) {
      const { panes } = JSON.parse(run("pane", "layout", "--pane", pane)).result.layout as { panes: Array<{ pane_id: string; rect: { x: number } }> };
      return panes.sort((a, b) => a.rect.x - b.rect.x).map((p) => p.pane_id);
    },
  },
  rex: {
    serve: ["server", "run"],
    stop: ["server", "stop"],
    ping: ["--autostart=false", "ls"],
    place: "Rex session proj",
    createProject(run, other, project) {
      run("new", "elsewhere", "--cwd", other);
      const created = JSON.parse(run("new", "proj", "--cwd", project, "--json"));
      return { pane: created.initial_windows[0].block_ids[0], session: created.session_id };
    },
    type: (pane, command) => ["send", "-s", pane, "-b", pane, `${command}\n`],
    listLabels: (run, session) =>
      JSON.parse(run("window", "ls", "-s", session, "--json")).windows.map((window: { label: string }) => window.label),
    paneVariable: "REX_BLOCK",
    goDown: (pane) => ["send", "-s", pane, "-b", pane, "j\r"],
    read: (run, pane) => run("capture", "-s", pane, "-b", pane),
    panesNextTo(run, pane) {
      const { windows } = JSON.parse(run("window", "ls", "-s", pane, "--json")) as { windows: Array<{ layers: Array<{ layout: unknown }> }> };
      const window = windows.map((w) => JSON.stringify(w.layers[0]?.layout)).find((layout) => layout.includes(pane)) ?? "";
      return [...window.matchAll(/"block_id":"([^"]+)"/g)].map(([, id]) => id!);
    },
  },
};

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
  assert.equal(hostOf("node", "bash", "herdr", "herdr", "zsh", "login", "rex").manager, "herdr");
  assert.equal(hostOf("node", "zsh", "login", "/Applications/Rex.app/Contents/MacOS/rex").manager, "rex");
  assert.equal(hostOf("node", "zsh", "/usr/bin/login", "tmuxinator").manager, undefined);
  assert.deepEqual(hostOf("node", "bash", "herdr").pids, [10, 11]);
});

test("without tmux, listing sessions still works and a start says what is missing", async (t) => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "ws-no-tmux-")));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const bin = join(dir, "bin");
  mkdirSync(bin);
  symlinkSync(process.execPath, join(bin, "node"));
  symlinkSync(spawnSync("sh", ["-c", "command -v ps"], { encoding: "utf8" }).stdout.trim(), join(bin, "ps"));
  const project = join(dir, "proj");
  await createWorkstream(buildDefaultConfigForRoot(join(project, "workstreams"), project), { slug: "alpha" });
  mkdirSync(join(dir, ".pi/agent"), { recursive: true });
  writeFileSync(join(dir, ".pi/agent/settings.json"), JSON.stringify({ workstreams: { sessionManager: "tmux" } }));
  const run = (...args: string[]) =>
    spawnSync(process.execPath, args, { cwd: project, encoding: "utf8", env: { HOME: dir, PATH: bin, TMPDIR: dir } });

  const mux = new URL("../src/mux/index.ts", import.meta.url).href;
  const list = `import { listWorkstreamWindows } from "${mux}"; console.log(JSON.stringify(listWorkstreamWindows()));`;
  const listed = run("--input-type=module", "-e", list);
  assert.equal(listed.stdout.trim(), "[]", listed.stderr);

  const started = run(cli, "start", "alpha", "-d");
  assert.equal(started.status, 1);
  assert.match(started.stderr, /tmux is not installed or not on PATH/);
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

for (const [name, manager] of Object.entries(MANAGERS)) {
  const skip = spawnSync(name, ["help"]).error ? `${name} is not installed` : false;
  test(`a session started from ${name} opens next to it, in the same project`, { skip }, async (t) => {
    const dir = realpathSync(mkdtempSync(join(tmpdir(), "ws-mux-")));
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

    const outer = Object.fromEntries(Object.entries(process.env).filter(([name]) => !/^(HERDR|TMUX|REX)/.test(name)));
    const env = {
      ...outer,
      ...{ NODE_OPTIONS: "", HOME: dir, XDG_CONFIG_HOME: join(dir, "config"), SHELL: "/bin/sh", TMUX_TMPDIR: dir, XDG_RUNTIME_DIR: dir, XDG_STATE_HOME: dir },
      ...{ HERDR_SOCKET_PATH: join(dir, "herdr.sock"), PI_CODING_AGENT_DIR: agentDir, PI_WS_STATUS_DIR: join(dir, "status") },
    };
    const call = (...args: string[]) => spawnSync(name, args, { encoding: "utf8", env });
    const run = (...args: string[]) => {
      const res = call(...args);
      assert.equal(res.status, 0, `${name} ${args.join(" ")}: ${res.stdout}${res.stderr}`);
      return res.stdout;
    };
    const waitFor = async (what: string, check: () => boolean) => {
      for (let i = 0; i < 100; i++) {
        if (check()) return;
        await sleep(100);
      }
      assert.fail(`Timed out waiting for ${what}. ${parent ? manager.read(run, parent.pane) : ""}`);
    };
    let parent: { pane: string; session: string } | undefined;
    const server = spawn(name, manager.serve, { env, stdio: "ignore" });
    t.after(async () => {
      call(...manager.stop);
      server.kill();
      if (server.exitCode === null && server.signalCode === null) await new Promise((done) => server.once("exit", done));
      rmSync(dir, { recursive: true, force: true });
    });
    await waitFor("the server", () => call(...manager.ping).status === 0);
    const { pane: shell, session } = (parent = manager.createProject(run, dir, project));

    let runs = 0;
    const ws = async (args: string, variables = "") => {
      const output = join(dir, `output-${runs++}`);
      const command = `${variables} '${process.execPath}' '${cli}' ${args} > '${output}' 2>&1; echo "exit $?" >> '${output}'`;
      run(...manager.type(shell, command));
      await waitFor(`ws ${args}`, () => existsSync(output) && /^exit \d+$/m.test(readFileSync(output, "utf8")));
      return readFileSync(output, "utf8");
    };
    const labels = () => manager.listLabels(run, session);

    // A tmux around it must not matter, even if its variables get through.
    assert.match(await ws("start alpha 'Do it' -d", "TMUX=/outer,1,0 TMUX_PANE=%0 PROJECT_KEY=mine"), new RegExp(`^Started 'alpha' in ${manager.place}\\.\\nexit 0$`, "m"));
    const started = JSON.parse(readFileSync(startedFile, "utf8"));
    assert.equal(started.args.at(-1), "Do it");
    assert.equal(started.cwd, project);
    assert.equal(started.env.PROJECT_KEY, "mine");
    assert.equal(started.env.TMUX, undefined);
    assert.notEqual(started.env[manager.paneVariable], shell);
    assert.ok(labels().includes("alpha"));
    assert.match(await ws("start alpha -d"), new RegExp(`already running in ${manager.place}`));
    assert.deepEqual(readdirSync(join(dir, ".pi", "ws", "launch")), []);

    assert.match(await ws("start beta -d"), /Pi exited while starting 'beta':[^]*bad config[^]*exit 1/);
    await ws("start beta -d");
    assert.equal(labels().filter((label) => label === "beta").length, 1, "A retry replaces the failed window");

    // The side pane opens next to the session that is chosen in it, and quits here.
    run(...manager.type(shell, `'${process.execPath}' '${cli}' side`));
    await waitFor("the side pane", () => manager.read(run, shell).includes("␣ details"));
    const [before] = manager.panesNextTo(run, started.env[manager.paneVariable]);
    run(...manager.goDown(shell));
    let panes: string[] = [];
    await waitFor("the side pane next to alpha", () => {
      panes = manager.panesNextTo(run, started.env[manager.paneVariable]);
      return panes.length === 2 && manager.read(run, panes[0]!).includes("alpha");
    });
    assert.equal(panes[1], before, "It is at the left");
    await waitFor("the first side pane to quit", () => !manager.read(run, shell).includes("␣ details"));
    run(...manager.type(panes[0]!, "q"));
    await waitFor("the side pane to close", () => manager.panesNextTo(run, started.env[manager.paneVariable]).length === 1);

    // The key opens it next to any pane, and closes it again.
    const toggle = `side --toggle ${name}:${shell}`;
    assert.match(await ws(toggle), /^exit 0$/m);
    await waitFor("the side pane next to the shell", () => {
      panes = manager.panesNextTo(run, shell);
      return panes.length === 2 && manager.read(run, panes[0]!).includes("alpha");
    });
    assert.equal(panes[1], shell);
    assert.match(await ws(toggle), /^exit 0$/m);
    await waitFor("the side pane to close again", () => manager.panesNextTo(run, shell).length === 1);
    assert.match(await ws(`side --toggle ${name}:nothing`), /There is no pane nothing[^]*exit 1/);

    const card = JSON.parse(readFileSync(join(dir, "status", "alpha.json"), "utf8"));
    process.kill(card.pid, "SIGUSR1");
    await waitFor("the window to close after a normal exit", () => !labels().includes("alpha"));
  });
}
