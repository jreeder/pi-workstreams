import { execFile, spawn } from "node:child_process";
import { constants } from "node:fs";
import { open } from "node:fs/promises";
import { promisify } from "node:util";

export interface Notification {
  title: string;
  body: string;
}

const CONTROL_CHARS = /[\x00-\x1f\x7f-\x9f]+/g;

/** OSC 9, which Ghostty, iTerm2, kitty, WezTerm and Rex show as a desktop notification. Others ignore it. */
function formatForTerminal({ title, body }: Notification): string {
  const text = [title, body].filter(Boolean).join(": ").replace(CONTROL_CHARS, " ");
  return `\x1b]9;${text}\x1b\\`;
}

/** The terminal that the user last used tmux in, or undefined if none is attached. */
async function findTmuxClient(): Promise<string | undefined> {
  const { stdout } = await promisify(execFile)("tmux", ["list-clients", "-F", "#{client_control_mode} #{client_activity} #{client_tty}"]);
  const clients = stdout
    .trim()
    .split("\n")
    .map((line) => line.split(" "))
    .filter(([controlMode, , tty]) => controlMode === "0" && tty);
  return clients.sort((a, b) => Number(b[1]) - Number(a[1]))[0]?.[2];
}

/**
 * Lets the user's terminal show a notification. tmux drops these from hidden
 * panes unless it is configured otherwise, so in tmux it goes to the terminal
 * that tmux itself runs in.
 */
export async function notifyThroughTerminal(notification: Notification, inTmux: boolean): Promise<void> {
  const sequence = formatForTerminal(notification);
  if (!inTmux) {
    process.stdout.write(sequence);
    return;
  }
  const tty = await findTmuxClient();
  if (!tty) return;
  // Without waiting, in case the user paused the terminal with Ctrl+S
  const file = await open(tty, constants.O_WRONLY | constants.O_NOCTTY | constants.O_NONBLOCK);
  try {
    await file.write(sequence);
  } finally {
    await file.close();
  }
}

/** Runs the user's own notification program. */
export function notifyWithCommand({ title, body }: Notification, command: string[], onError: (message: string) => void): void {
  const texts: Record<string, string> = { "{{title}}": title, "{{body}}": body };
  const [program = "", ...args] = command.map((part) =>
    part.replace(/\{\{(?:title|body)\}\}/g, (placeholder) => texts[placeholder]!),
  );
  const child = spawn(program, args, { stdio: "ignore", detached: true });
  child.on("error", (err) => onError(err.message));
  child.on("exit", (code) => {
    if (code) onError(`${program} exited with code ${code}`);
  });
  child.unref();
}
