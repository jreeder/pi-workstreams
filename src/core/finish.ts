import { loadRepoFinishSettings, type FinishMethod } from "./config.ts";
import type { Workstream, WorkstreamsProjectConfig } from "./schema/model.ts";
import { git, listWorktrees, type WorkstreamWorktree } from "./worktrees.ts";

export interface FinishResult {
  repo: string;
  /** `next` leaves a step to the caller, and `blocked` needs a fix before finishing again. */
  state: "done" | "next" | "blocked";
  message: string;
}

const succeeds = (promise: Promise<unknown>) => promise.then(() => true, () => false);

/** The remote to open a request on, or undefined if the repo has none. */
async function findRemote(path: string): Promise<string | undefined> {
  const remotes = (await git(path, "remote")).split("\n").filter(Boolean);
  return remotes.includes("origin") ? "origin" : remotes[0];
}

async function findTarget(path: string, remote: string | undefined): Promise<string> {
  if (remote) {
    const head = await git(path, "symbolic-ref", "--short", `refs/remotes/${remote}/HEAD`).catch(() => "");
    if (head) return head.slice(remote.length + 1);
  }
  const found: string[] = [];
  for (const name of ["main", "master"]) {
    if (await succeeds(git(path, "show-ref", "--verify", `refs/heads/${name}`))) found.push(name);
  }
  if (found.length === 1) return found[0]!;
  throw new Error(`can't tell which branch is the main one. Set "finish.target" in .pi/workstreams.json`);
}

/** The checkout that has `branch` checked out, if any. */
async function findCheckout(path: string, branch: string): Promise<string | undefined> {
  const entries = (await git(path, "worktree", "list", "--porcelain")).split("\n\n");
  const entry = entries.find((e) => e.split("\n").includes(`branch refs/heads/${branch}`));
  return entry && /^worktree (.+)$/m.exec(entry)?.[1];
}

/**
 * Moves the target forward to the branch, and never creates a merge commit.
 * If the target has other commits, they have to be merged in the worktree
 * first, where conflicts and tests don't get in the way of other sessions.
 */
async function mergeLocally(worktree: WorkstreamWorktree, branch: string, target: string): Promise<FinishResult> {
  const { repo, path } = worktree;
  if (!(await succeeds(git(path, "show-ref", "--verify", `refs/heads/${target}`)))) {
    throw new Error(`there is no local branch ${target}`);
  }
  if (await succeeds(git(path, "merge-base", "--is-ancestor", branch, target))) {
    return { repo, state: "done", message: `${target} already has everything from ${branch}.` };
  }
  if (!(await succeeds(git(path, "merge-base", "--is-ancestor", target, branch)))) {
    throw new Error(`${target} has commits that ${branch} lacks. Merge ${target} into ${branch} in ${path}, test again, then finish again`);
  }
  const commits = await git(path, "rev-list", "--count", `${target}..${branch}`);
  const checkout = await findCheckout(path, target);
  if (checkout) {
    await git(checkout, "merge", "--ff-only", branch).catch((err: Error) => {
      if (!err.message.includes("overwritten by merge")) throw err;
      throw new Error(`${checkout} has uncommitted changes in files that the merge would overwrite`);
    });
  }
  else await git(path, "fetch", ".", `refs/heads/${branch}:refs/heads/${target}`);
  return { repo, state: "done", message: `merged ${branch} into the local ${target} (${commits} commit(s)). Nothing was pushed.` };
}

function describeRequest(worktree: WorkstreamWorktree, ws: Workstream, target: string, remote: string, url: string): FinishResult {
  const issues = [...new Set([ws.tracker?.parent, ...ws.links.map((l) => l.id)].filter(Boolean))];
  const mention = issues.length > 0 ? ` Mention ${issues.join(", ")}.` : "";
  return {
    repo: worktree.repo,
    state: "next",
    message: `in ${worktree.path}, push ${worktree.branch} to ${remote} (${url}) and open a pull or merge request into ${target}, with the tool for that host, such as gh or glab.${mention}`,
  };
}

/** A remote URL can have a password in it, which must not reach the model. */
function withoutCredentials(url: string): string {
  return url.replace(/^(\w+:\/\/)[^/@]*@/, "$1");
}

async function finishWorktree(
  config: WorkstreamsProjectConfig,
  ws: Workstream,
  worktree: WorkstreamWorktree,
  requested: FinishMethod | undefined,
): Promise<FinishResult> {
  const { repo, path, branch } = worktree;
  const settings = loadRepoFinishSettings(config.projectDir, repo);
  const remote = await findRemote(path);
  const isTracked = ws.tracker !== undefined || ws.links.length > 0;
  const configured = settings.method === "auto" ? undefined : settings.method;
  const method = requested ?? configured ?? (isTracked && remote ? "request" : "merge");

  if (!branch) throw new Error(`${path} is not on a branch`);
  if (await git(path, "status", "--porcelain")) throw new Error(`${path} has uncommitted changes. Commit them first`);
  const target = settings.target ?? (await findTarget(path, remote));
  if (branch === target) throw new Error(`${path} is on ${target} itself`);

  if (method === "merge") return mergeLocally(worktree, branch, target);
  if (!remote) throw new Error("the repo has no remote to open a request on");
  return describeRequest(worktree, ws, target, remote, withoutCredentials(await git(path, "remote", "get-url", remote)));
}

/** Brings a workstream's worktrees to their main branches. One repo's failure doesn't stop the others. */
export async function finishWorktrees(
  config: WorkstreamsProjectConfig,
  ws: Workstream,
  options: { repos?: string[]; method?: FinishMethod } = {},
): Promise<FinishResult[]> {
  const worktrees = listWorktrees(config, ws.slug);
  if (worktrees.length === 0) throw new Error(`'${ws.slug}' has no worktrees to finish.`);
  const results: FinishResult[] = [];
  for (const repo of options.repos?.length ? options.repos : worktrees.map((w) => w.repo)) {
    try {
      const worktree = worktrees.find((w) => w.repo === repo);
      if (!worktree) throw new Error(`'${ws.slug}' has no worktree of it`);
      results.push(await finishWorktree(config, ws, worktree, options.method));
    } catch (err) {
      results.push({ repo, state: "blocked", message: `${err instanceof Error ? err.message : String(err)}.` });
    }
  }
  return results;
}
