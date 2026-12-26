import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import type { TrackerConfig, WorkstreamsProjectConfig } from "./schema/model.ts";

const CONVENTIONAL_ROOTS = [
  "workstreams",
  "project_docs/workstreams",
  "docs/workstreams",
  ".workstreams",
] as const;

const WORKSTREAM_DOC_MARKERS = ["context.md", "plan.md", "status.md", "handoff.md"] as const;

export const DEFAULT_DASHBOARD_SHORTCUT = "ctrl+shift+w";
export const DEFAULT_WIDGET_TOGGLE_SHORTCUT = "alt+shift+w";
export const DEFAULT_ALL_PROJECTS_SHORTCUT = "ctrl+alt+o";
export const SHORTCUT_OFF = "off";

export interface WorkstreamShortcutsSettings {
  dashboard?: string;
  toggleWidget?: string;
  allProjects?: string;
}

export interface ResolvedWorkstreamShortcuts {
  dashboard: string | null;
  toggleWidget: string | null;
  allProjects: string | null;
}

export interface WorkstreamUserSettings {
  shortcuts: ResolvedWorkstreamShortcuts;
  root?: string;
  rootBaseDir?: string;
  widgetPlacement?: "belowEditor" | "aboveEditor";
  autoInjectContext?: boolean;
}

interface RawWorkstreamsSettingsBlock {
  root?: unknown;
  shortcuts?: {
    dashboard?: unknown;
    toggleWidget?: unknown;
    allProjects?: unknown;
  };
  widgetPlacement?: unknown;
  autoInjectContext?: unknown;
  launchCommand?: unknown;
  startPrompt?: unknown;
  reviewPrompt?: unknown;
  linkWs?: unknown;
  sessionManager?: unknown;
  finish?: unknown;
  notify?: unknown;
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
  finish?: FinishSettings;
}

export type FinishMethod = "merge" | "request";

export interface RepoFinishSettings {
  /** `auto` is a pull or merge request if the workstream's issues are in a tracker, and else a local merge. */
  method?: FinishMethod | "auto";
  /** The branch that finished work goes to. */
  target?: string;
}

export interface FinishSettings extends RepoFinishSettings {
  /** Overrides by repo folder, relative to the project folder. */
  repos?: Record<string, RepoFinishSettings>;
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

export const PACKAGE_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..");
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
  baseDir?: string,
): void {
  if (!layer) return;
  if (typeof layer.root === "string" && layer.root.trim().length > 0) {
    target.root = layer.root.trim();
    target.rootBaseDir = baseDir;
  }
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
      allProjects: normalizeShortcutValue(layer.shortcuts.allProjects, target.shortcuts.allProjects),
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
  const cwd = resolve(options.cwd ?? process.cwd());
  const agentDir = options.agentDir ?? getAgentConfigDir();
  const resolved: WorkstreamUserSettings = {
    shortcuts: {
      dashboard: DEFAULT_DASHBOARD_SHORTCUT,
      toggleWidget: DEFAULT_WIDGET_TOGGLE_SHORTCUT,
      allProjects: DEFAULT_ALL_PROJECTS_SHORTCUT,
    },
  };

  applySettingsLayer(resolved, extractSettingsBlock(join(agentDir, "settings.json")), cwd);
  applySettingsLayer(resolved, extractSettingsBlock(join(cwd, ".pi", "settings.json")), cwd);

  const nearestProject = findNearestProjectConfigFile(cwd);
  if (nearestProject) {
    const raw = readJsonFile<RawProjectConfigFile>(nearestProject.filePath);
    if (raw && isPlainObject(raw)) {
      applySettingsLayer(resolved, raw as RawWorkstreamsSettingsBlock, nearestProject.projectDir);
    }
  }

  return resolved;
}

/**
 * The command `ws start` runs Pi with, such as `["direnv", "exec", ".", "pi"]`.
 * Read only from the user's own settings: a cloned repo must not choose what runs.
 */
export function loadLaunchCommand(agentDir: string = getAgentConfigDir()): string[] {
  const command = extractSettingsBlock(join(agentDir, "settings.json"))?.launchCommand;
  if (command === undefined) return ["pi"];
  if (Array.isArray(command) && command.length > 0 && command.every((part) => typeof part === "string")) {
    return command;
  }
  throw new Error('"workstreams.launchCommand" in settings.json must be a non-empty array of strings.');
}

