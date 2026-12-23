import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import type { RemoteIssue } from "../schema/model.ts";

interface TrackerCacheFile {
  version: 1;
  roots: Record<string, Record<string, RemoteIssue>>;
}

export function getDefaultTrackerCachePath(): string {
  return join(homedir(), ".pi", "agent", "workstreams-tracker-cache.json");
}

function loadCacheFile(cachePath: string): TrackerCacheFile {
  if (!existsSync(cachePath)) {
    return { version: 1, roots: {} };
  }
  try {
    const parsed = JSON.parse(readFileSync(cachePath, "utf8")) as Partial<TrackerCacheFile>;
    if (parsed && parsed.version === 1 && parsed.roots && typeof parsed.roots === "object") {
      return { version: 1, roots: parsed.roots };
    }
  } catch {
    // Ignore corrupted cache and start clean
  }
  return { version: 1, roots: {} };
}

function saveCacheFile(cachePath: string, data: TrackerCacheFile): void {
  try {
    mkdirSync(dirname(cachePath), { recursive: true });
    writeFileSync(cachePath, `${JSON.stringify(data, null, 2)}\n`, "utf8");
  } catch {
    // Best-effort cache write
  }
}

export class TrackerCache {
  private readonly cachePath: string;
  private data: TrackerCacheFile;

  constructor(cachePath: string = getDefaultTrackerCachePath()) {
    this.cachePath = cachePath;
    this.data = loadCacheFile(cachePath);
  }

  reload(): void {
    this.data = loadCacheFile(this.cachePath);
  }

  getAllForRoot(root: string): Map<string, RemoteIssue> {
    const bucket = this.data.roots[root] ?? {};
    return new Map(Object.entries(bucket));
  }

  get(root: string, issueId: string): RemoteIssue | undefined {
    return this.data.roots[root]?.[issueId];
  }

  setMany(root: string, issues: RemoteIssue[]): void {
    const bucket = this.data.roots[root] ?? {};
    for (const issue of issues) {
      bucket[issue.id] = issue;
      if (issue.children) {
        for (const child of issue.children) {
          bucket[child.id] = child;
        }
      }
    }
    this.data.roots[root] = bucket;
    saveCacheFile(this.cachePath, this.data);
  }

  clearRoot(root: string): void {
    delete this.data.roots[root];
    saveCacheFile(this.cachePath, this.data);
  }
}
