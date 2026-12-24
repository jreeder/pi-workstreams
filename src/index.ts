import { resolve } from "node:path";
import { withFileMutationQueue, type ExtensionAPI, type ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { KeyId } from "@earendil-works/pi-tui";
import { registerWorkstreamCommands } from "./commands.ts";
import {
  formatShortcutHint,
  loadNotifySettings,
  loadWorkstreamUserSettings,
} from "./core/config.ts";
import { recordProject } from "./core/projects.ts";
import { linkShellCommand } from "./launch/link.ts";
import { notifyThroughTerminal, notifyWithCommand, type Notification } from "./launch/notify.ts";
import { findHost } from "./mux/host.ts";
import { setHostMutationRunner } from "./core/schema/writer.ts";
import { SessionNotifier } from "./state/notifier.ts";
import { receiveMessages } from "./state/prompts.ts";
import { REPORT_MESSAGE_TYPE, ReportReceiver, ReportSender } from "./state/reports.ts";
import {
  suggestWorkstreamForWorkspace,
  WorkstreamSessionStore,
} from "./state/session.ts";
import { watchSubagents } from "./state/subagents.ts";
import { registerWorkstreamTool } from "./tools.ts";
import type { IssueTrackerAdapter } from "./core/trackers/types.ts";
import { openAllProjectsDashboard } from "./ui/all-projects.ts";
import { openWorkstreamDashboard } from "./ui/overlay.ts";
import { SubagentProgramStatus } from "./ui/program-status.ts";
import { registerWorkstreamEntryRenderers } from "./ui/renderers.ts";
import { applyWorkstreamStatusAndTitle } from "./ui/status.ts";
import { WorkstreamWidgetController } from "./ui/widget.ts";

/** What terminals send on their own: losing focus, and answers to queries. */
const NOT_FROM_USER = /^\x1b(?:\[O$|\[\?|[\]P_])/;

export default function workstreamsExtension(pi: ExtensionAPI): void {
  setHostMutationRunner(withFileMutationQueue);
  const userSettings = loadWorkstreamUserSettings();
  const dashboardShortcutHint = formatShortcutHint(userSettings.shortcuts.dashboard);
  const toggleWidgetShortcutHint = formatShortcutHint(userSettings.shortcuts.toggleWidget);

  const store = new WorkstreamSessionStore();
  const widget = new WorkstreamWidgetController(store, toggleWidgetShortcutHint);
  let currentCtx: ExtensionContext | undefined;
  let stopWatchingInput: (() => void) | undefined;
  let stopNotifying: (() => void) | undefined;

  const refreshUi = (ctx?: ExtensionContext) => {
    const activeCtx = ctx ?? currentCtx;
    if (!activeCtx || !activeCtx.hasUI) return;
    const snap = store.getSnapshot();
    widget.setUICtx(activeCtx.ui, snap.config?.widgetPlacement ?? "belowEditor");
    applyWorkstreamStatusAndTitle(activeCtx, store, snap);
    widget.update();
  };

  store.subscribe(() => {
    refreshUi();
  });

  const startNotifying = () => {
    const { events, command } = loadNotifySettings();
    if (events.size === 0) return;
    const { manager } = findHost();
    // They notify the user themselves, from the status that Pi reports to them.
    if (manager === "herdr" || manager === "rex") return;
    const onError = (reason: string) => currentCtx?.ui.notify(`Could not show a notification: ${reason}`, "warning");
    const show = (notification: Notification) => {
      if (command) notifyWithCommand(notification, command, onError);
      else notifyThroughTerminal(notification, manager === "tmux").catch((err: Error) => onError(err.message));
    };
    const notifier = new SessionNotifier({ events, show });
    // Not ctx.ui.onTerminalInput: in fullscreen mode, Pi keeps focus events to itself.
    const onInput = (data: Buffer | string) => notifier.handleInput(String(data));
    process.stdin.on("data", onInput);
    store.onCardChange = (card) => notifier.update(card);
    stopNotifying = () => {
      process.stdin.off("data", onInput);
      // Listening made it flow. Without Pi's own listener, that would keep the process alive.
      if (process.stdin.listenerCount("data") === 0) process.stdin.pause();
      store.onCardChange = undefined;
      notifier.dispose();
    };
  };

  // Allow other extensions to register custom issue tracker adapters via pi.events
  pi.events.on("workstreams:register-tracker", (payload: unknown) => {
    if (payload && typeof payload === "object" && "id" in payload && "getIssue" in payload) {
      store.trackers.register(payload as IssueTrackerAdapter);
    }
  });

  const programStatus = new SubagentProgramStatus();
  const subagents = watchSubagents(pi.events, (running) => {
    store.setSubagentsRunning(running);
    programStatus.setSubagentsRunning(running);
  });

  // CLI flag: `pi --workstream <slug>`
  pi.registerFlag("workstream", {
    description: "Bind this Pi session to a workstream slug on startup",
    type: "string",
  });

  // Register tool, commands, entry renderers
  const reportSender = new ReportSender(pi);
  const reportReceiver = new ReportReceiver(pi);
  store.onRunState = (state) => reportSender.updateRun(state);
  store.subscribe((snap) => reportSender.updateWorkstreams(snap.workstreams));
  registerWorkstreamTool(pi, store, { sender: reportSender, receiver: reportReceiver });
  registerWorkstreamCommands(pi, store);
  registerWorkstreamEntryRenderers(pi);
  receiveMessages(pi, reportReceiver);

  // Keyboard shortcuts (configurable via settings.json "workstreams.shortcuts" or .pi/workstreams.json)
  if (userSettings.shortcuts.dashboard) {
    pi.registerShortcut(userSettings.shortcuts.dashboard as KeyId, {
      description: "Open Workstreams dashboard",
      handler: async (ctx) => {
        currentCtx = ctx;
        await openWorkstreamDashboard(pi, store, ctx);
      },
    });
  }

  if (userSettings.shortcuts.toggleWidget) {
    pi.registerShortcut(userSettings.shortcuts.toggleWidget as KeyId, {
      description: "Toggle Workstream progress widget expanded/collapsed",
      handler: (ctx) => {
        currentCtx = ctx;
        if (!store.getSnapshot().activeWorkstream) {
          const openHint = dashboardShortcutHint ? `Press ${dashboardShortcutHint} or run /ws.` : "Run /ws.";
          ctx.ui.notify(`No workstream bound. ${openHint}`, "info");
          return;
        }
        widget.toggleExpanded();
      },
    });
  }

  // Skipped if the user already gave this key to one of the others.
  const { allProjects, dashboard, toggleWidget } = userSettings.shortcuts;
  if (allProjects && allProjects !== dashboard && allProjects !== toggleWidget) {
    pi.registerShortcut(allProjects as KeyId, {
      description: "Open the dashboard of all projects",
      handler: openAllProjectsDashboard,
    });
  }

  // Lifecycle: session start / reload / resume / fork
  pi.on("session_start", async (event, ctx) => {
    currentCtx = ctx;
    const project = store.discover(ctx.cwd);
    if (project) recordProject(project);
    store.reconstructFromBranch(ctx);
    store.pruneExitedCards();

    // Apply CLI --workstream flag on initial startup if not already bound
    const flagSlug = pi.getFlag("workstream");
    if (typeof flagSlug === "string" && flagSlug.trim().length > 0 && !store.getSnapshot().boundSlug) {
      try {
        store.bind(pi, flagSlug.trim());
      } catch (err) {
        if (ctx.hasUI) {
          ctx.ui.notify(
            `--workstream '${flagSlug}': ${err instanceof Error ? err.message : String(err)}`,
            "warning",
          );
        }
      }
    }

    reportSender.attach(ctx, store.getSnapshot());
    store.reportsBack = reportSender.isLinked;

    refreshUi(ctx);
    if (ctx.mode === "tui") {
      programStatus.attach(ctx.ui);
      stopWatchingInput = ctx.ui.onTerminalInput((data) => {
        if (!NOT_FROM_USER.test(data)) store.markSeen();
        return undefined;
      });
      try {
        startNotifying();
      } catch (err) {
        ctx.ui.notify(err instanceof Error ? err.message : String(err), "warning");
      }
    }
    // Subagents survive a reload or a resumed session.
    subagents.refresh();

    if (ctx.hasUI) {
      try {
        const link = linkShellCommand();
        if (link) ctx.ui.notify(`Linked the ws shell command to ${link}. Run ws in a terminal to see all workstreams.`, "info");
      } catch (err) {
        ctx.ui.notify(`Could not link the ws shell command: ${err instanceof Error ? err.message : String(err)}`, "warning");
      }
    }

    // Resolve current git branch for presence metadata & startup workstream suggestion
    const snap = store.getSnapshot();
    if (snap.config) {
      let gitBranch: string | undefined;
      try {
        const res = await pi.exec("git", ["branch", "--show-current"], { cwd: ctx.cwd, timeout: 1500 });
        if (res.code === 0) gitBranch = res.stdout.trim() || undefined;
      } catch {
        // Not a git repo or git unavailable
      }
      store.setSessionContext(ctx, gitBranch);

      // Non-intrusive branch/worktree auto-suggestion on fresh startup when unbound
      if (event.reason === "startup" && ctx.hasUI && !store.getSnapshot().boundSlug) {
        const suggested = suggestWorkstreamForWorkspace(store.getSnapshot().workstreams, ctx.cwd, gitBranch);
        if (suggested) {
          const openHint = dashboardShortcutHint ? ` or ${dashboardShortcutHint}` : "";
          ctx.ui.notify(
            `Detected matching workstream '${suggested.slug}' — run '/ws use ${suggested.slug}'${openHint} to bind.`,
            "info",
          );
        }
      }
    }
  });

  pi.on("session_tree", async (_event, ctx) => {
    currentCtx = ctx;
    store.reconstructFromBranch(ctx, { pi });
    refreshUi(ctx);
  });

  pi.on("session_compact", async (event, ctx) => {
    currentCtx = ctx;
    store.markCompacted(event.compactionEntry.id);
    store.setSessionContext(ctx);
    refreshUi(ctx);
  });

  pi.on("session_shutdown", async () => {
    widget.clear();
    stopWatchingInput?.();
    stopNotifying?.();
    subagents.dispose();
    programStatus.dispose();
    reportSender.dispose();
    store.dispose();
    currentCtx = undefined;
  });

  // Cache-safe context injection: append-only tail custom message on bind/switch/compaction only.
  // Never modifies `event.systemPromptOptions` so prompt cache prefixes remain untouched.
  // Fires for user turns and for post-compaction continuation messages (e.g. pi-context's
  // `pi-context` follow-up) so the model regains workstream awareness immediately.
  pi.on("before_agent_start", async (event, ctx) => {
    currentCtx = ctx;
    if (event.messageType === "user") store.setActivity(event.prompt);
    else if (event.message.customType === REPORT_MESSAGE_TYPE) store.setActivity("Report from another session");
    const isPiContextContinuation =
      event.messageType === "custom" &&
      event.message?.customType === "pi-context";
    if (event.messageType !== "user" && !isPiContextContinuation) return undefined;
    const notice = store.consumePendingTailNotice();
    if (!notice) return undefined;
    return { message: notice };
  });

  // Status card: what this session is doing, for dashboards in other processes
  let lastRunError: string | undefined;
  let lastRunResult: string | undefined;
  pi.on("agent_start", async () => {
    store.startRun();
  });
  pi.on("turn_end", async (_event, ctx) => {
    store.setSessionContext(ctx);
  });
  pi.on("agent_end", async (event) => {
    const lastAssistant = event.messages.findLast((m) => m.role === "assistant");
    lastRunError = lastAssistant?.stopReason === "error" ? lastAssistant.errorMessage?.trim() || "Unknown error" : undefined;
    lastRunResult = lastAssistant?.content
      ?.flatMap((c) => (c.type === "text" ? [c.text] : []))
      .join("\n")
      .trim();
  });
  // Not agent_end: Pi can still retry or compact and continue after it.
  pi.on("agent_settled", async (event) => {
    store.endRun({ error: lastRunError, result: lastRunResult || undefined, aborted: event.aborted });
    subagents.refresh();
  });
  pi.on("ui_prompt_start", async (event) => {
    store.startWaiting(event);
  });
  pi.on("ui_prompt_end", async () => {
    store.stopWaiting();
  });
  pi.on("session_info_changed", async (_event, ctx) => {
    store.setSessionContext(ctx);
  });
  pi.on("model_select", async (_event, ctx) => {
    store.setSessionContext(ctx);
  });

  // Auto-refresh workstream state when built-in edit/write modifies files
  pi.on("tool_result", async (event, ctx) => {
    currentCtx = ctx;
    if (event.toolName === "write" || event.toolName === "edit") {
      const input = event.input as { path?: unknown } | undefined;
      if (typeof input?.path === "string" && input.path.length > 0) {
        const cleaned = input.path.startsWith("@") ? input.path.slice(1) : input.path;
        store.recordFileTouch(resolve(ctx.cwd, cleaned));
      }
    }
  });
}

// Re-export core types & helpers for programmatic consumers and tests
export * from "./core/index.ts";
export * from "./state/session.ts";
export { renderProgressBar, renderWorkstreamWidgetLines, WorkstreamWidgetController } from "./ui/widget.ts";
export { formatFooterBadge, formatTerminalTitle } from "./ui/status.ts";