/**
 * The first prompt for sessions that work on a task, such as
 * `"/orchestrator {{task}}"` for a Pi prompt template. Read only from the
 * user's own settings, for the same reason as `loadLaunchCommand`.
 */
export function loadStartPrompt(agentDir: string = getAgentConfigDir()): string | undefined {
  const prompt = extractSettingsBlock(join(agentDir, "settings.json"))?.startPrompt;
  if (prompt === undefined) return undefined;
  if (typeof prompt === "string" && prompt.includes("{{task}}")) return prompt;
  throw new Error('"workstreams.startPrompt" in settings.json must be a string that contains {{task}}.');
}

/** Replaces the built-in prompt of `/ws review`. Read only from the user's own settings, for the same reason as `loadLaunchCommand`. */
export function loadReviewPrompt(agentDir: string = getAgentConfigDir()): string | undefined {
  const prompt = extractSettingsBlock(join(agentDir, "settings.json"))?.reviewPrompt;
  if (prompt === undefined) return undefined;
  if (typeof prompt === "string" && prompt.includes("{{comments}}")) return prompt;
  throw new Error('"workstreams.reviewPrompt" in settings.json must be a string that contains {{comments}}.');
}

/** Puts a value in place of `{{name}}` in a prompt from the settings. */
export function fillPrompt(template: string, name: string, value: string): string {
  // Pi splits a prompt template's arguments like a shell, so quotes in a quoted value need escaping.
  return template
    .split(`"{{${name}}}"`)
    .map((part) => part.replaceAll(`{{${name}}}`, () => value))
    .join(`"${value.replaceAll('"', '\\"')}"`);
}

/** Where new sessions open. Undefined means the session manager that the caller runs in. */
export function loadSessionManager(agentDir: string = getAgentConfigDir()): "tmux" | "herdr" | "rex" | undefined {
  const manager = extractSettingsBlock(join(agentDir, "settings.json"))?.sessionManager ?? "auto";
  if (manager === "auto") return undefined;
  if (manager === "tmux" || manager === "herdr" || manager === "rex") return manager;
  throw new Error('"workstreams.sessionManager" in settings.json must be "auto", "tmux", "herdr" or "rex".');
}

export const NOTIFY_EVENTS = ["attention", "error", "finished"] as const;
export type NotifyEvent = (typeof NOTIFY_EVENTS)[number];

export interface NotifySettings {
  events: ReadonlySet<NotifyEvent>;
  /** Used instead of the terminal's own notifications. */
  command?: string[];
}

/** When and how to notify the user. Read only from the user's own settings, for the same reason as `loadLaunchCommand`. */
export function loadNotifySettings(agentDir: string = getAgentConfigDir()): NotifySettings {
  const notify = extractSettingsBlock(join(agentDir, "settings.json"))?.notify ?? true;
  if (notify === true) return { events: new Set(NOTIFY_EVENTS) };
  if (notify === false) return { events: new Set() };
  if (!isPlainObject(notify)) throw new Error('"workstreams.notify" in settings.json must be true, false or an object.');
  const { events = NOTIFY_EVENTS, command } = notify;
  if (!Array.isArray(events) || !events.every((event) => NOTIFY_EVENTS.includes(event))) {
    throw new Error('"workstreams.notify.events" in settings.json can contain "attention", "error" and "finished".');
  }
  if (command === undefined) return { events: new Set(events) };
  if (Array.isArray(command) && command.length > 0 && command.every((part) => typeof part === "string")) {
    return { events: new Set(events), command };
  }
  throw new Error('"workstreams.notify.command" in settings.json must be a non-empty array of strings.');
}

/** Whether to put the `ws` shell command on PATH. Read only from the user's own settings. */
export function loadLinkWs(agentDir: string = getAgentConfigDir()): boolean {
  return extractSettingsBlock(join(agentDir, "settings.json"))?.linkWs !== false;
}

