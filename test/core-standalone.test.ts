import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { cpSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");

test("src/core loads and creates a workstream without Pi or the rest of the package", () => {
  const dir = mkdtempSync(join(tmpdir(), "pi-ws-core-"));
  try {
    cpSync(join(repoRoot, "src", "core"), join(dir, "src", "core"), { recursive: true });
    cpSync(join(repoRoot, "templates"), join(dir, "templates"), { recursive: true });
    cpSync(join(repoRoot, "package.json"), join(dir, "package.json"));

    const script = `
      const core = await import("./src/core/index.ts");
      const config = core.buildDefaultConfigForRoot("./workstreams");
      const ws = await core.createWorkstream(config, { slug: "standalone" });
      console.log(ws.slug, ws.phases.length > 0);
    `;
    const res = spawnSync(process.execPath, ["--input-type=module", "-e", script], {
      cwd: dir,
      encoding: "utf8",
      env: { ...process.env, NODE_OPTIONS: "" },
    });
    assert.equal(res.status, 0, res.stderr);
    assert.equal(res.stdout.trim(), "standalone true");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
