# Working with workstreams

You know the feeling: it's Monday, you open a new Pi session, and it knows nothing about what you did on Friday. So you explain it all again. For a small fix that's fine. For work that takes a week, or when you have four things going at once, it isn't.

Workstreams fix that by keeping what matters in files. Each piece of work gets a folder with its goal, plan, progress and next step, and the agent updates it while you work together. Any new session can read it and continue.

In this guide you'll take one workstream from start to finish. The example is a made-up project called `shop`, where failed payments need retries. You only need to know Pi and git. For all commands and settings, see the [README](../README.md).

## Set up your project

Start Pi in the folder that contains everything the work touches. For a single repo, that's the repo. `shop` has two repos, so you start in the folder above them. Then run this once:

```text
/ws init workstreams
```

You now have a place for your workstreams, next to the code:

```text
shop/
├── api/              git repo
├── web/              git repo
└── workstreams/
    ├── active/       what you're working on
    └── completed/    what's done
```

Commit these files if you like. The extension never does it for you.

## Create a workstream

Start with a conversation, as you normally would. Once you know what you want, ask the agent to write it down:

> Create a workstream called checkout-retries. Write up the scope, what we decided and why, and a plan in phases.

You get a folder called `active/checkout-retries/`, with four main files:

| File | What it's for |
| :--- | :--- |
| `context.md` | What you're doing, and what you decided |
| `plan.md` | The tasks, split into phases |
| `status.md` | What got done, and when |
| `handoff.md` | Where things stand, and what to do next |

Take a few minutes to read the first two before any work starts. Ask yourself:

- Would someone who wasn't in this conversation understand it? The next session won't have been.
- Does each phase end with something you can check, such as passing tests?
- Could half of it go ahead without the other half? Then make it two workstreams.

Prefer to write it yourself? Run `/ws new checkout-retries` and fill in the files.

## Do the work

A session works on one workstream at a time, the one it's bound to. The session that created `checkout-retries` is bound to it already. Anywhere else, run:

```text
/ws use checkout-retries
```

The agent gets a short summary with your next prompt, so it knows the current phase and the next step. It gets a new one whenever Pi compacts the conversation.

Now work as you always do. The agent checks off tasks and logs what it finished, and you can follow along in the widget under the editor. Want to see the files? Run `/ws`.

> [!TIP]
> If the widget says `● unsynced`, the agent has edited code without updating the workstream. Ask it to do that.

### Stop and pick it up later

Done for the day, or is the session starting to forget things? Run:

```text
/ws handoff
```

The agent writes down where things stand and what comes next. In your next session, run `/ws use checkout-retries` and say "continue".

## Run several at once

Say you want the retries built while you work on something else. Hand them over:

> Start a new session on checkout-retries and have it begin with phase 1. Use worktrees for api and web.

A new Pi session opens in its own tmux window, herdr tab or Rex window, and starts working. Yours is free for the next thing.

**Why worktrees?** Two sessions in the same checkout can overwrite each other's work. With worktrees, each has its own copy of the repo, on its own branch. They don't include untracked files, so the new session first has to install dependencies and set up any `.env` files. If only one session works in a repo, you don't need one.

**How do you know when it's done?** Your session gets a message when a phase is complete, a run fails or the other agent is stuck. If it's stuck on a question, you answer it, because your agent can't.

You can also start a session yourself, with `/ws start checkout-retries`, or `ws start checkout-retries` in a shell. That one won't send messages, but you can find it in the dashboard.

## See who needs you

Once you have a few sessions running, open the dashboard. Run `ws` in a terminal, and you'll see the sessions of every project, with the ones waiting for you at the top.

| Press | To |
| :--- | :--- |
| `n` | Go to the session that has waited longest |
| `Space` | See a workstream's plan and last update |
| `p` | Send a prompt to a session without leaving the dashboard |
| `o` | Start a session for a workstream |

Press `n`, answer the question, come back, and repeat until nothing is waiting.

If you'd rather keep the list in view, run `/ws side` to open it next to your session. You can also get a [notification](../README.md#notifications) when a session needs you.

## Keep your issue tracker up to date

If your team follows the work in GitHub, GitLab or Jira, link the issue to the workstream. Nothing syncs on its own, so you decide when something changes.

| When | Run |
| :--- | :--- |
| You start from an existing issue | `/ws new --from owner/repo#42` |
| The workstream already exists | `/ws link owner/repo#42` |
| You want to see what changed in the tracker | `/ws pull`, then `/ws reconcile` to update your plan |
| You reached a milestone | `/ws publish`. You can edit the comment before it's posted |
| You found something for later | `/ws issue <title>` |

[Issue trackers](../README.md#issue-trackers) in the README says what you need for each one.

## Finish up

All phases done? Look over the changes in the worktrees. If you're happy with them, say:

> Commit everything and finish the workstream.

- **No linked issue:** the agent merges the work into your local main branch. It doesn't push anything.
- **Linked issue:** the agent pushes the branches and opens pull or merge requests.

You can [change this](../README.md#finishing), or tell the agent which one you want. If you didn't use worktrees, skip this step and commit and merge as usual.

Once everything is merged, put the workstream away:

```text
/ws archive
```

It moves to `completed/`, where you can still read it, and its worktrees are deleted. Your branches stay, and so does any worktree with uncommitted changes.

## If something goes wrong

| What you see | What to do |
| :--- | :--- |
| Dates or progress are out of date | Run `/ws sync`. `/ws lint` shows what's still wrong |
| The agent has forgotten the workstream | Check that the footer shows it. If not, run `/ws use <slug>` |
| `ws start` says it's already open in another session | Use that session, or run `/ws off` in it |
| `ws start` says the task wasn't sent | The session is already running. Send the task with `p` in the dashboard |
| A project is missing from the dashboard | Run `ws` in its folder once |
| A worktree is still there after archiving | It has uncommitted changes, or isn't on a branch. Save what you need, then run `git worktree remove` |