function parseRepoFinishSettings(raw: Record<string, unknown>, where: string): RepoFinishSettings {
  const { method, target } = raw;
  if (method !== undefined && method !== "auto" && method !== "merge" && method !== "request") {
    throw new Error(`"method" in ${where} must be "auto", "merge" or "request".`);
  }
  if (target !== undefined && (typeof target !== "string" || !target.trim())) {
    throw new Error(`"target" in ${where} must be a branch name.`);
  }
  return { ...(method ? { method } : {}), ...(target ? { target: target.trim() } : {}) };
}

/** How finished work reaches a repo's main branch: the user's settings, overridden by the project's, and those by the repo's. */
export function loadRepoFinishSettings(
  projectDir: string,
  repo: string,
  agentDir: string = getAgentConfigDir(),
): RepoFinishSettings {
  const projectFile = join(projectDir, ".pi", "workstreams.json");
  const layers: Array<[string, unknown]> = [
    ...[join(agentDir, "settings.json"), join(projectDir, ".pi", "settings.json")].map(
      (path): [string, unknown] => [path, extractSettingsBlock(path)?.finish],
    ),
    [projectFile, readJsonFile<RawProjectConfigFile>(projectFile)?.finish],
  ];
  const general: RepoFinishSettings = {};
  const own: RepoFinishSettings = {};
  for (const [path, finish] of layers) {
    if (finish === undefined) continue;
    if (!isPlainObject(finish)) throw new Error(`"finish" in ${path} must be an object.`);
    Object.assign(general, parseRepoFinishSettings(finish, `"finish" in ${path}`));
    const override = isPlainObject(finish.repos) ? finish.repos[repo] : undefined;
    if (override === undefined) continue;
    if (!isPlainObject(override)) throw new Error(`"finish.repos.${repo}" in ${path} must be an object.`);
    Object.assign(own, parseRepoFinishSettings(override, `"finish.repos.${repo}" in ${path}`));
  }
  return { ...general, ...own };
}

function expandTilde(p: string): string {
  if (p === "~") return homedir();
  if (p.startsWith("~/")) return join(homedir(), p.slice(2));
  return p;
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
  const expanded = expandTilde(target.trim());
  return isAbsolute(expanded) ? resolve(expanded) : resolve(baseDir, expanded);
}

function hasDirectWorkstreamSubdirs(dir: string): boolean {
  if (!isDirectory(dir)) return false;
  let entries: string[];
  try {
    entries = readdirSync(dir);
  } catch {
    return false;
  }
  for (const name of entries) {
    if (name.startsWith(".") || name === "active" || name === "completed") continue;
    const sub = join(dir, name);
    if (!isDirectory(sub)) continue;
    if (WORKSTREAM_DOC_MARKERS.some((marker) => existsSync(join(sub, marker)))) {
      return true;
    }
  }
  return false;
}

function looksLikeWorkstreamsRoot(dir: string): boolean {
  if (!isDirectory(dir)) return false;
  return (
    isDirectory(join(dir, "active")) ||
    isDirectory(join(dir, "completed")) ||
    hasDirectWorkstreamSubdirs(dir)
  );
}

function findConventionalRoot(dir: string): string | undefined {
  return CONVENTIONAL_ROOTS.find((rel) => looksLikeWorkstreamsRoot(join(dir, rel)));
}

function resolveRootLayout(root: string): {
  activeDir: string;
  completedDir: string;
  indexFile: string;
  flat: boolean;
} {
  const standardActive = join(root, "active");
  const completedDir = join(root, "completed");
  if (!isDirectory(standardActive) && hasDirectWorkstreamSubdirs(root)) {
    return {
      activeDir: root,
      completedDir,
      indexFile: join(root, "README.md"),
      flat: true,
    };
  }
  return {
    activeDir: standardActive,
    completedDir,
    indexFile: join(standardActive, "README.md"),
    flat: false,
  };
}

/**
 * Persist an explicit workstreams root into `<projectDir>/.pi/workstreams.json`,
 * preserving any other settings already in that file.
 */
