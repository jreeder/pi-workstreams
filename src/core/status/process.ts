import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";

const PS_CACHE_MS = 60_000;
const psCache = new Map<number, { start: string | undefined; readAt: number }>();

function pidExists(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    // EPERM means the process exists but belongs to another user
    return (err as NodeJS.ErrnoException | undefined)?.code === "EPERM";
  }
}

/** Start ticks count from boot, so the boot id keeps them unique across reboots. */
function readProcStart(pid: number): string | undefined {
  try {
    const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
    // The command name can contain spaces and parentheses; fields resume after the last ")".
    const ticks = stat.slice(stat.lastIndexOf(")") + 2).split(" ")[19];
    const bootId = readFileSync("/proc/sys/kernel/random/boot_id", "utf8").trim();
    return ticks ? `${bootId}:${ticks}` : undefined;
  } catch {
    return undefined;
  }
}

function readPsStart(pid: number): string | undefined {
  const cached = psCache.get(pid);
  if (cached && Date.now() - cached.readAt < PS_CACHE_MS) return cached.start;
  const res = spawnSync("ps", ["-o", "lstart=", "-p", String(pid)], {
    encoding: "utf8",
    timeout: 1000,
    // lstart is formatted in local time and language, which can differ between sessions.
    env: { ...process.env, LC_ALL: "C", TZ: "UTC" },
  });
  const start = res.status === 0 ? res.stdout.trim() || undefined : undefined;
  psCache.set(pid, { start, readAt: Date.now() });
  return start;
}

/**
 * An opaque token for when a process started. Together with the pid it names
 * one process, because the OS reuses pids. Undefined when it can't be read.
 */
export function readProcessStart(
  pid: number,
  platform: NodeJS.Platform = process.platform,
): string | undefined {
  if (platform === "linux") return readProcStart(pid);
  if (platform === "win32") return undefined;
  return readPsStart(pid);
}

/**
 * Whether the process that recorded `pid` and `processStart` is still running.
 * If the start can't be compared, the pid decides: showing a stale session is
 * better than hiding a live one.
 */
export function isProcessAlive(pid: number, processStart?: string): boolean {
  if (!pidExists(pid)) return false;
  if (!processStart) return true;
  const current = readProcessStart(pid);
  return current === undefined || current === processStart;
}
