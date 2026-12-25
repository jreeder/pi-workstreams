# pi-workstreams

A [Pi](https://pi.dev) extension for work that takes more than one session.

A workstream is a folder of Markdown files for one piece of work. The files hold its goal, plan, progress log and handoff notes. The agent updates them while it works, and a new session reads them to continue where the last one stopped.

You can run several workstreams at once, each in its own Pi session in tmux, herdr or Rex, with its own git worktrees. The `ws` command lists the workstreams of every project on your machine, with the ones waiting for you at the top. You can also link workstreams to GitHub, GitLab or Jira issues.

The [workflow guide](docs/workflow.md) follows one workstream from setup to archive. Read it first. This README is the reference.

## Contents

- [Installation](#installation)
- [Quick start](#quick-start)
- [Workstream files](#workstream-files)
- [Commands and shortcuts](#commands-and-shortcuts)
- [The `workstream` tool](#the-workstream-tool)
- [Configuration](#configuration)
- [Starting workstreams](#starting-workstreams)
- [Messages between sessions](#messages-between-sessions)
- [Worktrees](#worktrees)
- [Dashboard (`ws`)](#dashboard-ws)
- [Notifications](#notifications)
- [Issue trackers](#issue-trackers)
- [Status cards](#status-cards)
- [Development](#development)

## Installation

```bash
pi install https://github.com/jreeder/pi-workstreams
```

Update with `pi update --extensions`, then restart open Pi sessions.

To use a local checkout instead:

```bash
pi install ./pi-workstreams   # installs it permanently
pi -e ./pi-workstreams        # tries it for one session
```

### The `ws` shell command

After `pi install` from git or npm, the next Pi session links `ws` into `~/.local/bin` or `~/bin`. The folder must exist and be on your `PATH`. If your `PATH` already has a `ws`, nothing is linked. To turn this off, set `"linkWs": false` under `workstreams` in `~/.pi/agent/settings.json`. If you remove the package, delete the link yourself.

To link it yourself, use any folder on your `PATH`:

```bash
ln -s ~/.pi/agent/git/github.com/jreeder/pi-workstreams/bin/ws.js ~/.local/bin/ws
```

For a local checkout, link its `bin/ws.js`. The link keeps working after updates, and there is nothing to build. `ws` needs Node 22.18 or later (23.6 or later for Node 23).

## Quick start

Start `pi` in your project folder, and run these once to create the workstreams folder and your first workstream:

```text
/ws init workstreams
/ws new checkout-retries
```

The session is now bound to `checkout-retries`, which means that the agent knows about it and keeps its files up to date. Tell the agent what you want to build and ask it to write the scope and plan into the workstream. Then work as usual. `Ctrl+Shift+W` shows where things stand.

Run `/ws handoff` before you stop. To pick it up later, run `/ws use checkout-retries` in a new session. When it's all done, run `/ws archive`.

## Workstream files

```text
workstreams/
├── active/
│   ├── README.md              index of active workstreams, partly generated
│   └── checkout-retries/
│       ├── context.md         goal, scope, decisions, constraints, linked issues
│       ├── plan.md            phases with tasks and exit gates
│       ├── status.md          log of what happened, newest entry last
│       ├── handoff.md         current state and the exact next action
│       └── records/           research, design notes, test evidence
└── completed/                 archived workstreams
```

The top folder is called the root, and can have [another name or place](#configuration). A root without `active/`, with the workstreams directly in it, works too.

A phase is complete when all its tasks are checked off. When every task is done, `/ws sync` changes the workstream from `active` to `ready-to-archive`. It can also be `queued`, `blocked` or `completed`.

The files can drift apart, for example when `context.md` has an old date or a workstream is missing from the index. `/ws lint` lists the drift. `/ws sync` updates the dates, lifecycle, phase overview and index.

New files use the `workstream/v1` templates, which have YAML frontmatter and a generated `## Phase Overview` table in `plan.md`. Older workstreams without these still work, and `/ws migrate` upgrades them without touching your text.

To use your own templates, put any of `context.md`, `plan.md`, `status.md`, `handoff.md` and `records-readme.md` in `.pi/workstreams/templates/`. Start from the ones in [`templates/`](templates).

## Commands and shortcuts

### In Pi

| Trigger | Action |
| :--- | :--- |
| `/ws` or `Ctrl+Shift+W` | Open the [project dashboard](#project-dashboard-ws) |
| `/ws all`, `Ctrl+Alt+O` or `A` in `/ws` | Open the [dashboard of all projects](#dashboard-ws) |
| `/ws side` | Open the [side pane](#side-pane-ws-side) next to the current session |
| `Alt+Shift+W`, or a click on its heading in fullscreen mode | Expand or collapse the progress widget |
| `/ws init [path]` | Create a workstreams root, by default `project_docs/workstreams`, and save it in `.pi/workstreams.json` |
| `/ws root [path]` | Set or switch the root, and save it in `.pi/workstreams.json` |
| `/ws new <slug> [--from <ISSUE>]` | Create a workstream and bind the session to it, optionally from an issue |
| `/ws use [slug]` or `/ws <slug>` | Bind the session to a workstream |
| `/ws off` | Detach the session |
| `/ws start <slug> [task]` or `o` in `/ws` | [Open a workstream in its own Pi session](#starting-workstreams) |
| `/ws log <note>` | Add a dated entry to `status.md` |
| `/ws handoff` | Ask the agent to update `handoff.md` and `status.md`, and sync |
| `/ws sync [slug]` | Update dates, lifecycle, phase overview and index |
| `/ws lint [slug]` | List format problems and drift between files |
| `/ws migrate [slug]` | Upgrade an older workstream to `workstream/v1` |
| `/ws archive [slug]` | Move a workstream to `completed/`, and delete its [worktrees](#worktrees) |
| `/ws link`, `pull`, `reconcile`, `publish`, `issue` | Work with [issue trackers](#issue-trackers) |
| `/ws who` | Show the sessions and `pi-side-agents` bound to workstreams of this project |

A bound session also shows its workstream in the footer, the terminal title and a progress widget below the editor. In the footer and the widget, `⚠2` means 2 drift findings, and `⇅2` means 2 differences with the issue tracker. The widget shows `● unsynced` after three file edits without an update to the workstream.

### In a shell

| Command | Action |
| :--- | :--- |
| `ws` | Open the [dashboard of all projects](#dashboard-ws). With `--once`, it quits after switching to a session |
| `ws side` | Open the narrow [side pane](#side-pane-ws-side) version |
| `ws keys` | Print settings for a [side pane key](#a-key-for-the-side-pane) |
| `ws start <slug> [task]` | [Start a workstream](#starting-workstreams) and go to it. `-d` leaves it in the background |
| `pi --workstream <slug>` | Start Pi in the current terminal, bound to a workstream |

### Project dashboard (`/ws`)

The list of this project's workstreams is on the left, and the files of the selected one are on the right.

| Key | Action |
| :--- | :--- |
| `↑`/`↓` or `k`/`j` | Move in the list or the open tab. `PgUp`, `PgDn`, `Home` and `End` work too |
| `←`/`→` | Switch between the list and the tab |
| `Tab` | Switch between active and completed workstreams |
| `1` to `5` | Open Plan, Status, Context, Handoff or Issues. Issues is there only with linked issues |
| `Enter` | Bind the session to the selected workstream |
| `o` | Open it in its own Pi session, with an optional task |
| `Space` | In Plan, check or uncheck the selected task. In Issues, resolve the selected difference |
| `n`, `d` | Create a workstream, or detach the session |
| `l`, `s`, `h` | Log a note, sync, or ask the agent for a handoff |
| `m`, `a` | Migrate or archive |
| `r`, `p`, `c` | Pull issues, publish a status comment, or create an issue |
| `x`/`X`, `i`/`I` | In Issues, check off tasks that are done remotely, or import child issues. The lowercase key takes the selected one, the uppercase key takes all |
| `R`, `A` | Set the root, or open the dashboard of all projects |
| `Esc` or `q` | Close |

## The `workstream` tool

The agent does all of this through one tool, `workstream`. The bundled [skill](skills/workstreams/SKILL.md) tells it how and when to use it. You ask in your own words, for example "add a phase for the migration" or "what is left on this workstream?".

| Actions | Use |
| :--- | :--- |
| `list`, `inspect`, `select` | Find a workstream, read a summary of it, bind the session |
| `create`, `add_phase`, `add_task`, `check` | Set up and update the plan |
| `log`, `handoff`, `sync`, `validate`, `migrate`, `archive` | Keep the files up to date |
| `start`, `session_status`, `session_wait`, `report` | [Start sessions](#starting-workstreams) and [exchange messages](#messages-between-sessions) with them |
| `worktree`, `finish` | [Create git worktrees](#worktrees), and bring their work to the main branches |
| `link`, `pull`, `reconcile`, `publish`, `create_issue` | Work with [issue trackers](#issue-trackers) |

When Pi has a UI, `archive`, `create_issue` and posting with `publish` ask you first.

The extension adds the summary for a bound session as a message at the end of the conversation. It never changes the system prompt, so the prompt cache stays valid.

## Configuration

You don't have to configure anything if your workstreams are in one of the folders in step 3. The extension looks for the root in this order. In steps 1 and 3 it also searches the parent folders.

1. `.pi/workstreams.json`
2. `workstreams.root` in `<cwd>/.pi/settings.json` or `~/.pi/agent/settings.json`
3. `workstreams/`, `project_docs/workstreams/`, `docs/workstreams/` or `.workstreams/`

Settings can be in three files. If a setting is in more than one, the later file in this table applies.

| File | Scope | Where in the file |
| :--- | :--- | :--- |
| `~/.pi/agent/settings.json` | All projects | Under `"workstreams"` |
| `<cwd>/.pi/settings.json` | One project | Under `"workstreams"` |
| `.pi/workstreams.json` | One project | At the top level |

These can be in any of them:

| Setting | Default | Meaning |
| :--- | :--- | :--- |
| `root` | found as above | The workstreams folder |
| `widgetPlacement` | `"belowEditor"` | Or `"aboveEditor"` |
| `autoInjectContext` | `true` | Give the agent the summary of the bound workstream |
| `shortcuts.dashboard` | `"ctrl+shift+w"` | Open `/ws` |
| `shortcuts.toggleWidget` | `"alt+shift+w"` | Expand or collapse the widget |
| `shortcuts.allProjects` | `"ctrl+alt+o"` | Open the dashboard of all projects |
| `finish` | `auto` | How [finished work](#finishing) reaches the main branches |

Set a shortcut to `"off"` to disable it. Run `/reload` after changing one.

These are read only from `~/.pi/agent/settings.json`, so that a cloned repo can't choose what runs on your machine:

| Setting | Default | Meaning |
| :--- | :--- | :--- |
| `sessionManager` | `"auto"` | [Where new sessions open](#starting-workstreams): `"tmux"`, `"herdr"` or `"rex"` |
| `launchCommand` | `["pi"]` | [How Pi is started](#starting-workstreams) in new sessions |
| `startPrompt` | none | [A prompt around the task](#starting-workstreams) of each new session |
| `notify` | `true` | [Notifications](#notifications) |
| `linkWs` | `true` | [Link the `ws` command](#the-ws-shell-command) |

These are read only from `.pi/workstreams.json`:

| Setting | Default | Meaning |
| :--- | :--- | :--- |
| `tracker` | none | `provider` and `project` for creating workstreams [from issues](#issue-trackers) |
| `activeDir`, `completedDir`, `indexFile` | `active`, `completed`, `active/README.md` | Folder layout, relative to the root |
| `templatesDir` | `.pi/workstreams/templates` | Your own templates, relative to the project folder |

For example, in `~/.pi/agent/settings.json`:

```json
{
  "workstreams": {
    "startPrompt": "/orchestrator \"{{task}}\"",
    "shortcuts": { "toggleWidget": "off" }
  }
}
```

And in a project's `.pi/workstreams.json`:

```json
{
  "root": "project_docs/workstreams",
  "tracker": { "provider": "jira", "project": "PROJ" },
  "finish": { "target": "develop" }
}
```

## Starting workstreams

Each workstream can run in its own Pi session, in a tmux window, herdr tab or Rex window. Start one in any of these ways:

- In `/ws`, select a workstream and press `o`. You can give it a task.
- `/ws start <slug> [task]`
- Ask the agent, for example "create a workstream for this and start a new session on it". It creates the workstream without binding your session, writes its files, and starts the new session with the task. An agent-started session can't start others itself, but you can still use `/ws start` there.
- `ws start <slug> [task]` in a shell. It then takes you to the window, or leaves it in the background with `-d`.

This needs tmux 3.2 or later, herdr (tested with 0.9.5), or Rex (tested with 1.0.1). On macOS, it is used with herdr inside the Rex app. Sessions directly in tmux or in a Rex pane have only been tested on Linux, and those in Rex without its app. To use `ws` in a shell, [link it first](#the-ws-shell-command).

### Where the session opens

The new session opens in whichever of tmux, herdr or Rex started the current one. If they are nested, that is the inner one, so from herdr inside tmux you get a herdr tab. Outside all of them, tmux is used. To always use the same one, set `sessionManager` to `"tmux"`, `"herdr"` or `"rex"` in `~/.pi/agent/settings.json`:

```json
{ "workstreams": { "sessionManager": "herdr" } }
```

Each project folder gets one tmux session, herdr workspace or Rex session, with a window or tab for each workstream. If one already holds the project's workstreams, or is in the current folder or the closest folder above it, that one is used. Otherwise a new one is created and named after the folder. One in your home folder is used only from inside it.

The new session gets the environment of the session or shell that started it, including what direnv loaded. It doesn't use the environment that tmux, herdr or Rex has, because that can be from another project. Restart the session to pick up changes to `.envrc`.

A workstream has one Pi session. If it already has a window, `ws start` goes there, and the `/ws` commands tell you where it is. If it is open in a Pi session elsewhere, the start is refused. If your current session is bound to it, that session lets go first, and is bound again if the start fails.

### The first prompt

Set `startPrompt` in `~/.pi/agent/settings.json` to wrap every task in your own prompt, such as a Pi prompt template named `orchestrator`:

```json
{ "workstreams": { "startPrompt": "/orchestrator \"{{task}}\"" } }
```

`{{task}}` is replaced by the task. The quotes make it one argument, so a task can contain line breaks and quotes. The template must use `$1`, `$@` or `$ARGUMENTS`, because Pi drops arguments that a template doesn't use.

If you start a session without a task, it is told to pick up the workstream and start on its next open task. A task that starts with `/` is sent as it is, so you can use another template for one session.

Without `startPrompt`, the task is the first prompt, and a session you start without a task waits for you.

To start Pi with other arguments, set the command in `~/.pi/agent/settings.json`. Like `startPrompt`, it is ignored in project settings, so a cloned repo can't choose what runs:

```json
{ "workstreams": { "launchCommand": ["pi", "--model", "my-model"] } }
```

## Messages between sessions

When the agent starts a session with the `workstream` tool, the new session reports back to it. No other package is needed.

The new session sends a report when a phase in `plan.md` is completed. The report has the agent's last answer if the run ends within a minute, or else the title of the latest entry in `status.md`. It also reports a failed run, with the error. If several runs fail in a row, it reports only the first. Archiving a workstream with open phases sends a report too. An agent that is blocked sends one itself, and you can ask it for one at any time. Runs that end without completing a phase aren't reported.

If the receiving session is idle, a report starts a new run. If it is busy, the report follows when the run ends. If it is closed, the report waits up to 7 days. You see it when you resume the session, and the agent reads it with your next prompt.

The agent can also check on other sessions in the project with `action: "session_status"`. With a `slug`, it gets that session's last answer, error or open question. With `action: "session_wait"` and `slugs`, it waits until those sessions are done, or until one of them needs you, fails, crashes or is closed. It gives up after `timeoutMinutes` (default 10), and you can press `Esc` to stop it. A result that it got this way isn't reported again.

Sessions that you start yourself, with `/ws start`, `o` or `ws start`, don't report. Check and wait work with them too.

A started session can only report. It can't prompt other sessions, and the session that started it can't send it follow-ups, so two sessions can't prompt each other in a loop. A dialog that waits for you isn't reported either, but you get a [notification](#notifications) for it.

## Worktrees

A workstream can have its own git worktree in each repo it changes, so parallel sessions don't edit the same checkout. The agent decides which repos need one, or you tell it, for example "use worktrees for api and web". It calls the `workstream` tool with `action: "worktree"`:

| Parameter | Meaning |
| :--- | :--- |
| `repos` | Repo folders, relative to the project folder. If one fails, the others are still created |
| `branch` | Branch name, the same in every repo. Default: `ws/<slug>`. An existing branch is reused |
| `base` | What a new branch starts from, such as `origin/main`. Default: the current commit of the repo's shared checkout. Nothing is fetched |

Worktrees are created in `<project folder>/.worktrees/<slug>/<repo>`. The project folder doesn't have to be a git repo. Files that git doesn't track, such as `.env` and installed dependencies, aren't copied.

Pi still starts in the project folder. The agent is told which worktrees exist and to change those repos only there, but the extension doesn't enforce this.

Archiving deletes the workstream's worktrees, including files ignored by git, such as `node_modules`. It keeps a worktree with uncommitted changes or a detached HEAD, and never deletes a branch. It doesn't know about worktrees in other places, such as ones the agent made with git.

### Finishing

When the work is committed and verified, tell the agent to finish the workstream. It calls the `workstream` tool with `action: "finish"`, which uses one of two methods for each worktree.

`merge` moves the repo's local main branch forward to the workstream's branch. Nothing is pushed. If main has other commits, the agent is told to merge them into the worktree and test there first, so conflicts never reach the shared checkout.

`request` tells the agent to push the branch and open a pull or merge request with the tool for that host, such as `gh` or `glab`, and to mention the linked issues.

By default (`auto`), a workstream with a tracker or linked issues uses `request` in repos that have a remote. Everything else uses `merge`. You can change this in `.pi/workstreams.json`, or for all projects under `workstreams` in `~/.pi/agent/settings.json`:

```json
{
  "finish": {
    "method": "auto",
    "target": "develop",
    "repos": { "docs": { "method": "merge", "target": "main" } }
  }
}
```

`method` is `"auto"`, `"merge"` or `"request"`. `target` is the branch that finished work goes to. If you don't set it, the target is the remote's default branch, or else `main` or `master`. The keys in `repos` are repo folders relative to the project folder. For a single workstream, tell the agent which method to use.

If a worktree has uncommitted changes, the tool reports it and skips that repo. The others still finish. Worktrees stay until you archive the workstream.

## Dashboard (`ws`)

Run `ws` in a terminal to see the workstreams and Pi sessions of every project on the machine. Sessions that need you are at the top. Those have a waiting dialog, an error, a failed start, or a finished run that you haven't looked at. The rest are grouped by project folder.

`ctx 74%` is how much of the model's context window a session has used. As in Pi's footer, it turns yellow above 70% and red above 90%. Under 100 columns, the list shows it only above 70%. It is missing until the model has answered, also after a compaction.

Press `Space` to open the details of the selected workstream. They show the question or error, its plan, next action, last update and session. The details open next to the list. In a terminal under 100 columns, they replace the list, and the list takes two lines per workstream.

A finished run counts as looked at once you go to the session from the dashboard, or press a key in it. Only reading its pane doesn't count, because Pi can't tell.

You can also open it from inside Pi, with `/ws all`, `Ctrl+Alt+O`, or `A` in `/ws`. It fills Pi's terminal, and the session keeps working in the background.

`q` goes back to the session, and so does `Enter` on the session's own row. `Enter` on another session in the same tmux, herdr or Rex switches to it, and closes the dashboard here. To switch again, open the dashboard there. If Pi runs in a plain terminal, `Enter` attaches to a tmux or herdr session, and detaching brings you back to the dashboard.

| Key | Action |
| :--- | :--- |
| `↑`/`↓` or `k`/`j` | Select |
| `Enter` | Go to the session's pane. If the session is in another tmux or herdr, the dashboard attaches to it, and detaching brings you back |
| `Space` | Open or close the details. `Esc` closes them too |
| `n` | Go to the next session that needs you, starting with the one that has waited longest |
| `/` | Filter the list by words in the name, project folder or state, such as `atlas working`. It also finds stopped workstreams. `Enter` keeps the filter, `Esc` clears it |
| `o` | Start a session for the workstream, with an optional task |
| `p` | Send a prompt to the running session without leaving the dashboard. If it is working, the prompt follows when the run ends. Prompt templates, skills and extension commands work. Pi's built-in commands, such as `/compact`, don't |
| `s` | Show or hide stopped workstreams. They are hidden at first, unless nothing is running |
| `q` | Quit |

`Enter` also finds sessions you started yourself, as long as they run in tmux, herdr or Rex. There are two limits. From a tmux inside herdr, it can only select a herdr session, because herdr doesn't attach inside itself. Rex has no terminal client, so `Enter` brings up the Rex app. From outside the session's own Rex session, that needs exactly one open Rex app, with Remote Control turned on in it. Otherwise the session is only selected.

A session started here gets the environment direnv loads for its own project folder, not the dashboard's. If the folder has an `.envrc` and direnv is not on `PATH`, the start is refused.

A project appears after you run `ws`, or Pi with this extension, in its folder. The list is kept in `~/.pi/ws/projects/`.

### Side pane (`ws side`)

`ws side` shows the same list in a narrow form, for a pane that you keep open. Open it with `/ws side` in Pi, which puts it at the left of the session, with a [key in tmux, herdr or Rex](#a-key-for-the-side-pane), or run `ws side` in a pane of your own.

`Enter` shows the selected session next to it. If the side pane and the session are in the same tmux, herdr or Rex, you go to the session's window. The side pane closes here and opens again there, so it loses a size that you gave it.

If the side pane is in another one, such as a Rex pane beside a pane with tmux or herdr, it stays where it is, and tmux or herdr switches to the session. With several tmux terminals open, that is the one you used last. In a plain terminal, the side pane works like the normal dashboard.

#### A key for the side pane

tmux, herdr and Rex can each open the side pane with a key, from any pane, also one without Pi. `ws keys` prints the setting for each, with the paths on this machine. Paste the ones you want into the config files that it names. `ws keys` doesn't change them for you.

| In | Key |
| :--- | :--- |
| tmux | prefix, then `a` |
| herdr | prefix, then `a` |
| Rex | `Cmd+Shift+A` |

The key opens the side pane at the left of the current pane and moves the focus to it. If the window already has a side pane, the key closes it. If they are nested, such as herdr inside tmux, each opens the side pane in itself.

Rex's app has its command on `PATH` only in its own terminals, so run `ws keys` in one of those. Run it again if Node or this package moves to another folder.

## Notifications

A session bound to a workstream can notify you of three events. `attention` means that a dialog waits for your answer, `error` that a run failed, and `finished` that a run and its subagents finished. Where the notification comes from depends on what the session runs in:

| Session runs in | Notification |
| :--- | :--- |
| herdr | herdr's own. They are off until you set `delivery` under `[ui.toast]` in its config |
| Rex | Rex's own, set in the Rex app under Settings > Notifications > Program Activity |
| tmux or a plain terminal | From this extension, shown by your terminal app |

In herdr and Rex, this extension sends nothing, so you don't get two notifications. If herdr runs inside tmux or Rex, you get herdr's.

Elsewhere it asks the terminal to show the notification, with the OSC 9 escape sequence. Ghostty, iTerm2, kitty and WezTerm support it, and so does Rex when tmux runs in it. Other terminals ignore it. In tmux it goes to the terminal you used last, also from hidden windows, and needs no tmux setting.

The extension waits 3 seconds first, and sends nothing if the reason is gone or you pressed a key by then. It also sends nothing while the session has the focus. Inside tmux, Pi learns the focus only with `set -g focus-events on` in `~/.tmux.conf`. Without that setting, it sends nothing if you typed in the session in the last 30 seconds, so a short run can finish without a notification.

To choose the events or use a program of your own, set `notify` in `~/.pi/agent/settings.json`. `false` turns this extension's notifications off. Restart Pi or run `/reload` afterwards.

```json
{
  "workstreams": {
    "notify": {
      "events": ["attention", "error"],
      "command": ["my-notifier", "{{title}}", "{{body}}"]
    }
  }
}
```

## Issue trackers

Nothing syncs on its own. Remote issues are read or changed only when you or the agent ask for it.

| Tracker | Issue IDs | Needs |
| :--- | :--- | :--- |
| GitHub | `#42`, `owner/repo#42` | `gh`, signed in |
| GitLab | `#42`, `group/project#42` | `glab`, signed in |
| Jira | `PROJ-42` | The `mcp-atlassian` MCP server in Pi. Slash commands pass the work to the agent |

`#42` is taken for a GitHub issue unless the tracker is known to be GitLab. For new workstreams, set `"tracker": { "provider": "gitlab" }` in `.pi/workstreams.json`. For an existing one, tell the agent to link the issue as a GitLab issue.

| Command | Action |
| :--- | :--- |
| `/ws new [slug] --from <ISSUE>` | Create a workstream with the issue's title and the first paragraph of its description. If you ask the agent instead, child issues also become tasks |
| `/ws link <ISSUE>` | Link an issue. The first one becomes the parent |
| `/ws pull` | Get the current status of the linked issues, and compare it with the plan |
| `/ws reconcile [slug]` | Check off tasks whose issues are done, and add child issues that the plan lacks. Uses what the last pull found |
| `/ws publish [ISSUE]` | Draft a status comment, let you edit it, and post it |
| `/ws issue [title]` | Create a follow-up issue and link it |

To tie a task to an issue, put the ID in brackets in `plan.md`, such as `- [ ] Retry on timeout [PROJ-42]`. Linked issues also change how [finished work](#finishing) is delivered.

Other extensions can add a tracker by emitting `workstreams:register-tracker` on `pi.events` with an `IssueTrackerAdapter`, defined in `src/core/trackers/types.ts`.

## Status cards

A session bound to a workstream writes `~/.pi/ws/status/<session-id>.json` whenever its state changes, and deletes it on exit. Other tools can read the directory.

| `status` | Meaning |
| :--- | :--- |
| `working` | A run is in progress, or subagents started with [pi-subagents](https://github.com/nicobailon/pi-subagents) are still running after it |
| `idle` | The last run finished |
| `attention` | A dialog is waiting for the user. `waitingFor` has its kind, title and start time |
| `error` | The last run ended in an error. `error` says which |

Cards also hold the workstream and root, cwd, branch, model, session file, the first line of the latest prompt, and the context use after the last turn. `result` is the agent's last answer in the latest run, up to 4,000 characters. The full schema is `StatusCard` in `src/core/status/cards.ts`.

`finishedAt` is when the last run ended, unless you aborted it. `<session-id>.seen` holds the time you last looked at the session after that, in epoch milliseconds. If it is missing or older, the dashboards show the session as finished.

While subagents keep a session `working`, `subagentsRunning` is `true`. Pi then also reports `working` to its terminal instead of `done`, so Rex shows the session as active. herdr 0.9.5 can't do that. Its status dot stays idle, and only the label from pi-subagents mentions them. herdr's preview build of 2026-12-05 reads Pi's report and shows it as working.

A crashed session leaves its card behind. Readers detect that by comparing `pid` and `processStart` with the running process. `StatusCardStore.list()` does this and returns such cards as `exited`. They are deleted after 7 days.

The path does not follow `PI_CODING_AGENT_DIR`, so sessions with different agent directories still see each other. `PI_WS_STATUS_DIR` overrides it, and must then be set for every session.

## Development

`src/core/` must not import Pi or anything outside itself, so that it can run in a standalone process. `test/core-standalone.test.ts` checks this.

```bash
npm run check
npm test
npm run build   # compiles the ws command to dist/, for the npm package only
```
