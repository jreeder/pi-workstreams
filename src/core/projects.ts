import { createHash } from "node:crypto";
import { mkdirSync, readdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { discoverWorkstreamsConfig } from "./config.ts";
import type { WorkstreamsProjectConfig } from "./schema/model.ts";

/** One file per project, so sessions of different projects never write the same file. */
function getProjectsDir(): string {
  return join(homedir(), ".pi", "ws", "projects");
}

/** Remembers a project, so the dashboard can list it when none of its sessions run. */
export function recordProject(config: WorkstreamsProjectConfig): void {
  const dir = getProjectsDir();
  const path = join(dir, `${createHash("sha256").update(resolve(config.root)).digest("hex").slice(0, 32)}.json`);
  const tmpPath = `${path}.${process.pid}.tmp`;
  try {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    writeFileSync(tmpPath, `${JSON.stringify({ projectDir: config.projectDir })}\n`, "utf8");
    renameSync(tmpPath, path);
  } catch {
    // Best effort: a session must keep working when it can't be listed
  }
}

/** Every remembered project that still has a workstreams root, by folder. */
export function listProjects(): WorkstreamsProjectConfig[] {
  let files: string[];
  try {
    files = readdirSync(getProjectsDir()).filter((f) => f.endsWith(".json"));
  } catch {
    return [];
  }
  const byRoot = new Map<string, WorkstreamsProjectConfig>();
  for (const file of files) {
    try {
      const { projectDir } = JSON.parse(readFileSync(join(getProjectsDir(), file), "utf8")) as { projectDir: string };
      const config = discoverWorkstreamsConfig(projectDir);
      if (config) byRoot.set(resolve(config.root), config);
    } catch {
      // Unreadable entry; the project's next session rewrites it
    }
  }
  return [...byRoot.values()].sort((a, b) => a.projectDir.localeCompare(b.projectDir));
}
