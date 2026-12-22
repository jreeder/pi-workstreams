import type { DriftIssue, Workstream } from "./model.ts";

export interface ValidationContext {
  rawContext: string | null;
  rawPlan: string | null;
  rawHandoff: string | null;
  hasManagedOverview: boolean;
}

function hasHeading(markdown: string, pattern: RegExp): boolean {
  return pattern.test(markdown.replace(/\r\n/g, "\n"));
}

function highestMentionedPhase(text: string | undefined): number | null {
  if (!text) return null;
  const matches = [...text.matchAll(/\bphases?\s+(\d+)(?:\s*[–—-]\s*(\d+))?/gi)];
  if (matches.length === 0) return null;
  let max = -1;
  for (const m of matches) {
    const a = Number(m[1]);
    const b = m[2] ? Number(m[2]) : a;
    if (a > max) max = a;
    if (b > max) max = b;
  }
  return max >= 0 ? max : null;
}

export function validateWorkstream(ws: Workstream, ctx: ValidationContext): DriftIssue[] {
  const issues: DriftIssue[] = [];

  // 1. Required files
  if (!ws.files.hasContext) {
    issues.push({
      code: "missing_context",
      severity: "error",
      file: "context.md",
      message: "Missing context.md",
      fixable: true,
    });
  }
  if (!ws.files.hasPlan) {
    issues.push({
      code: "missing_plan",
      severity: "error",
      file: "plan.md",
      message: "Missing plan.md",
      fixable: true,
    });
  }
  if (!ws.files.hasStatus) {
    issues.push({
      code: "missing_status",
      severity: "warning",
      file: "status.md",
      message: "Missing status.md",
      fixable: true,
    });
  }

  // 2. Active README index membership
  if (ws.dirState === "active" && !ws.indexedInActiveReadme) {
    issues.push({
      code: "not_indexed",
      severity: "warning",
      file: "active/README.md",
      message: `Workstream '${ws.slug}' is not listed in active/README.md`,
      fixable: true,
    });
  }

  // 3. Schema version notice for legacy workstreams
  if (ws.schemaVersion === "legacy") {
    issues.push({
      code: "legacy_schema",
      severity: "info",
      file: "plan.md",
      message: "Legacy Markdown format (run /ws migrate to add workstream/v1 frontmatter & managed overview)",
      fixable: true,
    });
  }

  // 4. Canonical v1 required sections
  if (ws.schemaVersion === "workstream/v1") {
    if (ctx.rawContext) {
      if (!hasHeading(ctx.rawContext, /^##\s+Goal\s*&\s*Scope\b/im)) {
        issues.push({
          code: "missing_section",
          severity: "warning",
          file: "context.md",
          message: "Missing canonical section '## Goal & Scope'",
        });
      }
      if (!hasHeading(ctx.rawContext, /^##\s+Decisions\b/im)) {
        issues.push({
          code: "missing_section",
          severity: "info",
          file: "context.md",
          message: "Missing canonical section '## Decisions'",
        });
      }
      if (!hasHeading(ctx.rawContext, /^##\s+Constraints\b/im)) {
        issues.push({
          code: "missing_section",
          severity: "info",
          file: "context.md",
          message: "Missing canonical section '## Constraints'",
        });
      }
    }
    if (ctx.rawPlan && !ctx.hasManagedOverview) {
      issues.push({
        code: "missing_managed_overview",
        severity: "info",
        file: "plan.md",
        message: "plan.md lacks managed <!-- workstream:phase-overview:begin/end --> markers",
        fixable: true,
      });
    }
    if (ctx.rawHandoff && !hasHeading(ctx.rawHandoff, /^##\s+Exact Next Action\b/im)) {
      issues.push({
        code: "missing_section",
        severity: "warning",
        file: "handoff.md",
        message: "Missing canonical section '## Exact Next Action'",
      });
    }
  }

  // 5. Cross-file date drift (context.md lagging behind plan.md or status.md)
  const latestActivityDate = [ws.planUpdated, ws.latestStatus?.date]
    .filter((d): d is string => Boolean(d))
    .sort((a, b) => a.localeCompare(b))
    .at(-1);

  if (ws.contextUpdated && latestActivityDate && ws.contextUpdated < latestActivityDate) {
    issues.push({
      code: "context_date_stale",
      severity: "warning",
      file: "context.md",
      message: `context.md last updated ${ws.contextUpdated}, behind plan/status (${latestActivityDate})`,
      fixable: true,
    });
  }

  // 6. Cross-file phase status drift (e.g., context.md mentions Phase 2 while plan.md mentions Phase 6)
  const ctxPhaseNum = highestMentionedPhase(ws.contextStatusText);
  const planPhaseNum = highestMentionedPhase(ws.planStatusText);
  if (ctxPhaseNum !== null && planPhaseNum !== null && ctxPhaseNum < planPhaseNum) {
    issues.push({
      code: "context_status_stale",
      severity: "warning",
      file: "context.md",
      message: `context.md status mentions Phase ${ctxPhaseNum} while plan.md reports Phase ${planPhaseNum}`,
      fixable: true,
    });
  }

  // 7. Phase heading/table claims complete while checkboxes remain unchecked
  for (const phase of ws.phases) {
    if (
      phase.source === "section" &&
      phase.status === "completed" &&
      phase.totalCount > 0 &&
      phase.doneCount < phase.totalCount
    ) {
      issues.push({
        code: "phase_checkbox_mismatch",
        severity: "warning",
        file: "plan.md",
        message: `Phase ${phase.numberLabel} (${phase.title}) marked complete with ${phase.totalCount - phase.doneCount} unchecked item(s)`,
      });
    }
  }

  // 8. All tasks & phases complete in active/ directory
  if (
    ws.dirState === "active" &&
    ws.lifecycle === "active" &&
    ws.progress.totalPhases > 0 &&
    ws.progress.completedPhases === ws.progress.totalPhases &&
    (ws.progress.totalTasks === 0 || ws.progress.doneTasks === ws.progress.totalTasks)
  ) {
    issues.push({
      code: "ready_to_archive",
      severity: "info",
      file: "plan.md",
      message: "All phases/tasks are complete — consider syncing lifecycle to 'ready-to-archive' or archiving",
      fixable: true,
    });
  }

  return issues;
}

export function countWarningOrErrorDrift(ws: Workstream): number {
  return ws.drift.filter((d) => d.severity === "error" || d.severity === "warning").length;
}
