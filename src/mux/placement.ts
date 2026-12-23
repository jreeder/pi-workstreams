import { homedir } from "node:os";

export interface Placement {
  /** The tmux session, herdr workspace, or Rex session. */
  id: string;
  folder: string;
  /** This process runs in it. */
  isCurrent: boolean;
}

function contains(folder: string, path: string): boolean {
  return path === folder || path.startsWith(folder.endsWith("/") ? folder : `${folder}/`);
}

/**
 * Where a project's windows belong: the place in the closest folder at or above
 * `cwd`. One in the home folder or above only counts if this process runs in it.
 */
export function findClosestPlacement(placements: Placement[], cwd: string): string | undefined {
  return placements
    .filter((p) => p.folder !== "" && contains(p.folder, cwd) && (p.isCurrent || !contains(p.folder, homedir())))
    .sort((a, b) => b.folder.length - a.folder.length || Number(b.isCurrent) - Number(a.isCurrent))[0]?.id;
}
