import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { startInBackground } from "../launch/start.ts";

/** Opens a workstream in its own Pi session next to this one, and reports the outcome. */
export async function startFromPi(
  ctx: Pick<ExtensionContext, "cwd" | "ui">,
  slug: string,
  prompt?: string,
): Promise<void> {
  try {
    ctx.ui.notify(await startInBackground({ slug, prompt, cwd: ctx.cwd }), "info");
  } catch (err) {
    ctx.ui.notify(err instanceof Error ? err.message : String(err), "error");
  }
}
