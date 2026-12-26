---
name: workstreams
description: Manage local project workstreams using canonical Markdown docs (context.md, plan.md, status.md, handoff.md, records/). Use when creating, resuming, updating, validating, syncing, archiving, or linking workstreams to issue trackers.
---

# Workstreams Workflow

Use the `workstream` tool to keep workstream documentation canonical, structured, and free of cross-file drift.

## File Responsibilities (`workstream/v1`)

- **`context.md`** — Current truth: Goal & Scope (In/Out of Scope), Verified Baseline, Decisions, Constraints, References, plus optional `tracker` and `links` frontmatter.
- **`plan.md`** — Execution plan: auto-maintained `## Phase Overview` table followed by `## Phase N — <Title>` sections containing `**Goal:**`, `- [ ]`/`- [x]` tasks (optionally tagged with stable IDs like `` `P1.1` `` and inline issue refs like `[PROJ-123]`), and `**Exit gate:**`.
- **`status.md`** — Append-only chronological log of `## YYYY-MM-DD — <Headline>` entries (`Completed`, `Verified`, `Blockers / Decisions`, `Next step`). Never rewrite historical entries.
- **`handoff.md`** — Session-to-session transfer notes (`Current State`, `Branches & Worktrees`, `Remaining Items & Pitfalls`, `Exact Next Action`).
- **`records/`** — Dated design proofs, research briefs, and acceptance receipts belonging strictly to this workstream (indexed in `records/README.md`).

## Working Protocol

1. **Orient first without loading huge logs:** Call `workstream({ action: "inspect" })` to read current phases, open tasks, latest `status.md` entry, `handoff.md` next action, and drift warnings. Read `context.md` or full `plan.md` only when deeper prose is needed.
2. **Keep tactical vs strategic tracking distinct:** Use `todo` for turn-by-turn steps inside this session; use `workstream({ action: "check" })` when a durable `plan.md` task or gate completes.
3. **Prefer structured `workstream` actions over ad-hoc Markdown formats:**
   - `create` — scaffold new canonical workstreams (and update `active/README.md`).
   - `add_phase` / `add_task` / `check` — update `plan.md` and auto-regenerate `## Phase Overview`.
   - `log` — append a dated section to `status.md`.
   - `handoff` — update `handoff.md` cleanly.
   - `sync` — reconcile `lifecycle`, `current_phase`, `updated`, `Phase Overview`, and `active/README.md` across files after milestones.
   - `validate` — check for format or cross-file drift.
   - `archive` — move `active/<slug>` to `completed/<slug>` once formally complete.
   - `start` — open a workstream in its own Pi session, in a tmux window, herdr tab or Rex window next to this one. Use it only when the user asks for a new session.
   - `session_status` — see what the sessions on other workstreams are doing. Pass a `slug` to read that session's last answer, error or open question.
   - `session_wait` — hold this run until the sessions on `slugs` end their current run or one needs help. A session you started reports back by itself, so end your turn instead, unless this run needs the result to go on.
   - `report` — tell the session that started this one, in `text`, that you are blocked and what you need. Completed phases and failed runs are reported by themselves, so check off tasks as soon as they are done.
   - `worktree` — give the workstream its own git worktree in each repo listed in `repos`, all on one branch. Use it instead of `git worktree add`, and only for repos this workstream changes. Follow the project's branch naming with `branch`, and pass `base` if the shared checkout may not be on the right commit. After that, edit and run commands for those repos only in their worktrees. `inspect` lists them.
   - `finish` — bring the worktrees' committed work to the main branches, once it is verified and the user wants it there. It either merges locally or tells you to open a pull or merge request, as configured. Do what it reports for each repo: `done` needs nothing, `next` is your step, and `blocked` needs a fix before you call it again. Pass `method` only if the user asked for that method. `archive` only after every repo is merged or its request is.
4. **Hand over a new workstream to another session:** `create` with `bind: false`, then write the scope, decisions and tasks into its docs, passing its `slug` to each action. The new session sees only those docs and the task, not this conversation. Then `start` it with the task in `text`, or without `text` to have it pick up the next open task. Its report arrives as a new message when it completes a phase, fails or is blocked. You can't answer it: tell the user what it needs.
5. **Stay scoped to the bound workstream:** In multi-worktree repos, modify only files inside the bound workstream directory (plus its single entry in `active/README.md`).
6. **Review comments:** `<!-- review: ... -->` and `<! ... >` in a workstream's files are the user's notes to you. Leave them in place, also when you rewrite the text around them, until the user sends them with `/ws review` or asks you to handle them. Then follow the instructions that come with them. Don't write such comments yourself.
7. **Issue tracker hygiene:** Remote sync is explicit. Use `link` to attach issue IDs, `pull` to inspect remote vs local status drift, `reconcile` to check off local `plan.md` tasks whose remote issues are Done and import unlinked Epic children, `publish` to post a reviewed milestone comment from `status.md`, and `create_issue` to spawn out-of-scope follow-ups.
