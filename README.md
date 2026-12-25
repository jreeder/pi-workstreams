# pi-workstreams

A [Pi](https://pi.dev) extension for running several long pieces of work side by side. Each one is a **workstream**: a folder of Markdown files with its goal, plan, progress log and handoff notes. Pi sessions attach to a workstream, keep its files up to date, and can pick it up again days later without the old conversation.

- **Plans that outlive a session:** the agent reads and updates the files through a `workstream` tool, and gets a short summary when a session attaches and after each compaction. The files are plain Markdown in your own repo.
- **One session per workstream:** open each workstream in its own Pi session, in tmux, herdr or Rex, with its own git worktrees.
- **One view of everything:** `ws` shows the workstreams and sessions of every project on the machine, with the ones that need you first.
- **Agents that report back:** a session that an agent starts tells it when a phase is complete, a run fails or it is blocked.
- **Issue trackers:** link GitHub, GitLab or Jira issues, compare their status with the plan, and post updates. Nothing syncs by itself.

**New here?** Read the [workflow guide](docs/workflow.md). It follows a piece of work from idea to archive. This README is the reference.

## Contents

- [Installation](#installation)
- [Quick Start](#quick-start)
- [Workstream Files](#workstream-files)
- [Commands & Shortcuts](#commands--shortcuts)
- [The `workstream` Tool](#the-workstream-tool)
- [Configuration](#configuration)
- [Starting Workstreams](#starting-workstreams)
- [Messages Between Sessions](#messages-between-sessions)
- [Worktrees](#worktrees)
- [Dashboard (`ws`)](#dashboard-ws)
- [Notifications](#notifications)
- [Issue Trackers](#issue-trackers)
- [Status Cards](#status-cards)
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

After `pi install` from git or npm, the next Pi session links `ws` into `~/.local/bin`, or `~/bin`. The folder must exist and be on your `PATH`. A `ws` that is already on your `PATH` is left alone. To turn this off, set `"linkWs": false` under `workstreams` in `~/.pi/agent/settings.json`. If you remove the package, delete the link yourself.

To link it yourself, use any folder on your `PATH`:

```bash
ln -s ~/.pi/agent/git/github.com/jreeder/pi-workstreams/bin/ws.js ~/.local/bin/ws
```

For a local checkout, link its `bin/ws.js`. The link keeps working after updates, and there is nothing to build. `ws` needs Node 22.18 or later (23.6 or later for Node 23).

## Quick Start

1. Start `pi` in your project folder. This can be a git repo, or a plain folder that holds several repos.
2. Choose where the workstreams live, once per project: `/ws init workstreams`.
3. Create a workstream: `/ws new checkout-retries`. Your session is now bound to it.
4. Tell the agent what you want, and ask it to write the scope and plan into the workstream.
5. Work through the plan. The agent checks off tasks and logs progress. `Ctrl+Shift+W` shows where things stand.
6. Before you stop, run `/ws handoff`. To continue later, run `/ws use checkout-retries` in a new session.
7. When everything is done, run `/ws archive`.

To run several workstreams at once, see the [workflow guide](docs/workflow.md#run-workstreams-in-parallel).

## Workstream Files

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

A root without `active/`, with the workstream folders directly in it, works too.

- **Format:** new files follow the `workstream/v1` templates, with YAML frontmatter and a generated `## Phase Overview` table in `plan.md`. Older Markdown-only workstreams are still read. `/ws migrate` adds the missing parts and keeps your text.
- **Phases:** a phase is complete when all its tasks are checked off.
- **Drift:** the files are checked against each other, for example for a stale date in `context.md`, open tasks in a phase marked complete, or a workstream missing from the index. `/ws lint` lists the findings, and `/ws sync` updates the dates, lifecycle, overview and index.
- **Lifecycle:** `active`, `queued`, `blocked`, `ready-to-archive` or `completed`. `/ws sync` changes an active workstream to `ready-to-archive` when all its tasks are done.

To use your own templates, put any of `context.md`, `plan.md`, `status.md`, `handoff.md` and `records-readme.md` in `.pi/workstreams/templates/`. Start from the ones in [`templates/`](templates).

## Commands & Shortcuts

### In Pi

| Trigger | Action |
| :--- | :--- |
| `/ws` or `Ctrl+Shift+W` | Open the [project dashboard](#project-dashboard-ws) |
| `/ws all`, `Ctrl+Alt+O` or `A` in `/ws` | Open the [dashboard of all projects](#dashboard-ws) |
| `/ws side` | Open the [side pane](#side-pane-ws-side) next to the current session |
| `Alt+Shift+W` (or click its heading in fullscreen mode) | Expand or collapse the progress widget |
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
| `x`/`X`, `i`/`I` | In Issues, check off tasks that are done remotely, or import child issues: the selected one, or all |
| `R`, `A` | Set the root, or open the dashboard of all projects |
| `Esc` or `q` | Close |

## The `workstream` Tool

The agent uses one tool, `workstream`, for everything. The bundled [skill](skills/workstreams/SKILL.md) tells it how and when. You normally just ask, for example "add a phase for the migration" or "what is left on this workstream?".

| Actions | Use |
| :--- | :--- |
| `list`, `inspect`, `select` | Find a workstream, read a summary of it, bind the session |
| `create`, `add_phase`, `add_task`, `check` | Set up and update the plan |
| `log`, `handoff`, `sync`, `validate`, `migrate`, `archive` | Keep the files up to date |
| `start`, `session_status`, `session_wait`, `report` | [Start sessions](#starting-workstreams) and [exchange messages](#messages-between-sessions) with them |
| `worktree`, `finish` | [Create git worktrees](#worktrees), and bring their work to the main branches |
| `link`, `pull`, `reconcile`, `publish`, `create_issue` | Work with [issue trackers](#issue-trackers) |

When Pi has a UI, `archive`, `create_issue` and posting with `publish` ask you first.

The summary that a bound session gets is added as a message at the end of the conversation. The system prompt is never changed, so the prompt cache stays valid.

## Configuration

Nothing has to be configured if your workstreams are in one of the usual folders. The extension looks for the root in this order, and in steps 1 and 3 it also searches the parent folders:

1. `.pi/workstreams.json`
2. `workstreams.root` in `<cwd>/.pi/settings.json` or `~/.pi/agent/settings.json`
3. `workstreams/`, `project_docs/workstreams/`, `docs/workstreams/` or `.workstreams/`

Settings can be in three files. Later ones win:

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

## Starting Workstreams

Each workstream can run in its own Pi session, in a tmux window, herdr tab or Rex window. Start one in any of these ways:

- In `/ws`, select a workstream and press `o`. You can give it a task.
- `/ws start <slug> [task]`
- Ask the agent, for example "create a workstream for this and start a new session on it". It creates the workstream without binding your session, writes its docs, and starts the new session with the task. An agent-started session can't start others itself, but you can still use `/ws start` there.
- `ws start <slug> [task]` in a shell. It then takes you to the window, or leaves it in the background with `-d`.

This needs tmux 3.2 or later, herdr (tested with 0.9.5), or Rex (tested with 1.0.1). On macOS, it is in use with herdr running inside the Rex app. Sessions directly in tmux or in a Rex pane have only been tested on Linux, for Rex without its app. To use `ws` in a shell, [link it first](#the-ws-shell-command).

**tmux, herdr or Rex:** the new session opens in whichever of them started the current one. If they are nested, that is the inner one: from herdr inside tmux or Rex, you get a herdr tab. Outside all of them, tmux is used. To always use one of them, set it in `~/.pi/agent/settings.json`:

```json
{ "workstreams": { "sessionManager": "herdr" } }
```

The values are `"auto"` (the default), `"tmux"`, `"herdr"` and `"rex"`.

**One tmux session, herdr workspace or Rex session per project folder:** each workstream is a window or tab in it. That is the one that already holds the project's workstreams, or the one in the current folder or the closest folder above it. If there is none, a new one is created and named after the folder. One in your home folder is used only from inside it.

**Environment:** the new session gets the environment of the session or shell that started it, including variables loaded by direnv. It does not get the copy that tmux, herdr or Rex has, which can be from another project. Changes to `.envrc` reach it after a restart.

**No duplicates:** each workstream has one Pi session. If it already has a window, `ws start` goes to it and the `/ws` commands tell you where it is. A workstream that is open in a Pi session elsewhere is refused.

**Handover:** if your current session is bound to the workstream you start, it lets go so the new session can take over. If the start fails, it is bound again.

**First prompt:** set `startPrompt` in `~/.pi/agent/settings.json` to wrap every task in your own prompt, such as a Pi prompt template named `orchestrator`:

```json
{ "workstreams": { "startPrompt": "/orchestrator \"{{task}}\"" } }
```

- `{{task}}` is replaced by the task. The quotes make it one argument, so line breaks and quotes in it survive.
- The template must use `$1`, `$@` or `$ARGUMENTS`. Pi drops arguments that a template doesn't use.
- Without a task, the session is told to pick up the workstream and start on its next open task.
- A task that starts with `/` is sent as it is, so you can use another template for one session.

Without `startPrompt`, the task is the first prompt, and a session you start without a task waits for you.

To start Pi with other arguments, set the command in `~/.pi/agent/settings.json`. Like `startPrompt`, it is ignored in project settings, so a cloned repo can't choose what runs:

```json
{ "workstreams": { "launchCommand": ["pi", "--model", "my-model"] } }
```

## Messages Between Sessions

When the agent starts a session with the `workstream` tool, the new session reports back to it. No other package is needed.

- **Phases:** the session that started it gets a report when `plan.md` shows another phase as completed, which means that all its tasks are checked off. The report has the agent's last answer if the run ends within a minute, or else the title of the latest entry in `status.md`. Archiving the workstream with open phases is reported too.
- **Issues:** a failed run is reported with its error. If the next runs fail too, that isn't repeated until one succeeds. An agent that is blocked sends a report itself (`action: "report"`), and you can ask it to send one at any time.
- **Not reported:** runs that end without completing a phase, such as ones that end with a plan or while you talk with the agent.
- **Delivery:** a report starts a new run, or follows when the current one ends. If the receiving session is closed, the report waits up to 7 days. It is then shown when you resume the session, and read by the agent with your next prompt.
- **Check:** `action: "session_status"` lists the other sessions of the project. With a `slug`, it adds the last answer, the error or the open question of that workstream's session.
- **Wait:** `action: "session_wait"` with `slugs` holds the agent's run until all these sessions are done, or one needs help: it waits for you, failed, crashed or was closed. It stops after `timeoutMinutes` (default 10), or when you press `Esc`. A result that the agent got this way is not reported again.

Sessions that you start yourself, with `/ws start`, `o` or `ws start`, don't report. Check and wait work with them too.

A started session can only report. It can't prompt other sessions, and the session that started it can't send it follow-ups, so sessions can't keep each other running. A dialog that waits for you isn't reported either, but you get its [notification](#notifications).

## Worktrees

A workstream can have its own git worktree in each repo it changes, so parallel sessions don't edit the same checkout. The agent decides which repos need one, or you tell it, for example "use worktrees for api and web". It calls the `workstream` tool with `action: "worktree"`:

| Parameter | Meaning |
| :--- | :--- |
| `repos` | Repo folders, relative to the project folder. If one fails, the others are still created |
| `branch` | Branch name, the same in every repo. Default: `ws/<slug>`. An existing branch is reused |
| `base` | What a new branch starts from, such as `origin/main`. Default: the current commit of the repo's shared checkout. Nothing is fetched |

- **Location:** `<project folder>/.worktrees/<slug>/<repo>`. The project folder doesn't have to be a git repo.
- **Sessions:** Pi still starts in the project folder. A session bound to the workstream is told which worktrees exist and to change those repos only there. This is an instruction, not a block.
- **Archiving** deletes the workstream's worktrees, including files ignored by git, such as `node_modules`. It keeps a worktree with uncommitted changes or a detached HEAD, and never deletes a branch.
- **Not tracked:** worktrees in other places, such as ones the agent made with git.
- **Not copied:** files that git doesn't track, such as `.env` and installed dependencies.

### Finishing

When the work is committed and verified, tell the agent to finish the workstream. It calls the `workstream` tool with `action: "finish"`, which handles each worktree by one of two methods:

- **`merge`:** moves the repo's local main branch forward to the workstream's branch. Nothing is pushed. If main has other commits, the agent is told to merge them into the worktree and test there first, so conflicts never reach the shared checkout.
- **`request`:** tells the agent to push the branch and open a pull or merge request with the tool for that host, such as `gh` or `glab`, and to mention the linked issues.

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

`method` is `"auto"`, `"merge"` or `"request"`. `target` is the branch that finished work goes to. Without it, that is the remote's default branch, or else `main` or `master`. The keys in `repos` are repo folders relative to the project folder. For a single workstream, just tell the agent which method to use.

Repos with uncommitted changes in the worktree are reported and left alone, and the others still finish. Worktrees stay until you archive the workstream.

## Dashboard (`ws`)

Run `ws` in a terminal to see the workstreams and Pi sessions of every project on the machine. Sessions that need you are at the top: a waiting dialog, an error, a failed start, or a finished run that you haven't looked at. The rest are grouped by project folder.

`ctx 74%` is how much of the model's context window a session has used. As in Pi's footer, it turns yellow above 70% and red above 90%. Under 100 columns, the list shows it only above 70%. It is missing until the model has answered, also after a compaction.

Press `Space` to open the details of the selected workstream: the question or error, its plan, next action, last update and session. They open next to the list, or in place of it in a terminal under 100 columns. There, the list also takes two lines per workstream.

A finished run counts as looked at once you go to the session from the dashboard, or press a key in it. Only reading its pane doesn't count, because Pi can't tell.

You can also open it from inside Pi, with `/ws all`, `Ctrl+Alt+O`, or `A` in `/ws`. It takes over Pi's terminal, and the session keeps working meanwhile:

- `q` goes back to the session, and so does `Enter` on the session's own row.
- `Enter` on another session in the same tmux, herdr or Rex switches to it, and closes the dashboard here. To switch again, open the dashboard there.
- If Pi runs in a plain terminal, `Enter` attaches to a tmux or herdr session. Detaching brings you back to the dashboard.

| Key | Action |
| :--- | :--- |
| `↑`/`↓` or `k`/`j` | Select |
| `Enter` | Go to the session's pane. If the dashboard doesn't run in the same one, it attaches to it, and detaching brings you back |
| `Space` | Open or close the details. `Esc` closes them too |
| `n` | Go to the next session that needs you, starting with the one that has waited longest |
| `/` | Filter the list by words in the name, project folder or state, such as `atlas working`. It also finds stopped workstreams. `Enter` keeps the filter, `Esc` clears it |
| `o` | Start a session for the workstream, with an optional task |
| `p` | Send a prompt to the running session without leaving the dashboard. If it is working, the prompt follows when the run ends. Prompt templates, skills and extension commands work, Pi's built-in commands such as `/compact` don't |
| `s` | Show or hide stopped workstreams. They are hidden at first, unless nothing is running |
| `q` | Quit |

- `Enter` also finds sessions you started yourself, as long as they run in tmux, herdr or Rex.
- From a tmux inside herdr, `Enter` can only select a herdr session, because herdr doesn't attach inside itself.
- Rex has no terminal client, so `Enter` brings up the Rex app. From outside the session's own Rex session, that needs exactly one open Rex app, with Remote Control turned on in it. Otherwise the session is only selected.
- A session started here gets the environment direnv loads for its own project folder, not the dashboard's. If the folder has an `.envrc` and direnv is not on `PATH`, the start is refused.
- A project appears once Pi (with this extension) or `ws` has run in its folder. The list is kept in `~/.pi/ws/projects/`.

### Side pane (`ws side`)

`ws side` shows the same list in a narrow form, for a pane that you keep open. Open it with `/ws side` in Pi, which puts it at the left of the session, with a [key in tmux, herdr or Rex](#a-key-for-the-side-pane), or run `ws side` in a pane of your own.

`Enter` shows the selected session next to it:

- **Side pane and session in the same tmux, herdr or Rex:** goes to the session's window, and the side pane comes along. It opens again there and closes here, so your own size for it isn't kept.
- **Side pane in another one,** such as a Rex pane beside a pane with tmux or herdr: the side pane stays, and tmux or herdr switches to the session. With several tmux terminals open, that is the one you used last.
- **Side pane in a plain terminal:** works like the normal dashboard.

#### A key for the side pane

tmux, herdr and Rex can each open the side pane with a key, from any pane, also one without Pi. `ws keys` prints the setting for each, with the paths on this machine. Paste the ones you want into the config files that it names; nothing is changed for you.

| In | Key |
| :--- | :--- |
| tmux | prefix, then `a` |
| herdr | prefix, then `a` |
| Rex | `Cmd+Shift+A` |

- The key opens the side pane at the left of the current pane and moves the focus to it. If the window already has a side pane, the key closes it.
- If they are nested, such as herdr inside tmux, each opens the side pane in itself.
- Rex's app has its command on `PATH` only in its own terminals, so run `ws keys` in one of those.
- Run `ws keys` again if Node or this package moves to another folder.

## Notifications

A session bound to a workstream gets your attention when a dialog waits for your answer (`attention`), a run failed (`error`), or a run and its subagents finished (`finished`). Who tells you depends on what the session runs in:

| Session runs in | Notification |
| :--- | :--- |
| herdr | herdr's own. They are off until you set `delivery` under `[ui.toast]` in its config |
| Rex | Rex's own, set in the Rex app under Settings > Notifications > Program Activity |
| tmux or a plain terminal | From this extension, shown by your terminal app |

In herdr and Rex, this extension stays quiet, so nothing is shown twice. If herdr runs inside tmux or Rex, herdr decides.

Elsewhere it asks the terminal to show the notification (OSC 9). Ghostty, iTerm2, kitty and WezTerm can, and Rex when tmux runs in it. Other terminals ignore it. In tmux it goes to the terminal you used last, also from hidden windows, and needs no tmux setting.

It waits 3 seconds first, and skips what is over by then. A focused session counts as you being there. Inside tmux, Pi learns the focus only with `set -g focus-events on` in `~/.tmux.conf`. Without it, having typed in the session in the last 30 seconds counts instead, so a short run can finish without a notification.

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

## Issue Trackers

The files are the source of truth. Remote issues are read or changed only when you or the agent ask for it.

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

## Status Cards

A session bound to a workstream writes `~/.pi/ws/status/<session-id>.json` whenever its state changes, and deletes it on exit. Other tools can read the directory.

| `status` | Meaning |
| :--- | :--- |
| `working` | A run is in progress, or subagents started with [pi-subagents](https://github.com/nicobailon/pi-subagents) are still running after it |
| `idle` | The last run finished |
| `attention` | A dialog is waiting for the user; `waitingFor` has its kind, title, and start time |
| `error` | The last run ended in an error; `error` says which |

Cards also hold the workstream and root, cwd, branch, model, session file, the first line of the latest prompt, the agent's last answer in the latest run (`result`, up to 4,000 characters), and the context use after the last turn. The full schema is `StatusCard` in `src/core/status/cards.ts`.

`finishedAt` is when the last run ended, unless you aborted it. `<session-id>.seen` holds the time you last looked at the session after that, in epoch milliseconds. If it is missing or older, the dashboards show the session as finished.

While subagents keep a session `working`, `subagentsRunning` is `true`. Pi then also reports `working` to its terminal instead of `done`, so Rex shows the session as active. herdr 0.9.5 can't: its status dot stays idle, and only the label from pi-subagents mentions them. herdr's preview build of 2026-12-05 reads Pi's report and shows it as working.

A crashed session leaves its card behind. Readers detect that by comparing `pid` and `processStart` with the running process; `StatusCardStore.list()` does this and returns such cards as `exited`. They are deleted after 7 days.

The path does not follow `PI_CODING_AGENT_DIR`, so sessions with different agent directories still see each other. `PI_WS_STATUS_DIR` overrides it, and must then be set for every session.

## Development

`src/core/` must not import Pi or anything outside itself, so that it can run in a standalone process. `test/core-standalone.test.ts` checks this.

```bash
npm run check
npm test
npm run build   # compiles the ws command to dist/, for the npm package only
```
