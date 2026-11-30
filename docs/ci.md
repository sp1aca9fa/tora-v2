# CI

Two workflows run on GitHub, on a checkout without the private submodule.

- `CI` (`.github/workflows/ci.yml`, job `check`) runs the project's checks and the build on every
  push and pull request. The server's update waits for it on the exact commit (`ops/ci-status.sh`,
  `docs/home-server.md` section 7).
- `Process` (`.github/workflows/process.yml`, job `process-check`) runs on every push to `main`.

## CI check

`check` runs `pnpm install --frozen-lockfile`, `pnpm check:all` (typecheck, lint, format check,
tests) and `pnpm build`. Run `pnpm check:all` before pushing. A red run: fix it and push a new
commit; the server stays on its version until `check` passes on the commit it updates to (a re-run
that passes on the same commit: `docs/home-server.md` section 7).

## Process check

`ops/process-check.mjs` asks: do the pushed commits carry the trailers their changed files require?
It catches a forgotten review, not a false claim. A red run means "review the open task". It has no
effect on the server: `ops/ci-status.sh` drops that job by its exact name, and its tests are outside
`pnpm test`.

Trailers go in the trailer paragraph: the last paragraph of the commit message, with the attribution
(`Co-Authored-By`) as its last line and no blank line inside it:

```
Ship-Task: add-export
Ship-Tier: 2
Ship-Reviews: code-reviewer
Co-Authored-By: ...
```

- A commit's floor is the highest of its files' floors (`floorOf` in `ops/process-check.mjs`, patterns in `ops/process-check.json`): 2 when a file is on the Paths list in `docs/agents.md` and is not a test or Markdown file, 0 when every file matches a `tier0` pattern in the config (docs and other Markdown files, tests, and the private submodule's ledgers, `process-reviewed.txt`, action items and drills), else 1: any other file, in the submodule too (`collectors/ops/` scripts, `collectors/test/fixtures/`), is floor 1. A submodule bump counts the files it changed inside, each with its path (`collectors/src/x.ts`); in CI, where `collectors/` cannot be fetched, a bump passes with a notice and needs no trailers for the submodule's files (`notFetched` in the config), so run the check by hand before the owner pushes; by hand a submodule not checked out fails. Each commit with floor 1 or more needs `Ship-Task` and a `Ship-Tier` at or above its floor. A
  lower claim needs `Ship-Tier-Why: <reason>`. Floor 0 commits need no trailers, but any they carry are checked; the loop still gives a doc-only task `Ship-Task`, `Ship-Tier: 0`, `Doc-Level` and `Doc-Reviews` (`/build` section 9).
- A task's last commit in the push lists every reviewer its highest tier requires. Chunk commits
  omit `Ship-Reviews`.
- The slug must match `^[a-z0-9-]+$` and is public once pushed, so it follows the same no-private-names
  rule as a commit subject.
- An owner commit that skips the loop says `Ship-Owner: <why>`, which passes with a notice.
- `Ship-From` is optional, one value per commit; when present it names what started the task: an id
  from this project's actions file or to-do list (`C41`, `TD12`), `request YYYY-MM-DD` (the owner's
  words, the day they gave them) or `escape <slug>` (a fix for what an earlier task let through, that
  task's slug). Never a shared-setup (global) item's id, which can clash with this project's: use
  `request YYYY-MM-DD`. The check accepts
  `^([A-Z]{1,2}-?[0-9]+|request [0-9]{4}-[0-9]{2}-[0-9]{2}|escape [a-z0-9-]+)$`; anything else fails.
- Any line starting `Ship-` or `Doc-`, letters and dashes, and a colon, outside the trailer
  paragraph fails at any floor, owner commits included, prose lines too: indent such a line.

To fix a red run: run the missing review, then commit under the same `Ship-Task` with
`Ship-Reviews` (with `--allow-empty` if there is nothing to fix). No history rewrite: the next push
is judged on its own. A commit with no `Ship-Task` has no task to close, and only a history rewrite
could add one: look at it, then add its sha to `process-reviewed.txt` in the private ledger folder (`collectors/ops/`).
`--audit` keeps listing it as `unclaimed`; what stays open is `unreviewed`, the commits not in that
file.

A push that changes `ops/process-check.json` is judged by both versions, the one before the push and
the one it brings, and fails if either fails. A push that edits `process.yml` or the script runs its
own edited version: both are on the Paths list in `docs/agents.md`, so such an edit is Tier 2 by path.

By hand:

- `node ops/process-check.mjs origin/main` at the end of a task, so CI is only the backstop.
- `node ops/process-check.mjs --audit --reviewed <ledger folder>/process-reviewed.txt` at the setup
  review: tasks never closed, commits that fail a rule with no task to close (`unclaimed`), those not
  in the file (`unreviewed`), and counts. A session adds a sha only after looking at that commit. A
  missing file means every unclaimed commit counts.
- `node --test ops/process-check.test.mjs` for the script's own tests.

`ops/process-check.json` holds the path patterns. It must agree with the trust-territory Paths list
in `docs/agents.md`, and a test in the process job checks both ways.

`ops/process-check.mjs`, its test and the workflow are copies of the shared templates: change them in
the `selfhost-blueprint` repo first. The rules, the exemptions and their limits are in that repo's
`docs/ci.md`.

To remove it, go in this order: revert the workflow, check the server has updated, then revert the
filter in `ops/ci-status.sh`. With the filter gone and the job still running, a red process run holds
the server back again.
