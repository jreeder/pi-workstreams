import { spawn } from "node:child_process";

export interface Notification {
  title: string;
  body: string;
}

/** AppleScript gets the texts as arguments, so nothing in them can run as code. */
const APPLESCRIPT = ["on run argv", "display notification (item 2 of argv) with title (item 1 of argv)", "end run"];

function defaultCommand(): string[] {
  if (process.platform === "darwin") return ["osascript", ...APPLESCRIPT.flatMap((line) => ["-e", line]), "{{title}}", "{{body}}"];
  return ["notify-send", "--app-name=Pi", "--", "{{title}}", "{{body}}"];
}

/** Shows a desktop notification. `onError` is only for the user's own command, since not every machine has a default one. */
export function showNotification(
  { title, body }: Notification,
  command: string[] | undefined,
  onError: (message: string) => void,
): void {
  const texts: Record<string, string> = { "{{title}}": title, "{{body}}": body };
  const [program = "", ...args] = (command ?? defaultCommand()).map((part) =>
    part.replace(/\{\{(?:title|body)\}\}/g, (placeholder) => texts[placeholder]!),
  );
  const fail = (reason: string) => {
    if (command) onError(`Could not show a notification: ${reason}`);
  };
  const child = spawn(program, args, { stdio: "ignore", detached: true });
  child.on("error", (err) => fail(err.message));
  child.on("exit", (code) => {
    if (code) fail(`${program} exited with code ${code}`);
  });
  child.unref();
}
