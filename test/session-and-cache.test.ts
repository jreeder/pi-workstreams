import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { buildDefaultConfigForRoot } from "../src/core/config.ts";
import { createWorkstream } from "../src/core/schema/writer.ts";
import {
  formatPresenceLabel,
  WorkstreamPresenceRegistry,
} from "../src/core/presence.ts";
import {
  suggestWorkstreamForWorkspace,
  WORKSTREAM_BIND_ENTRY_TYPE,
  WORKSTREAM_CONTEXT_MESSAGE_TYPE,
  WorkstreamSessionStore,
} from "../src/state/session.ts";
import { TrackerCache } from "../src/core/trackers/cache.ts";
import { TrackerRegistry } from "../src/core/trackers/registry.ts";

function makeFakePi(appended: Array<{ customType: string; data: unknown }>): ExtensionAPI {
  return {
    appendEntry(customType: string, data?: unknown) {
      appended.push({ customType, data });
    },
  } as unknown as ExtensionAPI;
}

function makeFakeCtx(
  cwd: string,
  branchEntries: unknown[],
  branchesById: Record<string, unknown[]> = {},
  sessionMeta: { sessionId?: string; sessionName?: string } = {},
): ExtensionContext {
  return {
    cwd,
    sessionManager: {
      getBranch: (fromId?: string) => (fromId ? (branchesById[fromId] ?? []) : branchEntries),
      getSessionId: () => sessionMeta.sessionId ?? "sess-test-1",
      getSessionName: () => sessionMeta.sessionName,
    },
  } as unknown as ExtensionContext;
}

test("WorkstreamSessionStore emits cache-safe tail notice once per bind and re-emits after compaction", async () => {
  const workspace = mkdtempSync(join(tmpdir(), "pi-ws-sess-"));
  try {
    const root = join(workspace, "project_docs", "workstreams");
    const cfg = buildDefaultConfigForRoot(root, workspace);
    await createWorkstream(cfg, { slug: "alpha-stream", goal: "Build alpha." });
    await createWorkstream(cfg, { slug: "beta-stream", goal: "Build beta." });

    const appended: Array<{ customType: string; data: unknown }> = [];
    const pi = makeFakePi(appended);
    const store = new WorkstreamSessionStore();
    store.discover(workspace);

    // Initially no tail notice
    assert.equal(store.consumePendingTailNotice(), null);

    // Bind alpha -> emits exactly one tail notice
    store.bind(pi, "alpha-stream");
    assert.equal(appended.length, 1);
    assert.equal(appended[0]?.customType, WORKSTREAM_BIND_ENTRY_TYPE);

    const notice1 = store.consumePendingTailNotice();
    assert.ok(notice1 !== null);
    assert.equal(notice1.customType, WORKSTREAM_CONTEXT_MESSAGE_TYPE);
    assert.match(notice1.content, /slug=alpha-stream/);

    // Subsequent turns without switch produce NO new notice (preserves cache & avoids noise)
    assert.equal(store.consumePendingTailNotice(), null);
    assert.equal(store.consumePendingTailNotice(), null);

    // Compaction re-arms tail notice for next turn
    store.markCompacted("compact-entry-1");
    const afterCompact = store.consumePendingTailNotice();
    assert.ok(afterCompact !== null);
    assert.match(afterCompact.content, /slug=alpha-stream/);
    assert.equal(store.consumePendingTailNotice(), null);

    // Switching workstream emits new tail notice
    store.bind(pi, "beta-stream");
    const noticeBeta = store.consumePendingTailNotice();
    assert.ok(noticeBeta !== null);
    assert.match(noticeBeta.content, /slug=beta-stream/);

    // Branch replay restores the branch's bound workstream and skips already-sent epoch
    const replayedStore = new WorkstreamSessionStore();
    const fakeBranch = [
      {
        type: "custom",
        id: "bind-1",
        customType: WORKSTREAM_BIND_ENTRY_TYPE,
        data: { slug: "alpha-stream", root, boundAt: "2026-12-18T00:00:00Z" },
      },
      {
        type: "custom_message",
        id: "msg-1",
        customType: WORKSTREAM_CONTEXT_MESSAGE_TYPE,
        details: { slug: "alpha-stream", epochKey: "alpha-stream@bind-1#0" },
      },
    ];
    replayedStore.reconstructFromBranch(makeFakeCtx(workspace, fakeBranch));
    assert.equal(replayedStore.getSnapshot().boundSlug, "alpha-stream");
    assert.equal(replayedStore.consumePendingTailNotice(), null);

    // Workspace suggestion matches git branch / worktree name
    const suggested = suggestWorkstreamForWorkspace(
      store.getSnapshot().workstreams,
      join(workspace, "wt-alpha"),
      "feat/alpha-stream",
    );
    assert.equal(suggested?.slug, "alpha-stream");

    store.dispose();
    replayedStore.dispose();
  } finally {
    rmSync(workspace, { recursive: true, force: true });
  }
});

