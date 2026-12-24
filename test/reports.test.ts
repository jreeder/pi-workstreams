import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { Workstream } from "../src/core/schema/model.ts";
import type { ListedStatusCard } from "../src/core/status/cards.ts";
import { sendReport, takeReports } from "../src/core/status/reports.ts";
import { ReportReceiver, ReportSender } from "../src/state/reports.ts";
import { waitForSessions } from "../src/state/sessions.ts";

function useStatusDir(t: TestContext): void {
  const dir = mkdtempSync(join(tmpdir(), "ws-reports-"));
  const previous = process.env.PI_WS_STATUS_DIR;
  process.env.PI_WS_STATUS_DIR = dir;
  t.after(() => {
    if (previous === undefined) delete process.env.PI_WS_STATUS_DIR;
    else process.env.PI_WS_STATUS_DIR = previous;
    rmSync(dir, { recursive: true, force: true });
  });
}

/** A workstream with three phases, of which these are complete. */
function plan(done: number[], dirState: Workstream["dirState"] = "active"): Workstream[] {
  const phases = [1, 2, 3].map((n) => ({ id: `phase-${n}`, numberLabel: `${n}`, title: `Part ${n}`, status: done.includes(n) ? "completed" : "pending" }));
  const progress = { completedPhases: done.length, totalPhases: phases.length };
  return [{ slug: "beta", dirState, phases, progress, latestStatus: { title: "Logged" } } as unknown as Workstream];
}

/** A session that the agent in session "parent" started, with phase 1 already complete. */
function startedSession(t: TestContext) {
  useStatusDir(t);
  t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: 1_000_000 });
  const entries: Array<{ type: "custom"; customType: string; data: unknown }> = [];
  const pi = {
    appendEntry: (customType: string, data: unknown) => void entries.push({ type: "custom", customType, data }),
  } as unknown as ExtensionAPI;
  const open = (id = "child") => {
    const sender = new ReportSender(pi);
    const sessionManager = { getSessionId: () => id, getEntries: () => entries };
    sender.attach({ sessionManager } as unknown as ExtensionContext, { boundSlug: "beta", workstreams: plan([1]) });
    return sender;
  };
  process.env.PI_WS_REPORT_TO = "parent";
  const sender = open();
  assert.equal(process.env.PI_WS_REPORT_TO, undefined, "Subagents must not inherit it");
  return {
    sender,
    open,
    settle: (ms = 5000) => t.mock.timers.tick(ms),
    taken: () => takeReports("parent").map((r) => `${r.outcome}: ${r.text.replaceAll("\n", " ")}`),
  };
}

test("a completed phase is reported once, with the answer at the end of its run", (t) => {
  const { sender, settle, taken } = startedSession(t);
  sender.updateRun({ status: "idle", result: "Here is my plan. OK?", endedAt: 1 });
  settle();
  assert.deepEqual(taken(), [], "A run without a completed phase");

  sender.updateRun({ status: "working" });
  sender.updateWorkstreams(plan([1, 2]));
  settle();
  sender.updateRun({ status: "idle", result: "Subagents started", endedAt: 2 });
  sender.updateRun({ status: "working" });
  settle();
  assert.deepEqual(taken(), []);
  sender.updateRun({ status: "idle", result: "Done", endedAt: 3 });
  settle();
  sender.updateWorkstreams(plan([1, 2]));
  settle();
  assert.deepEqual(taken(), ["phase: Phase 2 — Part 2 2 of 3 phases are complete.  Its last answer: Done"]);
});

test("a long run reports a phase before it ends, and archiving counts as the last boundary", (t) => {
  const { sender, settle, taken } = startedSession(t);
  sender.updateRun({ status: "working" });
  sender.updateWorkstreams(plan([1, 2]));
  settle(60_000);
  assert.deepEqual(taken(), ["phase: Phase 2 — Part 2 2 of 3 phases are complete.  Latest entry in status.md: Logged"]);
  sender.updateWorkstreams([]);
  sender.updateWorkstreams(plan([1, 2], "completed"));
  settle(60_000);
  assert.match(taken().join(), /^phase: The workstream was archived with open phases/);
});

test("a phase that is checked off by mistake is not reported", (t) => {
  const { sender, settle, taken } = startedSession(t);
  sender.updateRun({ status: "working" });
  sender.updateWorkstreams(plan([1, 2]));
  sender.updateWorkstreams(plan([1]));
  settle(120_000);
  assert.deepEqual(taken(), []);
  sender.updateWorkstreams(plan([]));
  sender.updateWorkstreams(plan([1]));
  settle(60_000);
  assert.match(taken().join(), /^phase: Phase 1 /, "It was opened again and completed");
});

