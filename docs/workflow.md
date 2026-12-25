# Working with workstreams

A Pi session only remembers what fits in its context. When the context is full, Pi compacts it, and when you open a new session you explain everything again. That's fine for a small fix. It's a waste of time when the work takes a week, or when you work on four things at once.

A workstream keeps that information in files. It's a folder of Markdown files for one piece of work, and the agent updates them while it works. Any session can read them and continue. That means you can close a session whenever you like, and run several at the same time.

This guide follows one workstream from start to finish, in a made-up project called `shop` where failed payments need retries. It assumes you already use Pi and git. The [README](../README.md) covers every command and setting.

## Setting up the project

Start Pi in the folder that contains everything the work touches. If your project is a single repo, that's the repo. `shop` has two, so it's the folder above them. Run this once:

```text
/ws init workstreams
```

This creates a folder for the workstreams, next to the code:

```text
shop/
├── api/              git repo
├── web/              git repo
└── workstreams/
    ├── active/
    │   └── README.md     index of the active workstreams
    └── completed/        archived workstreams
```

The files are yours to commit or ignore. The extension never commits them.

## Creating a workstream

Talk the problem through with the agent first, as you normally would. Once you know what you want, ask it to write that down:

> Create a workstream called checkout-retries. Write up the scope, what we decided and why, and a plan in phases.

You now have a folder `active/checkout-retries/` with four main files:

```text
context.md     what you're doing and what you decided
plan.md        the tasks, split into phases
status.md      a log of what got done
handoff.md     where things stand and what to do next
```

Read `context.md` and `plan.md` before any work starts. The next session reads these files, not your conversation, so anything that isn't in them is lost. If half the plan could go ahead without waiting for the other half, make it two workstreams.

You can also run `/ws new checkout-retries` and fill in the files yourself.

## Doing the work

A session works on one workstream at a time, the one it's bound to. The session that created `checkout-retries` is bound to it already. In any other session, run:

```text
/ws use checkout-retries
```

With your next prompt, the agent gets a short summary: the current phase, the latest status and the next action. It gets a new one after each compaction.

Then work as you normally would. The agent checks off tasks in the plan and logs what it finished. A widget under the editor shows how far along it is. If the widget says `● unsynced`, the agent has edited code without updating the workstream, so ask it to do that. To see the files without leaving Pi, run `/ws`.

When you want to stop, or the session has been compacted a few times and starts to forget details, run:

```text
/ws handoff
```

The agent writes down where things stand and what comes next. Then open a new session, bind the workstream, and say "continue".

## Running more than one

Say you want the retries built while you work on something else. Hand the workstream to another session:

> Start a new session on checkout-retries and have it begin with phase 1. Use worktrees for api and web.

A new Pi session opens in its own tmux window and starts on phase 1. In herdr it's a tab, and in Rex a window. Your session is no longer bound to the workstream.

The worktrees stop the two sessions from changing each other's files. The agent makes one for each repo in `.worktrees/checkout-retries/`, on a branch called `ws/checkout-retries`. Git only puts tracked files in them, so the new session has to install dependencies and set up any `.env` files itself. If only one session is touching a repo, skip the worktree.

You don't have to check whether it's done. When the agent in your session starts another one, it gets a message each time a phase is complete, which means that all its tasks are checked off. It also hears about failed runs, and about anything the other agent is stuck on. That's worth remembering when you read a plan: end each phase at a point where you'd want to know.

Your agent can't answer those messages. If the other session needs an answer, you give it.

You can start sessions yourself too, with `ws start checkout-retries` in a shell or `/ws start checkout-retries` in Pi. Those don't send messages to anyone.

## Seeing which session needs you

Run `ws` in a terminal. This dashboard shows the sessions of every project on your machine, with the ones waiting for you at the top.

Press `n` to jump to the one that has waited longest. Answer it, come back, and press `n` again until nothing is waiting. `Space` shows a workstream's plan and last update, and `p` sends a prompt to its session without leaving the dashboard.

If you want the list on screen all the time, `/ws side` opens it as a narrow pane next to your session. You can also get a [notification](../README.md#notifications) when a session needs something.

## Keeping an issue tracker up to date

Skip this if your work isn't tracked anywhere else.

If the retries were already a GitHub issue, you could have started from it with `/ws new --from owner/repo#42`, which takes the title and goal from the issue. For a workstream that exists, `/ws link owner/repo#42` adds the link. GitLab and Jira [work too](../README.md#issue-trackers).

Issues never sync on their own. `/ws pull` compares the linked issues with your plan, and `/ws reconcile` updates the plan to match. When you reach a milestone, `/ws publish` drafts a comment for you to edit and post. Work that turns up along the way and doesn't belong in this plan can go straight to the tracker with `/ws issue <title>`.

## Finishing

When the last phase is done, look over the changes in the worktrees. If you're happy:

> Commit everything and finish the workstream.

Without a linked issue, the agent merges each branch into your local main branch and pushes nothing. If main has moved on, it merges main into the worktree first and tests there. With a linked issue, it pushes the branches and opens pull or merge requests. You can [change that](../README.md#finishing), or just say which one you want. If you didn't use worktrees, there's nothing to finish. Commit and merge as usual.

Once everything is merged:

```text
/ws archive
```

The folder moves from `active/` to `completed/`, and the worktrees are deleted. The branches stay, and so does any worktree with uncommitted changes.

## When something goes wrong

| What you see | What to do |
| :--- | :--- |
| Dates, progress or the index are out of date | Run `/ws sync`. `/ws lint` lists what's still off |
| The agent seems to have forgotten the workstream | Look at the footer, which shows the one the session is bound to. `/ws use <slug>` binds it again |
| `ws start` says it's already open in another session | Use that session, or run `/ws off` in it |
| `ws start` says the task wasn't sent | The session is already running. Send the task with `p` in the dashboard |
| A project is missing from the dashboard | Run `ws` in its folder once |
| A worktree is still there after archiving | It had uncommitted changes or wasn't on a branch. Save what you need, then use `git worktree remove` |
