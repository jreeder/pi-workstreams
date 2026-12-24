import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { loadNotifySettings, NOTIFY_EVENTS, type NotifyEvent } from "../src/core/config.ts";
import { notifyThroughTerminal, notifyWithCommand } from "../src/launch/notify.ts";
import { SessionNotifier } from "../src/state/notifier.ts";

function setup(t: TestContext, events: readonly NotifyEvent[] = NOTIFY_EVENTS) {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: 1_000_000 });
  const shown: string[] = [];
  const notifier = new SessionNotifier({ events: new Set(events), show: ({ title, body }) => shown.push(`${title}: ${body}`) });
  const wait = (ms: number) => t.mock.timers.tick(ms);
  const base = { workstream: "alpha", activity: "Fix the parser" };
  return {
    notifier,
    wait,
    taken: () => shown.splice(0),
    work: () => notifier.update({ ...base, status: "working" }),
    ask: (since: number) =>
      notifier.update({ ...base, status: "attention", waitingFor: { kind: "confirm", title: "Archive?\nDetails", since } }),
    fail: () => notifier.update({ ...base, status: "error", error: "Rate limited" }),
    finish: (finishedAt: number) => notifier.update({ ...base, status: "idle", finishedAt }),
  };
}

test("each need notifies once, and not if it is over within seconds", (t) => {
  const s = setup(t);
  s.ask(1);
  s.wait(5000);
  s.ask(1);
  s.wait(5000);
  assert.deepEqual(s.taken(), ["alpha needs you: Archive?"]);

  s.work();
  s.fail();
  s.wait(5000);
  s.work();
  s.finish(1);
  s.wait(5000);
  assert.deepEqual(s.taken(), ["alpha failed: Rate limited", "alpha finished: Fix the parser"]);

  s.work();
  s.finish(2);
  s.wait(1000);
  s.work();
  s.wait(5000);
  assert.deepEqual(s.taken(), []);
});

test("nothing is shown to someone who is at the terminal", (t) => {
  const s = setup(t);
  // Without focus events, recent typing counts, and a reply from the terminal does not.
  s.notifier.handleInput("y");
  s.finish(1);
  s.wait(5000);
  assert.deepEqual(s.taken(), []);
  s.wait(60_000);
  s.notifier.handleInput("\x1b[?62c");
  s.finish(2);
  s.wait(5000);
  assert.equal(s.taken().length, 1);

  s.notifier.handleInput("\x1b[I");
  s.wait(60_000);
  s.finish(3);
  s.wait(5000);
  assert.deepEqual(s.taken(), []);

  s.notifier.handleInput("y\x1b[O");
  s.finish(4);
  s.wait(5000);
  assert.equal(s.taken().length, 1);
});

test("only the chosen events notify", (t) => {
  const s = setup(t, ["attention"]);
  s.finish(1);
  s.wait(5000);
  s.ask(1);
  s.wait(5000);
  assert.deepEqual(s.taken(), ["alpha needs you: Archive?"]);
});

test("a custom command gets the texts as they are, and its failure is reported", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "ws-notify-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = join(dir, "out");
  const text = "$(touch x) \"{{title}}\" 'q'";
  const errors: string[] = [];
  const write = ["node", "-e", "require('fs').writeFileSync(process.argv[1], process.argv[2])", file, "{{title}}|{{body}}"];
  notifyWithCommand({ title: "alpha", body: text }, write, (m) => errors.push(m));
  notifyWithCommand({ title: "alpha", body: text }, ["ws-no-such-program"], (m) => errors.push(m));
  for (let i = 0; i < 100 && (!existsSync(file) || errors.length === 0); i++) await sleep(50);
  await sleep(50);
  assert.equal(readFileSync(file, "utf8"), `alpha|${text}`);
  assert.equal(errors.length, 1);
  assert.match(errors[0]!, /ws-no-such-program/);
});

test("a plain terminal gets one escape sequence, whatever the texts contain", async (t) => {
  const written: unknown[] = [];
  t.mock.method(process.stdout, "write", (chunk: unknown) => written.push(chunk) > 0);
  await notifyThroughTerminal({ title: "alpha failed", body: "a\x1b\\\x07\nb" }, false);
  t.mock.restoreAll();
  assert.deepEqual(written, ["\x1b]9;alpha failed: a \\ b\x1b\\"]);
});

test("notify settings: on by default, off, or chosen", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "ws-notify-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const load = (notify?: unknown) => {
    writeFileSync(join(dir, "settings.json"), JSON.stringify({ workstreams: { notify } }));
    const { events, command } = loadNotifySettings(dir);
    return [[...events], command];
  };
  assert.deepEqual(load(), [["attention", "error", "finished"], undefined]);
  assert.deepEqual(load(false), [[], undefined]);
  assert.deepEqual(load({ events: ["error"], command: ["say", "{{body}}"] }), [["error"], ["say", "{{body}}"]]);
  assert.throws(() => load({ events: ["done"] }), /notify\.events/);
  assert.throws(() => load({ command: "say" }), /notify\.command/);
});
