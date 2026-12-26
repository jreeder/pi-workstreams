# Changelog

## [Unreleased]

### Changed

- The `ws` dashboard has a new look, with progress bars, counts per state, and a two-line list in terminals under 100 columns. `Space` opens the details of the selected workstream. Stopped workstreams are hidden until you press `s`.
- Replaced the shared `~/.pi/agent/workstream-presence.json` with one status card per session in `~/.pi/ws/status/`, so concurrent sessions no longer overwrite each other's entries. Cards add session state (`working`, `idle`, `attention`, `error`), and `/ws` and `/ws who` show it for other sessions. The old file is no longer read and can be deleted. Restart running sessions after updating, because old and new versions don't see each other.
- Moved config, schema, tracker, and presence code to `src/core/`, which loads without Pi.

### Fixed

- Tasks and phases inside HTML comments no longer count as part of the plan.
- A session whose subagents (pi-subagents) are still running after its own run ended shows as `working` instead of `idle`, in the dashboards and in Rex. herdr needs a build newer than 0.9.5 for this.
- A `.pi/workstreams.json` without `root` now finds the usual folders, such as `workstreams/`. Before, it always meant `project_docs/workstreams`.
- Sessions that update `active/README.md` at the same time no longer drop each other's entries. Updates take a cross-process lock in `~/.pi/ws/locks/`, and a lock left by a crashed session is cleared automatically.
- Dialogs that wait for the user (archive, migrate, publish, issue creation, text prompts, pickers, and the `/ws` dashboard) now emit `herdr:blocked` on `pi.events`, so herdr's pi integration shows the session as blocked until they are answered.
- Fixed `/ws` overlay `Plan` tab viewport scrolling so moving the task cursor past the bottom or top edge scrolls the viewport smoothly, keeps nearby phase headings visible, allows scrolling down to trailing drift warnings, and supports `PgUp`/`PgDn`/`Home`/`End` plus a live scroll position indicator in the divider.
- Fixed two-pane overlay right-column width calculation so the right border is never clipped.
- Fixed keybinding ambiguity in `/ws` when no root is configured: `R` now sets/changes the workstreams root folder (saving to `.pi/workstreams.json`), while `n` creates a new workstream (prompting for the root first if unset).
- Changed default widget toggle shortcut from `alt+w` to `alt+shift+w` to avoid colliding with `pi-btw`, and made shortcuts (`workstreams.shortcuts.dashboard`, `workstreams.shortcuts.toggleWidget`), `root`, `widgetPlacement`, and `autoInjectContext` configurable via `~/.pi/agent/settings.json`, `<repo>/.pi/settings.json`, and `.pi/workstreams.json` (with `"off"` to disable).
- Preserved active workstream bindings across `pi-context` `context_compact` branch jumps (`branch_summary.fromId` traversal + silent `carriedOver` entry).

### Added

