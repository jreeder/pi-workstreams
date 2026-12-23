import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import type { Theme } from "@earendil-works/pi-coding-agent";
import { visibleWidth, type TUI } from "@earendil-works/pi-tui";
import { buildDefaultConfigForRoot } from "../src/core/config.ts";
import { createWorkstream, setPlanTaskChecked } from "../src/core/schema/writer.ts";
import type { Workstream } from "../src/core/schema/model.ts";
import { findWorkstreamBySlug } from "../src/core/schema/parser.ts";
import { WorkstreamPresenceRegistry } from "../src/core/presence.ts";
import { StatusCardStore } from "../src/core/status/cards.ts";
import { WorkstreamSessionStore } from "../src/state/session.ts";
import { TrackerCache } from "../src/core/trackers/cache.ts";
import { TrackerRegistry } from "../src/core/trackers/registry.ts";
import { formatFooterBadge, formatTerminalTitle } from "../src/ui/status.ts";
import { renderProgressBar, renderWorkstreamWidgetLines } from "../src/ui/widget.ts";
import {
  computeViewportScroll,
  renderDetailTabContent,
  WorkstreamDashboardComponent,
} from "../src/ui/overlay.ts";

const plainTheme = {
  fg: (_color: string, text: string) => text,
  bg: (_color: string, text: string) => text,
  bold: (text: string) => text,
  italic: (text: string) => text,
  underline: (text: string) => text,
  inverse: (text: string) => text,
  strikethrough: (text: string) => text,
} as unknown as Theme;

test("footer badge, terminal title, widget lines, and overlay tabs render cleanly within width", async () => {
  const workspace = mkdtempSync(join(tmpdir(), "pi-ws-ui-"));
  try {
    const root = join(workspace, "project_docs", "workstreams");
    const cfg = buildDefaultConfigForRoot(root, workspace);
    let ws = await createWorkstream(cfg, {
      slug: "ui-render-demo",
      goal: "Verify TUI elements fit narrow and wide viewports.",
      tracker: { provider: "jira", project: "DEMO", parent: "DEMO-12" },
      links: [{ id: "DEMO-12", role: "epic" }],
      nextAction: "Verify widget expansion.",
    });
    await setPlanTaskChecked(ws, { taskId: "P0.1" }, true);
    ws = findWorkstreamBySlug(cfg, "ui-render-demo")!;

    assert.equal(renderProgressBar(50, 10), "█████░░░░░");
    assert.equal(formatFooterBadge(null, false, 0, plainTheme), undefined);
    assert.equal(formatFooterBadge(null, true, 0, plainTheme), "◇ ws: none");

    const badge = formatFooterBadge(ws, true, 2, plainTheme);
    assert.ok(badge);
    assert.match(badge, /ui-render-demo/);
    assert.match(badge, /\[DEMO-12\]/);
    assert.match(badge, /1\/4/);
    assert.match(badge, /⇅2/);

    assert.equal(formatTerminalTitle(ws, "/tmp/my-repo"), "pi · my-repo [ui-render-demo]");

    const collapsed = renderWorkstreamWidgetLines(ws, {
      expanded: false,
      unsyncedCodeEdits: 0,
      trackerDriftCount: 0,
      width: 72,
      theme: plainTheme,
    });
    assert.equal(collapsed.length, 1);
    assert.ok(visibleWidth(collapsed[0]!) <= 72);

    const expanded = renderWorkstreamWidgetLines(ws, {
      expanded: true,
      unsyncedCodeEdits: 4,
      trackerDriftCount: 1,
      width: 96,
      theme: plainTheme,
    });
    assert.ok(expanded.length >= 4);
    assert.match(expanded[0]!, /unsynced/);
    for (const line of expanded) {
      assert.ok(visibleWidth(line) <= 96, `line exceeded width 96: ${line}`);
    }

    const planTab = renderDetailTabContent(ws, "plan", 60, plainTheme, {
      selectedTaskIdx: 0,
      focusPane: "detail",
      cachedIssues: new Map(),
      trackerDriftCount: 0,
    });
    assert.equal(planTab.tasks.length, 4);

    const issuesTab = renderDetailTabContent(ws, "issues", 60, plainTheme, {
      selectedTaskIdx: 0,
      focusPane: "list",
      cachedIssues: new Map(),
      trackerDriftCount: 1,
    });
    assert.ok(issuesTab.lines.some((l) => l.includes("DEMO-12")));
  } finally {
    rmSync(workspace, { recursive: true, force: true });
  }
});

