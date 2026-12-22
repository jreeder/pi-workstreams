import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import type { ExtensionAPI, Theme } from "@earendil-works/pi-coding-agent";
import {
  DEFAULT_DASHBOARD_SHORTCUT,
  DEFAULT_WIDGET_TOGGLE_SHORTCUT,
  discoverWorkstreamsConfig,
  formatShortcutHint,
  isValidShortcutSpec,
  loadWorkstreamUserSettings,
} from "../src/config.ts";
import workstreamsExtension from "../src/index.ts";
import { createWorkstream } from "../src/schema/writer.ts";
import { buildDefaultConfigForRoot } from "../src/config.ts";
import { renderWorkstreamWidgetLines } from "../src/ui/widget.ts";

const plainTheme = {
  fg: (_c: string, t: string) => t,
  bg: (_c: string, t: string) => t,
  bold: (t: string) => t,
  italic: (t: string) => t,
  underline: (t: string) => t,
  inverse: (t: string) => t,
  strikethrough: (t: string) => t,
} as unknown as Theme;

test("isValidShortcutSpec and formatShortcutHint validate and format Pi KeyId specs", () => {
  assert.equal(isValidShortcutSpec("alt+shift+w"), true);
  assert.equal(isValidShortcutSpec("ctrl+alt+w"), true);
  assert.equal(isValidShortcutSpec("ctrl+f5"), true);
  assert.equal(isValidShortcutSpec("ctr+w"), false);
  assert.equal(isValidShortcutSpec("alt+alt+w"), false);
  assert.equal(isValidShortcutSpec("alt++w"), false);
  assert.equal(isValidShortcutSpec("+w"), false);
  assert.equal(isValidShortcutSpec(""), false);

  assert.equal(formatShortcutHint("alt+shift+w"), "Alt+Shift+W");
  assert.equal(formatShortcutHint("ctrl+alt+f8"), "Ctrl+Alt+F8");
  assert.equal(formatShortcutHint(null), "");
});

test("loadWorkstreamUserSettings resolves defaults -> global settings.json -> project settings.json -> .pi/workstreams.json", () => {
  const workspace = mkdtempSync(join(tmpdir(), "pi-ws-settings-"));
  try {
    const agentDir = join(workspace, "agent");
    const repoDir = join(workspace, "repo");
    mkdirSync(agentDir, { recursive: true });
    mkdirSync(join(repoDir, ".pi"), { recursive: true });

    // 1. Defaults when no settings exist
    const defaults = loadWorkstreamUserSettings({ cwd: repoDir, agentDir });
    assert.equal(defaults.shortcuts.dashboard, DEFAULT_DASHBOARD_SHORTCUT);
    assert.equal(defaults.shortcuts.toggleWidget, DEFAULT_WIDGET_TOGGLE_SHORTCUT);
    assert.equal(defaults.widgetPlacement, undefined);

    // 2. Global ~/.pi/agent/settings.json
    writeFileSync(
      join(agentDir, "settings.json"),
      JSON.stringify({
        workstreams: {
          widgetPlacement: "aboveEditor",
          autoInjectContext: false,
          shortcuts: {
            dashboard: "ctrl+alt+w",
            toggleWidget: "alt+shift+e",
          },
        },
      }),
      "utf8",
    );
    const fromGlobal = loadWorkstreamUserSettings({ cwd: repoDir, agentDir });
    assert.equal(fromGlobal.shortcuts.dashboard, "ctrl+alt+w");
    assert.equal(fromGlobal.shortcuts.toggleWidget, "alt+shift+e");
    assert.equal(fromGlobal.widgetPlacement, "aboveEditor");
    assert.equal(fromGlobal.autoInjectContext, false);

    // Invalid shortcut in project settings falls back to previous layer; "off" disables shortcut
    writeFileSync(
      join(repoDir, ".pi", "settings.json"),
      JSON.stringify({
        workstreams: {
          shortcuts: {
            dashboard: "invalid+mod+w",
            toggleWidget: "off",
          },
        },
      }),
      "utf8",
    );
    const fromProjectSettings = loadWorkstreamUserSettings({ cwd: repoDir, agentDir });
    assert.equal(fromProjectSettings.shortcuts.dashboard, "ctrl+alt+w");
    assert.equal(fromProjectSettings.shortcuts.toggleWidget, null);

    // 4. Nearest .pi/workstreams.json overrides settings.json
    mkdirSync(join(repoDir, "project_docs", "workstreams", "active"), { recursive: true });
    writeFileSync(
      join(repoDir, ".pi", "workstreams.json"),
      JSON.stringify({
        root: "project_docs/workstreams",
        shortcuts: {
          toggleWidget: "ctrl+shift+e",
        },
      }),
      "utf8",
    );
    const fromProjectConfig = loadWorkstreamUserSettings({ cwd: repoDir, agentDir });
    assert.equal(fromProjectConfig.shortcuts.dashboard, "ctrl+alt+w");
    assert.equal(fromProjectConfig.shortcuts.toggleWidget, "ctrl+shift+e");

    // discoverWorkstreamsConfig inherits widgetPlacement / autoInjectContext from global settings.json
    const discovered = discoverWorkstreamsConfig(repoDir, { agentDir });
    assert.ok(discovered);
    assert.equal(discovered.widgetPlacement, "aboveEditor");
    assert.equal(discovered.autoInjectContext, false);
  } finally {
    rmSync(workspace, { recursive: true, force: true });
  }
});

test("workstreamsExtension registers configured shortcuts from PI_CODING_AGENT_DIR/settings.json and honors off", async () => {
  const workspace = mkdtempSync(join(tmpdir(), "pi-ws-ext-keys-"));
  const prevAgentDir = process.env.PI_CODING_AGENT_DIR;
  try {
    const agentDir = join(workspace, "agent");
    mkdirSync(agentDir, { recursive: true });
    writeFileSync(
      join(agentDir, "settings.json"),
      JSON.stringify({
        workstreams: {
          shortcuts: {
            dashboard: "ctrl+alt+w",
            toggleWidget: "off",
          },
        },
      }),
      "utf8",
    );
    process.env.PI_CODING_AGENT_DIR = agentDir;

    const registeredShortcuts: string[] = [];
    const fakePi = {
      events: { on: () => {} },
      registerFlag: () => {},
      registerTool: () => {},
      registerCommand: () => {},
      registerEntryRenderer: () => {},
      registerShortcut: (key: string) => {
        registeredShortcuts.push(key);
      },
      on: () => {},
    } as unknown as ExtensionAPI;

    workstreamsExtension(fakePi);
    assert.deepEqual(registeredShortcuts, ["ctrl+alt+w"]);

    // Widget omits shortcut hint when toggleShortcutHint is empty string
    const root = join(workspace, "project_docs", "workstreams");
    const cfg = buildDefaultConfigForRoot(root, workspace, { agentDir });
    const ws = await createWorkstream(cfg, { slug: "hint-check" });
    const lines = renderWorkstreamWidgetLines(ws, {
      expanded: false,
      unsyncedCodeEdits: 0,
      trackerDriftCount: 0,
      toggleShortcutHint: "",
      width: 100,
      theme: plainTheme,
    });
    assert.ok(!lines[0]?.includes("Alt+Shift+W"));
  } finally {
    if (prevAgentDir === undefined) {
      delete process.env.PI_CODING_AGENT_DIR;
    } else {
      process.env.PI_CODING_AGENT_DIR = prevAgentDir;
    }
    rmSync(workspace, { recursive: true, force: true });
  }
});
