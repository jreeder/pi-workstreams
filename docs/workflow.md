# Working with workstreams

Pi sessions don't last. The context fills up, it gets compacted, and when you open a new session you explain everything again. That's fine for a small fix. It gets old when the work takes a week, or when you have four things going at once.

A workstream is a folder of Markdown files that holds what a session would otherwise forget. `context.md` says what you're doing and what you decided. `plan.md` is the task list, split into phases. `status.md` is the log, and `handoff.md` says where to pick up. The agent keeps them current while it works, and any later session can read them and carry on.

This guide follows one workstream from start to finish. We'll use a made-up project called `shop`, where failed payments need retries. The [README](../README.md) covers every command and setting.

## Setting up the project

```text
shop/
├── api/            git repo
├── web/            git repo
└── workstreams/
```

Start Pi in the folder that contains everything the work touches. Here that's `shop`, which isn't a git repo itself. If your project is a single repo, start in that.

Then run this once:

```text
/ws init workstreams
```

The files are yours to commit or ignore. The extension never commits them.

## Creating a workstream

Talk the problem through with the agent first, as you normally would. Once you know what you want, have it write that down:

> Create a workstream called checkout-retries. Write up the scope, what we decided and why, and a plan in phases.

You can also run `/ws new checkout-retries` and fill in the files yourself. If there's already a GitHub issue, `/ws new --from owner/repo#42` takes the title and goal from it.

Read the plan before you let anything start. The next session won't see your conversation, so anything missing from `context.md` is lost. Look at where the phases end, too. A phase is done when all its tasks are checked, and that's when other sessions hear about it, so end each one at a point where you'd want to know.

If half the plan could go ahead without waiting for the other half, split it into two workstreams.

## Doing the work

The session that created the workstream is already bound to it. In any other session, run `/ws use checkout-retries`. The agent gets a short summary with your next prompt: the current phase, the latest status and the next action. It gets a new one after each compaction.

From there you work the way you always do. The agent checks off tasks and logs what it finished, and a widget under the editor shows how far along it is. If the widget says `● unsynced`, the agent has been editing code without touching the workstream. Tell it to catch up.

When you want to stop, or the session has been compacted a few times and is getting vague, run:

```text
/ws handoff
```

The agent writes down where things stand and what comes next. Open a new session, bind the workstream, and say "continue".

## Running more than one

Say you're still in that first session and want the retries built while you move on to something else:

> Start a new session on checkout-retries and have it begin with phase 1. Use worktrees for api and web.

A new Pi session opens in its own tmux window, herdr tab or Rex window, and gets to work. Yours lets go of the workstream and is free again.

The worktrees keep the two sessions out of each other's files. They go in `.worktrees/checkout-retries/`, on a branch called `ws/checkout-retries` in both repos. Git only copies tracked files, so the new session has to install dependencies and set up any `.env` files itself. If only one session is touching a repo, skip the worktree.

Because the agent started that session, it hears back when a phase is done, a run fails or the other agent is stuck. You'll see the message arrive in your session. It can't reply, though. If the other session needs an answer, you give it.

You can start sessions yourself with `ws start checkout-retries` in a shell, or by pressing `o` in `/ws`. Those don't report to anyone, so you keep an eye on them in the dashboard.

## Keeping an eye on things

Run `ws` in a terminal. It shows the sessions of every project on your machine, with the ones waiting for you at the top.

Press `n` to jump to the one that has waited longest. Answer it, come back, and press `n` again until nothing is waiting. `Space` shows a workstream's plan and last update, and `p` sends a prompt to its session without leaving the dashboard.

If you want the list on screen all the time, `/ws side` opens it as a narrow pane next to your session. You can also have your terminal [notify you](../README.md#notifications) when a session needs something.

## Finishing

When the last phase is done, look over the changes in the worktrees. If you're happy:

> Commit everything and finish the workstream.

With no linked issues, the agent merges each branch into your local main branch and pushes nothing. If main has moved on, it merges main into the worktree first and tests there. With linked issues, it pushes the branches and opens pull or merge requests instead. You can [change that](../README.md#finishing), or just say which one you want.

Once everything is merged, run `/ws archive`. The folder moves to `completed/` and the worktrees are deleted. The branches stay, and so does any worktree with uncommitted changes.

If you didn't use worktrees, there's nothing for `finish` to do. Commit and merge as usual, then archive.

## If you use an issue tracker

Link the issue with `/ws link owner/repo#42`. Nothing syncs on its own. `/ws pull` compares the issues with your plan, and `/ws reconcile` updates the plan to match. When you reach a milestone, `/ws publish` drafts a comment for you to edit and post.

Work that turns up along the way and doesn't belong in this plan can go straight to the tracker with `/ws issue <title>`.

## When something goes wrong

If the dates, overview or index look stale, run `/ws sync`. `/ws lint` lists what's still off.

If the agent seems to have forgotten the workstream, check the footer. It shows the one the session is bound to. `/ws use <slug>` binds it again.

If `ws start` says the workstream is already open in another session, use that session, or run `/ws off` in it. If it says the task wasn't sent, the session is already running. Send the task with `p` in the dashboard.

If a project is missing from the dashboard, run `ws` in its folder once.

If a worktree is still there after you archive, it had uncommitted changes or wasn't on a branch. Save what you need and delete it with `git worktree remove`.
