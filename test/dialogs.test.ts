import assert from "node:assert/strict";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import type { ExtensionAPI, ExtensionUIContext } from "@earendil-works/pi-coding-agent";
import { createEventBus } from "@earendil-works/pi-coding-agent";
import { registerWorkstreamCommands } from "../src/commands.ts";
import { buildDefaultConfigForRoot } from "../src/core/config.ts";
import { createWorkstream } from "../src/core/schema/writer.ts";
import { WorkstreamSessionStore } from "../src/state/session.ts";
import { ReportReceiver, ReportSender } from "../src/state/reports.ts";
import { registerWorkstreamTool } from "../src/tools.ts";
import { userDialogs } from "../src/ui/dialogs.ts";

type BlockedEvent = { active: boolean; label?: string };

function recordBlocked() {
  const events = createEventBus();
  const seen: BlockedEvent[] = [];
  events.on("herdr:blocked", (data) => void seen.push(data as BlockedEvent));
  return { events, seen };
}

for (const via of ["tool", "command"] as const) {
  test(`archive via ${via} reports blocked only while its confirmation is open`, async () => {
    const workspace = mkdtempSync(join(tmpdir(), "pi-ws-dialogs-"));
    const store = new WorkstreamSessionStore();
    try {
      const cfg = buildDefaultConfigForRoot(join(workspace, "workstreams"), workspace);
      const ws = await createWorkstream(cfg, { slug: "demo", goal: "Demo." });
      store.setConfig(cfg);

      const { events, seen } = recordBlocked();
      let run: ((ctx: unknown) => Promise<unknown>) | undefined;
      const pi = {
        events,
        registerTool: (tool: any) => {
          run = (ctx) => tool.execute("call", { action: "archive", slug: "demo" }, undefined, undefined, ctx);
        },
        registerCommand: (_name: string, command: any) => {
          run = (ctx) => command.handler("archive demo", ctx);
        },
      } as unknown as ExtensionAPI;
      if (via === "tool") registerWorkstreamTool(pi, store, { sender: new ReportSender(pi), receiver: new ReportReceiver(pi) });
      else registerWorkstreamCommands(pi, store);

      let whileOpen: BlockedEvent[] = [];
      const ui = {
        confirm: async () => {
          whileOpen = [...seen];
          return false;
        },
        notify: () => {},
      };
      await run!({ cwd: workspace, hasUI: true, mode: "tui", ui });

      assert.equal(whileOpen.length, 1);
      assert.equal(whileOpen[0]!.active, true);
      assert.match(whileOpen[0]!.label ?? "", /Archive .*'demo'/);
      assert.deepEqual(seen.map((e) => e.active), [true, false]);
      assert.ok(existsSync(ws.files.dir), "declining must not archive");
    } finally {
      store.dispose();
      rmSync(workspace, { recursive: true, force: true });
    }
  });
}

test("every dialog clears blocked, also when it throws, and labels use the first title line", async () => {
  const { events, seen } = recordBlocked();
  const fail = async () => {
    throw new Error("closed");
  };
  const dialogs = userDialogs({ events }, {
    select: fail,
    confirm: fail,
    input: fail,
    editor: fail,
    custom: fail,
  } as unknown as ExtensionUIContext);

  const component = () => ({ render: () => [], invalidate: () => {} });
  await assert.rejects(dialogs.select("Pick\ndetails", []), /closed/);
  await assert.rejects(dialogs.confirm("Sure?", ""), /closed/);
  await assert.rejects(dialogs.input("Name"), /closed/);
  await assert.rejects(dialogs.editor("Edit"), /closed/);
  await assert.rejects(dialogs.custom(component, { blocked: { kind: "question", message: "Dashboard" } }), /closed/);
  await assert.rejects(dialogs.custom(component), /closed/);

  assert.deepEqual(seen.filter((e) => e.active).map((e) => e.label), ["Pick", "Sure?", "Name", "Edit", "Dashboard"]);
  assert.deepEqual(seen.map((e) => e.active), Array(5).fill([true, false]).flat());
});
