import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import type { SessionManagerKind } from "../mux/types.ts";

/** Describes the terminal or session a process runs in, so it is wrong in any other. */
const PER_TERMINAL = [
  /^(TMUX|TMUX_PANE|TERM|TERM_PROGRAM|TERM_PROGRAM_VERSION|TERM_SESSION_ID|OSC7577_TOKEN)$/,
  /^(HERDR|REX|KITTY|WEZTERM|ITERM|GHOSTTY|ALACRITTY)_/,
  /^(WINDOWID|VTE_VERSION|SHLVL|PWD|OLDPWD|_)$/,
  /^PI_(SESSION_ID|SESSION_FILE|PROVIDER|MODEL|REASONING_LEVEL)$/,
  /^PI_SIDE_/,
  /^PI_WS_(STARTED_BY_AGENT|REPORT_TO)$/,
];

const STARTED_BY_AGENT = "PI_WS_STARTED_BY_AGENT";

/** Whether an agent, and not the user, started this session. */
export function wasStartedByAgent(): boolean {
  return process.env[STARTED_BY_AGENT] === "1";
}

const REPORT_TO = "PI_WS_REPORT_TO";

/**
 * The session that this one was asked to report to when it was started. Only
 * the first call returns it, so that subagents and shells don't inherit it.
 */
export function takeReportReceiver(): string | undefined {
  const receiverId = process.env[REPORT_TO];
  delete process.env[REPORT_TO];
  return receiverId;
}

/** Set by the session manager for the new window, so the script must not clear them. */
const KEPT_FROM_WINDOW: Record<SessionManagerKind, string> = {
  tmux: "TMUX|TMUX_PANE|TERM|TERM_PROGRAM|TERM_PROGRAM_VERSION",
  herdr: "HERDR_*|TERM|TERM_PROGRAM|TERM_PROGRAM_VERSION",
  rex: "REX_*|OSC7577_TOKEN|SSH_AUTH_SOCK|TERM|TERM_PROGRAM|TERM_PROGRAM_VERSION",
};

export function shellQuote(value: string): string {
  return `'${value.replaceAll("'", `'\\''`)}'`;
}

export function inheritableEnv(env: NodeJS.ProcessEnv): Record<string, string> {
  const inherited: Record<string, string> = {};
  for (const [name, value] of Object.entries(env)) {
    if (value === undefined || !/^[A-Za-z_][A-Za-z0-9_]*$/.test(name)) continue;
    // Rex gives each terminal its own agent socket, which goes away with the terminal.
    if (name === "SSH_AUTH_SOCK" && value.includes("/rex/agent/")) continue;
    if (!PER_TERMINAL.some((pattern) => pattern.test(name))) inherited[name] = value;
  }
  return inherited;
}

export interface LaunchScript {
  path: string;
  /** Deletes the script. It deletes itself when it runs, so this is for launches that fail. */
  discard(): void;
}

/**
 * Wraps `argv` so that it runs with this process's environment, which includes
 * what direnv loaded. A session manager otherwise gives new windows the environment
 * it was started with, possibly another project's. The values go through a
 * private file because command-line arguments are visible to other users.
 * `argv` is in the file too, because session managers limit the length of a command.
 */
export function createLaunchScript(
  argv: string[],
  options: { manager: SessionManagerKind; startedByAgent?: boolean; reportTo?: string },
): LaunchScript {
  const dir = join(homedir(), ".pi", "ws", "launch");
  const path = join(dir, `${randomUUID()}.sh`);
  const env = {
    ...inheritableEnv(process.env),
    ...(options.startedByAgent ? { [STARTED_BY_AGENT]: "1" } : {}),
    ...(options.reportTo ? { [REPORT_TO]: options.reportTo } : {}),
  };
  const script = [
    'rm -f -- "$0"',
    "for name in $(env | sed -n 's/^\\([A-Za-z_][A-Za-z0-9_]*\\)=.*/\\1/p'); do",
    `  case $name in ${KEPT_FROM_WINDOW[options.manager]}) ;; *) unset "$name" ;; esac`,
    "done",
    ...Object.entries(env).map(([name, value]) => `export ${name}=${shellQuote(value)}`),
    `exec ${argv.map(shellQuote).join(" ")}`,
    "",
  ].join("\n");
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  writeFileSync(path, script, { encoding: "utf8", mode: 0o600 });
  return { path, discard: () => rmSync(path, { force: true }) };
}

function findEnvrc(folder: string): string | undefined {
  const path = join(folder, ".envrc");
  if (existsSync(path)) return path;
  const parent = dirname(folder);
  return parent === folder ? undefined : findEnvrc(parent);
}

/**
 * Makes `argv` run with the direnv environment of `folder` in place of the
 * caller's. `direnv exec` also unloads what direnv had loaded for another
 * project, so one project's keys never reach another.
 */
export function withFolderEnvironment(argv: string[], folder: string): string[] {
  if (!spawnSync("direnv", ["version"]).error) return ["direnv", "exec", folder, ...argv];
  const envrc = findEnvrc(folder);
  if (envrc) throw new Error(`direnv is not on PATH, so ${envrc} can't be loaded.`);
  return argv;
}