export function saveProjectWorkstreamsRoot(
  projectDir: string,
  rootPath: string,
  options: { flat?: boolean } = {},
): { configPath: string; config: WorkstreamsProjectConfig } {
  const resolvedProject = resolve(projectDir);
  const resolvedRoot = resolveMaybeRelative(resolvedProject, rootPath);
  const configPath = join(resolvedProject, ".pi", "workstreams.json");

  const existing = existsSync(configPath) ? readJsonFile<Record<string, unknown>>(configPath) : null;
  const next: Record<string, unknown> = existing && isPlainObject(existing) ? { ...existing } : {};

  const rel = relative(resolvedProject, resolvedRoot);
  const useRelative = rel.length > 0 && !rel.startsWith("..") && !isAbsolute(rel);
  next.root = useRelative ? rel : resolvedRoot;

  const layout = resolveRootLayout(resolvedRoot);
  const isFlat = options.flat ?? layout.flat;
  if (isFlat) {
    next.activeDir = ".";
    next.indexFile = "README.md";
  } else {
    delete next.activeDir;
    delete next.indexFile;
  }

  mkdirSync(dirname(configPath), { recursive: true });
  writeFileSync(configPath, `${JSON.stringify(next, null, 2)}\n`, "utf8");

  const config = buildDefaultConfigForRoot(resolvedRoot, resolvedProject);
  return { configPath, config };
}

/**
 * Walk upward from `startCwd` looking for:
 * 1. Explicit `.pi/workstreams.json`
 * 2. Configured `"workstreams.root"` in `<cwd>/.pi/settings.json` or `~/.pi/agent/settings.json`
 * 3. Conventional workstreams directories (`workstreams`, `project_docs/workstreams`, `docs/workstreams`, `.workstreams`)
 * Stops at filesystem root when no config is found.
 */
export function discoverWorkstreamsConfig(
  startCwd: string,
  options: { agentDir?: string } = {},
): WorkstreamsProjectConfig | null {
  const current = resolve(startCwd);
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
        const root = resolveMaybeRelative(dir, raw.root ?? findConventionalRoot(dir) ?? "project_docs/workstreams");
        const layout = resolveRootLayout(root);
        const activeDir = raw.activeDir ? resolveMaybeRelative(root, raw.activeDir) : layout.activeDir;
        const completedDir = raw.completedDir
          ? resolveMaybeRelative(root, raw.completedDir)
          : layout.completedDir;
        const indexFile = raw.indexFile ? resolveMaybeRelative(root, raw.indexFile) : layout.indexFile;
        const customTemplates = raw.templatesDir
          ? resolveMaybeRelative(dir, raw.templatesDir)
          : join(dir, ".pi", "workstreams", "templates");
        return {
          projectDir: dir,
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

  // Second pass: explicit `workstreams.root` from project or global settings.json
  if (userSettings.root) {
    const baseDir = userSettings.rootBaseDir ?? current;
    const configuredRoot = resolveMaybeRelative(baseDir, userSettings.root);
    if (isDirectory(configuredRoot)) {
      return buildDefaultConfigForRoot(configuredRoot, current, options);
    }
  }

  // Third pass: check conventional directories up the tree
  visited.clear();
  dir = current;
  while (!visited.has(dir)) {
    visited.add(dir);
    for (const rel of CONVENTIONAL_ROOTS) {
      const candidate = join(dir, rel);
      if (looksLikeWorkstreamsRoot(candidate)) {
        const layout = resolveRootLayout(candidate);
        const projectTemplates = join(dir, ".pi", "workstreams", "templates");
        return {
          projectDir: dir,
          root: candidate,
          activeDir: layout.activeDir,
          completedDir: layout.completedDir,
          indexFile: layout.indexFile,
          templatesDir: isDirectory(projectTemplates) ? projectTemplates : undefined,
          widgetPlacement: userSettings.widgetPlacement ?? "belowEditor",
          autoInjectContext: userSettings.autoInjectContext ?? true,
        };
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
  const root = resolve(expandTilde(rootDir));
  const layout = resolveRootLayout(root);
  const projectTemplates = projectDir ? join(projectDir, ".pi", "workstreams", "templates") : undefined;
  const userSettings = loadWorkstreamUserSettings({
    cwd: projectDir ?? dirname(root),
    agentDir: options.agentDir,
  });
  return {
    projectDir: resolve(projectDir ?? dirname(root)),
    root,
    activeDir: layout.activeDir,
    completedDir: layout.completedDir,
    indexFile: layout.indexFile,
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
