import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { discoverWorkstreamsConfig, loadRepoFinishSettings } from "../src/core/config.ts";
import { git, setup } from "./repos-fixture.ts";

const commit = (dir: string, message: string, file: string) => {
  writeFileSync(join(dir, file), `${message}\n`);
  git(dir, "add", ".");
  git(dir, "commit", "-qm", message);
};
const lastCommit = (dir: string, ref: string) => git(dir, "log", "-1", "--format=%s", ref);

test("by default, finishing merges locally, wherever the main branch is checked out", async (t) => {
  const { project, call, worktree } = await setup(t);
  await call({ action: "worktree", repos: ["api", "web"] });
  for (const repo of ["api", "web"]) commit(worktree(repo), "work", "new.txt");
  writeFileSync(join(project, "api", "file.txt"), "someone's edit\n");
  git(join(project, "web"), "checkout", "-qb", "elsewhere");

  const report = await call({ action: "finish" });
  assert.match(report, /api \[done\]: merged ws\/alpha into the local main \(1 commit/);
  assert.match(report, /web \[done\]/);
  for (const repo of ["api", "web"]) assert.equal(lastCommit(join(project, repo), "main"), "work");
  assert.equal(git(join(project, "api"), "status", "--porcelain"), "M file.txt", "unrelated edits stay");
  assert.equal(git(join(project, "web"), "branch", "--show-current"), "elsewhere");
  assert.match(await call({ action: "finish", repos: ["api"] }), /api \[done\]: main already has everything/);
});

test("what can't be merged safely is left alone, and the other repos still finish", async (t) => {
  const { project, call, worktree } = await setup(t);
  await call({ action: "worktree", repos: ["api", "web", "libs/shared"] });
  commit(worktree("api"), "work", "new.txt");
  commit(join(project, "api"), "meanwhile", "other.txt");
  writeFileSync(join(worktree("web"), "file.txt"), "unsaved\n");
  commit(worktree("libs/shared"), "work", "new.txt");

  const report = await call({ action: "finish" });
  assert.match(report, /api \[blocked\]: main has commits that ws\/alpha lacks. Merge main into ws\/alpha/);
  assert.match(report, /web \[blocked\]: .*uncommitted changes/);
  assert.match(report, /libs\/shared \[done\]/);
  assert.equal(lastCommit(join(project, "api"), "main"), "meanwhile");

  // The step it asks for is enough.
  git(worktree("api"), "merge", "-q", "--no-edit", "main");
  assert.match(await call({ action: "finish", repos: ["api"] }), /api \[done\]/);

  commit(worktree("libs/shared"), "more work", "file.txt");
  writeFileSync(join(project, "libs/shared", "file.txt"), "someone's edit\n");
  assert.match(await call({ action: "finish", repos: ["libs/shared"] }), /blocked\]: .*changes in files that the merge would overwrite/);
  assert.equal(lastCommit(join(project, "libs/shared"), "main"), "work");
});

test("with a tracked issue, finishing asks for a pull or merge request, unless it is told to merge", async (t) => {
  const { project, call, worktree } = await setup(t);
  await call({ action: "worktree", repos: ["api", "web"] });
  for (const repo of ["api", "web"]) commit(worktree(repo), "work", "new.txt");
  git(join(project, "api"), "remote", "add", "origin", "https://user:secret@git.example.com/api.git");
  await call({ action: "link", issueId: "PROJ-7", provider: "jira" });

  const report = await call({ action: "finish" });
  assert.match(report, /api \[next\]: .*push ws\/alpha to origin \(https:\/\/git\.example\.com\/api\.git\).*into main.*Mention PROJ-7/);
  assert.match(report, /web \[done\]/, "a repo without a remote can't have a request");
  assert.doesNotMatch(report, /secret/);
  assert.equal(lastCommit(join(project, "api"), "main"), "first");
  assert.match(await call({ action: "finish", repos: ["api"], method: "merge" }), /api \[done\]/);
});

test("the method and target come from the settings, and a repo's own win", async (t) => {
  const { project, call, worktree } = await setup(t);
  await call({ action: "worktree", repos: ["api", "web"] });
  for (const repo of ["api", "web"]) {
    commit(worktree(repo), "work", "new.txt");
    git(join(project, repo), "remote", "add", "origin", "git@example.com:x.git");
    git(join(project, repo), "branch", "develop");
  }
  mkdirSync(join(project, ".pi"));
  const configPath = join(project, ".pi", "workstreams.json");
  writeFileSync(configPath, JSON.stringify({ finish: { method: "request", target: "develop", repos: { web: { method: "merge" } } } }));
  const report = await call({ action: "finish" });
  assert.match(report, /api \[next\]: .*into develop/);
  assert.match(report, /web \[done\]: merged ws\/alpha into the local develop/);
  assert.equal(discoverWorkstreamsConfig(project)?.root, join(project, "workstreams"), "a file without a root keeps the usual folder");

  writeFileSync(configPath, JSON.stringify({ finish: { method: "squash" } }));
  assert.throws(() => loadRepoFinishSettings(project, "api"), /must be "auto", "merge" or "request"/);
});

test("project settings override the user's", () => {
  const dir = mkdtempSync(join(tmpdir(), "ws-finish-"));
  try {
    writeFileSync(join(dir, "settings.json"), JSON.stringify({ workstreams: { finish: { method: "request", target: "trunk" } } }));
    assert.deepEqual(loadRepoFinishSettings(dir, "api", dir), { method: "request", target: "trunk" });
    mkdirSync(join(dir, ".pi"));
    writeFileSync(join(dir, ".pi", "workstreams.json"), JSON.stringify({ finish: { method: "auto" } }));
    assert.deepEqual(loadRepoFinishSettings(dir, "api", dir), { method: "auto", target: "trunk" });
  } finally {
    rmSync(dir, { recursive: true });
  }
});