test("computeViewportScroll keeps focused task and nearby phase heading visible", () => {
  // Viewport of 5 rows over 20 lines
  assert.equal(
    computeViewportScroll({
      currentScroll: 0,
      totalLines: 20,
      viewportRows: 5,
      focusLineIndex: 2,
      contextStartLine: 0,
    }),
    0,
  );
  // Moving down to line 8 scrolls viewport so line 8 is on the bottom row (scroll = 4)
  assert.equal(
    computeViewportScroll({
      currentScroll: 0,
      totalLines: 20,
      viewportRows: 5,
      focusLineIndex: 8,
      contextStartLine: 6,
    }),
    4,
  );
  // Moving back up to first task of a phase (line 7, heading line 6) pulls heading into view
  assert.equal(
    computeViewportScroll({
      currentScroll: 7,
      totalLines: 20,
      viewportRows: 5,
      focusLineIndex: 7,
      contextStartLine: 6,
    }),
    6,
  );
});

test("WorkstreamDashboardComponent scrolls Plan tab as cursor moves past viewport bottom", async () => {
  const workspace = mkdtempSync(join(tmpdir(), "pi-ws-scroll-"));
  try {
    const root = join(workspace, "project_docs", "workstreams");
    const cfg = buildDefaultConfigForRoot(root, workspace);
    await createWorkstream(cfg, {
      slug: "long-plan",
      phases: [
        {
          numberLabel: "1",
          title: "Alpha",
          tasks: Array.from({ length: 8 }, (_, i) => ({
            id: `P1.${i + 1}`,
            text: `Alpha task ${i + 1}`,
          })),
        },
        {
          numberLabel: "2",
          title: "Beta",
          tasks: Array.from({ length: 8 }, (_, i) => ({
            id: `P2.${i + 1}`,
            text: `Beta task ${i + 1}`,
          })),
        },
        {
          numberLabel: "3",
          title: "Gamma",
          tasks: Array.from({ length: 8 }, (_, i) => ({
            id: `P3.${i + 1}`,
            text: `Gamma task ${i + 1}`,
          })),
        },
      ],
    });

    const presence = new WorkstreamPresenceRegistry(
      new StatusCardStore({ dir: join(workspace, "status"), isAlive: () => true }),
    );
    const trackers = new TrackerRegistry(new TrackerCache(join(workspace, "cache.json")));
    const store = new WorkstreamSessionStore(trackers, presence);
    store.discover(workspace);

    const fakeTui = {
      terminal: { rows: 22, columns: 110 },
      requestRender: () => {},
    } as unknown as TUI;

    const comp = new WorkstreamDashboardComponent(fakeTui, plainTheme, store, () => {});
    // Focus detail pane (right arrow)
    comp.handleInput("\x1b[C");
    let frame = comp.render(110);
    assert.ok(frame.some((l) => l.includes("▸ ☐ P1.1")), "Initial task P1.1 should be selected and visible");
    assert.ok(!frame.some((l) => l.includes("P3.8")), "Bottom task P3.8 should initially be scrolled out");

    // Arrow down 23 times to reach P3.8 (24 tasks total)
    for (let i = 0; i < 23; i++) {
      comp.handleInput("\x1b[B");
      frame = comp.render(110);
      assert.ok(
        frame.some((l) => l.includes("▸ ☐") || l.includes("▸ ☑")),
        `Selected task cursor must remain visible after step ${i + 1}`,
      );
    }
    assert.ok(frame.some((l) => l.includes("▸ ☐ P3.8")), "Last task P3.8 should be visible and selected");
    assert.ok(!frame.some((l) => l.includes("P1.1")), "Top task P1.1 should have scrolled off screen");
    assert.ok(frame.some((l) => l.includes("↑")), "Scroll indicator should show upward scroll available");
    for (const line of frame) {
      assert.equal(visibleWidth(line), 110, `Overlay row width mismatch: ${line}`);
      assert.match(line, /^[┌│├└].*[┐│┤┘]$/, `Overlay border should not be clipped: ${line}`);
    }

    // Arrow back up to the top
    for (let i = 0; i < 23; i++) {
      comp.handleInput("\x1b[A");
      frame = comp.render(110);
    }
    assert.ok(frame.some((l) => l.includes("Phase 1 — Alpha")), "Phase 1 heading should return into view");
    assert.ok(frame.some((l) => l.includes("▸ ☐ P1.1")), "Task P1.1 should be selected again");

    // PageDown / Home / End navigation
    comp.handleInput("\x1b[6~"); // PageDown
    frame = comp.render(110);
    assert.ok(!frame.some((l) => l.includes("▸ ☐ P1.1")), "PageDown should advance selection");
    comp.handleInput("\x1b[F"); // End
    frame = comp.render(110);
    assert.ok(frame.some((l) => l.includes("▸ ☐ P3.8")), "End should jump to final task");
    comp.handleInput("\x1b[H"); // Home
    frame = comp.render(110);
    assert.ok(frame.some((l) => l.includes("▸ ☐ P1.1")), "Home should jump back to first task");

    store.dispose();
  } finally {
    rmSync(workspace, { recursive: true, force: true });
  }
});

