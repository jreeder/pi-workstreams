import { existsSync } from "node:fs";
import type { ExtensionAPI, ExtensionCommandContext } from "@earendil-works/pi-coding-agent";
import type { AutocompleteItem } from "@earendil-works/pi-tui";
import { buildDefaultConfigForRoot, saveProjectWorkstreamsRoot, slugify } from "./core/config.ts";
import { countWarningOrErrorDrift } from "./core/schema/validator.ts";
import {
  appendStatusLog,
  createWorkstream,
  importRemoteChildrenToWorkstream,
  initWorkstreamsRoot,
  linkIssueToWorkstream,
  migrateWorkstreamToV1,
  reconcileRemoteDoneTasks,
  syncWorkstreamDocs,
} from "./core/schema/writer.ts";
import { formatPresenceLabel } from "./core/presence.ts";
import { buildReviewPrompt, describeReviewComments, readReviewComments } from "./core/review.ts";
import type { WorkstreamSessionStore } from "./state/session.ts";
import { draftStatusComment, type TrackerRuntime } from "./core/trackers/types.ts";
import { openAllProjectsDashboard, openSidePaneFromPi } from "./ui/all-projects.ts";
import { archiveAndCleanUp, describeArchive } from "./ui/archive.ts";
import { userDialogs } from "./ui/dialogs.ts";
import { openWorkstreamDashboard } from "./ui/overlay.ts";
import { startFromPi } from "./ui/start.ts";

const SUBCOMMANDS: Array<{ value: string; description: string }> = [
  { value: "all", description: "Open the dashboard of all projects on this machine" },
  { value: "side", description: "Open the dashboard of all projects in a narrow pane next to this session" },
  { value: "use", description: "Bind session to a workstream slug" },
  { value: "start", description: "Open a workstream in its own Pi session: start <slug> [task]" },
  { value: "off", description: "Detach session from active workstream" },
  { value: "new", description: "Create a new canonical workstream (supports --from <ISSUE>)" },
  { value: "root", description: "Set the workstreams root folder (saves to .pi/workstreams.json)" },
  { value: "init", description: "Initialize a workstreams root folder in this repo" },
  { value: "log", description: "Append a dated progress entry to status.md" },
  { value: "sync", description: "Reconcile plan/context/handoff/index headers & overview" },
  { value: "lint", description: "Validate active workstream format & cross-file drift" },
  { value: "review", description: "Send your review comments in the workstream's documents to the agent" },
  { value: "migrate", description: "Upgrade a legacy workstream to canonical workstream/v1" },
  { value: "handoff", description: "Ask the agent to refresh handoff.md & sync docs" },
  { value: "archive", description: "Move active workstream to completed/" },
  { value: "link", description: "Link a remote issue ID to the bound workstream" },
  { value: "pull", description: "Pull linked tracker statuses and check drift" },
  { value: "reconcile", description: "Apply cached tracker drift (check remote-Done tasks, import unlinked Epic children)" },
  { value: "publish", description: "Draft, edit, and post a status comment to linked issue" },
  { value: "issue", description: "Create a linked remote follow-up issue" },
  { value: "who", description: "Show active Pi sessions and side-agents bound to workstreams" },
];

function buildCommandTrackerRuntime(pi: ExtensionAPI, ctx: ExtensionCommandContext): TrackerRuntime {
  return {
    cwd: ctx.cwd,
    exec: async (command, args, opts) => {
      const res = await pi.exec(command, args, {
        cwd: opts?.cwd ?? ctx.cwd,
        signal: opts?.signal,
        timeout: opts?.timeout,
      });
      return {
        stdout: res.stdout,
        stderr: res.stderr,
        code: res.code,
        killed: res.killed,
      };
    },
    availableToolNames: () => pi.getAllTools().map((t) => t.name),
  };
}

function sendOrQueueAgentPrompt(pi: ExtensionAPI, ctx: ExtensionCommandContext, prompt: string): void {
  if (ctx.isIdle()) {
    pi.sendUserMessage(prompt);
  } else {
    pi.sendUserMessage(prompt, { deliverAs: "followUp" });
  }
}

