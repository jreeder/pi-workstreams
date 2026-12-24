import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { createEventBus, type ExtensionUIContext } from "@earendil-works/pi-coding-agent";
import type { ProgramStatus } from "@earendil-works/pi-tui";
import { StatusCardStore } from "../src/core/status/cards.ts";
import { watchSubagents } from "../src/state/subagents.ts";
import { SubagentProgramStatus } from "../src/ui/program-status.ts";
import { setup } from "./repos-fixture.ts";

test("the watcher asks pi-subagents once per burst of changes", async () => {
  const events = createEventBus();
  let active = 0;
  let requests = 0;
  events.on("subagents:rpc:v1:request", (data) => {
    const { requestId, method } = data as { requestId: string; method: string };
    requests++;
    assert.equal(method, "status");
    events.emit(`subagents:rpc:v1:reply:${requestId}`, { success: true, data: { fleet: { totalActive: active } } });
  });
  const seen: boolean[] = [];
  const watcher = watchSubagents(events, (running) => seen.push(running));

  active = 2;
  events.emit("subagent:async-started", {});
  events.emit("subagent:jobs-changed", { version: 1 });
  await sleep(300);
  assert.deepEqual([seen, requests], [[true], 1]);

  active = 0;
  events.emit("subagent:async-complete", {});
  await sleep(300);
  assert.deepEqual(seen, [true, false]);

  events.emit("subagent:jobs-changed", { version: 1 });
  watcher.dispose();
  events.emit("subagent:jobs-changed", { version: 1 });
  await sleep(300);
  assert.equal(requests, 2);
});

test("the card shows an idle session as working while its subagents run", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "ws-status-"));
  const previousDir = process.env.PI_WS_STATUS_DIR;
  process.env.PI_WS_STATUS_DIR = dir;
  t.after(() => {
    if (previousDir === undefined) delete process.env.PI_WS_STATUS_DIR;
    else process.env.PI_WS_STATUS_DIR = previousDir;
    rmSync(dir, { recursive: true, force: true });
  });
  const { store, pi } = await setup(t);
  store.bind(pi, "alpha");
  const status = () => {
    const card = new StatusCardStore({ dir }).list()[0];
    return [card?.status, card?.subagentsRunning];
  };

  store.startRun();
  store.setSubagentsRunning(true);
  assert.deepEqual(status(), ["working", undefined]);
  store.endRun({ aborted: false });
  assert.deepEqual(status(), ["working", true]);
  store.startWaiting({ kind: "confirm", title: "Archive?" } as never);
  assert.equal(status()[0], "attention");
  store.stopWaiting();
  store.endRun({ error: "Overloaded", aborted: false });
  assert.deepEqual(status(), ["error", undefined]);
  store.endRun({ aborted: false });
  store.setSubagentsRunning(false);
  assert.deepEqual(status(), ["idle", undefined]);
});

test("the terminal sees working instead of done while subagents run", () => {
  const sent: ProgramStatus[] = [];
  class FakeTerminal {
    setProgramStatus(status: ProgramStatus) {
      sent.push(status);
    }
  }
  const terminal = new FakeTerminal();
  const ui = {
    setWidget: (_key: string, factory?: (tui: unknown) => unknown) => void factory?.({ terminal }),
  } as unknown as ExtensionUIContext;
  const status = new SubagentProgramStatus();
  status.attach(ui);
  const states = () => sent.splice(0).map((s) => s.state);

  terminal.setProgramStatus({ state: "working" });
  status.setSubagentsRunning(true);
  terminal.setProgramStatus({ state: "done", message: "tab" });
  terminal.setProgramStatus({ state: "blocked" });
  terminal.setProgramStatus({ state: "done", message: "tab" });
  assert.deepEqual(states(), ["working", "working", "blocked", "working"]);

  status.setSubagentsRunning(false);
  assert.deepEqual(sent.splice(0), [{ state: "done", message: "tab" }]);

  status.setSubagentsRunning(true);
  status.dispose();
  terminal.setProgramStatus({ state: "idle" });
  assert.deepEqual(states(), ["working", "done", "idle"]);
});
