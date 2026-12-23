import assert from "node:assert/strict";
import { existsSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { createWorktrees, listWorktrees } from "../src/core/worktrees.ts";
import { createRepo, git, setup } from "./repos-fixture.ts";

test("one call gives a workstream a worktree in each repo, and a failing repo doesn't stop the others", async (t) => {
  const { project, store, pi, call, worktree } = await setup(t);
  mkdirSync(join(project, "notes"));
  const report = await call({ action: "worktree", repos: ["api", "notes", "libs/shared"] });
  assert.match(report, /notes: .*not the top folder of a git repo/);
  for (const repo of ["api", "libs/shared"]) {
    assert.equal(git(worktree(repo), "branch", "--show-current"), "ws/alpha");
    assert.equal(git(join(project, repo), "branch", "--show-current"), "main", "the shared checkout stays as it is");
  }

  // Asking again adds only what is missing.
  writeFileSync(join(worktree("api"), "file.txt"), "changed\n");
  assert.match(await call({ action: "worktree", repos: ["api", "web"] }), /api.*existing worktree\n.*web.*new branch/);
  assert.equal(git(worktree("api"), "status", "--porcelain"), "M file.txt");

  // Every session that takes on the workstream is told.
  store.bind(pi, "alpha");
  const notice = store.consumePendingTailNotice()?.content ?? "";
  for (const repo of ["api", "libs/shared", "web"]) assert.ok(notice.includes(`${repo}: ${worktree(repo)} (branch ws/alpha)`), notice);
  assert.ok((await call({ action: "inspect" })).includes(worktree("web")));
});

test("branch and base apply to every repo, and an existing branch is reused", async (t) => {
  const { project, call, worktree } = await setup(t);
  for (const repo of ["api", "web"]) {
    git(join(project, repo), "checkout", "-qb", "unrelated");
    git(join(project, repo), "commit", "-qm", "unrelated", "--allow-empty");
  }
  git(join(project, "web"), "branch", "feature/x", "unrelated");
  const report = await call({ action: "worktree", repos: ["api", "web"], branch: "feature/x", base: "main" });
  assert.match(report, /api.*new branch\n.*web.*existing branch/);
  assert.equal(git(worktree("api"), "log", "-1", "--format=%s"), "first");
  assert.equal(git(worktree("web"), "log", "-1", "--format=%s"), "unrelated");
});

test("a worktree whose folder was deleted by hand can be created again", async (t) => {
  const { config, worktree } = await setup(t);
  await createWorktrees(config, "alpha", { repos: ["api"] });
  rmSync(worktree("api"), { recursive: true });
  assert.deepEqual(listWorktrees(config, "alpha"), []);
  const { worktrees, failures } = await createWorktrees(config, "alpha", { repos: ["api"] });
  assert.deepEqual(failures, []);
  assert.equal(worktrees[0]?.origin, "existing branch");
});

test("a project folder that is a repo itself doesn't see its worktrees as changes", async (t) => {
  const { project, config } = await setup(t);
  rmSync(join(project, "web"), { recursive: true });
  createRepo(project);
  const before = git(project, "status", "--porcelain");
  assert.deepEqual((await createWorktrees(config, "alpha", { repos: ["."] })).failures, []);
  assert.equal(git(project, "status", "--porcelain"), before);
});

test("archiving removes only worktrees without work of their own, and keeps every branch", async (t) => {
  const { project, call, worktree } = await setup(t);
  await call({ action: "worktree", repos: ["api", "web", "libs/shared"] });
  git(worktree("api"), "commit", "-qm", "work", "--allow-empty");
  writeFileSync(join(worktree("web"), "new.txt"), "unsaved\n");
  git(worktree("libs/shared"), "checkout", "-q", "--detach");

  let question = "";
  const ui = { confirm: async (_title: string, message: string) => ((question = message), true) };
  const report = await call({ action: "archive" }, { hasUI: true, ui });
  assert.match(question, /deletes its worktrees \(api, libs\/shared, web\)/);
  assert.match(report, /Removed the api worktree. Its branch ws\/alpha is still there/);
  assert.match(report, /Kept the web worktree at .*: uncommitted changes/);
  assert.match(report, /Kept the libs\/shared worktree at .*: not on a branch/);
  assert.ok(!existsSync(worktree("api")));
  assert.ok(existsSync(join(worktree("web"), "new.txt")));
  assert.equal(git(join(project, "api"), "log", "-1", "--format=%s", "ws/alpha"), "work");
});

test("the worktree folder disappears with its last worktree", async (t) => {
  const { project, call } = await setup(t);
  await call({ action: "worktree", repos: ["api", "libs/shared"] });
  await call({ action: "archive" });
  assert.ok(!existsSync(join(project, ".worktrees", "alpha")));
});
