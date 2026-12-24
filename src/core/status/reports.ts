import { randomUUID } from "node:crypto";
import { mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { getDefaultStatusDir } from "./cards.ts";

/** What a session tells the one that started it. */
export interface SessionReport {
  /** Id of the session that reports. */
  from: string;
  /** The workstream it was started for. */
  workstream: string;
  /** `phase`: a phase of the plan was completed. `failed`: a run ended with an error. `update`: written by the agent. */
  outcome: "phase" | "failed" | "update";
  text: string;
  /** Epoch ms when the run whose answer or error is in `text` ended, as in `runEndedAt`. */
  endedAt?: number;
  /** Epoch ms. */
  sentAt: number;
}

const DIR_SUFFIX = ".reports";

/**
 * One file per report, in a directory per receiver. Unlike a prompt, a report
 * waits until its receiver runs again, so nothing is lost if that was closed.
 */
function dirFor(receiverId: string): string {
  return join(getDefaultStatusDir(), `${encodeURIComponent(receiverId)}${DIR_SUFFIX}`);
}

export function sendReport(receiverId: string, report: SessionReport): void {
  const dir = dirFor(receiverId);
  const path = join(dir, `${report.sentAt}-${randomUUID()}.json`);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  writeFileSync(`${path}.tmp`, JSON.stringify(report), { encoding: "utf8", mode: 0o600 });
  renameSync(`${path}.tmp`, path);
}

function parseReport(raw: string): SessionReport | undefined {
  try {
    const report = JSON.parse(raw) as Partial<SessionReport> | null;
    const valid =
      typeof report?.from === "string" &&
      typeof report.workstream === "string" &&
      typeof report.outcome === "string" &&
      typeof report.text === "string" &&
      typeof report.sentAt === "number";
    return valid ? (report as SessionReport) : undefined;
  } catch {
    return undefined;
  }
}

/** Removes and returns the reports that wait for this session, oldest first. */
export function takeReports(receiverId: string): SessionReport[] {
  const dir = dirFor(receiverId);
  let files: string[];
  try {
    files = readdirSync(dir).filter((f) => f.endsWith(".json"));
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw err;
  }
  const reports: SessionReport[] = [];
  for (const file of files.sort()) {
    const path = join(dir, file);
    const report = parseReport(readFileSync(path, "utf8"));
    rmSync(path);
    if (report) reports.push(report);
  }
  return reports;
}

/** Deletes reports whose receiver has not come back for them for `maxAgeMs`. */
export function pruneReports(maxAgeMs: number): void {
  try {
    const statusDir = getDefaultStatusDir();
    for (const name of readdirSync(statusDir)) {
      if (!name.endsWith(DIR_SUFFIX)) continue;
      const dir = join(statusDir, name);
      if (Date.now() - statSync(dir).mtimeMs > maxAgeMs) rmSync(dir, { recursive: true, force: true });
    }
  } catch {
    // Best effort: another session may be pruning too
  }
}
