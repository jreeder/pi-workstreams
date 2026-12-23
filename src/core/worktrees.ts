import { execFile } from "node:child_process";
import { existsSync, mkdirSync, readdirSync, readFileSync, realpathSync, rmdirSync, statSync, writeFileSync } from "node:fs";
import { basename, dirname, join, relative, resolve } from "node:path";
import { promisify } from "node:util";
import type { WorkstreamsProjectConfig } from "./schema/model.ts";

/** A git worktree in `<project>/.worktrees/<slug>/<repo>`. The files on disk are the only record of it. */
export interface WorkstreamWorktree {
  /** The repo's folder, relative to the project folder. */
  repo: string;
  path: string;
  /** Undefined for a detached HEAD. */
  branch?: string;
}

export interface CreatedWorktree extends WorkstreamWorktree {
  origin: "new branch" | "existing branch" | "existing worktree";
}

export interface CreateWorktreesResult {
  worktrees: CreatedWorktree[];
  failures: Array<{ repo: string; reason: string }>;
}

export interface RemoveWorktreesResult {
  removed: WorkstreamWorktree[];
  kept: Array<WorkstreamWorktree & { reason: string }>;
}

function getWorktreesDir(config: WorkstreamsProjectConfig): string {
  return join(resolve(config.projectDir), ".worktrees");
}

export async function git(cwd: string, ...args: string[]): Promise<string> {
  try {
    return (await promisify(execFile)("git", args, { cwd, encoding: "utf8" })).stdout.trim();
  } catch (err) {
    const { code, stderr, message } = err as { code?: unknown; stderr?: string; message: string };
    if (code === "ENOENT") throw new Error("git is not installed or not on PATH.");
    const reason = stderr?.split("\n").find((line) => /^(fatal|error): /.test(line));
    throw new Error(reason?.replace(/^\w+: /, "") ?? message);
  }
}

/** Reads the branch without starting git, or returns null if `dir` is not a worktree. */
function readWorktree(dir: string): { branch?: string } | null {
  try {
    // In a worktree, `.git` is a file that points to the repo. In a clone it is a folder.
    const pointer = /^gitdir: (.+)$/m.exec(readFileSync(join(dir, ".git"), "utf8"))?.[1];
    if (!pointer) return null;
    const head = readFileSync(join(resolve(dir, pointer), "HEAD"), "utf8");
    return { branch: /^ref: refs\/heads\/(.+)$/m.exec(head)?.[1] };
  } catch {
    return null;
  }
}

function findWorktrees(dir: string, slugDir: string): WorkstreamWorktree[] {
  const worktree = dir === slugDir ? null : readWorktree(dir);
  if (worktree) return [{ repo: relative(slugDir, dir), path: dir, ...worktree }];
  if (existsSync(join(dir, ".git"))) return []; // A clone, or a worktree whose repo is gone
  try {
    return readdirSync(dir, { withFileTypes: true })
      .filter((entry) => entry.isDirectory())
      .flatMap((entry) => findWorktrees(join(dir, entry.name), slugDir));
  } catch {
    return [];
  }
}

export function listWorktrees(config: WorkstreamsProjectConfig, slug: string): WorkstreamWorktree[] {
  const slugDir = join(getWorktreesDir(config), slug);
  return findWorktrees(slugDir, slugDir).sort((a, b) => a.repo.localeCompare(b.repo));
}

export function formatWorktree(worktree: WorkstreamWorktree): string {
  return `${worktree.repo}: ${worktree.path} (${worktree.branch ? `branch ${worktree.branch}` : "detached HEAD"})`;
}

async function findRepo(config: WorkstreamsProjectConfig, name: string): Promise<{ dir: string; repo: string }> {
  const projectDir = realpathSync(config.projectDir);
  const requested = resolve(projectDir, name);
  if (!existsSync(requested) || !statSync(requested).isDirectory()) throw new Error(`${requested} is not a folder.`);
  const dir = realpathSync(requested);
  const topLevel = await git(dir, "rev-parse", "--show-toplevel").catch(() => undefined);
  if (topLevel === undefined || realpathSync(topLevel) !== dir) throw new Error(`${dir} is not the top folder of a git repo.`);
  if (readWorktree(dir)) throw new Error(`${dir} is itself a worktree. Pass the repo it belongs to.`);
  const fromProject = relative(projectDir, dir);
  const isInside = fromProject !== "" && !fromProject.startsWith("..");
  return { dir, repo: isInside ? fromProject : basename(dir) };
}

async function createWorktree(
  slugDir: string,
  { dir, repo }: { dir: string; repo: string },
  branch: string,
  base: string | undefined,
): Promise<CreatedWorktree> {
  const path = join(slugDir, repo);
  const existing = readWorktree(path);
  if (existing) return { repo, path, ...existing, origin: "existing worktree" };
  // Git refuses to reuse the path of a worktree whose folder was deleted by hand.
  if (!existsSync(path)) await git(dir, "worktree", "remove", path).catch(() => undefined);

  const hasBranch = await git(dir, "show-ref", "--verify", `refs/heads/${branch}`).then(() => true, () => false);
  if (hasBranch) await git(dir, "worktree", "add", path, branch);
  else await git(dir, "worktree", "add", "--no-track", "-b", branch, path, base ?? "HEAD");
  return { repo, path, branch, origin: hasBranch ? "existing branch" : "new branch" };
}

/**
 * Gives a workstream its own worktree of each repo, on the same branch name in
 * all of them. One repo's failure doesn't undo or stop the others.
 */
export async function createWorktrees(
  config: WorkstreamsProjectConfig,
  slug: string,
  options: { repos: string[]; branch?: string; base?: string },
): Promise<CreateWorktreesResult> {
  const worktreesDir = getWorktreesDir(config);
  const slugDir = join(worktreesDir, slug);
  const result: CreateWorktreesResult = { worktrees: [], failures: [] };
  for (const name of options.repos) {
    try {
      const repo = await findRepo(config, name);
      mkdirSync(slugDir, { recursive: true });
      // The project folder can be a git repo itself, and must not track or clean the worktrees.
      const ignoreFile = join(worktreesDir, ".gitignore");
      if (!existsSync(ignoreFile)) writeFileSync(ignoreFile, "*\n", "utf8");
      result.worktrees.push(await createWorktree(slugDir, repo, options.branch ?? `ws/${slug}`, options.base));
    } catch (err) {
      result.failures.push({ repo: name, reason: err instanceof Error ? err.message : String(err) });
    }
  }
  return result;
}

/** Deletes `dir` and its parents up to `last`, as long as they are empty. */
function removeEmptyDirs(dir: string, last: string): void {
  try {
    rmdirSync(dir);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== "ENOENT") return;
  }
  if (dir !== last) removeEmptyDirs(dirname(dir), last);
}

/**
 * Removes a workstream's worktrees, but none that hold work found nowhere else:
 * uncommitted changes, or commits without a branch. Branches always stay.
 */
export async function removeWorktrees(config: WorkstreamsProjectConfig, slug: string): Promise<RemoveWorktreesResult> {
  const slugDir = join(getWorktreesDir(config), slug);
  const result: RemoveWorktreesResult = { removed: [], kept: [] };
  for (const worktree of listWorktrees(config, slug)) {
    try {
      if (!worktree.branch) throw new Error("not on a branch");
      await git(worktree.path, "worktree", "remove", worktree.path);
      removeEmptyDirs(dirname(worktree.path), slugDir);
      result.removed.push(worktree);
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      const reason = message.includes("modified or untracked files") ? "uncommitted changes" : message;
      result.kept.push({ ...worktree, reason });
    }
  }
  return result;
}