test("WorkstreamSessionStore preserves active workstream across pi-context branchWithSummary compaction", async () => {
  const workspace = mkdtempSync(join(tmpdir(), "pi-ws-picontext-"));
  try {
    const root = join(workspace, "project_docs", "workstreams");
    const cfg = buildDefaultConfigForRoot(root, workspace);
    await createWorkstream(cfg, { slug: "alpha-stream", goal: "Build alpha." });

    const appended: Array<{ customType: string; data: unknown }> = [];
    const pi = makeFakePi(appended);
    const store = new WorkstreamSessionStore();
    store.discover(workspace);

    // Simulate pi-context compacting to a checkpoint taken BEFORE workstream was bound:
    // - Original branch: [root-msg, checkpoint-node, workstream-bind(alpha-stream), work-msg]
    // - New branch after `branchWithSummary(checkpoint-node)` + `navigateTree(summary-1)`:
    //   [root-msg, checkpoint-node, branch_summary(id: "summary-1", fromId: "work-msg")]
    const originBranch = [
      { type: "message", id: "root-msg", parentId: null },
      { type: "label", id: "checkpoint-node", parentId: "root-msg", label: "phase-start" },
      {
        type: "custom",
        id: "bind-2",
        parentId: "checkpoint-node",
        customType: WORKSTREAM_BIND_ENTRY_TYPE,
        data: { slug: "alpha-stream", root, boundAt: "2026-12-18T10:00:00Z" },
      },
      { type: "message", id: "work-msg", parentId: "bind-2" },
    ];
    const compactedBranch = [
      { type: "message", id: "root-msg", parentId: null },
      { type: "label", id: "checkpoint-node", parentId: "root-msg", label: "phase-start" },
      {
        type: "branch_summary",
        id: "summary-1",
        parentId: "checkpoint-node",
        fromId: "work-msg",
        summary: "Handoff summary",
      },
    ];

    const ctx = makeFakeCtx(workspace, compactedBranch, { "work-msg": originBranch });
    store.reconstructFromBranch(ctx, { pi });

    // Workstream stays bound after compaction
    assert.equal(store.getSnapshot().boundSlug, "alpha-stream");
    assert.equal(store.getSnapshot().activeWorkstream?.slug, "alpha-stream");

    // Carried-over bind entry persisted onto the new branch for future reloads/compactions
    assert.equal(appended.length, 1);
    assert.equal(appended[0]?.customType, WORKSTREAM_BIND_ENTRY_TYPE);
    assert.deepEqual(appended[0]?.data, {
      slug: "alpha-stream",
      root,
      boundAt: "2026-12-18T10:00:00Z",
      carriedOver: true,
    });

    // Tail notice is re-armed so the post-compaction continuation turn knows the active workstream
    const postCompactNotice = store.consumePendingTailNotice();
    assert.ok(postCompactNotice !== null);
    assert.match(postCompactNotice.content, /slug=alpha-stream/);

    // Explicit detach AFTER compaction still wins over carried-over binding
    const detachedAfterCompact = [
      ...compactedBranch,
      {
        type: "custom",
        id: "unbind-1",
        parentId: "summary-1",
        customType: WORKSTREAM_BIND_ENTRY_TYPE,
        data: { slug: null, root, boundAt: "2026-12-18T10:05:00Z" },
      },
    ];
    store.reconstructFromBranch(
      makeFakeCtx(workspace, detachedAfterCompact, { "work-msg": originBranch }),
      { pi },
    );
    assert.equal(store.getSnapshot().boundSlug, null);

    // Chained second pi-context compaction also preserves binding through nested branch_summary
    const secondCompactedBranch = [
      { type: "message", id: "root-msg", parentId: null },
      {
        type: "branch_summary",
        id: "summary-2",
        parentId: "root-msg",
        fromId: "summary-1",
        summary: "Second handoff summary",
      },
    ];
    store.reconstructFromBranch(
      makeFakeCtx(workspace, secondCompactedBranch, {
        "work-msg": originBranch,
        "summary-1": compactedBranch,
      }),
      { pi },
    );
    assert.equal(store.getSnapshot().boundSlug, "alpha-stream");

    // Manual /tree jump to an earlier node without branch_summary does NOT falsely carry over
    const manualJumpCtx = makeFakeCtx(
      workspace,
      [{ type: "message", id: "root-msg", parentId: null }],
      { "work-msg": originBranch },
    );
    store.reconstructFromBranch(manualJumpCtx, { pi });
    assert.equal(store.getSnapshot().boundSlug, null);

    store.dispose();
  } finally {
    rmSync(workspace, { recursive: true, force: true });
  }
});

