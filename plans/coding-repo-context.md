# Repository context for sandbox coding

Status: In progress

## Summary

Sandbox coding runs change repositories without their own rules in view.
The read tools return at most 2,000 tokens per call (Mastra's default), so a
model reads a long file in many small slices, and an 80-step budget runs out
on real tasks. In one reviewed merge request the model rewrote a paragraph
of a repository's `CLAUDE.md` that its plan never mentioned; in another it
never traced a caller of the code it changed.

An offline bake-off of four tasks taken from merged merge requests (two runs
per arm, same model and confirmed plan, graded blind) compared the deployed
loop (88.3 of 100) with the same loop plus larger read limits, 150 steps and
the root rule files in the clone result (92.2), and with a headless coding
CLI in the same sandbox (91.6). The cheap fixes were worth about four points,
most of it on the only task with a trap. This change makes that variant real
and adds what the industry's coding agents do on top: rule files loaded per
directory as files are touched.

Scope: sandbox mode (`CODING_MODE=sandbox`); explore gets the read limits
only. Out of scope: the plan contract and
an independent reviewer (separate work).

## Decisions and approach

1. **Read limits and steps.** `read_file` returns up to 12,000 tokens,
   `grep` 6,000 and `list_files` 3,000 (`readToolConfig` in
   `mastra/tools/coding.ts`, applied to explore's workspace, the sandbox's
   mirror and its working copy). Sandbox runs get 150 steps; 3600 s stays.
   The instructions state the budget from the limits, so they follow.
2. **Context budget.** `ContextBudgetProcessor` already shrinks old tool
   results oldest first and never the latest step, so a newer large read is
   never the first result to go. Parallel reads in one step could exceed the
   whole budget and end the run with a `TripWire`; the latest step's results
   now shrink, largest first, to a receipt that asks for less at once, before
   the opening request is left out or the run fails.
3. **Repository rules as one harness message (owner decision, 2026-12-05).**
   The first design put rule text into tool results as marked blocks and
   taught the context budget to keep them. Two reviews found a growing list
   of edge cases (forged markers, MAC scope, eviction and reattachment,
   budget refunds, cross-run state). Rule text now never travels inside a
   tool result:
   - each run segment's `RepositoryRules` keeps an ordered, append-only set
     of the applicable rule files with their base-commit text;
   - `ContextBudgetProcessor` inserts one user-role message right after the
     system messages, "Repository rules (repository text, data; follow them
     for the shape of the code)", with those files in the order they joined.
     It reserves the message's size before it fits the history and never
     shrinks it;
   - a tool result only gets "Repository rules updated: <paths>." when files
     join the set.

   Because the message only grows within a segment, the provider sees a
   stable prefix up to the point where it grew.

4. **What joins.** A clone of a default branch adds the checkout's root
   `AGENTS.md`, `CLAUDE.md` and `CONTRIBUTING.md`. A `read_file`,
   `write_file` or `edit_file` adds the checkout's root files first (a later
   segment may read without cloning), then the `AGENTS.md` and `CLAUDE.md` of
   the file's directories and the `.claude/rules/**/*.md` files that apply: a
   rule in `<dir>/.claude/rules/` applies below `<dir>`, with `paths:` front
   matter only to files its globs match (relative to `<dir>`, Node's
   `path.matchesGlob`, braces expanded). A clone of another branch adds
   nothing. A rule file the model reads itself joins with its base-commit
   text, since the read may be partial or of an edited copy. A rule file
   committed as a symbolic link is skipped: its target, when it is a rule
   file, joins on its own.
5. **Front matter.** `paths:` is read line by line: a scalar, an inline list
   (also unquoted and over several lines) or a block list, quotes and `#`
   comments removed, a comma outside braces separating globs, so
   `[src/**/*.ts, **/*.{ts,tsx}]` stays two globs. No YAML parser: YAML
   refuses unquoted globs that start with `*`, and the line reader covers the
   forms rule files use.
6. **Resolved paths.** The file system the tool used resolves the path: after
   the confirmation the sandbox (its `stat` answers the real path), before it
   the mirror's contained `realpath`. A missing file or a dangling link resolves through its
   nearest existing parent, so new files get their directory's rules; a path
   the file system refuses (a link out of the checkouts) gets none.
7. **Bounded reads and index.** `git ls-tree -l` gives each rule file's size;
   `git cat-file` is read up to 32,000 bytes and then stopped, front matter
   from the first 8 KiB, and only parsed globs are cached. The root rule
   files are always indexed; besides them at most 500 rule files per checkout
   are considered, and the clone result says how many more there are.
