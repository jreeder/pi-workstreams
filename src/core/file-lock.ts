import { createHash, randomUUID } from "node:crypto";
import { linkSync, mkdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { isProcessAlive, readProcessStart } from "./status/process.ts";

const RETRY_MS = 20;
const DEFAULT_TIMEOUT_MS = 10_000;

interface LockOwner {
  pid: number;
  processStart?: string;
  target: string;
}

export interface FileLockOptions {
  timeoutMs?: number;
}

/** Outside the locked file's directory, which is usually a git checkout. Every process must agree on it. */
function getLockDir(): string {
  return process.env.PI_WS_LOCK_DIR?.trim() || join(homedir(), ".pi", "ws", "locks");
}

/** Resolves symlinks in the directory, so every path to one file gives one lock. The file may not exist yet. */
function canonicalPath(filePath: string): string {
  const abs = resolve(filePath);
  return join(realpathSync(dirname(abs)), basename(abs));
}

/** Creates `path` with its owner already inside, so no process can read a lock without an owner. */
function tryCreate(path: string, owner: LockOwner): boolean {
  const tmpPath = `${path}.${randomUUID()}.tmp`;
  writeFileSync(tmpPath, JSON.stringify(owner), "utf8");
  try {
    linkSync(tmpPath, path);
    return true;
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "EEXIST") return false;
    throw err;
  } finally {
    rmSync(tmpPath, { force: true });
  }
}

function readOwner(path: string): LockOwner | null {
  try {
    return JSON.parse(readFileSync(path, "utf8")) as LockOwner;
  } catch {
    return null; // Released since the caller looked
  }
}

function hasDeadOwner(path: string): boolean {
  const owner = readOwner(path);
  return owner !== null && !isProcessAlive(owner.pid, owner.processStart);
}

/**
 * Removes the lock of a crashed process. The check and the delete happen under
 * a second lock: otherwise two waiters could both see the dead owner, and the
 * slower one would delete the lock that the faster one had just taken.
 */
function clearDeadLock(lockPath: string, self: LockOwner): void {
  const clearingPath = `${lockPath}.clearing`;
  if (!tryCreate(clearingPath, self)) {
    if (hasDeadOwner(clearingPath)) rmSync(clearingPath, { force: true });
    return;
  }
  try {
    if (hasDeadOwner(lockPath)) rmSync(lockPath, { force: true });
  } finally {
    rmSync(clearingPath, { force: true });
  }
}

/**
 * Runs `fn` while no other process holds the lock for `filePath`. The file's
 * directory must exist. Not reentrant: `fn` must not lock the same file again.
 */
export async function withFileLock<T>(
  filePath: string,
  fn: () => Promise<T>,
  options: FileLockOptions = {},
): Promise<T> {
  const target = canonicalPath(filePath);
  const lockDir = getLockDir();
  mkdirSync(lockDir, { recursive: true, mode: 0o700 });
  const lockPath = join(lockDir, `${createHash("sha256").update(target).digest("hex").slice(0, 32)}.lock`);
  const self: LockOwner = { pid: process.pid, processStart: readProcessStart(process.pid), target };
  const deadline = Date.now() + (options.timeoutMs ?? DEFAULT_TIMEOUT_MS);

  while (!tryCreate(lockPath, self)) {
    if (hasDeadOwner(lockPath)) {
      clearDeadLock(lockPath, self);
    }
    if (Date.now() > deadline) {
      throw new Error(`Timed out waiting for ${target}: locked by pid ${readOwner(lockPath)?.pid ?? "unknown"} (${lockPath})`);
    }
    await sleep(RETRY_MS * (0.5 + Math.random()));
  }
  try {
    return await fn();
  } finally {
    rmSync(lockPath, { force: true });
  }
}
