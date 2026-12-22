import { existsSync, readFileSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import type { TrackerConfig, WorkstreamsProjectConfig } from "./schema/model.ts";

const CONVENTIONAL_ROOTS = [
  "project_docs/workstreams",
  "docs/workstreams",
  ".workstreams",
] as const;

export const DEFAULT_DASHBOARD_SHORTCUT = "ctrl+shift+w";
export const DEFAULT_WIDGET_TOGGLE_SHORTCUT = "alt+shift+w";
export const SHORTCUT_OFF = "off";

export interface WorkstreamShortcutsSettings {
  dashboard?: string;
  toggleWidget?: string;
}

export interface ResolvedWorkstreamShortcuts {
  dashboard: string | null;
  toggleWidget: string | null;
}

export interface WorkstreamUserSettings {
  shortcuts: ResolvedWorkstreamShortcuts;
  widgetPlacement?: "belowEditor" | "aboveEditor";
  autoInjectContext?: boolean;
}

interface RawWorkstreamsSettingsBlock {
  shortcuts?: {
    dashboard?: unknown;
    toggleWidget?: unknown;
  };
  widgetPlacement?: unknown;
  autoInjectContext?: unknown;
}

export interface RawProjectConfigFile {
  root?: string;
  activeDir?: string;
  completedDir?: string;
  indexFile?: string;
  templatesDir?: string;
  tracker?: TrackerConfig;
  widgetPlacement?: "belowEditor" | "aboveEditor";
  autoInjectContext?: boolean;
  shortcuts?: WorkstreamShortcutsSettings;
}

const VALID_MODIFIERS = new Set(["ctrl", "shift", "alt", "super", "cmd", "meta"]);
const VALID_SPECIAL_KEYS = new Set([
  "escape",
  "esc",
  "enter",
  "return",
  "tab",
  "space",
  "backspace",
  "delete",
  "insert",
  "clear",
  "home",
  "end",
  "pageup",
  "pagedown",
  "up",
  "down",
  "left",
  "right",
  "f1",
  "f2",
  "f3",
  "f4",
  "f5",
  "f6",
  "f7",
  "f8",
  "f9",
  "f10",
  "f11",
  "f12",
]);

const PACKAGE_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
export const BUILTIN_TEMPLATES_DIR = join(PACKAGE_ROOT, "templates");

function isPlainObject(val: unknown): val is Record<string, unknown> {
  return Boolean(val) && Object.prototype.toString.call(val) === "[object Object]";
}

export function getAgentConfigDir(): string {
  const envDir = process.env.PI_CODING_AGENT_DIR?.trim();
  if (envDir) {
    if (envDir === "~") return homedir();
    if (envDir.startsWith("~/")) return join(homedir(), envDir.slice(2));
    return resolve(envDir);
  }
  return join(homedir(), ".pi", "agent");
}

export function isValidShortcutSpec(spec: string): boolean {
  if (!spec) return false;
  if (spec.startsWith("+") || spec.endsWith("+") || spec.includes("++")) return false;
  const parts = spec.split("+");
  const base = parts[parts.length - 1] ?? "";
  const modifiers = parts.slice(0, -1);
  if (modifiers.length !== new Set(modifiers).size) return false;
  if (!modifiers.every((m) => VALID_MODIFIERS.has(m))) return false;
  if (base.length === 1) {
    return /^[a-z0-9_\-!@#$%^&*()|~`'":;,./<>?[\]{}=\\]$/.test(base);
  }
  return VALID_SPECIAL_KEYS.has(base);
}

function normalizeShortcutValue(raw: unknown, fallback: string | null): string | null {
  if (raw === false || raw === null) return null;
  if (typeof raw !== "string") return fallback;
  const trimmed = raw.trim().toLowerCase();
  if (!trimmed) return fallback;
  if (trimmed === SHORTCUT_OFF || trimmed === "none" || trimmed === "disabled") return null;
  return isValidShortcutSpec(trimmed) ? trimmed : fallback;
}

export function formatShortcutHint(shortcut: string | null): string {
  if (!shortcut) return "";
  return shortcut
    .split("+")
    .map((part) => {
      if (part === "ctrl") return "Ctrl";
      if (part === "alt") return "Alt";
      if (part === "shift") return "Shift";
      if (part === "super" || part === "cmd" || part === "meta") return "Cmd";
      if (part.length === 1) return part.toUpperCase();
      return part[0]!.toUpperCase() + part.slice(1);
    })
    .join("+");
}

function extractSettingsBlock(filePath: string): RawWorkstreamsSettingsBlock | null {
  if (!existsSync(filePath)) return null;
  const raw = readJsonFile<Record<string, unknown>>(filePath);
  if (!raw || !isPlainObject(raw)) return null;
  const block = raw.workstreams;
  if (!isPlainObject(block)) return null;
  return block as RawWorkstreamsSettingsBlock;
}

function findNearestProjectConfigFile(startCwd: string): { projectDir: string; filePath: string } | null {
  let dir = resolve(startCwd);
  const visited = new Set<string>();
  while (!visited.has(dir)) {
    visited.add(dir);
    const candidate = join(dir, ".pi", "workstreams.json");
    if (existsSync(candidate)) {
      return { projectDir: dir, filePath: candidate };
    }
    const parent = dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  return null;
}

function applySettingsLayer(
  target: WorkstreamUserSettings,
  layer: RawWorkstreamsSettingsBlock | null,
): void {
  if (!layer) return;
  if (layer.widgetPlacement === "belowEditor" || layer.widgetPlacement === "aboveEditor") {
    target.widgetPlacement = layer.widgetPlacement;
  }
  if (typeof layer.autoInjectContext === "boolean") {
    target.autoInjectContext = layer.autoInjectContext;
  }
  if (isPlainObject(layer.shortcuts)) {
    target.shortcuts = {
      dashboard: normalizeShortcutValue(layer.shortcuts.dashboard, target.shortcuts.dashboard),
      toggleWidget: normalizeShortcutValue(layer.shortcuts.toggleWidget, target.shortcuts.toggleWidget),
    };
  }
}

/**
 * Resolve user-editable pi-workstreams settings across layers (lowest -> highest precedence):
 * 1. Built-in defaults (`ctrl+shift+w`, `alt+shift+w`)
 * 2. Global Pi settings (`~/.pi/agent/settings.json` -> `"workstreams": { ... }`)
 * 3. Project Pi settings (`<cwd>/.pi/settings.json` -> `"workstreams": { ... }`)
 * 4. Nearest project `.pi/workstreams.json`
 */
export function loadWorkstreamUserSettings(options: {
  cwd?: string;
  agentDir?: string;
} = {}): WorkstreamUserSettings {
  const cwd = options.cwd ?? process.cwd();
  const agentDir = options.agentDir ?? getAgentConfigDir();
  const resolved: WorkstreamUserSettings = {
    shortcuts: {
      dashboard: DEFAULT_DASHBOARD_SHORTCUT,
      toggleWidget: DEFAULT_WIDGET_TOGGLE_SHORTCUT,
    },
  };

  applySettingsLayer(resolved, extractSettingsBlock(join(agentDir, "settings.json")));
  applySettingsLayer(resolved, extractSettingsBlock(join(resolve(cwd), ".pi", "settings.json")));

  const nearestProject = findNearestProjectConfigFile(cwd);
  if (nearestProject) {
    const raw = readJsonFile<RawProjectConfigFile>(nearestProject.filePath);
    if (raw && isPlainObject(raw)) {
      applySettingsLayer(resolved, raw as RawWorkstreamsSettingsBlock);
    }
  }

  return resolved;
}

function isDirectory(p: string): boolean {
  try {
    return statSync(p).isDirectory();
  } catch {
    return false;
  }
}

function readJsonFile<T>(p: string): T | null {
  try {
    const raw = readFileSync(p, "utf8");
    return JSON.parse(raw) as T;
  } catch {
    return null;
  }
}

function resolveMaybeRelative(baseDir: string, target: string): string {
  return isAbsolute(target) ? target : resolve(baseDir, target);
}

/**
 * Walk upward from `startCwd` looking for either:
 * 1. Explicit `.pi/workstreams.json`
 * 2. Conventional workstreams directories (`project_docs/workstreams`, `docs/workstreams`, `.workstreams`)
 * Stops at filesystem root or home directory boundary when no config is found.
 */
export function discoverWorkstreamsConfig(
  startCwd: string,
  options: { agentDir?: string } = {},
): WorkstreamsProjectConfig | null {
  let current = resolve(startCwd);
  const visited = new Set<string>();
  const userSettings = loadWorkstreamUserSettings({ cwd: current, agentDir: options.agentDir });

  // First pass: check explicit .pi/workstreams.json up the tree
  let dir = current;
  while (!visited.has(dir)) {
    visited.add(dir);
    const configPath = join(dir, ".pi", "workstreams.json");
    if (existsSync(configPath)) {
      const raw = readJsonFile<RawProjectConfigFile>(configPath);
      if (raw) {
        const root = resolveMaybeRelative(dir, raw.root ?? "project_docs/workstreams");
        const activeDir = resolveMaybeRelative(root, raw.activeDir ?? "active");
        const completedDir = resolveMaybeRelative(root, raw.completedDir ?? "completed");
        const indexFile = resolveMaybeRelative(root, raw.indexFile ?? join("active", "README.md"));
        const customTemplates = raw.templatesDir
          ? resolveMaybeRelative(dir, raw.templatesDir)
          : join(dir, ".pi", "workstreams", "templates");
        return {
          root,
          activeDir,
          completedDir,
          indexFile,
          templatesDir: isDirectory(customTemplates) ? customTemplates : undefined,
          tracker: raw.tracker,
          widgetPlacement: raw.widgetPlacement ?? userSettings.widgetPlacement ?? "belowEditor",
          autoInjectContext: raw.autoInjectContext ?? userSettings.autoInjectContext ?? true,
        };
      }
    }
    const parent = dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }

  // Second pass: check conventional directories up the tree
  visited.clear();
  dir = current;
  while (!visited.has(dir)) {
    visited.add(dir);
    for (const rel of CONVENTIONAL_ROOTS) {
      const candidate = join(dir, rel);
      if (isDirectory(candidate)) {
        const activeDir = join(candidate, "active");
        const completedDir = join(candidate, "completed");
        // Verify it looks like a workstreams root (has active/ or completed/)
        if (isDirectory(activeDir) || isDirectory(completedDir)) {
          const projectTemplates = join(dir, ".pi", "workstreams", "templates");
          return {
            root: candidate,
            activeDir,
            completedDir,
            indexFile: join(activeDir, "README.md"),
            templatesDir: isDirectory(projectTemplates) ? projectTemplates : undefined,
            widgetPlacement: userSettings.widgetPlacement ?? "belowEditor",
            autoInjectContext: userSettings.autoInjectContext ?? true,
          };
        }
      }
    }
    const parent = dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }

  return null;
}

export function buildDefaultConfigForRoot(
  rootDir: string,
  projectDir?: string,
  options: { agentDir?: string } = {},
): WorkstreamsProjectConfig {
  const root = resolve(rootDir);
  const activeDir = join(root, "active");
  const completedDir = join(root, "completed");
  const projectTemplates = projectDir ? join(projectDir, ".pi", "workstreams", "templates") : undefined;
  const userSettings = loadWorkstreamUserSettings({
    cwd: projectDir ?? dirname(root),
    agentDir: options.agentDir,
  });
  return {
    root,
    activeDir,
    completedDir,
    indexFile: join(activeDir, "README.md"),
    templatesDir: projectTemplates && isDirectory(projectTemplates) ? projectTemplates : undefined,
    widgetPlacement: userSettings.widgetPlacement ?? "belowEditor",
    autoInjectContext: userSettings.autoInjectContext ?? true,
  };
}

export function loadTemplate(
  name: "context.md" | "plan.md" | "status.md" | "handoff.md" | "records-readme.md",
  config?: WorkstreamsProjectConfig,
): string {
  if (config?.templatesDir) {
    const overridePath = join(config.templatesDir, name);
    if (existsSync(overridePath)) {
      return readFileSync(overridePath, "utf8");
    }
  }
  return readFileSync(join(BUILTIN_TEMPLATES_DIR, name), "utf8");
}

export function renderTemplate(template: string, vars: Record<string, string>): string {
  return template.replace(/\{\{([a-zA-Z0-9_]+)\}\}/g, (_match, key: string) => vars[key] ?? "");
}

export function slugify(input: string): string {
  return input
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 64);
}

export function todayIsoDate(): string {
  const now = new Date();
  const y = now.getFullYear();
  const m = String(now.getMonth() + 1).padStart(2, "0");
  const d = String(now.getDate()).padStart(2, "0");
  return `${y}-${m}-${d}`;
}

export function titleFromSlug(slug: string): string {
  return slug
    .split("-")
    .filter(Boolean)
    .map((part) => (part.length <= 3 && /^(v\d+|api|e2e|ui|tui|cli|sql|cue)$/i.test(part)
      ? part.toUpperCase()
      : part[0]!.toUpperCase() + part.slice(1)))
    .join(" ");
}
