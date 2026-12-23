import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readlinkSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { test, type TestContext } from "node:test";
import { linkShellCommand } from "../src/launch/link.ts";

function setup(t: TestContext) {
  const home = realpathSync(mkdtempSync(join(tmpdir(), "ws-link-")));
  const agentDir = join(home, ".pi", "agent");
  const installed = join(agentDir, "git", "github.com", "jreeder", "pi-workstreams");
  const bin = join(home, ".local", "bin");
  const otherBin = join(home, "other");
  for (const dir of [installed, bin, otherBin]) mkdirSync(dir, { recursive: true });
  const { HOME, PATH, PI_CODING_AGENT_DIR } = process.env;
  Object.assign(process.env, { HOME: home, PATH: [otherBin, bin].join(delimiter), PI_CODING_AGENT_DIR: agentDir });
  t.after(() => {
    Object.assign(process.env, { HOME, PATH });
    if (PI_CODING_AGENT_DIR === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = PI_CODING_AGENT_DIR;
    rmSync(home, { recursive: true, force: true });
  });
  return { home, agentDir, installed, otherBin, link: join(bin, "ws") };
}

test("ws is linked once for a package that Pi installed", (t) => {
  const { installed, link } = setup(t);
  assert.equal(linkShellCommand(installed), link);
  assert.equal(readlinkSync(link), join(installed, "bin", "ws.js"));
  assert.equal(linkShellCommand(installed), undefined);
});

test("ws is not linked over another ws, off PATH, from a checkout, or when turned off", (t) => {
  const { home, agentDir, installed, otherBin, link } = setup(t);
  assert.equal(linkShellCommand(join(home, "checkout")), undefined);
  mkdirSync(join(home, "checkout"));
  assert.equal(linkShellCommand(join(home, "checkout")), undefined);

  writeFileSync(join(otherBin, "ws"), "");
  assert.equal(linkShellCommand(installed), undefined);
  rmSync(join(otherBin, "ws"));

  writeFileSync(join(agentDir, "settings.json"), JSON.stringify({ workstreams: { linkWs: false } }));
  assert.equal(linkShellCommand(installed), undefined);
  rmSync(join(agentDir, "settings.json"));

  process.env.PATH = otherBin;
  assert.equal(linkShellCommand(installed), undefined);
  assert.equal(existsSync(link), false);
});
