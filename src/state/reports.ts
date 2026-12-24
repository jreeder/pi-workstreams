import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { sendReport, takeReports, type SessionReport } from "../core/status/reports.ts";
import { takeReportReceiver } from "../launch/environment.ts";
import type { RunState } from "./session.ts";

const REPORT_LINK_ENTRY_TYPE = "workstream-report-link";
export const REPORT_MESSAGE_TYPE = "workstream-report";
/** Skips what resolves itself, such as a run that continues when a subagent reports back. */
const SETTLE_MS = 3000;

/** Kept in the session, so that it survives a reload or a resume. */
interface ReportLink {
  /** The session that was started. A fork copies the entry, but nobody waits for the fork. */
  sessionId: string;
  receiverId: string;
  workstream: string;
  /** What was already reported by itself. After "finished", only the agent reports. */
  reported?: "failed" | "finished";
}

/** In a session that an agent started: tells the session of that agent how the task went. */
export class ReportSender {
  private readonly pi: ExtensionAPI;
  private link: ReportLink | undefined;
  private onError: (reason: string) => void = () => {};
  private pending: { id: string; send: () => void; timer: NodeJS.Timeout } | undefined;

  constructor(pi: ExtensionAPI) {
    this.pi = pi;
  }

  get isLinked(): boolean {
    return this.link !== undefined;
  }

  attach(ctx: ExtensionContext, workstream: string | null): void {
    const sessionId = ctx.sessionManager.getSessionId();
    this.onError = (reason) => ctx.ui.notify(`Could not report to the session that started this one: ${reason}`, "warning");
    const receiverId = takeReportReceiver();
    if (receiverId && workstream) {
      this.save({ sessionId, receiverId, workstream });
      return;
    }
    const entry = ctx.sessionManager
      .getEntries()
      .findLast((e) => e.type === "custom" && e.customType === REPORT_LINK_ENTRY_TYPE);
    const link = entry?.type === "custom" ? (entry.data as ReportLink) : undefined;
    this.link = link?.sessionId === sessionId ? link : undefined;
  }

  /** Call with every change of the run state. */
  update(state: RunState): void {
    const outcome = state.status === "error" ? "failed" : state.status === "idle" ? "finished" : undefined;
    const { link } = this;
    const isNews = link && link.reported !== "finished" && link.reported !== outcome;
    const id = isNews && outcome && state.endedAt !== undefined ? `${outcome} ${state.endedAt}` : undefined;
    if (id === this.pending?.id) return;
    clearTimeout(this.pending?.timer);
    this.pending = undefined;
    if (!id || !outcome || !link) return;
    const send = () => {
      this.pending = undefined;
      const text = (outcome === "failed" ? state.error : state.result) ?? "";
      try {
        this.send({ outcome, text, endedAt: state.endedAt });
        this.save({ ...link, reported: outcome });
      } catch (err) {
        // Runs in a timer, where it would end Pi
        this.onError(err instanceof Error ? err.message : String(err));
      }
    };
    const timer = setTimeout(send, SETTLE_MS);
    timer.unref();
    this.pending = { id, send, timer };
  }

  /** The agent's own report. It replaces the one that would follow at the end of the run. */
  report(text: string): void {
    if (!this.link) throw new Error("No agent started this session, so there is nobody to report to.");
    this.send({ outcome: "update", text });
    this.save({ ...this.link, reported: "finished" });
  }

  /** Sends what is still pending, because the session closes. */
  dispose(): void {
    clearTimeout(this.pending?.timer);
    this.pending?.send();
  }

  private send(report: Pick<SessionReport, "outcome" | "text" | "endedAt">): void {
    if (!this.link) return;
    sendReport(this.link.receiverId, {
      ...report,
      from: this.link.sessionId,
      workstream: this.link.workstream,
      sentAt: Date.now(),
    });
  }

  private save(link: ReportLink): void {
    this.link = link;
    this.pi.appendEntry(REPORT_LINK_ENTRY_TYPE, link);
  }
}

const HEADLINES: Record<SessionReport["outcome"], string> = {
  finished: "finished its run. Its last answer:",
  failed: "stopped with an error:",
  update: "reports:",
};

function formatReport({ workstream, outcome, text }: SessionReport): string {
  return `The agent in the session on workstream '${workstream}', which you started, ${HEADLINES[outcome]}\n\n${text || "(no text)"}`;
}

/** In the session whose agent started others: passes their reports to the agent. */
export class ReportReceiver {
  private readonly pi: ExtensionAPI;
  private readonly startedAt = Date.now();
  /** When the last run that the agent already knows about ended, by session. */
  private readonly known = new Map<string, number>();
  private isHeld = false;

  constructor(pi: ExtensionAPI) {
    this.pi = pi;
  }

  /** The agent just read the result of this run, so a report of it would only repeat that. */
  markKnown(sessionId: string, endedAt: number | undefined): void {
    if (endedAt !== undefined) this.known.set(sessionId, endedAt);
  }

  /** Keeps reports back while the agent waits for the same sessions. */
  async holdWhile<T>(work: () => Promise<T>): Promise<T> {
    this.isHeld = true;
    try {
      return await work();
    } finally {
      this.isHeld = false;
    }
  }

  deliver(sessionId: string): void {
    if (this.isHeld) return;
    for (const report of takeReports(sessionId)) {
      if (report.endedAt !== undefined && report.endedAt <= (this.known.get(report.from) ?? 0)) continue;
      this.pi.sendMessage(
        { customType: REPORT_MESSAGE_TYPE, content: formatReport(report), display: true, details: report },
        // Between runs. One that came while this session was closed waits for the user's next prompt.
        { deliverAs: "followUp", triggerTurn: report.sentAt >= this.startedAt },
      );
    }
  }
}
