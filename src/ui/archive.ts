import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import type { Workstream, WorkstreamsProjectConfig } from "../core/schema/model.ts";
import { describeReviewComments, readReviewComments } from "../core/review.ts";
import { archiveWorkstream } from "../core/schema/writer.ts";
import { listWorktrees, removeWorktrees } from "../core/worktrees.ts";
import type { WorkstreamSessionStore } from "../state/session.ts";

/** What the user confirms before a workstream is archived. */
export function describeArchive(config: WorkstreamsProjectConfig, ws: Workstream): string {
  const move = `Moves active/${ws.slug} -> completed/${ws.slug} and removes it from active/README.md.`;
  const comments = readReviewComments(ws);
  const open = comments.length > 0 ? ` It still has ${describeReviewComments(comments)}.` : "";
  const repos = listWorktrees(config, ws.slug).map((w) => w.repo);
  if (repos.length === 0) return `${move}${open}`;
  return `${move} Also deletes its worktrees (${repos.join(", ")}), including files ignored by git. Branches stay, and so do worktrees with uncommitted changes.${open}`;
}

/** Archives a workstream, cleans up after it, and says what happened. */
export async function archiveAndCleanUp(
  pi: ExtensionAPI,
  store: WorkstreamSessionStore,
  config: WorkstreamsProjectConfig,
  ws: Workstream,
): Promise<{ archived: Workstream; outcome: string }> {
  const archived = await archiveWorkstream(config, ws);
  if (store.getSnapshot().boundSlug === ws.slug) store.bind(pi, null);
  else store.refreshFromDisk(true);

  const { removed, kept } = await removeWorktrees(config, ws.slug);
  const lines = [`Archived '${ws.slug}' to ${archived.files.dir}.`];
  for (const w of removed) lines.push(`Removed the ${w.repo} worktree. Its branch ${w.branch} is still there.`);
  for (const w of kept) lines.push(`Kept the ${w.repo} worktree at ${w.path}: ${w.reason}.`);
  return { archived, outcome: lines.join("\n") };
}
