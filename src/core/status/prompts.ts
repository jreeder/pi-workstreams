import { linkSync, mkdirSync, readFileSync, rmSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { getDefaultStatusDir } from "./cards.ts";

/** How long a session gets to take a prompt. */
const TAKE_TIMEOUT_MS = 5000;
/** Older ones were left by a sender that crashed, and must not reach a session that is resumed later. */
const STALE_MS = 2 * TAKE_TIMEOUT_MS;
const POLL_MS = 100;

/**
 * A prompt on its way to a running session, next to its status card. Whoever
 * deletes the file decides: the session to submit it, the sender to withdraw it.
 */
function pathFor(id: string): string {
  return join(getDefaultStatusDir(), `${encodeURIComponent(id)}.prompt`);
}

/** False if another process deleted it first. */
function claim(path: string): boolean {
  try {
    unlinkSync(path);
    return true;
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return false;
    throw err;
  }
}

/** Age of the waiting prompt, or undefined if there is none. */
function ageOf(path: string): number | undefined {
  const stat = statSync(path, { throwIfNoEntry: false });
  return stat && Date.now() - stat.mtimeMs;
}

/** Hands a prompt to a running session. False if the session did not take it, and then it never will. */
export async function sendPrompt(id: string, text: string, timeoutMs = TAKE_TIMEOUT_MS): Promise<boolean> {
  const path = pathFor(id);
  const tmpPath = `${path}.${process.pid}.tmp`;
  mkdirSync(getDefaultStatusDir(), { recursive: true, mode: 0o700 });
  if ((ageOf(path) ?? 0) > STALE_MS) claim(path);
  try {
    writeFileSync(tmpPath, text, { encoding: "utf8", mode: 0o600 });
    linkSync(tmpPath, path); // Unlike a rename, fails if a prompt is already waiting
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "EEXIST") throw new Error("Another prompt is still on its way to this session.");
    throw err;
  } finally {
    rmSync(tmpPath, { force: true });
  }
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    await sleep(POLL_MS);
    if (ageOf(path) === undefined) return true;
  }
  return !claim(path);
}

/** Takes the prompt that waits for this session, if there is one. */
export function takePrompt(id: string): string | undefined {
  const path = pathFor(id);
  const age = ageOf(path);
  if (age === undefined) return undefined;
  let text: string;
  try {
    text = readFileSync(path, "utf8");
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return undefined; // Withdrawn
    throw err;
  }
  return claim(path) && age <= STALE_MS ? text : undefined;
}