- `/ws review` sends the comments that you wrote into a workstream's files, as `<!-- review: ... -->` or `<! ... >`, to the agent with instructions for handling them. The widget and footer show how many are open. `workstreams.reviewPrompt` in `~/.pi/agent/settings.json` replaces the instructions.
- A [workflow guide](docs/workflow.md), and a reference of all commands, keys and settings in the README.
- A session that an agent starts reports back to the session of that agent when it completes a phase of its plan, fails or is blocked. The `workstream` tool can also check on the other sessions of a project (`session_status`), wait for them (`session_wait`) and send a report (`report`). Restart running sessions after updating.
- A `review-tools` skill: ask the agent to let you review code changes in tuicr, hunk or a similar tool, and it reads and handles your comments.
- `p` in the `ws` dashboard sends a prompt to a running session. A session that is working gets it when its run ends.
- In tmux or a plain terminal, a session notifies you through your terminal app when it waits for your answer, fails or finishes while you are not looking at it. In herdr and Rex it leaves that to them. `workstreams.notify` in `~/.pi/agent/settings.json` chooses the events or a program of your own, or turns it off with `false`.
- `ws side`, and `/ws side` in Pi: the dashboard as a narrow pane that stays next to the session you choose in it.
- `ws keys` prints settings that give tmux, herdr and Rex a key to open and close the side pane from any pane.
- The dashboard lists a session whose run finished under "Needs you" until you look at it, and shows the error text of a failed run.
- The dashboard shows how much of its context window each session has used. `n` goes to the next session that needs you, and `/` filters the list. Restart running sessions after updating.
- The dashboard of all projects opens from inside Pi, with `/ws all`, `Ctrl+Alt+O` (`workstreams.shortcuts.allProjects`), or `A` in `/ws`. The session keeps working meanwhile. In a shell, `ws --once` quits after switching to a session.
- The `workstream` tool can finish a workstream's worktrees (`finish`): a local fast-forward merge by default, or a pull or merge request opened by the agent if the workstream has tracked issues. `finish` in `.pi/workstreams.json` or the user's settings sets the method and target branch, also per repo.
- The `workstream` tool can create git worktrees for a workstream (`worktree`), in several repos at once and on one branch name. Sessions bound to the workstream are told where they are. Archiving deletes them, except those with uncommitted changes or a detached HEAD, and never deletes a branch.
- Sessions can open in herdr and Rex as well as tmux. By default they open in the one that started the current session, also when they are nested. `workstreams.sessionManager` in `~/.pi/agent/settings.json` picks one instead. The `ws` dashboard goes to sessions in all of them.
- The `workstream` tool can create a workstream without binding the session (`create` with `bind: false`) and open it in a new Pi session (`start`), so an agent can hand work over. A session bound to the workstream lets go of it when another one is started.
- `workstreams.startPrompt` in `~/.pi/agent/settings.json` wraps the task of every started session, for example in a Pi prompt template: `"/orchestrator \"{{task}}\""`.
- `ws` without arguments opens a dashboard of the workstreams and Pi sessions of every project on the machine. Sessions that need you come first. `Enter` goes to a session's tmux pane, and `o` starts one with its own project's direnv environment. It needs no build. A package installed by Pi links `ws` into `~/.local/bin` or `~/bin` when a session starts, unless there is already a `ws` on your `PATH` or `workstreams.linkWs` is `false`.
- Workstreams can be started in their own Pi session, in a window of the project's tmux session: `o` in `/ws`, `/ws start <slug> [task]`, or the new `ws start` shell command. The session inherits the environment of the one that started it, including direnv variables. `workstreams.launchCommand` in `~/.pi/agent/settings.json` sets how Pi is started.
- Auto-discovery of top-level `workstreams/` folders (both standard `active/`/`completed/` and flat `<root>/<slug>/` layouts), configurable `workstreams.root` in `settings.json`, `/ws root [path]`, and `R` in the `/ws` overlay.

- Cross-session presence registry (`~/.pi/agent/workstream-presence.json`) with PID + heartbeat staleness pruning and read-only `pi-side-agents` augmentation (`.pi/side-agents/registry.json`), surfaced in the `/ws` overlay list & detail pane, `belowEditor` widget, `/ws who`, and `workstream` `list`/`inspect`.
- Interactive tracker drift reconciliation in the `/ws` `[5 Issues]` tab (`Space` applies selected drift, `x`/`X` checks off remote-Done tasks in `plan.md`, `i`/`I` imports unlinked Epic children into `plan.md` + `context.md`), alongside `/ws reconcile` and `workstream({ action: "reconcile" })`.

## [0.1.0] - 2026-12-18

### Added

- Standalone Pi package (`pi-workstreams`) with extension and bundled `workstreams` skill.
- Canonical `workstream/v1` Markdown + optional YAML frontmatter templates (`context.md`, `plan.md`, `status.md`, `handoff.md`, `records/README.md`, and managed `active/README.md` index block) with repo-local template override support.
- Tolerant parser supporting both `workstream/v1` and legacy multi-format workstreams, tail-reading large `status.md` logs, and cross-file drift validation.
- Branch-aware per-session workstream binding (`pi.appendEntry` + `getBranch()` replay), `--workstream` CLI flag, and prompt-cache-safe append-only tail context injection.
- Four TUI surfaces: footer badge (`setStatus`), terminal title (`setTitle`), collapsible `belowEditor` progress widget (keyboard + fullscreen mouse click), and interactive `/ws` dashboard overlay (`Plan`, `Status`, `Context`, `Handoff`, `Issues`).
- LLM `workstream` tool (`list`, `inspect`, `select`, `create`, `add_phase`, `add_task`, `check`, `log`, `handoff`, `sync`, `validate`, `migrate`, `archive`, `link`, `pull`, `publish`, `create_issue`) and `/ws` slash commands with argument autocomplete.
- Issue tracker adapter layer with local cache, built-in `gh` (GitHub) and `glab` (GitLab) CLI adapters, generic Pi MCP bridge (supporting Jira via `mcp-atlassian`), and `pi.events` extensibility hook.
