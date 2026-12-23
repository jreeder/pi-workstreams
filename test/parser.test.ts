import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { discoverWorkstreamsConfig } from "../src/core/config.ts";
import {
  extractInlineIssueKeys,
  listWorkstreams,
  parsePlanMarkdown,
  parseStatusTail,
  readTailUtf8,
} from "../src/core/schema/parser.ts";

test("extractInlineIssueKeys captures Jira/GitHub keys and ignores internal ADR/TD IDs and links", () => {
  const sample = [
    "- [x] Implement [ACME-418] and [org/repo#42] plus [#99]",
    "- [ ] Follow [ADR-030](./adr.md) and [TD-059] and [plan.md](./plan.md)",
  ].join("\n");
  const keys = extractInlineIssueKeys(sample);
  assert.deepEqual(keys, ["ACME-418", "org/repo#42", "#99"]);
});

test("readTailUtf8 reads bounded tail from large status.md without loading full file", () => {
  const dir = mkdtempSync(join(tmpdir(), "pi-ws-tail-"));
  try {
    const statusPath = join(dir, "status.md");
    const chunks: string[] = ["# Huge Log\n"];
    for (let i = 1; i <= 400; i++) {
      chunks.push(`## 2026-01-${String((i % 28) + 1).padStart(2, "0")} — Entry ${i}\n\n- **Completed:** ${"x".repeat(250)}\n`);
    }
    chunks.push("## 2026-12-18 — Final Milestone\n\n- **Completed:** All done.\n- **Next step:** Archive.\n");
    writeFileSync(statusPath, chunks.join("\n"), "utf8");

    const tail = readTailUtf8(statusPath, 4096);
    assert.ok(tail !== null);
    assert.ok(tail.length <= 4096);
    const entries = parseStatusTail(tail);
    const last = entries[entries.length - 1];
    assert.equal(last?.date, "2026-12-18");
    assert.equal(last?.title, "Final Milestone");
    assert.equal(last?.nextStep, "Archive.");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("parsePlanMarkdown parses canonical phase sections and task IDs", () => {
  const md = [
    "## Phase Overview",
    "<!-- workstream:phase-overview:begin -->",
    "| Phase | Name | Progress | Status |",
    "| :--- | :--- | :--- | :--- |",
    "| **1** | **Core** | 1/2 | In Progress (1/2) |",
    "<!-- workstream:phase-overview:end -->",
    "",
    "## Phase 1 — Core",
    "**Goal:** Build core engine.",
    "- [x] `P1.1` Parse Markdown [PROJ-10]",
    "- [ ] `P1.2` Write docs [PROJ-11]",
    "**Exit gate:** Unit tests pass.",
  ].join("\n");

  const parsed = parsePlanMarkdown(md);
  assert.equal(parsed.hasManagedOverview, true);
  assert.equal(parsed.phases.length, 1);
  assert.equal(parsed.phases[0]?.doneCount, 1);
  assert.equal(parsed.phases[0]?.totalCount, 2);
  assert.equal(parsed.phases[0]?.status, "in_progress");
  assert.equal(parsed.phases[0]?.tasks[0]?.id, "P1.1");
  assert.deepEqual(parsed.phases[0]?.tasks[0]?.issueKeys, ["PROJ-10"]);
  assert.deepEqual(parsed.inlineIssueKeys, ["PROJ-10", "PROJ-11"]);
});

test("discovers and parses legacy multi-format workstreams from nested subdirectories and detects drift", () => {
  const workspace = mkdtempSync(join(tmpdir(), "pi-ws-legacy-repo-"));
  try {
    const wsRoot = join(workspace, "project_docs", "workstreams");
    const activeDir = join(wsRoot, "active");
    const completedDir = join(wsRoot, "completed");
    const subRepoDir = join(workspace, "services", "api");
    mkdirSync(subRepoDir, { recursive: true });
    mkdirSync(join(activeDir, "api-v2-rollout"), { recursive: true });
    mkdirSync(join(activeDir, "cli-daemon"), { recursive: true });
    mkdirSync(join(completedDir, "legacy-auth-cleanup"), { recursive: true });

    // active/README.md deliberately omits cli-daemon to verify missing-index drift detection
    writeFileSync(
      join(activeDir, "README.md"),
      [
        "# Active Workstreams",
        "",
        "## Current active workstreams",
        "",
        "- `api-v2-rollout` — Roll out v2 API contracts",
        "",
      ].join("\n"),
      "utf8",
    );

    // 1. Complete legacy active workstream with inline metadata & multi-phase checklists
    writeFileSync(
      join(activeDir, "api-v2-rollout", "context.md"),
      [
        "# API v2 Rollout — Context",
        "",
        "**Status:** Active",
        "**Last Updated:** 2026-12-01",
        "",
        "## Goal & Scope",
        "Ship versioned endpoints without breaking existing clients.",
      ].join("\n"),
      "utf8",
    );
    writeFileSync(
      join(activeDir, "api-v2-rollout", "plan.md"),
      [
        "# API v2 Rollout — Plan",
        "",
        "**Last Updated:** 2026-12-10",
        "",
        "## Phase 1 — Schema Freeze",
        "- [x] Lock OpenAPI spec [ACME-101]",
        "- [x] Generate client SDKs [ACME-102]",
        "",
        "## Phase 2 — Canary Rollout",
        "- [x] Deploy canary cluster",
        "- [x] Flip 100% traffic",
      ].join("\n"),
      "utf8",
    );
    writeFileSync(
      join(activeDir, "api-v2-rollout", "status.md"),
      "## 2026-12-10 — Cutover Complete\n\n- **Completed:** Flipped 100% traffic.\n",
      "utf8",
    );

    // 2. Legacy workstream with overview table-only future phases & large status.md
    writeFileSync(
      join(activeDir, "cli-daemon", "context.md"),
      "# CLI Daemon — Context\n\n**Last Updated:** 2026-12-12\n",
      "utf8",
    );
    writeFileSync(
      join(activeDir, "cli-daemon", "plan.md"),
      [
        "# CLI Daemon — Plan",
        "",
        "## Phase Overview",
        "| Phase | Name | Status |",
        "| :--- | :--- | :--- |",
        "| 1 | Core IPC | In Progress |",
        "| 2 | Socket Auth | Pending |",
        "| 3 | Packaging | Pending |",
        "",
        "## Phase 1 — Core IPC",
        "- [x] Frame parser",
        "- [ ] Reconnect loop",
      ].join("\n"),
      "utf8",
    );
    const largeStatus = Array.from(
      { length: 300 },
      (_, i) => `## 2026-11-${String((i % 28) + 1).padStart(2, "0")} — Log ${i}\n\n- ${"z".repeat(400)}\n`,
    ).join("\n");
    writeFileSync(join(activeDir, "cli-daemon", "status.md"), largeStatus, "utf8");

    // 3. Completed workstream
    writeFileSync(
      join(completedDir, "legacy-auth-cleanup", "context.md"),
      "# Legacy Auth Cleanup\n\n**Status:** Complete\n**Last Updated:** 2026-10-01\n",
      "utf8",
    );
    writeFileSync(
      join(completedDir, "legacy-auth-cleanup", "plan.md"),
      "## Phase 1 — Cleanup\n- [x] Remove deprecated cookies\n",
      "utf8",
    );

    const cfg = discoverWorkstreamsConfig(subRepoDir);
    assert.ok(cfg !== null, "should discover workstreams root from nested subdirectory");
    assert.equal(cfg.root, wsRoot);

    const all = listWorkstreams(cfg, { includeCompleted: true });
    const active = all.filter((w) => w.dirState === "active");
    const completed = all.filter((w) => w.dirState === "completed");
    assert.equal(active.length, 2);
    assert.equal(completed.length, 1);

    const rollout = all.find((w) => w.slug === "api-v2-rollout");
    assert.ok(rollout);
    assert.equal(rollout.phases.length, 2);
    assert.equal(rollout.progress.doneTasks, 4);
    assert.equal(rollout.progress.percent, 100);
    assert.deepEqual(rollout.inlineIssueKeys, ["ACME-101", "ACME-102"]);
    assert.equal(rollout.indexedInActiveReadme, true);

    const daemon = all.find((w) => w.slug === "cli-daemon");
    assert.ok(daemon);
    assert.equal(daemon.phases.length, 3, "should include both section phase and table-only phases");
    assert.equal(daemon.indexedInActiveReadme, false);
    assert.ok(
      daemon.drift.some((d) => d.file === "active/README.md"),
      "should flag unindexed active workstream in drift report",
    );
  } finally {
    rmSync(workspace, { recursive: true, force: true });
  }
});
