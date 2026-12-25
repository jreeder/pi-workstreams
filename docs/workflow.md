# The Workstream Workflow

This guide shows how to take a piece of work from idea to archive with pi-workstreams, first in one Pi session and then in several at once. The [README](../README.md) has the full reference for each command.

## The idea

A Pi session is temporary. Its context fills up, gets compacted, and is gone when you start a new one. Real work often takes longer than that, and often several pieces of it run at the same time.

A workstream moves what matters out of the session and into files:

| Question | File |
| :--- | :--- |
| What are we doing, and what did we decide? | `context.md` |
| What is left? | `plan.md` |
| What happened? | `status.md` |
| Where do I continue? | `handoff.md` |

This makes sessions replaceable. Any session can attach to the workstream and continue, and a dashboard can show the progress of all of them. It works only as well as the files are kept, so the agent updates them while it works, not at the end.

The workflow has three roles:

- **You** decide what gets done, answer questions and approve the result.
- **A lead session per workstream** does the work. It can use subagents of its own.
- **A coordinating session**, if you want one, creates workstreams and starts their lead sessions. It can be any Pi session in the project folder.

```mermaid
flowchart LR
    A[Create] --> B[Plan]
    B --> C[Start a session]
    C --> D[Work and check off tasks]
    D --> E{All phases done?}
    E -- no --> F[Handoff]
    F -- next session --> D
    E -- yes --> G[Finish: merge or request]
    G --> H[Archive]
```

## Set up a project

Run Pi in the folder that holds everything the work touches. That can be a single repo, or a plain folder with several repos in it:

```text
shop/                  start Pi here
├── api/               git repo
├── web/               git repo
└── workstreams/       can be a git repo too
```

Create the root once:

```text
/ws init workstreams
```

The files are plain Markdown, so commit them if you want history or want to share them. The extension doesn't commit them for you.

## Create and plan a workstream

Use one workstream for each outcome that you would finish, merge and archive on its own. If two parts can be done by different sessions without waiting for each other, they are probably two workstreams.

You can run `/ws new checkout-retries`, or let the agent do it once you have talked the work through:

> Create a workstream for this. Write down the scope, the decisions we made and why, and a plan in phases.

Check the plan before any work starts. Three things matter most:

- **Phases end at points you care about.** Reports to other sessions and the progress in the dashboard follow the phases. A phase is complete when all its tasks are checked off.
- **Each phase has an exit gate** that can be checked, such as "the integration tests pass against the staging database".
- **`context.md` stands on its own.** The next session sees the files, not your conversation.

If the work starts from an issue, `/ws new --from owner/repo#42` fills in the title and goal.

## Work in one session

Bind the session with `/ws use checkout-retries`, or start Pi with `pi --workstream checkout-retries`. With your next prompt, the agent gets a summary: where the files are, the current phase, the latest status and the next action. It gets it again after a compaction.

Then work as usual. The agent checks off tasks in `plan.md` and logs milestones in `status.md`. The widget below the editor shows the progress. If it says `● unsynced`, the agent has edited files without updating the workstream, so remind it.

You can also change the files yourself, in an editor or with `Space` on a task in `/ws`.

### Stop and continue

Before you close a session or start a fresh one:

```text
/ws handoff
```

The agent then writes the current state and the exact next action into `handoff.md`. In the next session, bind the workstream and say "continue". A fresh session with a good handoff is often better than a long one that was compacted several times.

## Run workstreams in parallel

Each workstream gets its own Pi session, in its own tmux window, herdr tab or Rex window. A session on one workstream stays on it, so its context isn't filled with the others.

### Hand work to a new session

From the session where you discussed the work:

> Create a workstream for the payment retries, and start a new session on it. It should begin with phase 1.

The agent creates the workstream without binding your session, writes its files, and starts the new session with the task. Your session stays free for the next thing.

You can also start one yourself, with `/ws start <slug> [task]`, `o` in `/ws`, or `ws start <slug> [task]` in a shell. The difference is who hears about it later:

| Started by | Reports back to | Can its agent start more sessions? |
| :--- | :--- | :--- |
| The agent | The session that started it | No |
| You | Nobody. You follow it in the dashboard | Yes |

