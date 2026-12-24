import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { TestContext } from "node:test";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { createEventBus } from "@earendil-works/pi-coding-agent";
import { buildDefaultConfigForRoot } from "../src/core/config.ts";
import { createWorkstream } from "../src/core/schema/writer.ts";
import { WorkstreamSessionStore } from "../src/state/session.ts";
import { ReportReceiver, ReportSender } from "../src/state/reports.ts";
import { registerWorkstreamTool } from "../src/tools.ts";

export const git = (cwd: string, ...args: string[]) => execFileSync("git", args, { cwd, encoding: "utf8", stdio: "pipe" }).trim();

export function createRepo(dir: string): void {
  mkdirSync(dir, { recursive: true });
  git(dir, "init", "-q", "-b", "main");
  git(dir, "config", "user.name", "Test");
  git(dir, "config", "user.email", "test@example.com");
  writeFileSync(join(dir, "file.txt"), "one\n");
  git(dir, "add", ".");
  git(dir, "commit", "-qm", "first");
}

/** A folder that isn't a git repo, with several repos and the workstream `alpha` in it. */
export async function setup(t: TestContext) {
  const project = realpathSync(mkdtempSync(join(tmpdir(), "ws-worktrees-")));
  for (const repo of ["api", "web", "libs/shared"]) createRepo(join(project, repo));
  const config = buildDefaultConfigForRoot(join(project, "workstreams"), project);
  await createWorkstream(config, { slug: "alpha" });

  const store = new WorkstreamSessionStore();
  store.setConfig(config);
  store.setSessionContext({ cwd: project, sessionManager: { getSessionId: () => "s1" } } as unknown as ExtensionContext);
  t.after(() => {
    store.dispose();
    rmSync(project, { recursive: true, force: true });
  });
  let execute: any;
  const pi = {
    events: createEventBus(),
    appendEntry: () => {},
    registerTool: (tool: any) => void (execute = tool.execute),
  } as unknown as ExtensionAPI;
  registerWorkstreamTool(pi, store, { sender: new ReportSender(pi), receiver: new ReportReceiver(pi) });
  const call = async (params: Record<string, unknown>, ctx: Record<string, unknown> = { hasUI: false }): Promise<string> =>
    (await execute("call", { slug: "alpha", ...params }, undefined, undefined, { cwd: project, ...ctx })).content[0].text;
  return { project, config, store, pi, call, worktree: (repo: string) => join(project, ".worktrees", "alpha", repo) };
}
