import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { buildDefaultConfigForRoot } from "../src/core/config.ts";
import { findWorkstreamBySlug } from "../src/core/schema/parser.ts";
import {
  createWorkstream,
  importRemoteChildrenToWorkstream,
  reconcileRemoteDoneTasks,
} from "../src/core/schema/writer.ts";
import { TrackerCache } from "../src/core/trackers/cache.ts";
import { TrackerRegistry } from "../src/core/trackers/registry.ts";
import { draftStatusComment, type TrackerRuntime } from "../src/core/trackers/types.ts";

test("Jira MCP bridge adapter pulls epic + children and detects local/remote drift", async () => {
  const workspace = mkdtempSync(join(tmpdir(), "pi-ws-tracker-"));
  try {
    const root = join(workspace, "project_docs", "workstreams");
    const cfg = buildDefaultConfigForRoot(root, workspace);
    await createWorkstream(cfg, {
      slug: "metric-pipeline",
      title: "Metric Pipeline",
      tracker: { provider: "jira", project: "ACME", parent: "ACME-400" },
      links: [{ id: "ACME-400", role: "epic" }],
      phases: [
        {
          numberLabel: "1",
          title: "Core",
          tasks: [
            { id: "P1.1", text: "Schema codegen", checked: false, issueKey: "ACME-401" },
            { id: "P1.2", text: "Batch loader", checked: true, issueKey: "ACME-402" },
          ],
        },
      ],
    });
    const ws = findWorkstreamBySlug(cfg, "metric-pipeline")!;

    const cache = new TrackerCache(join(workspace, "tracker-cache.json"));
    const registry = new TrackerRegistry(cache);

    const runtime: TrackerRuntime = {
      cwd: workspace,
      exec: async () => ({ stdout: "", stderr: "", code: 1 }),
      availableToolNames: () => [
        "mcp__mcp_atlassian__jira_get_issue",
        "mcp__mcp_atlassian__jira_add_comment",
        "mcp__mcp_atlassian__jira_create_issue",
        "mcp__mcp_atlassian__jira_link_to_epic",
      ],
      callTool: async (name, args) => {
        if (name === "mcp__mcp_atlassian__jira_get_issue") {
          const key = String(args.issue_key);
          if (key === "ACME-400") {
            return {
              text: JSON.stringify({
                key: "ACME-400",
                summary: "Metric Pipeline Epic",
                status: { name: "In Progress" },
                epic_summary: {
                  children: [
                    { key: "ACME-401", summary: "Schema codegen", status: "Done" },
                    { key: "ACME-402", summary: "Batch loader", status: "In Progress" },
                    { key: "ACME-403", summary: "Unlinked child", status: "To Do" },
                  ],
                },
              }),
            };
          }
          if (key === "ACME-401") {
            return {
              text: JSON.stringify({ key: "ACME-401", summary: "Schema codegen", status: "Done" }),
            };
          }
          if (key === "ACME-402") {
            return {
              text: JSON.stringify({ key: "ACME-402", summary: "Batch loader", status: "In Progress" }),
            };
          }
        }
        if (name === "mcp__mcp_atlassian__jira_add_comment") {
          return { text: JSON.stringify({ ok: true }) };
        }
        return { isError: true, text: `unexpected tool ${name}` };
      },
    };

    const pulled = await registry.pullWorkstreamIssues(ws, runtime);
    assert.equal(pulled.errors.length, 0);
    assert.equal(pulled.fetched.length, 3);

    const driftKinds = pulled.drift.map((d) => `${d.issueId}:${d.kind}`).sort((a, b) => a.localeCompare(b));
    assert.deepEqual(driftKinds, [
      "ACME-401:remote_done_local_open",
      "ACME-402:local_done_remote_open",
      "ACME-403:missing_local_child",
    ]);

    // Draft comment includes slug, progress, and milestone
    const comment = draftStatusComment(ws);
    assert.match(comment, /metric-pipeline/);
    assert.match(comment, /1\/2 tasks/);

    const postRes = await registry.postComment("ACME-400", comment, ws.tracker, runtime);
    assert.match(postRes.message, /ACME-400/);

    // Reconcile remote-Done task (ACME-401) -> checks off P1.1 in plan.md
    const checkedRes = await reconcileRemoteDoneTasks(cfg, ws, pulled.drift);
    assert.equal(checkedRes.checkedTasks.length, 1);
    assert.equal(checkedRes.checkedTasks[0]?.issueId, "ACME-401");
    assert.equal(checkedRes.workstream.phases[0]?.tasks[0]?.checked, true);

    // Import unlinked Epic child (ACME-403) -> adds task to plan.md and link to context.md
    const missingChildren = pulled.drift
      .filter((d) => d.kind === "missing_local_child")
      .map((d) => d.remoteIssue);
    const importRes = await importRemoteChildrenToWorkstream(
      cfg,
      checkedRes.workstream,
      missingChildren,
    );
    assert.equal(importRes.imported.length, 1);
    assert.equal(importRes.imported[0]?.issueId, "ACME-403");
    assert.ok(
      importRes.workstream.phases[0]?.tasks.some((t) => t.issueKeys.includes("ACME-403")),
    );
    assert.ok(importRes.workstream.links.some((l) => l.id === "ACME-403"));

    // Idempotent re-import skips already-linked child
    const reImport = await importRemoteChildrenToWorkstream(
      cfg,
      importRes.workstream,
      missingChildren,
    );
    assert.equal(reImport.imported.length, 0);
    assert.deepEqual(reImport.skipped, ["ACME-403"]);

    // Remaining drift should only be local_done_remote_open (ACME-402)
    const remainingDrift = registry.getCachedDrift(importRes.workstream);
    assert.deepEqual(
      remainingDrift.map((d) => `${d.issueId}:${d.kind}`),
      ["ACME-402:local_done_remote_open"],
    );
  } finally {
    rmSync(workspace, { recursive: true, force: true });
  }
});

test("GitHub CLI adapter parses gh issue view and creates issues via exec", async () => {
  const registry = new TrackerRegistry(new TrackerCache(join(tmpdir(), `pi-ws-gh-${Date.now()}.json`)));
  const calls: Array<{ cmd: string; args: string[] }> = [];
  const runtime: TrackerRuntime = {
    cwd: process.cwd(),
    exec: async (cmd, args) => {
      calls.push({ cmd, args });
      if (args[1] === "view") {
        return {
          code: 0,
          stderr: "",
          stdout: JSON.stringify({
            number: 42,
            title: "Ship workstreams plugin",
            state: "OPEN",
            url: "https://github.com/acme/repo/issues/42",
          }),
        };
      }
      if (args[1] === "create") {
        return {
          code: 0,
          stderr: "",
          stdout: "https://github.com/acme/repo/issues/43\n",
        };
      }
      return { code: 0, stderr: "", stdout: "" };
    },
  };

  const issue = await registry.fetchSingleIssue("acme/repo#42", { provider: "github" }, runtime);
  assert.equal(issue.id, "acme/repo#42");
  assert.equal(issue.statusCategory, "todo");

  const created = await registry.createRemoteIssue(
    { title: "Follow-up task", project: "acme/repo" },
    { provider: "github" },
    runtime,
  );
  assert.equal(created.id, "acme/repo#43");
  assert.equal(calls.length, 2);
});
