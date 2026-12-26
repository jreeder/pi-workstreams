import assert from "node:assert/strict";
import { appendFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { createEventBus } from "@earendil-works/pi-coding-agent";
import { registerWorkstreamCommands } from "../src/commands.ts";
import { buildDefaultConfigForRoot } from "../src/core/config.ts";
import { findReviewComments } from "../src/core/review.ts";
import { findWorkstreamBySlug, parsePlanMarkdown } from "../src/core/schema/parser.ts";
import { addTaskToPlan, createWorkstream, setPlanTaskChecked, updateHandoff } from "../src/core/schema/writer.ts";
import { WorkstreamSessionStore } from "../src/state/session.ts";
import { describeArchive } from "../src/ui/archive.ts";

const find = (markdown: string) => findReviewComments(markdown, "plan.md").map(({ line, heading, text }) => ({ line, heading, text }));

test("finds both kinds of comments with their line and heading", () => {
  const markdown = [
    "<!-- review: before any heading -->",
    "## Phase 1 — `A` <!-- review: rename `A`? -->",
    "",
    "Text <! why 3? > more <!-- REVIEW: and",
    "  this? -->",
    "### Later",
    "<!short>",
  ].join("\n");
  assert.deepEqual(find(markdown), [
    { line: 1, heading: undefined, text: "before any heading" },
    { line: 2, heading: "Phase 1 — `A`", text: "rename `A`?" },
    { line: 4, heading: "Phase 1 — `A`", text: "why 3?" },
    { line: 4, heading: "Phase 1 — `A`", text: "and\n  this?" },
    { line: 7, heading: "Later", text: "short" },
  ]);
});

test("ignores code, other HTML comments and unfinished comments", () => {
  for (const markdown of [
    "```md\n<!-- review: a -->\n# x\n```",
    "  ~~~\n<! a >\n~~~~",
    "```\n<! never closed >",
    "Use `<!-- review: a -->` or ``<! a ` >``",
    "<!-- workstream:phase-overview:begin -->",
    "<!-- reviewed -->",
    "<!DOCTYPE html>",
    "<!-- review: -->",
    "<! >",
    "<!-- review: open",
    "a <! b\n\n> quote",
  ]) assert.deepEqual(find(markdown), [], markdown);
  assert.equal(find("```\ncode\n```\n<! a >").length, 1, "after a closed fence");
  assert.equal(find("one ` tick <! a >\n` other").length, 1, "stray backticks on two lines");
});

test("comments are not part of the plan", () => {
  const plan = [
    "## Phase 1 — A <!-- review: name? -->",
    "**Goal:** Do it. <! which? >",
    "- [ ] `P1.1` One <!-- review: see [#12] -->",
    "<!-- review:",
    "- [ ] not a task",
    "-->",
    "- [ ] `P1.2` Two",
  ].join("\n");
  const { phases, inlineIssueKeys } = parsePlanMarkdown(plan);
  assert.equal(phases[0]!.title, "A");
  assert.equal(phases[0]!.goal, "Do it.");
  assert.deepEqual(phases[0]!.tasks.map((t) => [t.text, t.lineNumber]), [["One", 3], ["Two", 7]]);
  assert.deepEqual(inlineIssueKeys, []);
});

async function setup(t: TestContext, settings: object = {}) {
  const workspace = mkdtempSync(join(tmpdir(), "pi-ws-review-"));
  const agentDir = join(workspace, "agent");
  mkdirSync(agentDir);
  writeFileSync(join(agentDir, "settings.json"), JSON.stringify({ workstreams: settings }));
  const previous = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = agentDir;
  const store = new WorkstreamSessionStore();
  t.after(() => {
    if (previous === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = previous;
    store.dispose();
    rmSync(workspace, { recursive: true, force: true });
  });
  const config = buildDefaultConfigForRoot(join(workspace, "workstreams"), workspace);
  const ws = await createWorkstream(config, { slug: "demo", goal: "Demo." });
  store.setConfig(config);

  const sent: Array<{ text: string; options: unknown }> = [];
  const notices: string[] = [];
  let handler: ((args: string, ctx: unknown) => Promise<void>) | undefined;
  registerWorkstreamCommands({
    events: createEventBus(),
    registerCommand: (_name: string, command: any) => void (handler = command.handler),
    sendUserMessage: (text: string, options: unknown) => void sent.push({ text, options }),
    appendEntry: () => {},
  } as unknown as ExtensionAPI, store);
  const run = (args: string) => handler!(args, { cwd: workspace, isIdle: () => true, ui: { notify: (text: string) => void notices.push(text) } });
  return { config, ws, store, sent, notices, run };
}

test("/ws review sends the comments of all files with the instructions", async (t) => {
  const { ws, store, sent, notices, run } = await setup(t);
  await run("use demo");
  await run("review");
  assert.equal(sent.length, 0);
  assert.match(notices.at(-1)!, /no review comments/);

  writeFileSync(join(ws.files.recordsDir, "design.md"), "# Design\n<! costs $& more? >\n");
  writeFileSync(ws.files.contextPath, "# Context\n\n## Decisions\n\n<!-- review: use\nSQLite -->\n");
  await run("review");
  assert.equal(store.getSnapshot().reviewCommentCount, 2);
  assert.equal(sent.length, 1);
  assert.ok(
    sent[0]!.text.includes(
      '\n1. `workstreams/active/demo/context.md:5`, under "Decisions": use\n   SQLite\n' +
        '2. `workstreams/active/demo/records/design.md:2`, under "Design": costs $& more?\n',
    ),
    sent[0]!.text,
  );
  assert.match(sent[0]!.text, /don't start or change any implementation/);

  await run("lint");
  assert.match(notices.at(-1)!, /\[review\] records\/design\.md:2: costs/);
});

test("reviewPrompt replaces the instructions and can call a prompt template", async (t) => {
  const { ws, sent, run } = await setup(t, { reviewPrompt: '/review-docs "{{comments}}"' });
  writeFileSync(ws.files.contextPath, '<!-- review: say "hi" -->\n');
  await run("review demo");
  assert.deepEqual(sent, [
    {
      text: '/review-docs "1. `workstreams/active/demo/context.md:1`: say \\"hi\\""',
      options: { deliverAs: "followUp", expandPromptTemplates: true },
    },
  ]);
});

test("a reviewPrompt without {{comments}} is refused", async (t) => {
  const { ws, sent, notices, run } = await setup(t, { reviewPrompt: "/review-docs" });
  writeFileSync(ws.files.contextPath, "<! a >\n");
  await run("review demo");
  assert.equal(sent.length, 0);
  assert.match(notices.at(-1)!, /reviewPrompt.*must be a string that contains/);
});

test("changes to the files keep the comments, and archiving names them", async (t) => {
  const { config, ws } = await setup(t);
  const plan = readFileSync(ws.files.planPath, "utf8");
  writeFileSync(ws.files.planPath, plan.replace(/(- \[ \] `P0\.\d`[^\n]*\n)(?!- \[)/, "$1<!-- review:\n- [ ] add this?\n-->\n"));
  const read = () => findWorkstreamBySlug(config, "demo")!;
  await setPlanTaskChecked(read(), { taskId: "P0.1" }, true);
  const before = read().progress.totalTasks;
  await addTaskToPlan(read(), { text: "New task" });
  assert.equal(read().progress.totalTasks, before + 1, "the new task is not inside the comment");
  assert.match(readFileSync(ws.files.planPath, "utf8"), /<!-- review:\n- \[ \] add this\?\n-->/);

  appendFileSync(ws.files.handoffPath, "\n<! really? >\n");
  await updateHandoff(read(), { currentState: "Now.", nextAction: "Go on." });
  assert.match(readFileSync(ws.files.handoffPath, "utf8"), /<! really\? >/);
  assert.equal(read().nextAction, "Go on.");
  assert.match(describeArchive(config, read()), /It still has 2 open review comments \(plan\.md:\d+, handoff\.md:\d+\)\./);
});