test("WorkstreamDashboardComponent Issues tab reconciles remote-Done tasks and imports Epic children", async () => {
  const workspace = mkdtempSync(join(tmpdir(), "pi-ws-issues-ui-"));
  try {
    const root = join(workspace, "project_docs", "workstreams");
    const cfg = buildDefaultConfigForRoot(root, workspace);
    await createWorkstream(cfg, {
      slug: "tracker-ui",
      tracker: { provider: "jira", project: "DEMO", parent: "DEMO-100" },
      links: [{ id: "DEMO-100", role: "epic" }],
      phases: [
        {
          numberLabel: "1",
          title: "Build",
          tasks: [
            { id: "P1.1", text: "Wire schema", checked: false, issueKey: "DEMO-101" },
          ],
        },
      ],
    });

    const cache = new TrackerCache(join(workspace, "cache.json"));
    cache.setMany(root, [
      {
        id: "DEMO-100",
        provider: "jira",
        title: "Demo Epic",
        status: "In Progress",
        statusCategory: "in_progress",
        fetchedAt: "2026-12-21T00:00:00Z",
        children: [
          {
            id: "DEMO-101",
            provider: "jira",
            title: "Wire schema",
            status: "Done",
            statusCategory: "done",
            fetchedAt: "2026-12-21T00:00:00Z",
          },
          {
            id: "DEMO-102",
            provider: "jira",
            title: "Add integration test",
            status: "To Do",
            statusCategory: "todo",
            fetchedAt: "2026-12-21T00:00:00Z",
          },
        ],
      },
    ]);

    const presence = new WorkstreamPresenceRegistry(
      new StatusCardStore({ dir: join(workspace, "status"), isAlive: () => true }),
    );
    presence.cards.write({
      id: "other-session",
      name: "tab-2",
      pid: 4242,
      startedAt: Date.now(),
      status: "idle",
      cwd: workspace,
      branch: "feat/tracker-ui",
      root,
      workstream: "tracker-ui",
    });

    const store = new WorkstreamSessionStore(new TrackerRegistry(cache), presence);
    store.discover(workspace);

    const fakeTui = {
      terminal: { rows: 30, columns: 118 },
      requestRender: () => {},
    } as unknown as TUI;

    const comp = new WorkstreamDashboardComponent(fakeTui, plainTheme, store, () => {});
    // Verify presence indicator shows in overlay
    let frame = comp.render(118);
    assert.ok(frame.some((l) => l.includes("◉1") || l.includes("tab-2")), "Presence should appear in dashboard");

    // Switch to tab 5 (Issues) and focus detail pane
    comp.handleInput("5");
    comp.handleInput("\x1b[C");
    frame = comp.render(118);
    assert.ok(frame.some((l) => l.includes("[x:check]")), "Remote-Done drift should show [x:check]");
    assert.ok(frame.some((l) => l.includes("[i:import]")), "Missing child drift should show [i:import]");

    // Press 'x' to check off remote-Done task
    comp.handleInput("x");
    // Key handlers write files in the background, for as long as the machine needs
    const waitForDocs = async (done: (ws: Workstream) => boolean): Promise<Workstream> => {
      const deadline = Date.now() + 5000;
      let ws = findWorkstreamBySlug(cfg, "tracker-ui")!;
      while (!done(ws) && Date.now() < deadline) {
        await new Promise((r) => setTimeout(r, 10));
        ws = findWorkstreamBySlug(cfg, "tracker-ui")!;
      }
      return ws;
    };
    let updated = await waitForDocs((ws) => ws.phases[0]?.tasks[0]?.checked === true);
    assert.equal(updated.phases[0]?.tasks[0]?.checked, true, "P1.1 should now be checked off");

    // Re-render and press 'i' to import unlinked Epic child DEMO-102
    frame = comp.render(118);
    comp.handleInput("i");
    updated = await waitForDocs(
      (ws) =>
        ws.links.some((l) => l.id === "DEMO-102") &&
        ws.phases.some((p) => p.tasks.some((t) => t.issueKeys.includes("DEMO-102"))),
    );
    assert.ok(
      updated.phases[0]?.tasks.some((t) => t.issueKeys.includes("DEMO-102")),
      "DEMO-102 should be imported into plan.md",
    );
    assert.ok(
      updated.links.some((l) => l.id === "DEMO-102"),
      "DEMO-102 should be linked in context.md",
    );
    assert.equal(store.trackers.getCachedDrift(updated).length, 0, "All drift should now be reconciled");

    store.dispose();
  } finally {
    rmSync(workspace, { recursive: true, force: true });
  }
});