test("failures in a row are reported once", (t) => {
  const { sender, settle, taken } = startedSession(t);
  for (const endedAt of [1, 2]) {
    sender.updateRun({ status: "working" });
    sender.updateRun({ status: "error", error: "Overloaded", endedAt });
    settle();
  }
  assert.deepEqual(taken(), ["failed: Overloaded"]);
  sender.updateRun({ status: "idle", result: "Went on", endedAt: 3 });
  sender.updateRun({ status: "error", error: "Overloaded again", endedAt: 4 });
  settle();
  assert.deepEqual(taken(), ["failed: Overloaded again"]);
});

test("the agent's own report covers the phase it just completed", (t) => {
  const { sender, settle, taken } = startedSession(t);
  sender.updateWorkstreams(plan([1, 2]));
  sender.report("Blocked on a key");
  settle(60_000);
  assert.deepEqual(taken(), ["update: Blocked on a key"]);
});

test("a session that closes sends what is pending, and still reports when it is resumed", (t) => {
  const { sender, open, taken } = startedSession(t);
  sender.updateWorkstreams(plan([1, 2]));
  sender.dispose();
  assert.equal(taken().length, 1);

  const resumed = open();
  resumed.report("Back again");
  assert.deepEqual(taken(), ["update: Back again"]);
  assert.throws(() => open("fork").report("Hi"), /nobody to report to/);
});

test("the agent gets each report once, after its wait, and not if the wait already told it", async (t) => {
  useStatusDir(t);
  const sent: Array<{ text: string; triggerTurn: boolean }> = [];
  const receiver = new ReportReceiver({
    sendMessage: (message: { content: string }, options: { triggerTurn: boolean }) =>
      void sent.push({ text: message.content, triggerTurn: options.triggerTurn }),
  } as unknown as ExtensionAPI);
  const report = (from: string, endedAt: number, sentAt: number) =>
    sendReport("parent", { from, workstream: from, outcome: "phase", text: `Result of ${from}`, endedAt, sentAt });

  report("closed", 1, 1);
  await receiver.holdWhile(async () => {
    report("awaited", 50, Date.now() + 1);
    report("other", 50, Date.now() + 2);
    receiver.deliver("parent");
    assert.deepEqual(sent, []);
    receiver.markKnown("awaited", 50);
  });
  receiver.deliver("parent");
  receiver.deliver("parent");
  assert.deepEqual(sent.map((m) => [m.text.split("\n").at(-1), m.triggerTurn]), [
    ["Result of closed", false],
    ["Result of other", true],
  ]);
});

function card(workstream: string, status: ListedStatusCard["status"], statusSince = 0): ListedStatusCard {
  return { formatVersion: 1, id: workstream, pid: 1, startedAt: 0, lastActivity: 0, cwd: "/", root: "/r", workstream, status, statusSince };
}

/** Waits on a list of sessions that changes with every poll and then stays as it was last. */
function wait(slugs: string[], polls: ListedStatusCard[][], options: { timeoutMs?: number; settleMs?: number; signal?: AbortSignal } = {}) {
  let poll = 0;
  const list = () => polls[Math.min(poll++, polls.length - 1)]!;
  return waitForSessions({ slugs, list, timeoutMs: 5000, settleMs: 0, ...options });
}

test("a wait ends when all sessions are done, or as soon as one needs help", async () => {
  const working = [card("a", "working"), card("b", "working")];
  const [done, stuck, gone] = await Promise.all([
    wait(["a", "b"], [working, working, [card("a", "idle"), card("b", "working")], [card("a", "idle"), card("b", "idle")]]),
    wait(["a", "b"], [working, [card("a", "working"), card("b", "attention")]]),
    wait(["a", "b"], [working, working, [card("a", "working")]]),
  ]);
  assert.deepEqual(done.results.map((r) => r.card?.status), ["idle", "idle"]);
  assert.deepEqual(stuck.results.map((r) => r.card?.status), ["working", "attention"]);
  assert.deepEqual(gone.results.map((r) => r.card?.status), ["working", undefined]);
});

test("a wait does not take a session that is about to start for a finished one, and can time out or be aborted", async () => {
  const fresh = await wait(["a"], [[card("a", "idle", Date.now())]], { settleMs: 5000, timeoutMs: 50 });
  assert.equal(fresh.timedOut, true);
  await assert.rejects(wait(["a", "b"], [[card("a", "working")]]), /No session is open on 'b'/);
  await assert.rejects(wait(["a"], [[card("a", "working")]], { signal: AbortSignal.timeout(20) }), { name: "AbortError" });
});
