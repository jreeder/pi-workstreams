# Workstream workflow

A workstream is a folder of Markdown files that holds the state of one piece of work: scope, decisions, plan, log and next action. Pi sessions read and update the files through the `workstream` tool, so the state isn't tied to one session's context.

The workflow:

1. [Set up](#1-set-up-the-project) a workstreams folder, once per project.
2. [Create](#2-create-a-workstream) a workstream and review its plan.
3. [Work](#3-work-on-it) in a session that is bound to it.
4. [Hand off](#4-hand-off-to-a-new-session) when you end the session. Repeat 3 and 4 until the plan is done.
5. [Finish](#5-finish-and-archive): merge or open pull requests, then archive.

You can do this in one session at a time, or run [several workstreams in parallel](#parallel-workstreams). The [README](../README.md) has the reference for all commands and settings.

## 1. Set up the project

Run Pi in the folder that contains all the code the work touches. This can be a repo, or a plain folder with several repos in it. Create the workstreams folder:

```text
/ws init workstreams
```

Result, for a project with two repos:

```text
project/
├── api/                  git repo
├── web/                  git repo
└── workstreams/
    ├── active/
    │   └── README.md     index of active workstreams
    └── completed/
```

The extension doesn't commit these files. Put them under version control if you want history.

## 2. Create a workstream

Discuss the work with the agent, then have it write the result down:

> Create a workstream called checkout-retries. Write the scope, decisions and a plan in phases.

Or run `/ws new checkout-retries` to get the templates and fill them in yourself. Both create `workstreams/active/checkout-retries/` and bind the session to it.

| File | Contents |
| :--- | :--- |
| `context.md` | Goal, scope, baseline, decisions, constraints, linked issues |
| `plan.md` | Phases. Each has a goal, tasks and an exit gate |
| `status.md` | Dated log. Entries are added, not rewritten |
| `handoff.md` | Current state, branches, open problems, next action |
| `records/` | Research, design notes, test results |

A phase in `plan.md` looks like this:

```markdown
## Phase 1 — Retry failed charges

**Goal:** Retry charges that fail with a timeout.

- [x] `P1.1` Add a retry queue
- [ ] `P1.2` Limit retries to 3

**Exit gate:** Integration tests pass.
```

Review `context.md` and `plan.md` before the work starts:

- Later sessions see the files, not the conversation. Anything they need has to be in there.
- A phase is complete when all its tasks are checked. Progress and reports to other sessions are based on that, so split phases at points that can be verified.
- Work that can be done independently and in parallel should be a separate workstream.

To give feedback, write comments into the files, next to the text they are about:

```markdown
- [ ] `P1.2` Limit retries to 3 <!-- review: why 3? -->
```

Save the files, then run `/ws review`. The agent gets all comments with instructions to answer or apply them and to remove the ones it has handled. Repeat this until you have no more comments. It works at any later point too. See [Review comments](../README.md#review-comments).

## 3. Work on it

A session is bound to one workstream at a time. To bind one:

| Where | Command |
| :--- | :--- |
| In Pi | `/ws use checkout-retries` |
| When starting Pi | `pi --workstream checkout-retries` |

The agent gets a summary with the next prompt: paths, progress, current phase, latest log entry, next action and worktrees. It gets it again after each compaction.

While it works, the agent checks off tasks in `plan.md` and adds milestones to `status.md`. Progress is shown in the footer and in a widget below the editor. `● unsynced` in the widget means that files were edited three or more times without an update to the workstream. Ask the agent to update it.

`/ws` opens the files and the task list. You can also edit the files in any editor.

## 4. Hand off to a new session

Before you close a session, or when its context gets too full:

```text
/ws handoff
```

The agent updates `handoff.md` and `status.md`, and syncs the other files. In the new session, bind the workstream and tell the agent to continue.

## 5. Finish and archive

Review the changes. To do that in a terminal review tool, such as [tuicr](https://github.com/agavra/tuicr) or [hunk](https://github.com/modem-dev/hunk), tell the agent:

> I want to review the changes in tuicr.

The agent opens the tool, or gives you the command for each repo. Write your comments in the tool, then tell the agent that you are done. It reads the comments, answers or applies them, and reports on each. Keep hunk open until the agent has read them, because it doesn't save them.

If the work was done in [worktrees](#worktrees), tell the agent:

> Commit the changes and finish the workstream.

What happens in each repo depends on the workstream:

| Workstream | Default |
| :--- | :--- |
| No linked issues, or the repo has no remote | Fast-forward the local main branch to the workstream's branch. Nothing is pushed. If main has other commits, the agent merges main into the worktree and tests there first |
| Linked issues | Push the branch and open a pull or merge request |

You can [change the default](../README.md#finishing), or tell the agent which method to use. Without worktrees, commit and merge as usual.

After everything is merged:

```text
/ws archive
```

This moves the folder to `completed/` and deletes the worktrees. Branches are kept, and so are worktrees with uncommitted changes.

## Parallel workstreams

Each workstream can have its own Pi session, in a tmux window, herdr tab or Rex window.

### Start a session

| Started from | How | Reports back |
| :--- | :--- | :--- |
| The agent in your session | "Start a new session on checkout-retries and begin with phase 1" | Yes, to your session |
| Pi | `/ws start checkout-retries [task]` | No |
| A shell | `ws start checkout-retries [task]` | No |

If your session is bound to that workstream, it is unbound first.

A session that reports back sends a message when a phase is complete, a run fails or the agent is blocked. Your agent can't reply to it. Answer in that session, or send it a prompt from the dashboard.

### Worktrees

Sessions that change the same repo need separate checkouts. Tell the agent which repos need a worktree:

> Use worktrees for api and web.

It creates them in `.worktrees/checkout-retries/`, on the branch `ws/checkout-retries` in each repo. Untracked files, such as `.env` and installed dependencies, aren't copied and have to be set up in each worktree.

### Monitor sessions

`ws` in a shell, or `Ctrl+Alt+O` in Pi, opens a dashboard with the sessions of all projects on the machine. Sessions that wait for input, failed, or finished since you last looked are listed first.

| Key | Action |
| :--- | :--- |
| `n` | Go to the session that has waited longest |
| `Enter` | Go to the selected session |
| `Space` | Show its plan, last update and next action |
| `p` | Send it a prompt |
| `o` | Start a session for a workstream |

`/ws side` shows the same list in a narrow pane next to the session. See also [notifications](../README.md#notifications).

## Issue trackers

Linking a workstream to GitHub, GitLab or Jira issues is optional. Nothing syncs automatically.

| Command | Action |
| :--- | :--- |
| `/ws new --from owner/repo#42` | Create a workstream from an issue |
| `/ws link owner/repo#42` | Link an issue to the current workstream |
| `/ws pull` | Fetch issue status and compare it with the plan |
| `/ws reconcile` | Check off tasks whose issues are closed, and add missing child issues to the plan |
| `/ws publish` | Draft a status comment, open it for editing, then post it |
| `/ws issue <title>` | Create a follow-up issue |

See [Issue trackers](../README.md#issue-trackers) for requirements.

## Troubleshooting

| Problem | Fix |
| :--- | :--- |
| Dates, progress or the index are out of date | `/ws sync`. `/ws lint` lists what is left |
| The agent doesn't use the workstream | Check that the footer shows it. If not, `/ws use <slug>` |
| `ws start`: already open in another Pi session | Use that session, or run `/ws off` in it |
| `ws start`: the task was not sent | The session is already running. Send the task with `p` in the dashboard |
| A project is missing from the dashboard | Run `ws` in its folder once |
| A worktree is left after archiving | It has uncommitted changes or a detached HEAD. Save what you need, then run `git worktree remove` |
