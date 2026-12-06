# Plan as contract for sandbox coding

Status: Human review

## Summary

`propose_plan` took free text, and only its hash was stored. In an offline
bake-off every implementer that followed the plan missed a caller of the
changed function in another file, because the plan never named it; a merged
merge request was green but wrong for the same reason, and a share of
reviewer threads on lumi's merge requests are missed callers or incomplete
renames.

The plan becomes a structured contract: each existing symbol a change touches
comes with a search, and the harness runs it with `git grep` at the base
commit of every cloned checkout. Every match outside the change's own file
must be listed as a caller, and a caller that needs a change is a change of
its own. The confirmed plan is stored in `plan.json` and handed to the coding
model in full, with the original request. The plan is the expected scope, not
a fence: at publish the changed files are compared with it, and each
difference needs a one-line reason that the merge request shows.

Scope: sandbox mode (`CODING_MODE=sandbox`). Builds on
[coding-repo-context](coding-repo-context.md) (#160, merged), which added the commit
tree reads in `publisher.ts` it uses. Out of scope: the out-of-scope
list in CI fix prompts (needs #158, a follow-up), the independent reviewer
and the offline eval.

## Decisions and approach

Design: lumi's `notes/coding-quality/design-plan-contract-and-review.md`,
section A with the owner's two revisions of 2026-12-06 (after the planning
research and after a second model's design review).

1. **Input.** `propose_plan({ plan })` with `goal`, `acceptance` (1–5, what
   the user observes, before → after, at least one end to end), `changes`
   (1–20: `file` as `<checkout>/<path>`, `what`, up to 6 `symbols`
   `{ name, new, search?, callers[≤25] { path, needsChange, why } }`,
   `noSymbolsBecause?`), `checks` (≤8 `{ cwd, command }`), `outOfScope?`
   (≤3), `assumptions` (≤6, shown as "Defaults I chose") and `notes?` (≤2000,
   implementer only). Flat, no unions. The tool validates its arguments with
   Mastra's `validateToolInput` on every call, as Mastra does on the first:
   an OpenAI strict-mode schema makes optional fields nullable, and Mastra
   does not validate the arguments of a resumed call.
2. **Harness check** (`domain/sandbox/plan-contract.ts`, `checkPlan`), before
   the suspend:
   - every change file, check `cwd` and caller path lies in a recorded
     checkout;
   - a change without symbols gives `noSymbolsBecause`; an existing symbol
     (`new: false`) a `search`;
   - `grepCommit` (`publisher.ts`, `git grep -F -I -l -z` at the base commit
     through `gitRecords`) per search and checkout, without lockfiles,
     minified files and source maps. No match is a gap. Up to 25 matches:
     every match outside the change's own file must be a listed caller.
     More: accepted as too many to list, with the count and the first 40
     paths stored;
   - a caller with `needsChange: true` must be a change;
   - the Slack rendering stays within `PLAN_MAX_CHARS` (2,500).

   Problems (paths, missing reason or search, length) always refuse. Gaps
   (searches, callers) refuse at most three times per run, counted in
   `plan-run.json` so an `ask_user` resume keeps the count; the fourth call
   posts the plan with them under "Not checked". A search that could not run
   is such a gap too.

3. **`find_references`.** A read-only tool for the planner: the same search,
   returning `<checkout>/<path>` matches (at most 100 shown), so the plan
   lists callers before it is proposed. The refusal stays as the backstop.
4. **Rendering and storage.** Slack: goal, one line per area (checkout and
   top directory), "Done when", checks, not in scope, "Defaults I chose", and
   "Callers checked: N files for M symbols; changed with the plan: …",
   counting only listed callers of searches with at most 25 matches, plus
   "Too broad to check" for the others. The implementer rendering is
   Markdown: the original request (data in a code fence no backtick run in
   it can close, overridden by the plan and later answers), every plan section with a callers table,
   the footprint note and the caller-check notes. A plan whose rendering
   exceeds 150,000 characters is refused when proposed, so the handoff
   carries it in full. The check made when the plan was posted is kept in
   `plan-run.json` under the plan's hash; the confirmation records it (and
   searches again only if it is missing, recording "could not run" if that
   fails), so a confirmation never fails on GitLab or git. `plan.json` stores
   `plan`, `searches`, `unchecked` and `inherited` (earlier plans' files, files
   with reasons under them and the files the thread had changed); `planSha256` hashes the plan's JSON. A record without a
   plan (confirmed before this change) still counts.
5. **The request.** `agent-service.ts` passes a run's prompt on its first
   segment; the binding stores it (at most 20,000 characters) in
   `plan-run.json` with the run ID, and the confirmation hands it off.
6. **Plan deviations at publish.** After the mirror sync, `changedPaths`
   (`publisher.ts`: a temporary copy of the mirror's index, `git add --all
--intent-to-add`, `git diff --name-status -M` against the base commit) lists
   the changed files, a rename by its new path (its old path is never a planned file left unchanged). Lockfiles and minified files
   are exempt, and so are earlier plans' files, files that had reasons under
   them and every file the thread had changed when a later plan was
   confirmed (a snapshot of `changedPaths` at that confirmation, after a hot sandbox synced), unless
   this plan lists them. The checkout's verification is checked before the
   comparison, so a refusal for it costs no plan refusal. Each changed file the plan
   doesn't list and each planned file left unchanged needs a reason in
   `planDeviations`; reasons for the files the comparison lists are kept
   for the plan (`plan-deviations.json`), also on a refusal, so later
   publishes keep them. Only the run that
   confirmed the plan and its handoff run refuse (at most twice per
   checkout, listing at most 40 files, with the acceptance criteria, and
   never when more files miss a reason than `planDeviations` takes);
   follow-ups, CI fix runs and the third attempt publish and list the files
   without a reason. The section "Changes beyond the plan" (at most 4,000
   characters) joins the model's description in the bot section. No stored
   plan: no comparison. A comparison git could not make is noted in the
   section and keeps no reason.
7. **Planner rule.** The PLAN section asks for a decision-complete plan:
   facts (callers and consumers across the cloned repositories, cloning those
   that consume it, the tests, the check commands) are explored with
   `find_references`, never asked or assumed; a fact the code leaves open is
   asked with the candidates found. Preferences go into one `ask_user`:
   buttons for a single question, several questions in one text question
   without options, each with its recommended default. The plan's files are
   the expected footprint, not a fence; PUBLISH names `planDeviations`.
8. **Versions.** The input schema and instructions change, so every sandbox
   coding version is bumped: `sandbox-2`, `sandbox-publish-3`,
   `sandbox-publish-ci-3` (explore keeps its hash). A plan question pending at
   deploy fails with `execution_policy_changed_start_fresh`: deploy when no
   plan is waiting.

### Deviations from the design (YAGNI and simplify passes)

- Dropped the symbol `kind`: nothing checks it.
- One workspace path (`<checkout>/<path>`) instead of `checkout` plus `file`;
  checks are `{ cwd, command }` with `cwd` naming the checkout.
- Every change without symbols needs `noSymbolsBecause`, new files too, so no
  `git cat-file -e` (`fileAtCommit`) is needed.
- `search` is optional in the schema and required by the harness only for
  existing symbols.
- "Broad" is not a stored flag: it is `matches > 25` on the stored search.
- A plan's own files stay owed even when the thread changed them before;
  the thread's other earlier changes are exempt. Besides the design's
  "earlier plans' files and files with reasons", a later plan inherits a
  snapshot of every file the thread had changed, which also covers
  follow-ups, CI fixes and legacy plans.
- "Follow-ups never refuse" is read as: any run other than the one that
  confirmed the plan and its handoff run, which covers CI fix runs too.
- "Generated files" are lockfiles, `*.min.js`, `*.min.css` and `*.map`; no
  `.gitattributes` lookup.
- Acceptance criteria are repeated in the handoff and the plan-deviation
  refusal only, not on every `verify` (owner decision).
- No `alternatives`; `behaviour` folded into `acceptance`; `outOfScope`
  optional and at most 3 (owner revision after the planning research).
- Slack shows the number of caller gaps, not the gaps; the implementer gets
  the list.
- Refusal counts are kept per check (`caller`, `deviation:<checkout>`) in
  `plan-run.json`, so one checkout's refusals don't use up another's.
- A failed search or a failed comparison never blocks: the search is a gap,
  the comparison a note in the section.

## Work

- [x] `grepCommit` and `changedPaths` in `publisher.ts`
- [x] `plan-contract.ts`: check, renderings, plan drift
- [x] `propose_plan`: schema, check, persisted refusal cap, Slack length,
      storage, handoff rendering with the request
- [x] `find_references`
- [x] `publish`: `planDeviations`, the comparison and the MR section
- [x] `plan.json` record with the plan; legacy records accepted;
      `plan-run.json`
- [x] PLAN and PUBLISH instructions, coding versions, `docs/sandbox.md`
- [x] T1: `plan-contract.test.ts`, `sandbox-tools.test.ts`,
      `sandbox-publish.test.ts`, instruction and version pins
- [x] T3 `sandbox`: structured plans; a handoff plan refused for an unlisted
      caller, then accepted; the coding run's prompt has the acceptance
      criteria and the callers table
- [x] T5 prompts: `coding-sandbox`, `-handoff`, `-publish`, `-babysit`; new
      `coding-plan-callers.json` and its fixture `plan-callers/`

## Verification

- Deterministic, 2026-12-06, on the branch head named in the pull request
  (Windows host, Linux-only tests and T3 in a Linux container):
  - T0 (`typecheck:all`, `lint`, `knip`, `format:check`), T1 and T2: pass,
    including the affected Linux-only tests (`sandbox-tools`,
    `sandbox-publish` and 15 more files).
  - T3 `sandbox` (images `plan-contract` from the branch): 34 records pass,
    including the handoff plan refused for an unlisted caller and then
    accepted, and a coding run whose prompt has the request, the acceptance
    criteria and the callers table.
- T5 (2026-12-06, head `7f35cecd`, local test instance in gateway mode,
  `claude-5.5-sonnet` through the AI gateway, images built from this tree,
  each scenario run alone with `--run --switch-mode --gateway-ready`): pass.

  | Scenario                   | Result | Model requests | Evidence                                                   |
  | -------------------------- | ------ | -------------- | ---------------------------------------------------------- |
  | `coding-plan-callers.json` | pass   | 6              | report `99e45730`, run `b2be1959`                          |
  | `coding-sandbox.json`      | pass   | 8              | report `90ac198e`, run `07e28b12`                          |
  | `coding-rules.json`        | pass   | 6              | report `16180490`, run `e8fd462e`                          |
  | `coding-handoff.json`      | pass   | 8              | report `03477308`, runs `e6d93f9d`, `35f96c19`             |
  | `coding-publish.json`      | pass   | 13             | report `e836ab0c`, test project MR !157, commit `67a3a82e` |

  `coding-plan-callers.json` needed a function with a caller in another
  file, which the live-test project lacked: the `plan-callers/` fixture
  (`greet` in `lib/greet.sh`, called from `bin/hello.sh`) is now on its
  target branch. The posted plan carried `Callers checked:` with at least
  one file and no `Not checked:`. The publish run changed only planned
  files, so its merge request has no "Changes beyond the plan" section.
  `coding-babysit.json` was not run.

## Rollout

Deploy when no plan question is waiting (the policy hash changes).

## Open items

- [ ] T5 `coding-babysit.json`
- [ ] After #158: the stored out-of-scope list in CI fix prompts, and the
      version bump on top of `sandbox-publish-ci-draft`
