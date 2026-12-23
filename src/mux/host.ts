import { spawnSync } from "node:child_process";
import { basename } from "node:path";
import type { SessionManagerKind } from "./types.ts";

export interface ProcessInfo {
  pid: number;
  parent: number;
  command: string;
}

/** Every process on the machine. */
export function readProcesses(): ProcessInfo[] {
  return spawnSync("ps", ["-axo", "pid=,ppid=,comm="], { encoding: "utf8", maxBuffer: 16 * 1024 * 1024 })
    .stdout.split("\n")
    .flatMap((line) => {
      const [, pid, parent, command = ""] = /^\s*(\d+)\s+(\d+)\s+(.*)$/.exec(line) ?? [];
      return pid ? [{ pid: Number(pid), parent: Number(parent), command }] : [];
    });
}

export interface ProcessHost {
  /** The session manager that started the process, or undefined if none did. */
  manager: SessionManagerKind | undefined;
  /** The process and its parents, up to the session manager. */
  pids: number[];
}

function identify(command: string): SessionManagerKind | undefined {
  const name = basename(command); // Linux shows the tmux server as "tmux: server"
  if (/^tmux\b/.test(name)) return "tmux";
  if (/^herdr\b/.test(name)) return "herdr";
  if (/^rex$/i.test(name)) return "rex";
  return undefined;
}

/**
 * Finds the innermost session manager around a process, from its parents.
 * Environment variables can't tell: tmux in herdr and herdr in Rex have those of both.
 */
export function findHost(pid: number = process.pid, processes: ProcessInfo[] = readProcesses()): ProcessHost {
  const byPid = new Map(processes.map((p) => [p.pid, p]));
  const pids: number[] = [];
  for (let current = byPid.get(pid); current && !pids.includes(current.pid); current = byPid.get(current.parent)) {
    const manager = identify(current.command);
    if (manager) return { manager, pids };
    pids.push(current.pid);
  }
  return { manager: undefined, pids };
}