test("WorkstreamPresenceRegistry tracks live sessions, prunes dead/stale PIDs, and reads pi-side-agents", async () => {
  const workspace = mkdtempSync(join(tmpdir(), "pi-ws-presence-"));
  try {
    const root = join(workspace, "project_docs", "workstreams");
    const cfg = buildDefaultConfigForRoot(root, workspace);
    await createWorkstream(cfg, { slug: "alpha-stream", goal: "Alpha" });
    await createWorkstream(cfg, { slug: "beta-stream", goal: "Beta" });

    const alivePids = new Set<number>([process.pid, 9001]);
    let fakeNow = Date.parse("2026-12-21T12:00:00Z");
    const presencePath = join(workspace, "workstream-presence.json");
    const presence = new WorkstreamPresenceRegistry({
      presencePath,
      staleMs: 5 * 60 * 1000,
      isPidAlive: (pid) => alivePids.has(pid),
      now: () => fakeNow,
    });

    // Live session + dead PID + stale session
    presence.upsert({
      sessionId: "sess-live-other",
      pid: 9001,
      root,
      slug: "alpha-stream",
      cwd: workspace,
      branch: "feat/alpha",
      sessionName: "other-tab",
      kind: "session",
    });
    presence.upsert({
      sessionId: "sess-dead",
      pid: 99999,
      root,
      slug: "alpha-stream",
      cwd: workspace,
      kind: "session",
    });
    presence.upsert({
      sessionId: "sess-stale",
      pid: 9001,
      root,
      slug: "beta-stream",
      cwd: workspace,
      kind: "session",
      updatedAt: "2026-12-21T11:00:00Z",
    });

    // Add a pi-side-agents registry with one active matching agent and one finished agent
    const sideDir = join(workspace, ".pi", "side-agents");
    mkdirSync(sideDir, { recursive: true });
    writeFileSync(
      join(sideDir, "registry.json"),
      JSON.stringify({
        version: 1,
        agents: {
          "ag-1": {
            id: "ag-1",
            branch: "side/alpha-stream-tests",
            worktreePath: join(workspace, "wt-alpha"),
            tmuxWindowIndex: 3,
            status: "running",
            task: "Add tests for alpha-stream",
            startedAt: "2026-12-21T11:58:00Z",
            updatedAt: "2026-12-21T11:59:00Z",
          },
          "ag-done": {
            id: "ag-done",
            branch: "side/beta-stream",
            status: "done",
            task: "Completed work",
          },
        },
      }),
      "utf8",
    );

    const store = new WorkstreamSessionStore(
      new TrackerRegistry(new TrackerCache(join(workspace, "cache.json"))),
      presence,
    );
    const appended: Array<{ customType: string; data: unknown }> = [];
    const pi = makeFakePi(appended);
    store.discover(workspace);
    store.setSessionContext(
      makeFakeCtx(workspace, [], {}, { sessionId: "sess-self", sessionName: "main-tab" }),
      "main",
    );
    store.bind(pi, "alpha-stream");

    const grouped = store.getPresenceBySlug();
    const alphaEntries = grouped.get("alpha-stream") ?? [];
    assert.equal(alphaEntries.length, 3, "Should include self, other live session, and running side-agent");
    assert.equal(grouped.has("beta-stream"), false, "Stale session and done side-agent should be pruned/excluded");

    const labels = alphaEntries.map((e) => formatPresenceLabel(e, "sess-self"));
    assert.ok(labels.some((l) => l.includes("main-tab (this)") && l.includes("@main")));
    assert.ok(labels.some((l) => l.includes("other-tab") && l.includes("@feat/alpha")));
    assert.ok(labels.some((l) => l.includes("side:ag-1") && l.includes("tmux#3")));

    // Detaching removes current session from presence
    store.bind(pi, null);
    const afterDetach = store.getPresenceBySlug().get("alpha-stream") ?? [];
    assert.equal(afterDetach.length, 2);
    assert.ok(!afterDetach.some((e) => e.sessionId === "sess-self"));

    // Killing other PID prunes it automatically
    alivePids.delete(9001);
    const afterKill = store.getPresenceBySlug().get("alpha-stream") ?? [];
    assert.equal(afterKill.length, 1);
    assert.equal(afterKill[0]?.kind, "side-agent");

    // Advancing clock beyond staleMs also prunes
    alivePids.add(process.pid);
    store.bind(pi, "beta-stream");
    assert.equal((store.getPresenceBySlug().get("beta-stream") ?? []).length, 1);
    fakeNow += 10 * 60 * 1000;
    assert.equal((store.getPresenceBySlug().get("beta-stream") ?? []).length, 0);

    store.dispose();
  } finally {
    rmSync(workspace, { recursive: true, force: true });
  }
});
