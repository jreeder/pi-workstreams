import { existsSync, realpathSync } from "node:fs";
import { delimiter, join } from "node:path";
import type { SessionManagerKind } from "../mux/index.ts";
import { shellQuote } from "./environment.ts";
import { wsCommand } from "./side-pane.ts";

/** A package manager's link to this Node outlives an update, and the versioned path behind it doesn't. */
function findStableNode(node: string): string {
  const links = ["/opt/homebrew/bin/node", "/usr/local/bin/node", "/usr/bin/node"];
  return (
    links.find((link) => {
      try {
        return realpathSync(link) === realpathSync(node);
      } catch {
        return false; // Not installed there
      }
    }) ?? node
  );
}

function quoteForShell(word: string): string {
  return /^[\w@%+=:,./-]+$/.test(word) ? word : shellQuote(word);
}

/** JSON strings are also valid in TOML. Lua reads them the same way, as long as nothing needs a \u escape. */
function quoteString(text: string): string {
  return JSON.stringify(text);
}

function quoteForTmux(text: string): string {
  return `"${text.replace(/[\\"$]/g, "\\$&")}"`;
}

/** Rex's app has its command inside it, on PATH only in Rex's own terminals. So the key has to name the folder. */
function keyArguments(manager: SessionManagerKind): string[] {
  const folder = (process.env.PATH ?? "").split(delimiter).find((dir) => dir && existsSync(join(dir, manager)));
  const [node = "", ...rest] = wsCommand("side", ...(folder ? [`--bin=${folder}`] : []), "--toggle");
  return [findStableNode(node), ...rest];
}

/** The key settings for each session manager, to paste into its config file. */
export function describeKeys(): string {
  const shellCommand = (manager: SessionManagerKind) => keyArguments(manager).map(quoteForShell).join(" ");
  // tmux replaces #{…} in the command, and would also read a # in a path.
  const tmuxCommand = `${shellCommand("tmux").replaceAll("#", "##")} 'tmux:#{pane_id}' 2>&1`;
  return `Paste the part for each one you use into its config file. The same key opens and
closes the side pane. To use another key, change it there.

tmux: prefix, then a

  File: ~/.tmux.conf
  Then run: tmux source-file ~/.tmux.conf

bind-key -N "Workstreams side pane" a run-shell -b ${quoteForTmux(tmuxCommand)}

herdr: prefix, then a

  File: ~/.config/herdr/config.toml, at the end
  Then run: herdr server reload-config

[[keys.command]]
key = "prefix+a"
type = "shell"
command = ${quoteString(`${shellCommand("herdr")} "herdr:$HERDR_ACTIVE_PANE_ID"`)}
description = "Workstreams side pane"

Rex: Cmd+Shift+A (run ws keys in a Rex terminal, where it can find Rex's command)

  File: ~/.config/rex/init.lua
  Then run: rex config reload

rex.action{ name = "ws_side", title = "Workstreams side pane", run = function(ctx)
  local result = rex.exec{ ${keyArguments("rex").map(quoteString).join(", ")}, "rex:" .. ctx.block_id }
  if not result.ok then error(result.stderr) end
end }
rex.bind("cmd+shift+a", "ws_side")`;
}
