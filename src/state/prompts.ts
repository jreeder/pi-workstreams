import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { takePrompt } from "../core/status/prompts.ts";
import type { ReportReceiver } from "./reports.ts";

const POLL_MS = 500;

/** Submits the prompts that the user sends from the dashboard, and the reports of sessions that this one started. */
export function receiveMessages(pi: ExtensionAPI, reports: ReportReceiver): void {
  let timer: NodeJS.Timeout | undefined;
  let compacting = false;

  pi.on("session_start", async (_event, ctx) => {
    if (ctx.mode !== "tui") return;
    clearInterval(timer);
    const id = ctx.sessionManager.getSessionId();
    timer = setInterval(() => {
      if (compacting) return; // Pi refuses prompts meanwhile
      try {
        const text = takePrompt(id);
        // Queued until the run ends if there is one, as Pi does with a follow-up that is typed.
        if (text) pi.sendUserMessage(text, { deliverAs: "followUp", expandPromptTemplates: true });
        reports.deliver(id);
      } catch (err) {
        clearInterval(timer);
        ctx.ui.notify(`Messages from the dashboard and other sessions are off: ${err instanceof Error ? err.message : String(err)}`, "warning");
      }
    }, POLL_MS);
    timer.unref();
  });
  pi.on("session_shutdown", async () => clearInterval(timer));

  pi.on("session_before_compact", async () => {
    compacting = true;
  });
  const endCompaction = async () => {
    compacting = false;
  };
  pi.on("session_compact", endCompaction);
  pi.on("session_compact_failed", endCompaction);
  // In case another extension cancelled the compaction
  pi.on("agent_start", endCompaction);
  pi.on("agent_settled", endCompaction);
}
