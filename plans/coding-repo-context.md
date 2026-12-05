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
     the root rule files with it. A shrunk result now keeps its verified
     rule blocks (decision 6) unless a later result repeats the same file;
   - kept rule blocks could themselves overflow a small budget (three root
     files of 8,000 characters against the 8,000-token minimum). When the
     prompt still does not fit after the latest step shrank, rule blocks are
     replaced by a one-line pointer, oldest result and largest block first,
     before the opening request is left out or the run fails.

   A verified rule block that is no longer in the fitted prompt is reported
   as evicted (by its MAC, a bounded process-wide set), and the segment
   attaches that rule again on its next read or edit.

3. **Repository context with the clone.** A clone of the default branch adds
   the root `AGENTS.md`, `CLAUDE.md` and `CONTRIBUTING.md` (8,000 characters
   each) and lists the other rule files (at most 300 paths, 12,000
   characters). A clone of another branch adds a note and nothing else.
4. **Rule files per directory.** A `read_file`, `write_file` or `edit_file`
   of `<checkout>/<path>` adds the `AGENTS.md` and `CLAUDE.md` of the
   path's directories (root first) and the `.claude/rules/**/*.md` files
   that apply: a rule in `<dir>/.claude/rules/` applies below `<dir>`, with
   `paths:` front matter only to files its globs match (relative to
   `<dir>`, Node's `path.matchesGlob`, braces expanded). The front matter
   is parsed as YAML (a string or a list; a comma outside braces separates
   globs), with a line-based fallback for unquoted globs YAML rejects such
   as `**/*.sql`. The directories are those of the path resolved inside the
   checkout (the mirror's real path), so a link into another directory gets
   that directory's rules and a link out of the checkout gets none. Each file
   at most 8,000 characters and once per run segment; at most 32 KiB per
   segment, after which the result names the files left out. A linked or
   identical text is shown once. A rule file the model reads itself still
   gets its base-commit text attached: the read may be partial or of an
   edited copy.
5. **Bounded reads.** `git ls-tree -l` gives each rule file's size, and
   `git cat-file` is read only up to 32 KiB (enough for 8,000 characters) and
   then stopped; front matter is read from the first 8 KiB, and only the
   parsed globs are cached. At most 500 rule files per checkout are indexed.
   Nothing holds a whole blob, so many large rule files cost at most 32 KiB
   per file read and no cache grows with them.
6. **Trust.** Rule text is a tool result in a block marked as repository
   text, never part of the system prompt. It always comes from the
   checkout's base commit through the agent's own object store
   (`git ls-tree`, `git cat-file`), so edits in the working copy or the
   sandbox never change what is shown. Each block carries an HMAC of its path
   and text under a key generated at process start; the context budget only
   treats blocks with a valid MAC as rule files. A model that writes a block
   into a file or prints one from a command cannot produce a valid MAC for
   other text, so a forged block neither survives shrinking nor hides a real
   one. A copy of a real block is the real text. After a restart the key
   changes and older blocks shrink like any other result. The sandbox instructions get one
   line: rule files describe the repository's conventions, are followed for
   the shape of the code, and are edited only when the plan names them.
7. **Once per run segment, not per thread.** The memory window holds the
   last 40 messages, a coding hand-off starts a fresh conversation, and the
   develop segment after the confirmation is a new binding. A per-thread
   record would hide the rules from exactly those segments. The context
   budget's deduplication keeps the repeats cheap.
8. **Execution policy.** The sandbox instructions and limits change, so the
   sandbox execution policy hashes change by themselves; the tool list is
   unchanged, so the coding versions stay. Explore's instructions and limits
   are unchanged and keep their hash.
9. **Cost.** No live measurement for this change. The offline bake-off
   (same four tasks, two runs each, Claude Sonnet 5.5 through the AI gateway,
   app estimate) gives the expected range:

   | Arm                                            | Steps per run | Input tokens per run | Cache reads | USD per run | USD, 8 runs |
   | ---------------------------------------------- | ------------- | -------------------- | ----------- | ----------- | ----------- |
   | Deployed (2,000-token reads, 80 steps)         | 14–43         | 0.35M–2.37M          | 91.4 %      | 0.31–1.40   | 5.18        |
   | Spike A1 (these limits, 150 steps, root rules) | 16–38         | 0.52M–2.32M          | 92.3 %      | 0.31–1.33   | 4.92        |

   No A1 run came near 80 steps, so 150 is headroom, not the expected length;
   larger reads meant fewer of them (14 `read_file` calls against 22). The
   per-directory rule files add at most 32 KiB per segment. Release check:
   compare staging's cost per sandbox run (`agent_step_estimates`) and steps
   per run for the two weeks before and after the deployment; a median cost
   per run more than 25 % higher is a reason to revisit the limits.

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
- [x] Review fixes: MAC-verified rule blocks, bounded blob reads, rule-block
      fallback at the minimum budget, YAML front matter with brace globs,
      base text attached when the model reads a rule file, re-attach after
      eviction, rules by the resolved path, cost evidence.

## Verification

- Deterministic, after the review fixes (Windows 11 with a Linux container
  for the Linux-only tests and T3, Node 26.13.1, based on `504390a`): T0
  passes; T1 `apps/agent` 1,416 tests, `apps/admin` 189, `apps/slack` 310,
  `apps/egress` 95, `apps/model-stub` 31; T2 103 tests; the affected
  Linux-only files (17 files, 396 tests, including `sandbox-tools`,
  `explore-tools` and `session`) pass. T3 `sandbox` 34 records passes with
  images built from this tree. T3 `application` failed once in
  `input-bom-text/plain-explicit-refusal-before-persistence` (an input
  encoding refusal before any model call, which this change does not touch)
  and passed with 92 records on the rerun.
- The new tests fail without their fix: without the rule-block fallback the
  minimum-budget prompt ends in a `TripWire`; with the MAC check's body not
  stopping at an opening tag, an unclosed forged tag swallows the real block
  after it; without latest-step shrinking the parallel-read step ends in a
  `TripWire`; without keeping rule blocks a shrunk clone result loses them.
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
      before and after (decision 9).
