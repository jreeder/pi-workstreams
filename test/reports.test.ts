import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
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

/** A session that the agent in session "parent" started. */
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
    sender.attach({ sessionManager } as unknown as ExtensionContext, "beta");
    return sender;
  };
  process.env.PI_WS_REPORT_TO = "parent";
  const sender = open();
  assert.equal(process.env.PI_WS_REPORT_TO, undefined, "Subagents must not inherit it");
  return {
    sender,
    open,
    settle: () => t.mock.timers.tick(5000),
    taken: () => takeReports("parent").map((r) => `${r.outcome}: ${r.text}`),
  };
}

test("a started session reports its failure and its first result by itself, then only when the agent does", (t) => {
  const { sender, settle, taken } = startedSession(t);
  sender.update({ status: "idle" });
  settle();
  sender.update({ status: "error", error: "Overloaded", endedAt: 1 });
  settle();
  sender.update({ status: "working" });
  sender.update({ status: "error", error: "Overloaded", endedAt: 2 });
  settle();
  assert.deepEqual(taken(), ["failed: Overloaded"]);

  sender.update({ status: "idle", result: "Subagents started", endedAt: 3 });
  sender.update({ status: "working" });
  settle();
  sender.update({ status: "idle", result: "Done", endedAt: 4 });
  settle();
  assert.deepEqual(taken(), ["finished: Done"]);

  sender.update({ status: "working" });
  sender.update({ status: "idle", result: "Chatting with the user", endedAt: 5 });
  settle();
  assert.deepEqual(taken(), []);
  sender.report("Changed it after all");
  assert.deepEqual(taken(), ["update: Changed it after all"]);
});

test("the agent's own report replaces the one at the end of the run", (t) => {
  const { sender, settle, taken } = startedSession(t);
  sender.report("Blocked on a key");
  sender.update({ status: "idle", result: "I reported it", endedAt: 1 });
  settle();
  assert.deepEqual(taken(), ["update: Blocked on a key"]);
});

test("a session that is closed right after its run still reports, and reopening it does not repeat that", (t) => {
  const { sender, open, settle, taken } = startedSession(t);
  sender.update({ status: "idle", result: "Done", endedAt: 1 });
  sender.dispose();
  assert.deepEqual(taken(), ["finished: Done"]);

  const reopened = open();
  assert.equal(reopened.isLinked, true);
  reopened.update({ status: "idle", result: "Again", endedAt: 2 });
  settle();
  assert.deepEqual(taken(), []);
  assert.equal(open("fork").isLinked, false);
});

test("the agent gets each report once, after its wait, and not if the wait already told it", async (t) => {
  useStatusDir(t);
  const sent: Array<{ text: string; triggerTurn: boolean }> = [];
  const receiver = new ReportReceiver({
    sendMessage: (message: { content: string }, options: { triggerTurn: boolean }) =>
      void sent.push({ text: message.content, triggerTurn: options.triggerTurn }),
  } as unknown as ExtensionAPI);
  const report = (from: string, endedAt: number, sentAt: number) =>
    sendReport("parent", { from, workstream: from, outcome: "finished", text: `Result of ${from}`, endedAt, sentAt });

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
