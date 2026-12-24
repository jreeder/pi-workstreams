import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import { mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { test } from "node:test";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { buildDefaultConfigForRoot } from "../src/core/config.ts";
import { createWorkstream } from "../src/core/schema/writer.ts";
import { StatusCardStore, type StatusCard } from "../src/core/status/cards.ts";
import { isProcessAlive, readProcessStart } from "../src/core/status/process.ts";
import workstreamsExtension from "../src/index.ts";

const cardsModule = new URL("../src/core/status/cards.ts", import.meta.url).href;
const processModule = new URL("../src/core/status/process.ts", import.meta.url).href;

function withTempDir(fn: (dir: string) => Promise<void>): () => Promise<void> {
  return async () => {
    const dir = mkdtempSync(join(tmpdir(), "pi-ws-cards-"));
    try {
      await fn(dir);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  };
}

function makeCard(overrides: Partial<StatusCard> = {}): Omit<StatusCard, "formatVersion" | "lastActivity"> {
  return {
    id: "sess-1",
    pid: process.pid,
    startedAt: 1000,
    status: "idle",
    cwd: "/tmp",
    root: "/tmp/workstreams",
    workstream: "alpha",
    ...overrides,
  };
}

/** Writes its own card `count` times, prints "ready", then stays alive until killed. */
function spawnSession(dir: string, id: string, count: number) {
  const script = `
    const { StatusCardStore } = await import(${JSON.stringify(cardsModule)});
    const { readProcessStart } = await import(${JSON.stringify(processModule)});
    const store = new StatusCardStore({ dir: ${JSON.stringify(dir)} });
    for (let i = 0; i < ${count}; i++) {
      store.write({ id: ${JSON.stringify(id)}, pid: process.pid, processStart: readProcessStart(process.pid),
        startedAt: Date.now(), status: "working", cwd: "/", root: "/r", workstream: "alpha" });
    }
    console.log("ready");
    setInterval(() => {}, 1000);
  `;
  return spawn(process.execPath, ["--input-type=module", "-e", script], {
    stdio: ["ignore", "pipe", "inherit"],
  });
}

test(
  "concurrent sessions never lose each other's cards, and a killed one is listed as exited",
  withTempDir(async (dir) => {
    const ids = Array.from({ length: 8 }, (_, i) => `sess-${i}`);
    const sessions = ids.map((id) => spawnSession(dir, id, 50));
    try {
      await Promise.all(sessions.map((s) => once(s.stdout, "data")));
      const store = new StatusCardStore({ dir });
      assert.deepEqual(store.list().map((c) => [c.id, c.status]).sort(), ids.map((id) => [id, "working"]));

      const exited = once(sessions[0]!, "exit");
      sessions[0]!.kill("SIGKILL");
      await exited;
      assert.deepEqual(
        store.list().filter((c) => c.status === "exited").map((c) => c.id),
        ["sess-0"],
      );
    } finally {
      for (const s of sessions) s.kill("SIGKILL");
    }
  }),
);

test("a reused pid does not count as the process that wrote the card", () => {
  const start = readProcessStart(process.pid);
  assert.ok(start);
  assert.equal(isProcessAlive(process.pid, start), true);
  assert.equal(isProcessAlive(process.pid, "an earlier process"), false);
  assert.equal(isProcessAlive(process.pid), true, "Without a recorded start, the pid decides");
});

test("the ps-based start time used on macOS is stable", { skip: spawnSync("ps", ["-V"]).error !== undefined }, () => {
  const start = readProcessStart(process.pid, "darwin");
  assert.match(start ?? "", /^\w{3} \w{3} +\d+ \d\d:\d\d:\d\d \d{4}$/);
});

test(
  "list skips unreadable and unknown-version cards, and prune drops only old exited ones",
  withTempDir(async (dir) => {
    let now = 0;
    const store = new StatusCardStore({ dir, isAlive: (pid) => pid === 1, now: () => now });
    store.write(makeCard({ id: "old/dead", pid: 2 }));
    store.write(makeCard({ id: "old-live", pid: 1 }));
    now = 5000;
    store.write(makeCard({ id: "new-dead", pid: 2 }));
    writeFileSync(join(dir, "broken.json"), "{");
    writeFileSync(join(dir, "future.json"), JSON.stringify({ ...makeCard({ id: "future" }), formatVersion: 2, lastActivity: 0 }));
    assert.deepEqual(store.list().map((c) => c.id), ["new-dead", "old-live", "old/dead"]);

    store.pruneExited(1000);
    assert.deepEqual(store.list().map((c) => c.id), ["new-dead", "old-live"]);
  }),
);

test(
  "the extension keeps the card in step with runs, prompts and shutdown",
  withTempDir(async (dir) => {
    const config = buildDefaultConfigForRoot(join(dir, "workstreams"), dir);
    await createWorkstream(config, { slug: "alpha" });
    const statusDir = join(dir, "status");
    const previousDir = process.env.PI_WS_STATUS_DIR;
    process.env.PI_WS_STATUS_DIR = statusDir;
    try {
      const handlers = new Map<string, Array<(event: unknown, ctx: unknown) => unknown>>();
      const pi = {
        events: { on: () => () => {}, emit: () => {} },
        registerFlag: () => {},
        registerTool: () => {},
        registerCommand: () => {},
        registerEntryRenderer: () => {},
        registerShortcut: () => {},
        getFlag: () => "alpha",
        appendEntry: () => {},
        exec: async () => ({ code: 0, stdout: "feat/alpha\n", stderr: "" }),
        on: (name: string, handler: (event: unknown, ctx: unknown) => unknown) => {
          handlers.set(name, [...(handlers.get(name) ?? []), handler]);
        },
      } as unknown as ExtensionAPI;
      let onInput: (data: string) => unknown = () => {};
      let contextTokens: number | null = null;
      const ctx = {
        cwd: dir,
        hasUI: false,
        mode: "tui",
        ui: {
          setWidget: () => {},
          onTerminalInput: (handler: (data: string) => unknown) => {
            onInput = handler;
            return () => {};
          },
        },
        model: { id: "test-model" },
        getContextUsage: () => ({ tokens: contextTokens, contextWindow: 200_000, percent: null }),
        sessionManager: {
          getBranch: () => [],
          getEntries: () => [],
          getSessionId: () => "sess-1",
          getSessionName: () => "tab-1",
          getSessionFile: () => "/sessions/sess-1.jsonl",
        },
      };
      const emit = async (name: string, event: object = {}) => {
        for (const handler of handlers.get(name) ?? []) await handler({ type: name, ...event }, ctx);
      };
      const store = new StatusCardStore({ dir: statusDir });
      const card = () => store.list()[0];
      const endRun = async (stopReason: string, errorMessage?: string) => {
        await emit("agent_end", { messages: [{ role: "assistant", stopReason, errorMessage, content: [{ type: "text", text: "Fixed it" }] }] });
        await emit("agent_settled", { aborted: stopReason === "aborted" });
      };

      workstreamsExtension(pi);
      await emit("session_start", { reason: "startup" });
      const initial = card();
      assert.equal(initial?.status, "idle");
      assert.equal(initial?.workstream, "alpha");
      assert.equal(initial?.branch, "feat/alpha");
      assert.equal(initial?.model, "test-model");
      assert.equal(initial?.sessionFile, "/sessions/sess-1.jsonl");

      await emit("before_agent_start", { messageType: "user", prompt: "Fix the parser\nwith details" });
      await emit("agent_start");
      assert.equal(card()?.status, "working");
      assert.equal(card()?.activity, "Fix the parser");
      const since = card()?.statusSince;
      assert.equal(card()?.context, undefined);
      contextTokens = 50_000;
      await sleep(5);
      await emit("turn_end");
      assert.deepEqual(card()?.context, { tokens: 50_000, window: 200_000 });
      assert.equal(card()?.statusSince, since, "It is still the same run");
      contextTokens = null;
      await emit("session_compact", { compactionEntry: { id: "c1" } });
      assert.equal(card()?.context, undefined, "Unknown until the next answer");

      await emit("ui_prompt_start", { kind: "confirm", title: "Archive?" });
      assert.equal(card()?.status, "attention");
      assert.equal(card()?.waitingFor?.title, "Archive?");
      await emit("ui_prompt_end", { kind: "confirm" });
      assert.equal(card()?.status, "working");
      assert.equal(card()?.waitingFor, undefined);

      await endRun("error", "Overloaded");
      assert.equal(card()?.status, "error");
      assert.equal(card()?.error, "Overloaded");
      await emit("agent_start");
      assert.equal(card()?.error, undefined);
      await endRun("aborted");
      assert.equal(card()?.unseen, undefined, "The user aborted it");
      await emit("agent_start");
      await endRun("stop");
      assert.equal(card()?.status, "idle");
      assert.equal(card()?.unseen, true);
      assert.equal(card()?.result, "Fixed it");
      onInput("\x1b[O");
      assert.equal(card()?.unseen, true, "Losing focus is not looking");
      onInput("j");
      assert.equal(card()?.unseen, undefined);

      // A dialog opened by a command waits too; a view the user opened does not.
      await emit("ui_prompt_start", { kind: "confirm", title: "Archive?" });
      assert.equal(card()?.status, "attention");
      await emit("ui_prompt_end", { kind: "confirm" });
      await emit("ui_prompt_start", { kind: "custom" });
      assert.equal(card()?.status, "idle");

      await emit("session_shutdown", { reason: "quit" });
      await emit("ui_prompt_end", { kind: "custom" });
      assert.deepEqual(readdirSync(statusDir), []);
    } finally {
      if (previousDir === undefined) delete process.env.PI_WS_STATUS_DIR;
      else process.env.PI_WS_STATUS_DIR = previousDir;
    }
  }),
);
