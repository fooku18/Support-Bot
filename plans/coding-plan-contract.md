# Plan as contract for sandbox coding

Status: In progress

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
model in full.

Scope: sandbox mode (`CODING_MODE=sandbox`). Stacked on
[coding-repo-context](coding-repo-context.md) (#160), which adds the commit
tree reads in `publisher.ts` this builds on. Out of scope: the out-of-scope
list in CI fix prompts (needs #158, a follow-up), the independent reviewer
and the offline eval.

## Decisions and approach

1. **Input.** `propose_plan({ plan })` with `goal`, `acceptance` (1–8),
   `changes` (1–20: `file` as `<checkout>/<path>`, `what`, up to 6
   `symbols` `{ name, new, search?, callers[≤25] { path, needsChange, why } }`,
   `noSymbolsBecause?`), `checks` (≤8 `{ cwd, command }`), `outOfScope` (≤6),
   `assumptions` (≤6) and `notes?` (≤2000, implementer only). Flat, no
   unions.
2. **Harness check** (`domain/sandbox/plan-contract.ts`, `checkPlan`), before
   the suspend:
   - every change file, check `cwd` and caller path lies in a recorded
     checkout;
   - a change without symbols gives `noSymbolsBecause`; an existing symbol
     (`new: false`) a `search`;
   - `grepCommit` (`publisher.ts`, `git grep -F -I -l -z` at the base commit
     through `gitRecords`) per search and checkout. No match is a gap. Up to
     25 matches: every match outside the change's own file must be a listed
     caller. More: accepted as too many to list, with the count and the first
     40 paths stored;
   - a caller with `needsChange: true` must be a change;
   - the Slack rendering stays within `PLAN_MAX_CHARS` (2,500).
     Problems (paths, missing reason or search, length) always refuse. Gaps
     (searches, callers) refuse at most three times per run; the fourth call
     posts the plan with them under "Not checked".
3. **Rendering and storage.** Slack: goal, one line per change, "Done when",
   checks, not in scope, assumptions, and "Callers checked: N files for M
   symbols; changed with the plan: …". The implementer rendering is Markdown
   with every section, a callers table and the caller-check notes; a handoff
   gets it as the plan, and a same-model confirmation result carries the
   caller-check notes. On confirmation the check reruns (it is deterministic
   at the base commits) and `plan.json` stores `plan`, `searches` and
   `unchecked`; `planSha256` hashes the plan's JSON. A record without a plan
   (confirmed before this change) still counts.
4. **Planner rule.** The PLAN section asks for a decision-complete plan:
   facts (callers and consumers across the cloned repositories, cloning those
   that consume it, the tests, the check commands) are explored, never asked
   or assumed; preferences are asked with `ask_user` or chosen as listed
   assumptions.
5. **Versions.** The input schema and instructions change, so every sandbox
   coding version is bumped: `sandbox-2`, `sandbox-publish-3`,
   `sandbox-publish-ci-3` (explore keeps its hash). A plan question pending at
   deploy fails with `execution_policy_changed_start_fresh`: deploy when no
   plan is waiting.

### Deviations from the design (YAGNI and simplify passes)

- Dropped `behaviour`, `alternatives` and the symbol `kind`: nothing checks
  them, goal and acceptance carry the behaviour, and they cost Slack length.
- One workspace path (`<checkout>/<path>`) instead of `checkout` plus `file`;
  checks are `{ cwd, command }` with `cwd` naming the checkout.
- Every change without symbols needs `noSymbolsBecause`, new files too, so no
  `git cat-file -e` (`fileAtCommit`) is needed.
- `search` is optional in the schema and required by the harness only for
  existing symbols.
- "Broad" is not a stored flag: it is `matches > 25` on the stored search.
- The check reruns on confirmation instead of carrying results from suspend
  to resume.

## Work

- [x] `grepCommit` in `publisher.ts`
- [x] `plan-contract.ts`: check and both renderings
- [x] `propose_plan`: schema, check, refusal cap, Slack length, storage,
      handoff rendering
- [x] `plan.json` record with the plan; legacy records accepted
- [x] PLAN instructions, coding versions, `docs/sandbox.md`
- [x] T1: `plan-contract.test.ts`, `sandbox-tools.test.ts`, instruction and
      version pins
- [x] T3 `sandbox`: structured plans; a handoff plan refused for an unlisted
      caller, then accepted; the coding run's prompt has the acceptance
      criteria and the callers table
- [x] T5 prompts: `coding-sandbox`, `-handoff`, `-publish`, `-babysit`; new
      `coding-plan-callers.json`

## Verification

- Deterministic: pending.
- Live: BLOCKED until a T5 run on the test instance (`coding-sandbox`,
  `coding-handoff`, `coding-publish`, `coding-babysit`,
  `coding-plan-callers`).

## Rollout

Deploy when no plan question is waiting (the policy hash changes).

## Open items

- [ ] T5 gateway runs on the test instance
- [ ] After #158: the stored out-of-scope list in CI fix prompts, and the
      version bump on top of `sandbox-publish-ci-draft`
