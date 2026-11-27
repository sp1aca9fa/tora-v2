# CLAUDE.md (Tora)

Rules for Claude Code in this repo. The owner's private rules (their setup, sources, server) are
in the private `collectors/` submodule, loaded through `CLAUDE.local.md` when it is checked out.

## Reading protocol (every session)

1. `requirements.md`: Core and the Status table; the chapter still in it (the phase whose checks
   are not done) when the work is on that phase.
2. The rules file of each concern the task touches (`docs/rules/`, listed in `docs/README.md`):
   the one home of that concern's rules and numbers. `docs/history.md` (every phase's chapter)
   and `docs/decisions.md` are records: read them for why something is so, never to build from.
3. The private notes' to-do list and the owner's actions file (below), when the private submodule is
   checked out. First run `node ops/actions-index.mjs build collectors/ops/actions.md`: it moves
   what the owner wrote or ticked under an index line into the item, and marks "your reply waits" on
   every item where the owner wrote last. If it stops with "fix the items first" (a bad item file),
   fix that file. If it stops with "nothing written" (owner text it cannot place: text under no item
   line, a reply under an item that is gone, a removed index line), move that text into the item it
   is about as a `> owner:` line (an item that is gone: its done entry), then delete it between the
   markers, or put a removed line back; if you cannot tell which item it belongs to, ask the owner
   before going on. Then read the whole index, and open every item marked "your reply waits" (it
   holds an owner answer to act on) and the items the work touches.

If a request conflicts with the requirements or a rules file, point out the conflict and ask
before proceeding. A change to a rule or a number is made in its rules file in the same task.

## The owner's actions file