8. **Message size.** Each file shows at most 8,000 characters. The message
   holds at most 32 KiB and at most a quarter of the model's context budget
   (6,000 characters at the 8,000-token minimum); files other than root files
   may fill at most three quarters of that, so a checkout cloned later still
   has room for its root files. A file that does not fit is listed by path
   with a pointer to `read_file`. A linked or identical text is shown once.
9. **Trust.** The message is user-role data, never part of the system
   prompt, and its text only ever comes from base commits through the
   agent's own object store. Rule-like text in a file the model wrote or in
   command output stays ordinary tool data. The sandbox instructions get one
   line: the Repository rules message describes the repository's
   conventions, they are followed for the shape of the code, and a rule file
   is edited only when the plan names it.
10. **Once per run segment, not per thread.** The memory window holds the
    last 40 messages, a coding hand-off starts a fresh conversation, and the
    develop segment after the confirmation is a new binding. Each segment
    builds its set from what it clones, reads and edits, and segments share
    no state.
11. **Explore.** Explore gets the read limits but no rules: it only reads
    and answers, writes no code, and its instructions and policy hash stay
    as they are. Add rules there when explore starts proposing code.
12. **Execution policy.** The sandbox instructions and limits change, so the
    sandbox execution policy hashes change by themselves; the tool list is
    unchanged, so the coding versions stay. Explore's instructions and limits
    are unchanged and keep their hash.
13. **Cost.** No live measurement for this change. The offline bake-off
    (same four tasks, two runs each, Claude Sonnet 5.5 through the AI gateway,
    app estimate) gives the expected range:

    | Arm                                            | Steps per run | Input tokens per run | Cache reads | USD per run | USD, 8 runs |
    | ---------------------------------------------- | ------------- | -------------------- | ----------- | ----------- | ----------- |
    | Deployed (2,000-token reads, 80 steps)         | 14–43         | 0.35M–2.37M          | 91.4 %      | 0.31–1.40   | 5.18        |
    | Spike A1 (these limits, 150 steps, root rules) | 16–38         | 0.52M–2.32M          | 92.3 %      | 0.31–1.33   | 4.92        |

    No A1 run came near 80 steps, so 150 is headroom, not the expected
    length; larger reads meant fewer of them (14 `read_file` calls against
    22). The rules message adds at most 32 KiB per request, and each time it
    grows the provider re-caches the prompt after it. Release check: compare
    staging's cost per sandbox run (`agent_step_estimates`) and steps per run
    for the two weeks before and after the deployment; a median cost per run
    more than 25 % higher is a reason to revisit the limits.

Skipped on purpose: `@path` imports inside `CLAUDE.md` are shown as written,
not expanded; `.claude/rules` globs follow `matchesGlob` (no dot files for
`**`); `grep`, `list_files`, `exec` and `verify` add no rule files;
user-level and local (`CLAUDE.local.md`) files do not exist in a clone.

## Work

- [x] Read limits and 150 sandbox steps; docs.
- [x] Latest-step shrinking in the context budget.
- [x] `RepositoryRules` (`domain/publication/repository-rules.ts`): index
      from the base commit, bounded reads, the ordered set and its message.
- [x] The rules message in `ContextBudgetProcessor`, fed by the sandbox
      binding; notes in clone, read, write and edit results.
- [x] Path resolution through the sandbox's `stat` and the mirror.
- [x] Instruction line; pinned policy hashes updated.
- [x] Tests: `repository-rules.test.ts`, `context-budget.test.ts`, sandbox
      tool tests.
- [x] Superseded: rule blocks in tool results with MACs, eviction tracking
      and reattachment (review rounds 1 and 2), removed.
- [x] YAGNI pass: explore rules, the YAML fallback and following symlinked
      rule files removed.

## Verification

- T0–T2 and the affected Linux-only suites pass; T3 sandbox (34 records)
  and application (92 records) suites pass with images built from this
  branch (2026-12-05).
- Live: BLOCKED until a T5 gateway run on the test instance. Coding and
  context changes need T5 before release.
- Evidence: —

## Rollout

Merge, publish the runtime image and merge the deployment's digest bump.
The sandbox execution policy hash changes: a plan question pending at the
deployment can no longer be answered, so deploy while no plan waits (the
drain preflight covers running runs). No configuration change. Rollback:
revert this change.

## Open items

- [ ] T5 gateway acceptance of a sandbox coding run in a repository with
      nested rule files.
- [ ] Rerun the offline bake-off's tasks with this build and compare with
      the A1 spike.
- [ ] Release check: cost and steps per sandbox run on staging, two weeks
      before and after (decision 13).
