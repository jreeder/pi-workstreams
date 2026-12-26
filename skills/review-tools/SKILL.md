---
name: review-tools
description: Let the user review code changes in a terminal review tool such as tuicr or hunk, then read their comments and handle them. Use when the user wants to review changes in such a tool, or says that they left comments in one.
---

# Review Code Changes in a Review Tool

The user reviews and comments in the tool. You prepare the review, read the comments afterwards and handle them.

## 1. Choose the tool

Use the tool that the user names. Otherwise use the one that is on `PATH` (`tuicr` or `hunk`). If both are, or neither is, ask.

For commands beyond the ones below, use the tool's own skill if you have it, or run `hunk skill show` or `tuicr --help`.

## 2. Choose the changes

Review one repo at a time. If the workstream has worktrees, `workstream({ action: "inspect" })` lists them: review those, not the shared checkouts. Skip repos without changes.

Show everything since the work left the branch that it goes to, committed or not. Start from the merge base, because a diff against the branch itself can show its newer commits as reverted:

```bash
cd <worktree>
base=$(git merge-base <target branch> HEAD)
tuicr -r "$base..HEAD" -w
hunk diff "$base"
```

If the user asks for a smaller scope, such as the last commit or only uncommitted changes, use that.

## 3. Open it

Both tools take over the terminal, so never run them directly in your shell.

- **tuicr:** if you have its skill, use the script there that opens a pane in the user's tmux, herdr or Rex. Otherwise give the user the command.
- **hunk and other tools:** give the user the command, to run in another pane.

Write the command with the full path of the worktree and the actual base commit, so that it can be pasted anywhere. For hunk, add that the window has to stay open until you have read the comments, because they are gone after that. Then end your turn, unless a script is still waiting for the tool to close. Don't poll.

## 4. Read the comments

Read them when the user says that they are done, or when the script returns.

**tuicr** saves comments, so this also works after it is closed:

```bash
tuicr review list --repo <worktree>                 # take the `path` of the review
tuicr review comments --session <path>
```

An earlier review can still have old comments. Skip those that you have already handled.

**hunk** gives them only while its window is open:

```bash
hunk session comment list --repo <worktree> --type user --json
```

Without `--type user`, the user's own comments are missing. If no session is found, the window is closed: ask the user to open it again and to repeat the comments, or to tell you them here.

**Other tools:** use their export, or ask the user to paste the comments.

Don't add, change or delete comments in the tool unless the user asks for it.

## 5. Handle them

Read all comments before you change anything, because one can affect another. Line numbers are from the time of the review, so locate all the code first.

- **A question:** answer it in your reply. Change the code only if the answer shows that it is wrong.
- **A requested change:** make it, in the worktree that was reviewed.
- **A decision that affects later work:** also record it under Decisions in the workstream's `context.md`.
- **Unclear, or you disagree:** say so in your reply, and don't change that code yet.

Then run the checks that cover your changes. In your reply, number the comments and say what you did about each. Don't commit, merge or finish the workstream unless the user asks for it. Offer another round if you changed code.
