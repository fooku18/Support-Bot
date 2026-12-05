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
and the root files in its clone result. Out of scope: the plan contract and
an independent reviewer (separate work).

## Decisions and approach

1. **Read limits and steps.** `read_file` returns up to 12,000 tokens,
   `grep` 6,000 and `list_files` 3,000 (`readToolConfig` in
   `mastra/tools/coding.ts`, applied to explore's workspace, the sandbox's
   mirror and its working copy). Sandbox runs get 150 steps; 3600 s stays.
   The instructions state the budget from the limits, so they follow.
2. **Context budget.** `ContextBudgetProcessor` already shrinks old tool
   results oldest first and never the latest step, so a newer large read is
   never the first result to go. Two gaps opened with the larger reads:
   - parallel reads in one step can exceed the whole budget, which ended the
     run with a `TripWire`. The latest step's results now shrink, largest
     first, to a receipt that asks for less at once, before the opening
     request is left out or the run fails;
   - the clone result is the oldest result of a run and shrank first, taking
     the root rule files with it. A shrunk result now keeps its
     `<repository-rules>` blocks unless a later result repeats the same file.
3. **Repository context with the clone.** A clone of the default branch adds
   the root `AGENTS.md`, `CLAUDE.md` and `CONTRIBUTING.md` (8,000 characters
   each) and lists the other rule files (at most 300 paths, 12,000
   characters). A clone of another branch adds a note and nothing else.
4. **Rule files per directory.** A `read_file`, `write_file` or `edit_file`
   of `<checkout>/<path>` adds the `AGENTS.md` and `CLAUDE.md` of the
   path's directories (root first) and the `.claude/rules/**/*.md` files
   that apply: a rule in `<dir>/.claude/rules/` applies below `<dir>`, with
   `paths:` front matter only to files its globs match (relative to
   `<dir>`, Node's `path.matchesGlob`). Each file at most 8,000 characters
   and once per run segment; at most 32 KiB per segment, after which the
   result names the files left out. A linked or identical text is shown once.
5. **Trust.** Rule text is a tool result in a block marked as repository
   text, never part of the system prompt. It always comes from the
   checkout's base commit through the agent's own object store
   (`git ls-tree`, `git cat-file`), so edits in the working copy or the
   sandbox never change what is shown. The sandbox instructions get one
   line: rule files describe the repository's conventions, are followed for
   the shape of the code, and are edited only when the plan names them.
6. **Once per run segment, not per thread.** The memory window holds the
   last 40 messages, a coding hand-off starts a fresh conversation, and the
   develop segment after the confirmation is a new binding. A per-thread
   record would hide the rules from exactly those segments. The context
   budget's deduplication keeps the repeats cheap.
7. **Execution policy.** The sandbox instructions and limits change, so the
   sandbox execution policy hashes change by themselves; the tool list is
   unchanged, so the coding versions stay. Explore's instructions and limits
   are unchanged and keep their hash.

Skipped on purpose: `@path` imports inside `CLAUDE.md` are shown as written,
not expanded; `.claude/rules` globs follow `matchesGlob` (no dot files for
`**`); `grep`, `list_files`, `exec` and `verify` add no rule files; explore
adds no per-directory rules (its workspace tools are Mastra's own); user-level
and local (`CLAUDE.local.md`) files do not exist in a clone.

## Work

- [x] Read limits and 150 sandbox steps; docs.
- [x] `RepositoryRules` (`domain/publication/repository-rules.ts`): index from
      the base commit, root files with the clone, rules per path.
- [x] Sandbox and explore clone results; sandbox read, write and edit
      results before and after the confirmation.
- [x] Context budget: keep rule blocks when shrinking, shrink the latest
      step's largest results before failing.
- [x] Instruction line; pinned policy hashes updated.
- [x] Unit tests (`repository-rules.test.ts`, `context-budget.test.ts`) and
      sandbox and explore tool tests.

## Verification

- Deterministic (Windows 11 with a Linux container for the Linux-only tests
  and T3, Node 26.13.1, based on `504390a`): T0 passes; T1 `apps/agent`
  1,411 tests, `apps/admin` 189, `apps/slack` 310, `apps/egress` 95,
  `apps/model-stub` 31; T2 103 tests; the affected Linux-only files (17 files,
  396 tests, including `sandbox-tools`, `explore-tools` and `session`) pass.
  T3 `sandbox` 34 records and `application` 92 records pass. The new
  `context-budget` tests fail without the change: the parallel-read step
  ends in a `TripWire`, and a shrunk clone result loses its rule files.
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
