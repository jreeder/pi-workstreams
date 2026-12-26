# pi-workstreams

A [Pi](https://pi.dev) extension that keeps the state of long-running work in Markdown files, and runs a Pi session for each piece of work.

A workstream is a folder with the scope, decisions, plan, log and next action of one piece of work. Sessions bind to a workstream, and the agent reads and updates its files through the `workstream` tool.

The extension provides:

- a file format and templates for workstreams, with checks for files that are out of sync
- commands, a progress widget and a project dashboard in Pi
- `ws`, a shell command with a dashboard of all sessions on the machine
- starting sessions in tmux, herdr or Rex, with reports back to the session that started them
- git worktrees for each workstream, and merging or opening pull requests from them
- links to GitHub, GitLab and Jira issues

See the [workflow guide](docs/workflow.md) for how to use these together. This README is the reference.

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

Run these in Pi, in your project folder:

```text
/ws init workstreams          create the workstreams folder, once per project
/ws new checkout-retries      create a workstream and bind this session to it
```

Describe the work to the agent, and ask it to write the scope and plan into the workstream. The agent then updates the files while it works. `Ctrl+Shift+W` opens the project dashboard.

```text
/ws handoff                   before you end the session
/ws use checkout-retries      in the next session, to continue
/ws archive                   when the work is done
```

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

### Review comments

You can comment on a plan, or on any other Markdown file in the workstream's folder, in your editor:

```markdown
- [ ] `P1.2` Limit retries to 3 <!-- review: why 3? -->
```

`/ws review` sends all comments to the agent, with their files, lines and headings, and with instructions. The agent answers questions, makes the changes you ask for, records decisions in `context.md`, and removes each comment that it has handled. It leaves a comment in the file if it is unclear or it disagrees, and says so. It doesn't start the implementation.

| Syntax | Notes |
| :--- | :--- |
| `<!-- review: text -->` | Hidden when the Markdown is rendered. Can have several lines |
| `<! text >` | Shorter, but usually shown as text when rendered. Can't contain `>` or a blank line |

- Other HTML comments aren't sent, and neither are comments in code.
- Tasks inside a comment don't count as tasks of the plan.
- `/ws lint` lists the open comments, and `/ws archive` names them before you confirm.

To use your own instructions, set `reviewPrompt` in `~/.pi/agent/settings.json`. It replaces the built-in ones, and must contain `{{comments}}`, the numbered list of comments. It can also call a Pi prompt template:

```json
{ "workstreams": { "reviewPrompt": "/review-docs \"{{comments}}\"" } }
```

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
| `/ws lint [slug]` | List format problems, drift between files and open review comments |
| `/ws review [slug]` | Send your [review comments](#review-comments) to the agent |
| `/ws migrate [slug]` | Upgrade an older workstream to `workstream/v1` |
| `/ws archive [slug]` | Move a workstream to `completed/`, and delete its [worktrees](#worktrees) |
| `/ws link`, `pull`, `reconcile`, `publish`, `issue` | Work with [issue trackers](#issue-trackers) |
| `/ws who` | Show the sessions and `pi-side-agents` bound to workstreams of this project |

A bound session also shows its workstream in the footer, the terminal title and a progress widget below the editor. In the footer and the widget, `⚠2` means 2 drift findings, `⇅2` means 2 differences with the issue tracker, and `✎2` means 2 open [review comments](#review-comments). The widget shows `● unsynced` after three file edits without an update to the workstream.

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

The agent uses a single tool, `workstream`. The bundled [skill](skills/workstreams/SKILL.md) tells it how and when to use it. You can ask for any of these actions in plain language, for example "add a phase for the migration" or "what is left on this workstream?".

A second skill, [`review-tools`](skills/review-tools/SKILL.md), tells the agent how to have you review code changes in [tuicr](https://github.com/agavra/tuicr), [hunk](https://github.com/modem-dev/hunk) or a similar tool, and how to handle your comments. Pi loads it when you ask for such a review, or with `/skill:review-tools`. The tools themselves aren't included.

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
| `reviewPrompt` | built in | [The instructions](#review-comments) that `/ws review` sends |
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

Each workstream can run in its own Pi session, in a tmux window, herdr tab or Rex window. To start one:

| From | How |
| :--- | :--- |
| The project dashboard | Open `/ws`, select a workstream and press `o` |
| Pi | `/ws start <slug> [task]` |
| A shell | `ws start <slug> [task]`. It takes you to the new window. Add `-d` to leave it in the background |
| The agent | Ask it, for example "create a workstream for this and start a new session on it". It writes the files and passes on the task. Your session isn't bound to the new workstream |

An agent in a session that another agent started can't start more sessions. You can still run `/ws start` there yourself.

This needs tmux 3.2 or later, herdr (tested with 0.9.5), or Rex (tested with 1.0.1). On macOS, it is used with herdr inside the Rex app. Sessions directly in tmux or in a Rex pane have only been tested on Linux, and those in Rex without its app. To use `ws` in a shell, [link it first](#the-ws-shell-command).

### Where the session opens

With `sessionManager` set to `"auto"`, the default, a session opens in the tmux, herdr or Rex that the current session runs in. If they are nested, the innermost one is used. Outside all of them, tmux is used. To always use one, set `"tmux"`, `"herdr"` or `"rex"` in `~/.pi/agent/settings.json`:

```json
{ "workstreams": { "sessionManager": "herdr" } }
```

- **Grouping:** the workstreams of a project folder share one tmux session, herdr workspace or Rex session. An existing one is used if it already holds the project's workstreams, or if it is in the current folder or the closest folder above it. Otherwise a new one is created and named after the folder. One in your home folder is used only from inside it.
- **Environment:** the new session gets the variables of the session or shell that starts it, including those from direnv. Restart the session after changing `.envrc`.
- **One session per workstream:** if the workstream already has a window, `ws start` goes to it, and `/ws start` tells you where it is. If it is open in a Pi session elsewhere, the start fails.
- **Binding:** if the current session is bound to the workstream, it is unbound first. If the start fails, it is bound again.

### The first prompt

Set `startPrompt` in `~/.pi/agent/settings.json` to wrap every task in your own prompt, such as a Pi prompt template named `orchestrator`:

```json
{ "workstreams": { "startPrompt": "/orchestrator \"{{task}}\"" } }
```

Keep the quotes around `{{task}}`, so that a task can contain line breaks and quotes. Your template must use `$1`, `$@` or `$ARGUMENTS`, because Pi drops arguments that a template doesn't use.

| You start a session | With `startPrompt` | Without it |
| :--- | :--- | :--- |
| With a task | Your prompt, with the task in it | The task is the first prompt |
| Without a task | Your prompt, with the task to pick up the workstream at its next open task | The session waits for you |
| With a task that starts with `/` | The task as it is, so you can use another template once | The same |

If the agent starts a session without a task, that session always begins with the next open task.

To start Pi with other arguments, set the command in `~/.pi/agent/settings.json`. Like `startPrompt`, it is ignored in project settings, so a cloned repo can't choose what runs:

```json
{ "workstreams": { "launchCommand": ["pi", "--model", "my-model"] } }
```

## Messages between sessions

A session that was started by an agent reports back to that agent's session. No other package is needed.

| Event | Reported |
| :--- | :--- |
| All tasks of a phase are checked off | Yes, with the agent's last answer. If the run takes more than another minute, with the title of the latest entry in `status.md` instead |
| A run fails | Yes, with the error. If several fail in a row, only the first |
| The agent is blocked | Yes, the agent sends a report itself. You can also ask it for one at any time |
| The workstream is archived with open phases | Yes |
| A run ends without completing a phase | No |
| A dialog waits for you | No, but you get a [notification](#notifications) |

The report arrives as a new message, after the current run if there is one. If the receiving session is closed, the report waits up to 7 days. You see it when you resume the session, and the agent reads it with your next prompt.

The agent can also query other sessions of the project:

| Action | Result |
| :--- | :--- |
| `session_status` | The state of each session. With a `slug`, also the last answer, the error or the open question of that session |
| `session_wait` | Waits until the sessions in `slugs` are done, or one of them needs you, fails, crashes or is closed. Stops after `timeoutMinutes` (default 10) or when you press `Esc` |

Both work with sessions that you started yourself, too. Those don't send reports.

Reports go one way, so that two agents can't prompt each other in a loop. A started session can't prompt other sessions, and the agent that started it can't send it follow-ups. To answer it, go to the session or press `p` in the [dashboard](#dashboard-ws).

## Worktrees

A workstream can have its own git worktree in each repo it changes, so that parallel sessions don't edit the same checkout. Tell the agent which repos need one, for example "use worktrees for api and web", or let it decide. It creates them in `<project folder>/.worktrees/<slug>/<repo>`, with the `worktree` action of the tool:

| Parameter | Meaning |
| :--- | :--- |
| `repos` | Repo folders, relative to the project folder. If one fails, the others are still created |
| `branch` | Branch name, the same in every repo. Default: `ws/<slug>`. An existing branch is reused |
| `base` | What a new branch starts from, such as `origin/main`. Default: the current commit of the repo's shared checkout. Nothing is fetched |

- Untracked files, such as `.env` and installed dependencies, aren't copied.
- Pi still starts in the project folder. The agent is told to change those repos only in the worktrees, but the extension doesn't enforce it.
- Archiving deletes the worktrees, including ignored files such as `node_modules`. It keeps branches, and worktrees with uncommitted changes or a detached HEAD.
- Worktrees made with plain git aren't tracked.

### Finishing

When the work is committed, tell the agent to finish the workstream. The `finish` action handles each worktree with one of two methods:

| Method | What happens |
| :--- | :--- |
| `merge` | Your local main branch moves forward to the workstream's branch. Nothing is pushed. If main has other commits, the agent merges them into the worktree and tests there first |
| `request` | The agent pushes the branch and opens a pull or merge request, with a mention of the linked issues |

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

`method` is `"auto"`, `"merge"` or `"request"`. `target` is the branch that the work goes to. If you leave it out, that's the remote's default branch, or else `main` or `master`. In `repos`, you can set both for single repos, by their folder in the project. To choose for one workstream, tell the agent.

A worktree with uncommitted changes is skipped and reported, and the others still finish. All worktrees stay until you archive the workstream.

## Dashboard (`ws`)

Run `ws` in a terminal to list the workstreams and Pi sessions of every project on the machine. To open it inside Pi, use `/ws all`, `Ctrl+Alt+O`, or `A` in `/ws`.

Sessions that need you are listed first. They have a question, an error, a failed start, or a finished run that you haven't looked at. The rest are grouped by project folder.

| Key | Action |
| :--- | :--- |
| `↑`/`↓` or `k`/`j` | Select |
| `Enter` | Go to the session. If the dashboard isn't in the same tmux or herdr, it attaches to it, and detaching brings you back |
| `Space` | Open or close the details. `Esc` closes them too |
| `n` | Go to the next session that needs you, starting with the one that has waited longest |
| `/` | Filter the list by words in the name, project folder or state, such as `atlas working`. It also finds stopped workstreams. `Enter` keeps the filter, `Esc` clears it |
| `o` | Start a session for the workstream, with an optional task |
| `p` | Send a prompt to the running session without leaving the dashboard. If it is working, the prompt follows when the run ends. Prompt templates, skills and extension commands work. Pi's built-in commands, such as `/compact`, don't |
| `s` | Show or hide stopped workstreams. They are hidden at first, unless nothing is running |
| `q` | Quit |

- **Details:** `Space` shows the question or error, the plan, the next action and the last update. In a terminal under 100 columns, the details replace the list.
- **Context use:** `ctx 74%` is the share of the model's context window that a session has used. It is yellow above 70% and red above 90%. Terminals under 100 columns show it only above 70%. After a compaction it is missing until the model answers again.
- **Finished runs:** a run counts as looked at after you go to the session from the dashboard or press a key in it. Reading its pane doesn't count, because Pi can't detect that.
- **Inside Pi:** the session keeps working while the dashboard is open, and `q` returns to it. If `Enter` switches to another session, the dashboard closes.
- **Environment:** a session started here gets the direnv variables of its own project folder. If that folder has an `.envrc` and direnv isn't on `PATH`, the start fails.

Limits:

- A project is listed after `ws`, or Pi with this extension, has run in its folder once.
- `Enter` finds only sessions that run in tmux, herdr or Rex.
- In a tmux inside herdr, `Enter` selects a herdr session but doesn't show it, because herdr can't attach inside itself.
- From outside a session's own Rex session, `Enter` shows it only if exactly one Rex app is open, with Remote Control turned on. Otherwise it only selects it.

### Side pane (`ws side`)

The side pane shows the same list in a narrow form next to a session. Open it with `/ws side` in Pi, with a [key](#a-key-for-the-side-pane), or by running `ws side` in a pane.

`Enter` shows the selected session next to it:

| Side pane is in | What `Enter` does |
| :--- | :--- |
| The same tmux, herdr or Rex as the session | Goes to the session's window, and opens the side pane there. It doesn't keep a size that you gave it |
| Another one, such as a Rex pane beside a pane with tmux | Stays where it is and switches the other pane to the session. If you have several tmux terminals open, it switches the one you used last |
| A plain terminal | The same as in the normal dashboard |

#### A key for the side pane

You can open the side pane with a key from any pane, even one without Pi. Run `ws keys`, and paste the setting for the one you use into the config file that it names.

| In | Key |
| :--- | :--- |
| tmux | prefix, then `a` |
| herdr | prefix, then `a` |
| Rex | `Cmd+Shift+A` |

The same key closes the side pane again. If you use herdr inside tmux, each has its own key and its own side pane.

For Rex, run `ws keys` in a Rex terminal, because only those have Rex's command on their `PATH`. If Node or this package moves to another folder, run it again and paste the new setting.

## Notifications

A session bound to a workstream sends a notification for these events:

| Event | Meaning |
| :--- | :--- |
| `attention` | A dialog waits for your answer |
| `error` | A run failed |
| `finished` | A run and its subagents finished |

The source depends on what the session runs in. For herdr inside tmux or Rex, it is herdr.

| Session runs in | Notification |
| :--- | :--- |
| herdr | herdr's own. They are off until you set `delivery` under `[ui.toast]` in its config |
| Rex | Rex's own, set in the Rex app under Settings > Notifications > Program Activity |
| tmux or a plain terminal | From this extension, shown by your terminal app |

In tmux or a plain terminal, your terminal app has to support OSC 9 notifications. Ghostty, iTerm2, kitty and WezTerm do, and so does Rex when tmux runs in it. In tmux, the notification goes to the terminal you used last.

Nothing is sent if the session has the focus, or if you press a key in it or the event is over within 3 seconds. In tmux, Pi detects focus only if `~/.tmux.conf` has `set -g focus-events on`. Without it, a session that you typed in during the last 30 seconds counts as focused, so a short run can finish without a notification.

To choose the events or use a program of your own, set `notify` in `~/.pi/agent/settings.json`, then run `/reload`. Set it to `false` to turn this extension's notifications off. This doesn't change what herdr and Rex send.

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