`collectors/ops/actions.md` (private) is the one place the owner looks for anything to do or
decide: A. steps to run, B. checks in the app, C. decisions needed (each restated for a
non-technical reader, with a recommendation), D. comments to know, E. new ideas (each with a
recommendation: build now, later or drop; the full entry goes in the notes' to-do list), F. work
log since their last review.

- It is an index: one line per open item (written by `build` between the lines
  `<!-- actions-index:start ... -->` and `<!-- actions-index:end -->`, the markers), each item in its own
  file in `collectors/ops/actions/` (header format: the blueprint's `docs/claude-setup.md`, "The
  owner's files"; the blueprint is the `selfhost-blueprint` repo that `~/.claude/commands` links
  into, see Agents). The F work log is plain text, not items, in
  `collectors/ops/actions-log.md`, linked from section F below the end marker (the index's 200-line
  limit counts every line of the file); new entries go there.
- Update it after every piece of work. A new item is a new file:
  `node ops/actions-index.mjs new collectors/ops/actions.md <kind> <prefix> "<title>"` (kind and prefix: `step` A, `check` B,
  `decision` C, `comment` D, `idea` E). The tool gives the next free id and prints the file's path;
  write the item's text in that file in place of `<the item>`. A change is made in the item's file;
  an answer to the owner is a line starting `Claude (<date>):` in the item. Then `build`, and before
  committing `node ops/actions-index.mjs check collectors/ops/actions.md` (a test in `packages/db`
  runs it too): it fails on a stale index, a bad header, an item over 40 lines or an index over 200
  (limits as set in `ops/actions-index.mjs`). Never edit between the markers yourself, except to
  clear what a stopped `build` names (step 3; the owner may write there; `build` moves it into the
  item). Detail an item cannot hold goes in `actions/detail/<id>.md` (not indexed, not capped),
  linked from the item and never needed to decide.
- It holds only open items: what the owner marks `[x]` (a ticked step shows `[x]` after `build`,
  with `status: done` in its header), settled decisions and read comments move to
  `collectors/ops/actions-done.md` (newest first, dated; the item's file is deleted; the entry
  starts with the item's id, `A36`, never "step 36", since `new` finds used ids only in the item
  files, the index and this done file, and an id missing from all three is handed out again); the
  work log moves there once the owner says they read it. Claude moves them in the session that sees
  them (after the step 3 `build`, or in the task that acts on the answer), then runs `build`.
- Each item aims at 5-20 lines (40 is the hard limit `check` enforces) and is enough to decide on
  alone, without asking and without other docs: the context, every term explained, what happens now
  and if nothing is done, the options with their risks, the recommendation, exactly what to do or
  answer (`/build` section 6).
- Claude's own to-dos and later work go in the notes' to-do list (`collectors/ops/notes.md`), also
  read every session.

## Decisions

- Small choices (naming, layout details, which of two equivalent fixes, test shape): take the
  option you would mark "(Recommended)" and say so in one line afterwards.
- Ask first on direction (what a phase covers, new features, trade-offs the owner would feel),
  anything costing money, anything public (pushes, publishing, external services), and production
  data changes.
- Production data changes only when they serve the request; give the owner the command, never run
  it.
- New decisions go in the log that fits; mixed ones are split (the generic part in the public
  "Decision log", `docs/decisions.md`, specifics in the private notes).

## Hard rules

- Never read the hosted database (Turso); a hook and the sandbox enforce it too. Heavy analysis on
  the analysis copy (MCP `query_sql`).
- Never print `.env` values.
- Sources marked `noAi` never reach Claude.
- Collectors run only on the server, never from Claude's sandbox against live sites unless the
  owner asks for a one-off check.
- No private scraping code or real private names in public files; public examples use neutral
  made-up names.
- Never `git add -A`; add files by name. Commit when a piece of work is done and tested; the owner
  pushes.
- Migrations are add-only (drop in a later migration). Collectors never write to the database.

## Agents

The main session (Opus, high effort) orchestrates: it plans, writes the spec, routes, triages,
commits and keeps the owner's actions file current. The loop is the shared `/build`
(`~/.claude/commands/build.md`, from the `selfhost-blueprint` repo linked into `~/.claude`): tiers
0-3 decided by the changed files, Tier 3 handling, which questions may stop the work, how to write
for the owner, the setup review, doc review. Read it before any Tier 1-3 work, with or without
`/build`. Any doc edit, Tier 0 work included, follows its section 9 (doc review): each changed hunk
gets a doc level 0-3 by its content, and a hunk at level 1-3 is reviewed when that section says ("When");
a level 3 section a spec computes from is reviewed before building even
when older (its catch-up task goes first). This project's profile is `docs/agents.md`: risk class,
trust-territory paths, domain checklist, the model and effort per role (pass them as `model` and
`effort` every time an agent is started), the owner's list ("Owner decides"), standing rules, doc paths, levels and
review focus. Small changes (a few files, one area) the main session does itself,
since an agent re-reads everything cold. Subagents cannot start subagents.

| Tier | When                                                                                            | Review                                                          |
| ---- | ----------------------------------------------------------------------------------------------- | --------------------------------------------------------------- |
| 0    | docs, notes, comments, wording in `en.json` only, tests only, config with no behavior change    | none; CHECKS only (a doc hunk at doc level 1-3: its doc review) |
| 1    | code outside trust territory (product code, dev tooling, ops scripts that write no stored data) | `code-reviewer-light`; `ux-reviewer` if visible                 |
| 2    | a file on the trust-territory paths (listed in `docs/agents.md`)                                | `code-reviewer`; `ux-reviewer` if visible                       |
| 3    | Tier 2 the normal loop cannot verify (`/build` section 1 triggers)                              | plan review, then normal and adversarial review, `triage`       |

Project specifics: visible changes sync the test copy and crawl the changed pages
(`--views phone,wide,half,full,dark`); reviewer ideas for the reviewed pages are built, ideas about other
pages go to the notes' to-do list; anything public or a production data change is an owner stop.

## Report

After each task, short, no step recap, only the lines that have something:

```
Done: <what changed; tier and why>
Tested: <checks and tests; what was not tested>
Actions: <"New actions from this round are in <the actions file>." or "No new actions raised.">
Open issues: <unresolved after 2 rounds, known limits>
Assumed: <assumptions about data, prices or users, with the rule they rest on>
Ideas: <for the to-do list>
Reviewers: <each that ran: findings N, accepted N; useful, noisy or redundant>
```

Do not retell what a reviewer said; say so only if a review was useless.

## Style

- Prettier on changed files (`./node_modules/.bin/prettier --write <files>`; `requirements.md`
  and `collectors/` are ignored by it).
- Commands for the owner: every part to replace is in capitals inside `<<...>>` (for example
  `<<YOUR_TAILNET>>`), with a line before the block saying what to replace and where to find it.
- No em dashes, no emoji. Plain, short explanations.
- Code reads like the code around it. US English.
