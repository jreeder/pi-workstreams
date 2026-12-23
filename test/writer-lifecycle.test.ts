import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { buildDefaultConfigForRoot, discoverWorkstreamsConfig } from "../src/core/config.ts";
import { findWorkstreamBySlug } from "../src/core/schema/parser.ts";
import { countWarningOrErrorDrift } from "../src/core/schema/validator.ts";
import {
  addPhaseToPlan,
  addTaskToPlan,
  appendStatusLog,
  archiveWorkstream,
  createWorkstream,
  linkIssueToWorkstream,
  migrateWorkstreamToV1,
  setPlanTaskChecked,
  syncWorkstreamDocs,
  updateHandoff,
} from "../src/core/schema/writer.ts";

test("full canonical workstream/v1 lifecycle: create -> add_phase -> add_task -> check -> log -> handoff -> link -> sync -> archive", async () => {
  const workspace = mkdtempSync(join(tmpdir(), "pi-ws-life-"));
  try {
    const root = join(workspace, "project_docs", "workstreams");
    const cfg = buildDefaultConfigForRoot(root, workspace);

    // 1. Create canonical workstream
    const created = await createWorkstream(cfg, {
      slug: "Auth Token Refresh",
      goal: "Add rotating refresh tokens with zero downtime.",
      nextAction: "Audit token storage schema.",
    });
    assert.equal(created.slug, "auth-token-refresh");
    assert.equal(created.schemaVersion, "workstream/v1");
    assert.equal(created.indexedInActiveReadme, true);
    assert.equal(countWarningOrErrorDrift(created), 0);

    // Verify auto-discovery from nested project folder
    const discovered = discoverWorkstreamsConfig(workspace);
    assert.equal(discovered?.root, root);

    // 2. Add phase & task
    await addPhaseToPlan(created, {
      numberLabel: "2",
      title: "Rollout & Telemetry",
      goal: "Ship behind feature flag.",
      tasks: [{ id: "P2.1", text: "Enable canary rollout" }],
    });
    let ws = findWorkstreamBySlug(cfg, created.slug)!;
    assert.equal(ws.phases.length, 3);

    await addTaskToPlan(ws, {
      phase: "2",
      id: "P2.2",
      text: "Verify refresh metrics",
      issueKey: "AUTH-102",
    });
    ws = findWorkstreamBySlug(cfg, created.slug)!;
    const p2 = ws.phases.find((p) => p.numberLabel === "2")!;
    assert.equal(p2.totalCount, 2);
    assert.deepEqual(p2.tasks[1]?.issueKeys, ["AUTH-102"]);

    // 3. Check a task & verify managed Phase Overview regenerated
    await setPlanTaskChecked(ws, { taskId: "P0.1" }, true);
    ws = findWorkstreamBySlug(cfg, created.slug)!;
    assert.equal(ws.progress.doneTasks, 1);
    const planRaw = readFileSync(ws.files.planPath, "utf8");
    assert.match(planRaw, /In Progress \(1\/2\)/);

    // 4. Append status log
    await appendStatusLog(ws, {
      title: "Phase 0 Audit Complete",
      completed: "Reviewed token tables.",
      verified: "Unit tests green.",
      nextStep: "Start Phase 1 implementation.",
    });
    ws = findWorkstreamBySlug(cfg, created.slug)!;
    assert.equal(ws.latestStatus?.title, "Phase 0 Audit Complete");
    assert.equal(ws.latestStatus?.verified, "Unit tests green.");

    // 5. Update handoff
    await updateHandoff(ws, {
      currentState: "Phase 0 verified on feat/auth-refresh.",
      branches: ["feat/auth-refresh @ abc1234"],
      remaining: ["Implement rotation endpoint"],
      nextAction: "Build /v2/auth/refresh handler.",
    });
    ws = findWorkstreamBySlug(cfg, created.slug)!;
    assert.equal(ws.nextAction, "Build /v2/auth/refresh handler.");

    // 6. Link issue to workstream + specific task
    ws = await linkIssueToWorkstream(cfg, ws, {
      issue: { id: "AUTH-100", role: "epic", title: "Token Rotation Epic" },
      tracker: { provider: "jira", project: "AUTH" },
      setAsParent: true,
      taskSelector: { taskId: "P1.1" },
    });
    assert.equal(ws.tracker?.parent, "AUTH-100");
    assert.ok(ws.inlineIssueKeys.includes("AUTH-100"));

    // 7. Sync docs -> zero drift
    const synced = await syncWorkstreamDocs(cfg, ws);
    assert.ok(synced.updatedFiles.includes("plan.md"));
    assert.ok(synced.updatedFiles.includes("active/README.md"));
    assert.equal(countWarningOrErrorDrift(synced.workstream), 0);

    // 8. Archive -> moves to completed/ and removes from active/README.md
    const archived = await archiveWorkstream(cfg, synced.workstream);
    assert.equal(archived.dirState, "completed");
    assert.equal(archived.lifecycle, "completed");
    assert.equal(existsSync(join(cfg.activeDir, "auth-token-refresh")), false);
    assert.equal(existsSync(join(cfg.completedDir, "auth-token-refresh", "plan.md")), true);
    const activeReadme = readFileSync(cfg.indexFile, "utf8");
    assert.ok(!activeReadme.includes("`auth-token-refresh`"));
  } finally {
    rmSync(workspace, { recursive: true, force: true });
  }
});

test("migrateWorkstreamToV1 upgrades a legacy Markdown workstream without losing prose", async () => {
  const workspace = mkdtempSync(join(tmpdir(), "pi-ws-mig-"));
  try {
    const root = join(workspace, "project_docs", "workstreams");
    const cfg = buildDefaultConfigForRoot(root, workspace);
    const legacyDir = join(cfg.activeDir, "legacy-demo");
    mkdirSync(legacyDir, { recursive: true });
    writeFileSync(
      join(legacyDir, "context.md"),
      "# Legacy Demo — Context\n\n**Last Updated:** 2026-10-01\n\n## Goal & Scope\n\nKeep all prose intact.\n",
      "utf8",
    );
    writeFileSync(
      join(legacyDir, "plan.md"),
      "# Legacy Demo — Plan\n\n**Last Updated:** 2026-10-05\n\n## Phase 1 — Setup\n\n- [x] Init\n- [ ] Build\n",
      "utf8",
    );
    writeFileSync(
      join(legacyDir, "status.md"),
      "# Legacy Demo — Status\n\n## 2026-10-05 — Started\n\n- Initialized repo.\n",
      "utf8",
    );

    const before = findWorkstreamBySlug(cfg, "legacy-demo")!;
    assert.equal(before.schemaVersion, "legacy");
    assert.ok(before.drift.some((d) => d.code === "legacy_schema"));

    const migrated = await migrateWorkstreamToV1(cfg, before);
    assert.equal(migrated.workstream.schemaVersion, "workstream/v1");
    const ctxRaw = readFileSync(join(legacyDir, "context.md"), "utf8");
    assert.match(ctxRaw, /Keep all prose intact\./);
    const planRaw = readFileSync(join(legacyDir, "plan.md"), "utf8");
    assert.match(planRaw, /workstream:phase-overview:begin/);
  } finally {
    rmSync(workspace, { recursive: true, force: true });
  }
});