export function registerWorkstreamCommands(pi: ExtensionAPI, store: WorkstreamSessionStore): void {
  pi.registerCommand("ws", {
    description: "Workstream dashboard & commands (/ws [all|use|start|off|new|root|init|log|sync|lint|review|migrate|handoff|archive|link|pull|reconcile|publish|issue|who])",
    getArgumentCompletions(argumentPrefix: string): AutocompleteItem[] | null {
      const parts = argumentPrefix.split(/\s+/);
      const snap = store.getSnapshot();
      if (parts.length <= 1) {
        const prefix = (parts[0] ?? "").toLowerCase();
        return SUBCOMMANDS.filter((s) => s.value.startsWith(prefix)).map((s) => ({
          value: s.value,
          label: s.value,
          description: s.description,
        }));
      }
      const sub = (parts[0] ?? "").toLowerCase();
      if (
        sub === "use" ||
        sub === "start" ||
        sub === "archive" ||
        sub === "migrate" ||
        sub === "lint" ||
        sub === "review" ||
        sub === "sync" ||
        sub === "reconcile"
      ) {
        const slugPrefix = (parts[1] ?? "").toLowerCase();
        const candidates = snap.workstreams.filter((w) =>
          sub === "archive" || sub === "start" ? w.dirState === "active" : true,
        );
        return candidates
          .filter((w) => w.slug.toLowerCase().startsWith(slugPrefix))
          .map((w) => ({
            value: `${sub} ${w.slug}`,
            label: w.slug,
            description: `${w.dirState}/${w.lifecycle} · ${w.progress.doneTasks}/${w.progress.totalTasks}`,
          }));
      }
      return null;
    },

    async handler(rawArgs: string, ctx: ExtensionCommandContext): Promise<void> {
      const dialogs = userDialogs(pi, ctx.ui);
      const trimmed = rawArgs.trim();
      if (store.getSnapshot().config) {
        store.refreshFromDisk(false);
      } else {
        store.discover(ctx.cwd);
      }

      if (!trimmed) {
        await openWorkstreamDashboard(pi, store, ctx);
        return;
      }

      const spaceIdx = trimmed.indexOf(" ");
      const sub = (spaceIdx === -1 ? trimmed : trimmed.slice(0, spaceIdx)).toLowerCase();
      const rest = spaceIdx === -1 ? "" : trimmed.slice(spaceIdx + 1).trim();

      switch (sub) {
        case "all": {
          await openAllProjectsDashboard(ctx);
          return;
        }

        case "side": {
          openSidePaneFromPi(ctx);
          return;
        }

        case "root": {
          let rootInput = rest;
          if (!rootInput) {
            const currentRoot = store.getSnapshot().config?.root ?? "workstreams";
            const entered = await dialogs.input(
              "Workstreams root folder (relative to cwd or absolute):",
              currentRoot,
            );
            if (!entered?.trim()) return;
            rootInput = entered.trim();
          }
          const saved = saveProjectWorkstreamsRoot(ctx.cwd, rootInput);
          if (!existsSync(saved.config.root)) {
            const createNow = await dialogs.confirm(
              `Create '${saved.config.root}'?`,
              "Folder does not exist yet. Initialize active/, completed/, and active/README.md?",
            );
            if (createNow) {
              await initWorkstreamsRoot(saved.config);
            }
          }
          store.setConfig(saved.config);
          ctx.ui.notify(
            `Workstreams root set to ${saved.config.root} (saved in ${saved.configPath})`,
            "info",
          );
          return;
        }

        case "init": {
          const rootDir = rest || `${ctx.cwd}/project_docs/workstreams`;
          const saved = saveProjectWorkstreamsRoot(ctx.cwd, rootDir);
          await initWorkstreamsRoot(saved.config);
          store.setConfig(saved.config);
          ctx.ui.notify(
            `Initialized workstreams root at ${saved.config.root} (saved in ${saved.configPath})`,
            "info",
          );
          return;
        }

        case "start": {
          const [slug = "", ...task] = rest.split(" ");
          if (!slug) {
            ctx.ui.notify("Usage: /ws start <slug> [task]", "warning");
            return;
          }
          await startFromPi(pi, store, ctx, slug, task.join(" ").trim() || undefined);
          return;
        }

        case "off":
        case "detach":
        case "none": {
          store.bind(pi, null);
          ctx.ui.notify("Detached session from active workstream", "info");
          return;
        }

        case "use":
        case "bind":
        case "switch": {
          const snap = store.getSnapshot();
          if (!snap.config) {
            ctx.ui.notify("No workstreams directory found. Run `/ws init` or `/ws new <slug>`.", "warning");
            return;
          }
          let chosenSlug = rest;
          if (!chosenSlug) {
            const active = snap.workstreams.filter((w) => w.dirState === "active");
            if (active.length === 0) {
              ctx.ui.notify("No active workstreams found. Run `/ws new <slug>`.", "info");
              return;
            }
            const labels = active.map(
              (w) => `${w.slug}  (${w.lifecycle} · ${w.progress.doneTasks}/${w.progress.totalTasks})`,
            );
            const pick = await dialogs.select("Bind session to workstream:", labels);
            if (!pick) return;
            chosenSlug = pick.split(/\s+/)[0] ?? "";
          }
          try {
            const ws = store.bind(pi, chosenSlug);
            if (ws) {
              ctx.ui.notify(`Bound session to ${ws.slug}`, "info");
            }
          } catch (err) {
            ctx.ui.notify(err instanceof Error ? err.message : String(err), "error");
          }
          return;
        }

        case "new":
        case "create": {
          const fromMatch = rest.match(/--from\s+(\S+)/);
          const fromIssueId = fromMatch?.[1];
          const remainingArg = rest.replace(/--from\s+\S+/, "").trim();

          if (fromIssueId) {
            // Delegate tracker-seeded creation through the agent tool when Jira/MCP may be needed,
            // or run directly for CLI adapters (`gh` / `glab`).
            const runtime = buildCommandTrackerRuntime(pi, ctx);
            const adapter = store.trackers.resolveAdapter(fromIssueId, store.getSnapshot().config?.tracker);
            if (adapter?.id === "jira") {
              sendOrQueueAgentPrompt(
                pi,
                ctx,
                `Use the \`workstream\` tool with action="create" and issueId="${fromIssueId}"${remainingArg ? ` and slug="${remainingArg}"` : ""} to seed a canonical workstream from this Jira issue.`,
              );
              ctx.ui.notify(`Queued workstream creation from ${fromIssueId} via agent tool`, "info");
              return;
            }
            try {
              let cfg = store.getSnapshot().config;
              if (!cfg) {
                cfg = buildDefaultConfigForRoot(`${ctx.cwd}/project_docs/workstreams`, ctx.cwd);
                await initWorkstreamsRoot(cfg);
                store.setConfig(cfg);
              }
              const remote = await store.trackers.fetchSingleIssue(fromIssueId, cfg.tracker, runtime, cfg.root);
              const slug = slugify(remainingArg || `${remote.id}-${remote.title}`);
              const created = await createWorkstream(cfg, {
                slug,
                title: remote.title,
                goal: remote.description?.split("\n\n")[0],
                tracker: { provider: remote.provider, parent: remote.id, url: remote.url },
                links: [{ id: remote.id, role: "epic", url: remote.url, title: remote.title }],
              });
              store.bind(pi, created.slug);
              ctx.ui.notify(`Created & bound ${created.slug} from ${remote.id}`, "info");
            } catch (err) {
              ctx.ui.notify(err instanceof Error ? err.message : String(err), "error");
            }
            return;
          }

          let slugInput = remainingArg;
          if (!slugInput) {
            const entered = await dialogs.input("New workstream slug (kebab-case):", "my-feature-stream");
            if (!entered?.trim()) return;
            slugInput = entered.trim();
          }
          const slug = slugify(slugInput);
          if (!slug) {
            ctx.ui.notify(`Invalid slug: ${slugInput}`, "error");
            return;
          }
          const goal = await dialogs.input("Goal / scope (1 sentence, optional):", "");

          let cfg = store.getSnapshot().config;
          if (!cfg) {
            cfg = buildDefaultConfigForRoot(`${ctx.cwd}/project_docs/workstreams`, ctx.cwd);
            await initWorkstreamsRoot(cfg);
            store.setConfig(cfg);
          }
          try {
            const created = await createWorkstream(cfg, {
              slug,
              goal: goal?.trim() || undefined,
            });
            store.bind(pi, created.slug);
            ctx.ui.notify(`Created & bound canonical workstream '${created.slug}'`, "info");
          } catch (err) {
            ctx.ui.notify(err instanceof Error ? err.message : String(err), "error");
          }
          return;
        }

        case "log": {
          const ws = store.getSnapshot().activeWorkstream;
          if (!ws) {
            ctx.ui.notify("Bind a workstream first (`/ws use <slug>`).", "warning");
            return;
          }
          let note = rest;
          if (!note) {
            const entered = await dialogs.input(`Log status entry to ${ws.slug}/status.md:`, "Headline — what changed");
            if (!entered?.trim()) return;
            note = entered.trim();
          }
          await appendStatusLog(ws, { title: note, completed: note });
          store.clearUnsyncedCounter();
          store.refreshFromDisk(true);
          ctx.ui.notify(`Logged status entry to ${ws.slug}/status.md`, "info");
          return;
        }

        case "sync": {
          const snap = store.getSnapshot();
          const ws = rest && snap.config
            ? snap.workstreams.find((w) => w.slug === rest) ?? null
            : snap.activeWorkstream;
          if (!snap.config || !ws) {
            ctx.ui.notify("No workstream selected to sync.", "warning");
            return;
          }
          const result = await syncWorkstreamDocs(snap.config, ws);
          store.clearUnsyncedCounter();
          store.refreshFromDisk(true);
          ctx.ui.notify(
            `Synced ${ws.slug} (${result.updatedFiles.join(", ")}) — ${countWarningOrErrorDrift(result.workstream)} warning(s)`,
            "info",
          );
          return;
        }

        case "lint":
        case "validate": {
          const snap = store.getSnapshot();
          const ws = rest && snap.config
            ? snap.workstreams.find((w) => w.slug === rest) ?? null
            : snap.activeWorkstream;
          if (!ws) {
            ctx.ui.notify("No workstream selected to validate.", "warning");
            return;
          }
          const comments = readReviewComments(ws);
          const findings = [
            ...ws.drift.map((d) => `[${d.severity}] ${d.file}: ${d.message}`),
            ...comments.map((c) => `[review] ${c.file}:${c.line}: ${c.text}`),
          ];
          if (findings.length === 0) {
            ctx.ui.notify(`${ws.slug} (${ws.schemaVersion}): clean — 0 findings`, "info");
            return;
          }
          ctx.ui.notify(`${ws.slug}: ${findings.length} finding(s)\n${findings.join("\n")}`, "warning");
          return;
        }

        case "review": {
          const snap = store.getSnapshot();
          const ws = rest ? snap.workstreams.find((w) => w.slug === rest) : snap.activeWorkstream;
          if (!ws) {
            ctx.ui.notify(rest ? `Workstream "${rest}" not found.` : "Bind a workstream first (`/ws use <slug>`).", "warning");
            return;
          }
          const comments = readReviewComments(ws);
          if (comments.length === 0) {
            ctx.ui.notify(`${ws.slug} has no review comments. Write them in its files as <!-- review: your comment -->`, "info");
            return;
          }
          try {
            const prompt = buildReviewPrompt(ws, comments, ctx.cwd);
            // A prompt from the settings can be a Pi prompt template.
            pi.sendUserMessage(prompt, { deliverAs: "followUp", expandPromptTemplates: true });
            ctx.ui.notify(`Sent ${describeReviewComments(comments)} to the agent`, "info");
          } catch (err) {
            ctx.ui.notify(err instanceof Error ? err.message : String(err), "error");
          }
          return;
        }

        case "migrate": {
          const snap = store.getSnapshot();
          const ws = rest && snap.config
            ? snap.workstreams.find((w) => w.slug === rest) ?? null
            : snap.activeWorkstream;
          if (!snap.config || !ws) {
            ctx.ui.notify("No workstream selected to migrate.", "warning");
            return;
          }
          const ok = await dialogs.confirm(
            `Migrate '${ws.slug}' to workstream/v1?`,
            "Adds YAML frontmatter and managed Phase Overview markers while preserving existing prose.",
          );
          if (!ok) return;
          const res = await migrateWorkstreamToV1(snap.config, ws);
          store.refreshFromDisk(true);
          ctx.ui.notify(`Migrated ${ws.slug} (${res.migratedFiles.join(", ")})`, "info");
          return;
        }

        case "handoff": {
          const ws = store.getSnapshot().activeWorkstream;
          if (!ws) {
            ctx.ui.notify("Bind a workstream first (`/ws use <slug>`).", "warning");
            return;
          }
          sendOrQueueAgentPrompt(
            pi,
            ctx,
            `Refresh the workstream docs for \`${ws.slug}\`: update \`handoff.md\` via \`workstream({ action: "handoff", ... })\`, append a concise milestone entry to \`status.md\` via \`workstream({ action: "log", ... })\` if work occurred, and run \`workstream({ action: "sync" })\` so all headers and \`active/README.md\` match current git state.`,
          );
          ctx.ui.notify(`Requested agent doc refresh & handoff for ${ws.slug}`, "info");
          return;
        }

        case "archive": {
          const snap = store.getSnapshot();
          const ws = rest && snap.config
            ? snap.workstreams.find((w) => w.slug === rest) ?? null
            : snap.activeWorkstream;
          if (!snap.config || !ws) {
            ctx.ui.notify("No workstream selected to archive.", "warning");
            return;
          }
          const ok = await dialogs.confirm(
            `Archive '${ws.slug}'?`,
            describeArchive(snap.config, ws),
          );
          if (!ok) return;
          try {
            const { outcome } = await archiveAndCleanUp(pi, store, snap.config, ws);
            ctx.ui.notify(outcome, "info");
          } catch (err) {
            ctx.ui.notify(err instanceof Error ? err.message : String(err), "error");
          }
          return;
        }

        case "link": {
          const snap = store.getSnapshot();
          const ws = snap.activeWorkstream;
          if (!snap.config || !ws) {
            ctx.ui.notify("Bind a workstream first (`/ws use <slug>`).", "warning");
            return;
          }
          let issueId = rest;
          if (!issueId) {
            const entered = await dialogs.input("Issue ID to link (e.g. PROJ-412 or owner/repo#42):", "");
            if (!entered?.trim()) return;
            issueId = entered.trim();
          }
          const adapter = store.trackers.resolveAdapter(issueId, ws.tracker);
          await linkIssueToWorkstream(snap.config, ws, {
            issue: { id: issueId, role: ws.tracker?.parent ? "tracks" : "epic" },
            tracker: adapter ? { provider: adapter.id } : undefined,
            setAsParent: !ws.tracker?.parent,
          });
          store.refreshFromDisk(true);
          ctx.ui.notify(`Linked ${issueId} to ${ws.slug}`, "info");
          return;
        }

        case "pull": {
          const ws = store.getSnapshot().activeWorkstream;
          if (!ws) {
            ctx.ui.notify("Bind a workstream first (`/ws use <slug>`).", "warning");
            return;
          }
          if (ws.tracker?.provider === "jira") {
            sendOrQueueAgentPrompt(
              pi,
              ctx,
              `Run \`workstream({ action: "pull", slug: "${ws.slug}" })\` to refresh linked Jira issues via the MCP bridge and summarize any status drift.`,
            );
            ctx.ui.notify(`Queued Jira pull for ${ws.slug} via agent MCP bridge`, "info");
            return;
          }
          const runtime = buildCommandTrackerRuntime(pi, ctx);
          const result = await store.trackers.pullWorkstreamIssues(ws, runtime);
          store.refreshFromDisk(true);
          ctx.ui.notify(
            `Pulled ${result.fetched.length} issue(s) for ${ws.slug} · ${result.drift.length} drift · ${result.errors.length} error(s)`,
            result.errors.length > 0 ? "warning" : "info",
          );
          return;
        }

        case "publish": {
          const ws = store.getSnapshot().activeWorkstream;
          if (!ws) {
            ctx.ui.notify("Bind a workstream first (`/ws use <slug>`).", "warning");
            return;
          }
          const targetId = rest || ws.tracker?.parent || ws.links[0]?.id;
          if (!targetId) {
            ctx.ui.notify("No linked issue found. Run `/ws link <ISSUE>` first.", "warning");
            return;
          }
          const draft = draftStatusComment(ws);
          const edited = await dialogs.editor(`Status comment for ${targetId}:`, draft);
          if (!edited?.trim()) return;

          const adapter = store.trackers.resolveAdapter(targetId, ws.tracker);
          if (adapter?.id === "jira") {
            sendOrQueueAgentPrompt(
              pi,
              ctx,
              `Post this reviewed workstream status comment to \`${targetId}\` using \`workstream({ action: "publish", slug: "${ws.slug}", issueId: "${targetId}", confirmPublish: true, text: ... })\`:\n\n${edited.trim()}`,
            );
            ctx.ui.notify(`Queued reviewed Jira comment post to ${targetId}`, "info");
            return;
          }

          try {
            const runtime = buildCommandTrackerRuntime(pi, ctx);
            const posted = await store.trackers.postComment(targetId, edited.trim(), ws.tracker, runtime);
            ctx.ui.notify(`${posted.message}${posted.url ? ` (${posted.url})` : ""}`, "info");
          } catch (err) {
            ctx.ui.notify(err instanceof Error ? err.message : String(err), "error");
          }
          return;
        }

        case "issue": {
          const snap = store.getSnapshot();
          const ws = snap.activeWorkstream;
          if (!snap.config || !ws) {
            ctx.ui.notify("Bind a workstream first (`/ws use <slug>`).", "warning");
            return;
          }
          let title = rest;
          if (!title) {
            const entered = await dialogs.input("Follow-up issue title:", "");
            if (!entered?.trim()) return;
            title = entered.trim();
          }
          if (ws.tracker?.provider === "jira") {
            sendOrQueueAgentPrompt(
              pi,
              ctx,
              `Use \`workstream({ action: "create_issue", slug: "${ws.slug}", title: ${JSON.stringify(title)} })\` to create and link a follow-up Jira issue.`,
            );
            ctx.ui.notify(`Queued Jira issue creation via agent MCP bridge`, "info");
            return;
          }
          try {
            const runtime = buildCommandTrackerRuntime(pi, ctx);
            const created = await store.trackers.createRemoteIssue(
              {
                title,
                description: `Follow-up tracked from workstream \`${ws.slug}\`.`,
                parentId: ws.tracker?.parent,
                project: ws.tracker?.project,
              },
              ws.tracker,
              runtime,
              snap.config.root,
            );
            await linkIssueToWorkstream(snap.config, ws, {
              issue: { id: created.id, role: "related", url: created.url, title: created.title },
              tracker: { provider: created.provider },
            });
            store.refreshFromDisk(true);
            ctx.ui.notify(`Created & linked ${created.id}`, "info");
          } catch (err) {
            ctx.ui.notify(err instanceof Error ? err.message : String(err), "error");
          }
          return;
        }

        case "reconcile": {
          const snap = store.getSnapshot();
          const ws = rest && snap.config
            ? snap.workstreams.find((w) => w.slug === rest) ?? null
            : snap.activeWorkstream;
          if (!snap.config || !ws) {
            ctx.ui.notify("Bind a workstream first (`/ws use <slug>`).", "warning");
            return;
          }
          const drifts = store.trackers.getCachedDrift(ws);
          if (drifts.length === 0) {
            ctx.ui.notify(`${ws.slug}: no cached tracker drift (run /ws pull first).`, "info");
            return;
          }
          const doneDrifts = drifts.filter((d) => d.kind === "remote_done_local_open");
          const childDrifts = drifts.filter((d) => d.kind === "missing_local_child");
          if (doneDrifts.length === 0 && childDrifts.length === 0) {
            ctx.ui.notify(
              `${ws.slug}: ${drifts.length} local-done/remote-open drift(s) — run /ws publish to update remote tracker.`,
              "info",
            );
            return;
          }
          const parts: string[] = [];
          let currentWs = ws;
          if (doneDrifts.length > 0) {
            const res = await reconcileRemoteDoneTasks(snap.config, currentWs, doneDrifts);
            currentWs = res.workstream;
            parts.push(`checked ${res.checkedTasks.length} remote-Done task(s)`);
          }
          if (childDrifts.length > 0) {
            const res = await importRemoteChildrenToWorkstream(
              snap.config,
              currentWs,
              childDrifts.map((d) => d.remoteIssue),
            );
            parts.push(`imported ${res.imported.length} Epic child issue(s)`);
          }
          store.clearUnsyncedCounter();
          store.refreshFromDisk(true);
          ctx.ui.notify(`Reconciled ${ws.slug}: ${parts.join(", ")}`, "info");
          return;
        }

        case "who":
        case "sessions": {
          const snap = store.getSnapshot();
          if (!snap.config) {
            ctx.ui.notify("No workstreams directory discovered in this workspace.", "warning");
            return;
          }
          const grouped = store.getPresenceBySlug();
          if (grouped.size === 0) {
            ctx.ui.notify("No active Pi sessions or side-agents currently bound to workstreams.", "info");
            return;
          }
          const selfId = store.getCurrentSessionId();
          const lines: string[] = [];
          for (const [slug, entries] of grouped.entries()) {
            const labels = entries.map((e) => formatPresenceLabel(e, selfId)).join(", ");
            lines.push(`${slug}: ${labels}`);
          }
          ctx.ui.notify(`Active workstream sessions:\n${lines.join("\n")}`, "info");
          return;
        }

        default: {
          // Convenience: `/ws <existing-slug>` binds directly
          const direct = store.getSnapshot().workstreams.find((w) => w.slug === trimmed);
          if (direct) {
            store.bind(pi, direct.slug);
            ctx.ui.notify(`Bound session to ${direct.slug}`, "info");
            return;
          }
          ctx.ui.notify(
            `Unknown /ws subcommand '${sub}'. Run /ws to open the dashboard, or /ws use|start|off|new|log|sync|lint|review|migrate|handoff|archive|link|pull|publish|issue.`,
            "warning",
          );
        }
      }
    },
  });
}
