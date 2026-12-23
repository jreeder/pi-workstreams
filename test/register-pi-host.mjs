import { existsSync, mkdtempSync, readFileSync } from "node:fs";
import { register } from "node:module";
import { homedir, tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

// Keep tests out of the real ~/.pi/ws
process.env.PI_WS_STATUS_DIR = mkdtempSync(join(tmpdir(), "pi-ws-status-"));
process.env.PI_WS_LOCK_DIR = mkdtempSync(join(tmpdir(), "pi-ws-locks-"));

const HOST_PACKAGES = [
  "@earendil-works/pi-coding-agent",
  "@earendil-works/pi-agent-core",
  "@earendil-works/pi-ai",
  "@earendil-works/pi-tui",
  "typebox",
];

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const hasLocalHostDeps = existsSync(join(repoRoot, "node_modules", "@earendil-works", "pi-coding-agent"));

function findPiNodeModules() {
  const versionFile = join(homedir(), ".pi", "agent", "install", "current-version");
  if (existsSync(versionFile)) {
    const version = readFileSync(versionFile, "utf8").trim();
    const candidate = join(homedir(), ".pi", "agent", "install", "releases", version, "node_modules");
    if (existsSync(candidate)) return candidate;
  }
  return null;
}

if (!hasLocalHostDeps) {
  const piNodeModules = findPiNodeModules();
  if (piNodeModules) {
    const hookSource = `
      import { pathToFileURL } from "node:url";
      const base = ${JSON.stringify(pathToFileURL(join(piNodeModules, "index.js")).href)};
      const pkgs = new Set(${JSON.stringify(HOST_PACKAGES)});
      export async function resolve(specifier, context, nextResolve) {
        for (const pkg of pkgs) {
          if (specifier === pkg || specifier.startsWith(pkg + "/")) {
            return nextResolve(specifier, { ...context, parentURL: base });
          }
        }
        return nextResolve(specifier, context);
      }
    `;
    register(`data:text/javascript,${encodeURIComponent(hookSource)}`);
  }
}

// Keep tests out of the real ~/.pi. Set last, because the lookup above needs the real home.
process.env.HOME = mkdtempSync(join(tmpdir(), "pi-ws-home-"));
