import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { Workstream } from "../core/schema/model.ts";
import { sendReport, takeReports, type SessionReport } from "../core/status/reports.ts";
import { takeReportReceiver } from "../launch/environment.ts";
import type { RunState, SessionStoreSnapshot } from "./session.ts";

const REPORT_LINK_ENTRY_TYPE = "workstream-report-link";
export const REPORT_MESSAGE_TYPE = "workstream-report";
/** Skips what resolves itself, such as a run that continues when a subagent reports back. */
const SETTLE_MS = 3000;
/** How long a completed phase waits for its run to end, so that the report can include the agent's last answer. */
const PHASE_DELAY_MS = 60_000;

/** Kept in the session, so that it survives a reload or a resume. */
interface ReportLink {
  /** The session that was started. A fork copies the entry, but nobody waits for the fork. */
  sessionId: string;
  receiverId: string;
  workstream: string;
}

/** What has been completed, by a key that stays the same when a phase is renamed. */
function listMilestones(ws: Workstream): Map<string, string> {
  const done = ws.phases.filter((p) => p.status === "completed");
  const milestones = new Map(done.map((p) => [p.id, `Phase ${p.numberLabel} — ${p.title}`]));
  if (ws.dirState === "completed" && done.length < ws.phases.length) {
    milestones.set("archived", "The workstream was archived with open phases");
  }
  return milestones;
}

/**
 * In a session that an agent started: tells the session of that agent when
 * `plan.md` shows another phase as completed, and when a run fails.
 */
export class ReportSender {
  private readonly pi: ExtensionAPI;
  private link: ReportLink | undefined;
  private onError: (reason: string) => void = () => {};
  private run: RunState = { status: "idle" };
  /** Failures in a row are one issue. */
  private isFailureReported = false;
  private workstream: Workstream | undefined;
  private reportedMilestones = new Set<string>();
  private pending: { id: string; timer: NodeJS.Timeout } | undefined;

  constructor(pi: ExtensionAPI) {
    this.pi = pi;
  }

  get isLinked(): boolean {
    return this.link !== undefined;
  }

  attach(ctx: ExtensionContext, { boundSlug, workstreams }: Pick<SessionStoreSnapshot, "boundSlug" | "workstreams">): void {
    const sessionId = ctx.sessionManager.getSessionId();
    this.onError = (reason) => ctx.ui.notify(`Could not report to the session that started this one: ${reason}`, "warning");
    const receiverId = takeReportReceiver();
    if (receiverId && boundSlug) {
      this.link = { sessionId, receiverId, workstream: boundSlug };
      this.pi.appendEntry(REPORT_LINK_ENTRY_TYPE, this.link);
    } else {
      const entry = ctx.sessionManager
        .getEntries()
        .findLast((e) => e.type === "custom" && e.customType === REPORT_LINK_ENTRY_TYPE);
      const link = entry?.type === "custom" ? (entry.data as ReportLink) : undefined;
      this.link = link?.sessionId === sessionId ? link : undefined;
    }
    this.workstream = workstreams.find((w) => w.slug === this.link?.workstream);
    this.markMilestonesReported();
  }

  /** Call with every change of the run state. */
  updateRun(run: RunState): void {
    this.run = run;
    if (run.status === "idle" && run.endedAt !== undefined) this.isFailureReported = false;
    this.schedule();
  }

  /** Call when the docs of the workstreams may have changed. */
  updateWorkstreams(workstreams: Workstream[]): void {
    if (!this.link) return;
    // Not found while its folder moves
    this.workstream = workstreams.find((w) => w.slug === this.link?.workstream) ?? this.workstream;
    const current = this.workstream && listMilestones(this.workstream);
    // Completing a phase that was opened again is news.
    for (const key of this.reportedMilestones) if (!current?.has(key)) this.reportedMilestones.delete(key);
    this.schedule();
  }

  /** The agent's own report. It covers the phases that were completed just before. */
  report(text: string): void {
    this.send({ outcome: "update", text });
    this.markMilestonesReported();
    this.schedule();
  }

  /** Sends what is still pending, because the session closes. */
  dispose(): void {
    if (this.pending) this.flush();
    clearTimeout(this.pending?.timer);
  }

  private get hasNewFailure(): boolean {
    return this.run.status === "error" && !this.isFailureReported;
  }

  private listNewMilestones(): string[] {
    if (!this.workstream) return [];
    return [...listMilestones(this.workstream)].filter(([key]) => !this.reportedMilestones.has(key)).map(([, label]) => label);
  }

  private markMilestonesReported(): void {
    this.reportedMilestones = new Set(this.workstream && listMilestones(this.workstream).keys());
  }

  private schedule(): void {
    if (!this.link) return;
    const { endedAt } = this.run;
    const hasNews = this.hasNewFailure || this.listNewMilestones().length > 0;
    const id = hasNews ? `${this.run.status === "error" ? "failed" : "phase"} ${endedAt ?? "running"}` : undefined;
    if (id === this.pending?.id) return;
    clearTimeout(this.pending?.timer);
    this.pending = undefined;
    if (!id) return;
    const timer = setTimeout(() => this.flush(), endedAt === undefined ? PHASE_DELAY_MS : SETTLE_MS);
    timer.unref();
    this.pending = { id, timer };
  }

  private flush(): void {
    this.pending = undefined;
    const { error, result, endedAt } = this.run;
    const { workstream } = this;
    try {
      const milestones = this.listNewMilestones();
      if (workstream && milestones.length > 0) {
        const { completedPhases, totalPhases } = workstream.progress;
        const latest = workstream.latestStatus;
        const lines = [...milestones, `${completedPhases} of ${totalPhases} phases are complete.`];
        if (result) lines.push("", "Its last answer:", result);
        else if (latest) lines.push("", `Latest entry in status.md: ${latest.title}`);
        this.send({ outcome: "phase", text: lines.join("\n"), endedAt: result ? endedAt : undefined });
        this.markMilestonesReported();
      }
      if (this.hasNewFailure) {
        this.send({ outcome: "failed", text: error ?? "", endedAt });
        this.isFailureReported = true;
      }
    } catch (err) {
      // Runs in a timer, where it would end Pi
      this.onError(err instanceof Error ? err.message : String(err));
    }
  }

  private send(report: Pick<SessionReport, "outcome" | "text" | "endedAt">): void {
    if (!this.link) throw new Error("No agent started this session, so there is nobody to report to.");
    sendReport(this.link.receiverId, {
      ...report,
      from: this.link.sessionId,
      workstream: this.link.workstream,
      sentAt: Date.now(),
    });
  }
}

const HEADLINES: Record<SessionReport["outcome"], string> = {
  phase: "completed part of its plan:",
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
