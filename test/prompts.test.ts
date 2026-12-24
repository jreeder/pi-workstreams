import assert from "node:assert/strict";
import { mkdtempSync, readdirSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { sendPrompt, takePrompt } from "../src/core/status/prompts.ts";

function useStatusDir(t: TestContext): string {
  const dir = mkdtempSync(join(tmpdir(), "ws-prompts-"));
  const previous = process.env.PI_WS_STATUS_DIR;
  process.env.PI_WS_STATUS_DIR = dir;
  t.after(() => {
    if (previous === undefined) delete process.env.PI_WS_STATUS_DIR;
    else process.env.PI_WS_STATUS_DIR = previous;
    rmSync(dir, { recursive: true, force: true });
  });
  return dir;
}

test("a session takes a prompt once, and a second one is refused meanwhile", async (t) => {
  const dir = useStatusDir(t);
  const sent = sendPrompt("a", 'Fix "this"');
  await assert.rejects(sendPrompt("a", "Other"), /still on its way/);
  assert.equal(takePrompt("b"), undefined);
  assert.equal(takePrompt("a"), 'Fix "this"');
  assert.equal(takePrompt("a"), undefined);
  assert.equal(await sent, true);
  assert.deepEqual(readdirSync(dir), []);
});

test("a prompt that no session takes is withdrawn", async (t) => {
  useStatusDir(t);
  assert.equal(await sendPrompt("a", "Hi", 150), false);
  assert.equal(takePrompt("a"), undefined);
});

test("a prompt left by a crashed sender is dropped", (t) => {
  const path = join(useStatusDir(t), "a.prompt");
  writeFileSync(path, "Old");
  const old = Date.now() / 1000 - 60;
  utimesSync(path, old, old);
  assert.equal(takePrompt("a"), undefined);
});
