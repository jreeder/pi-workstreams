import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { buildDefaultConfigForRoot } from "../src/core/config.ts";
import { withFileLock } from "../src/core/file-lock.ts";

const coreModule = new URL("../src/core/index.ts", import.meta.url).href;

function withTempDir(fn: (dir: string) => Promise<void>): () => Promise<void> {
  return async () => {
    const dir = mkdtempSync(join(tmpdir(), "pi-ws-lock-"));
    const previous = process.env.PI_WS_LOCK_DIR;
    process.env.PI_WS_LOCK_DIR = join(dir, "locks");
    try {
      await fn(dir);
    } finally {
      process.env.PI_WS_LOCK_DIR = previous;
      rmSync(dir, { recursive: true, force: true });
    }
  };
}

function runNode(body: string) {
  return spawn(process.execPath, ["--input-type=module", "-e", `const core = await import(${JSON.stringify(coreModule)});\n${body}`], {
    stdio: ["ignore", "pipe", "inherit"],
  });
}

async function runAll(bodies: string[]): Promise<void> {
  const codes = await Promise.all(bodies.map(async (body) => (await once(runNode(body), "exit"))[0]));
  assert.deepEqual(codes, bodies.map(() => 0));
}

/** Starts a process that takes the lock and never releases it. */
async function spawnHolder(file: string) {
  const holder = runNode(`
    await core.withFileLock(${JSON.stringify(file)}, async () => {
      console.log("held");
      await new Promise((resolve) => setTimeout(resolve, 60_000));
    });
  `);
  await once(holder.stdout, "data");
  return holder;
}

const incrementer = (file: string, count: number) => `
  const { readFileSync, writeFileSync } = await import("node:fs");
  const file = ${JSON.stringify(file)};
  for (let i = 0; i < ${count}; i++) {
    await core.withFileLock(file, async () => {
      const value = Number(readFileSync(file, "utf8"));
      await new Promise((resolve) => setTimeout(resolve, 1));
      writeFileSync(file, String(value + 1));
    });
  }
`;

test(
  "no update is lost when processes compete, even for a lock left by a crashed one",
  withTempDir(async (dir) => {
    const file = join(dir, "counter");
    writeFileSync(file, "0");
    const holder = await spawnHolder(file);
    const exited = once(holder, "exit");
    holder.kill("SIGKILL");
    await exited;

    await runAll(Array.from({ length: 6 }, () => incrementer(file, 20)));
    assert.equal(readFileSync(file, "utf8"), "120");
    assert.deepEqual(readdirSync(join(dir, "locks")), []);
  }),
);

test(
  "a live holder is waited for, through any path to the file, and named on timeout",
  withTempDir(async (dir) => {
    mkdirSync(join(dir, "real"));
    symlinkSync(join(dir, "real"), join(dir, "link"));
    const holder = await spawnHolder(join(dir, "real", "README.md"));
    try {
      await assert.rejects(
        withFileLock(join(dir, "link", "README.md"), async () => {}, { timeoutMs: 100 }),
        new RegExp(`locked by pid ${holder.pid}\\b`),
      );
    } finally {
      holder.kill("SIGKILL");
    }
  }),
);

test(
  "the lock is released when the work fails",
  withTempDir(async (dir) => {
    const file = join(dir, "file");
    await assert.rejects(withFileLock(file, async () => Promise.reject(new Error("boom"))), /boom/);
    assert.equal(await withFileLock(file, async () => "ok", { timeoutMs: 100 }), "ok");
  }),
);

test(
  "concurrent creates in a hand-written index without markers all get an entry",
  withTempDir(async (dir) => {
    const root = join(dir, "workstreams");
    const config = buildDefaultConfigForRoot(root, dir);
    mkdirSync(config.activeDir, { recursive: true });
    writeFileSync(config.indexFile, "# Mine\n\n## Current active workstreams\n\n## Notes\n\nKeep me.\n");
    const slugs = Array.from({ length: 8 }, (_, i) => `stream-${i}`);
    await runAll(slugs.map((slug) => `
      const config = core.buildDefaultConfigForRoot(${JSON.stringify(root)});
      await core.createWorkstream(config, { slug: ${JSON.stringify(slug)} });
    `));
    const index = readFileSync(config.indexFile, "utf8");
    for (const slug of slugs) assert.ok(index.includes(`\`${slug}\``), `${slug} is missing from:\n${index}`);
    assert.ok(index.includes("Keep me."));
  }),
);