If all your sessions should begin with the same instructions, put them in a Pi prompt template and set [`startPrompt`](../README.md#starting-workstreams).

### Keep the code apart

Two sessions that edit the same checkout get in each other's way. Give each workstream its own git worktrees:

> Use worktrees for api and web.

The agent creates them in `.worktrees/<slug>/`, on the branch `ws/<slug>` in every repo. Files that git doesn't track, such as `.env` and installed dependencies, aren't copied, so the session has to set those up first. A workstream that only reads code, or that is the only one in its repo, doesn't need a worktree.

### Watch all of them

Run `ws` in a terminal, or press `Ctrl+Alt+O` in Pi. It lists the sessions of every project, and the ones that need you are at the top. A usual round is:

1. Press `n` to go to the session that has waited longest. Answer it there.
2. Go back to the dashboard, and repeat until nothing needs you. If you opened it inside Pi, open it again there.
3. Press `Space` on a workstream to read its last update and next action without leaving the dashboard.
4. Press `p` to send a prompt to a running session.

If you'd rather keep the list visible, `/ws side` opens it as a narrow pane next to the session. [Notifications](../README.md#notifications) tell you when to look.

### Let the agents talk

A session that an agent started reports to the session that started it when it completes a phase, fails or is blocked. The coordinating session can end its turn meanwhile. The report starts a new one.

You can also ask the coordinating session directly:

> What are the other sessions doing?

> Wait for checkout-retries, then update the docs with what it changed.

Reports go one way. When a session is blocked, the coordinating agent can tell you what it needs, but can't answer it. Go to the session yourself, or press `p` in the dashboard.

## Finish and archive

When the last phase is done and you are happy with the result:

> Commit everything and finish the workstream.

The agent brings each worktree's work to the main branch in one of two ways:

- **Local merge:** the default without linked issues, or without a remote. Your local main branch moves forward to the workstream's branch. Nothing is pushed. If main has moved on, the agent first merges it into the worktree and tests there.
- **Pull or merge request:** the default for workstreams with linked issues. The agent pushes the branch and opens the request.

You can [choose per project or repo](../README.md#finishing), or just tell the agent which one you want.

Work without worktrees has nothing to finish this way. Commit and merge it as you normally would.

Then archive it, after its requests are merged:

```text
/ws archive
```

This moves the folder to `completed/`, where you can still read it with `Tab` in `/ws`, and deletes the worktrees. Branches stay, and so does any worktree with uncommitted changes.

## Work with an issue tracker

The plan is for you and the agents. The tracker is for everyone else. Keep the detail in the plan, and update the tracker at milestones:

1. Link the issue with `/ws link <ISSUE>`, or create the workstream from it.
2. Run `/ws pull` when you return to the work, to see what changed there. `/ws reconcile` applies it to the plan.
3. Run `/ws publish` at a milestone. You can edit the comment before it is posted.
4. When you find work that is out of scope, run `/ws issue <title>` instead of adding it to the plan.

See [Issue Trackers](../README.md#issue-trackers) for what each tracker needs.

## An example

You are in `shop/`, talking with the agent about failed payments.

1. You agree on an approach. *"Create a workstream for this and start a session on it. Use worktrees for api and web."* A new window opens and starts working. You keep talking about something else.
2. A message arrives in your session: phase 1 is complete, with the other agent's last answer.
3. The dashboard shows `checkout-retries` at the top, because a dialog is waiting. You press `Enter`, answer it, and go back.
4. In the evening you run `/ws handoff` in that session and close it.
5. The next morning, `ws start checkout-retries "Continue with the next action"` opens it again.
6. All phases are done. You review the changes in the worktrees and say *"finish it"*. The branches are merged into your local main branches.
7. `/ws archive` moves it to `completed/` and removes the worktrees.

## When something is off

| Problem | What to do |
| :--- | :--- |
| The dates, overview or index are out of date | `/ws sync`. `/ws lint` shows what is still wrong |
| The agent forgot what it was working on | Check that the footer shows the workstream, or run `/ws use <slug>` |
| `ws start` says that the workstream is open in another session | Run `/ws off` there, or keep using that session |
| `ws start` says that the task was not sent | The session is already running. Send the task with `p` in the dashboard |
| A project is missing from the dashboard | Run Pi or `ws` in its folder once |
| Finishing is blocked | Commit the changes in the worktree, or have the agent merge main into it, and finish again |
| A worktree is still there after archiving | It had uncommitted changes or no branch. Save what you need, then remove it with `git worktree remove` |
