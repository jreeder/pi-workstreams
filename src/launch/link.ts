import { accessSync, constants, lstatSync, realpathSync, symlinkSync } from "node:fs";
import { homedir } from "node:os";
import { delimiter, join, resolve, sep } from "node:path";
import { getAgentConfigDir, loadLinkWs, PACKAGE_ROOT } from "../core/config.ts";

function isInstalledByPi(packageRoot: string): boolean {
  try {
    const root = realpathSync(packageRoot);
    const agentDir = realpathSync(getAgentConfigDir());
    return ["git", "npm"].some((kind) => root.startsWith(join(agentDir, kind) + sep));
  } catch {
    return false;
  }
}

function isWritable(folder: string): boolean {
  try {
    accessSync(folder, constants.W_OK);
    return true;
  } catch {
    return false;
  }
}

/**
 * Links the `ws` shell command into the user's own bin folder, because Pi does
 * not put package commands on PATH. Returns the new link, or undefined if there
 * is nothing to do. Only a user-wide Pi install is linked, since its location is
 * stable, and an existing `ws` always wins.
 */
export function linkShellCommand(packageRoot: string = PACKAGE_ROOT): string | undefined {
  if (!loadLinkWs() || !isInstalledByPi(packageRoot)) return undefined;
  const path = (process.env.PATH ?? "").split(delimiter).filter(Boolean).map((folder) => resolve(folder));
  if (path.some((folder) => lstatSync(join(folder, "ws"), { throwIfNoEntry: false }))) return undefined;
  const bin = [join(homedir(), ".local", "bin"), join(homedir(), "bin")].find(
    (folder) => path.includes(folder) && isWritable(folder),
  );
  if (!bin) return undefined;
  const link = join(bin, "ws");
  try {
    symlinkSync(join(packageRoot, "bin", "ws.js"), link);
    return link;
  } catch (err) {
    // Another session that started at the same time was first.
    if ((err as NodeJS.ErrnoException).code === "EEXIST") return undefined;
    throw err;
  }
}