test("WorkstreamDashboardComponent separates R (set_root) from n (new) when no root is configured", () => {
  const workspace = mkdtempSync(join(tmpdir(), "pi-ws-noroot-"));
  try {
    const store = new WorkstreamSessionStore(
      new TrackerRegistry(new TrackerCache(join(workspace, "cache.json"))),
      new WorkstreamPresenceRegistry(new StatusCardStore({ dir: join(workspace, "status") })),
    );
    store.discover(workspace);
    assert.equal(store.getSnapshot().config, null);

    const actions: Array<{ type: string }> = [];
    const fakeTui = {
      terminal: { rows: 24, columns: 110 },
      requestRender: () => {},
    } as unknown as TUI;
    const comp = new WorkstreamDashboardComponent(fakeTui, plainTheme, store, (action) => {
      actions.push(action);
    });

    const frame = comp.render(110);
    assert.ok(frame.some((l) => l.includes("press 'R' to set root")), "Header should advertise R for setting root");
    assert.ok(frame.some((l) => l.includes("R:root")), "Footer should include R:root hint");

    comp.handleInput("R");
    comp.handleInput("n");
    assert.deepEqual(
      actions.map((a) => a.type),
      ["set_root", "new"],
    );

    store.dispose();
  } finally {
    rmSync(workspace, { recursive: true, force: true });
  }
});
