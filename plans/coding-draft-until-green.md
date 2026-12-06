# Draft task merge requests until their pipeline passes

Status: Human review

## Summary

In sandbox coding with publication, the agent opens one task merge request
per repository and the pipeline watch (`CI_FIX_MAX_ATTEMPTS`) fixes a
failed pipeline. Three things made those merge requests hard to review:

- They opened ready for review while their pipeline still ran, so a
  reviewer (a person or a review bot) looked at changes that later failed
  CI.
- Their title was `support-agent: <model title>` instead of the
  repository's own convention, and the verification was one dense
  `Verification:` line.
- A check that already failed on the target branch had no honest way
  through. `verify` refused publication until it passed, and a failure of a
  check-like command run with `exec` was not recorded at all, so the
  merge request could be published with a check that its own pipeline then
  failed on.

Separately, the sandbox egress proxy counted every sandbox's tunnels
against one shared limit of 256 (source `sandbox`). Two sandboxes in
parallel, or one dependency install burst, got `503 limit` for every
sandbox.

Goal: a task merge request stays a draft until its pipeline passes, then
the watch marks it ready and requests review; the description says how the
change was verified; a pre-existing failure is declared with its reason
instead of being hidden or fixed in unrelated code. The egress limit holds
per sandbox, with a total cap.

## Decisions and approach

Decided with the operator (2026-12-05):

- **Reviewers come from an environment variable**, `CODING_MR_REVIEWERS`,
  not from a per-instance admin setting: no settings migration.
- **Only pre-existing failures:** the merge request stays a draft while
  its pipeline fails on them. The agent says so in the thread and in the
  merge request. A green watched pipeline governs (2026-12-06): when it
  passes, the draft is marked ready even if a check was declared
  pre-existing during the run; the verification section shows the
  declaration to the reviewer.
- **Pre-existing needs matching evidence** (2026-12-06): only the same
  check failing with the same diagnostics (job, failing tests or files,
  messages) on the target branch's latest pipeline; a different failure in
  the same job is the task's to fix.
- **A follow-up publication to a merge request that is already ready keeps
  it ready.** A follow-up never changes the draft state, so a person's
  toggle stays too.
- **Egress limits:** 256 tunnels per sandbox and 1024 in total, both
  configurable.

### A. Draft until green

GitLab 19.6 has no `draft` field in its REST API: a merge request is a
draft while its title starts with `Draft:`. Contract version 9:

1. **Draft.** `create_merge_request` takes `draft?: boolean`; the runtime
   sends `Draft: <title>`. `update_merge_request` compares the expected and
   the current title without a draft mark (GitLab 19.6's `Draft:`,
   `[Draft]` and `(Draft)`, any case; not `WIP:` or `Draft -`), refuses a
   title with no other text, and sends a new title with the merge request's
   current draft state.
2. **Ready on green.** A fifth write, `mark_merge_request_ready`: a numeric
   project, the IID, the task (workspace ID), the expected target branch,
   the expected head (`expected_sha`) and 0 to 5 reviewer usernames. The
   tool runtime looks each reviewer up with `GET /users?username=` (exact,
   `active`), then reads the whole merge request, checks it is still the
   open task merge request (the same guard as an update or a state change)
   at the expected head, and right after that read sends one `PUT` with the
   title without its prefix, `reviewer_ids` as the union with the current
   reviewers, and the section's "Pipeline: running" line replaced by
   "Pipeline: passed on <commit>; marked ready.". When nothing needs to
   change it sends nothing and answers the read, so a repeat is harmless.
   GitLab 19.6 has no conditional update on the head; a push between the
   read and the `PUT` shows in the answer, which the watch checks.
3. **Watch.** On a passed pipeline the watch sends this write through the
   publication's GitLab assignment, which allows this one write and
   otherwise reads only, then ends `passed` with "Marked ready; review
   requested from @x." A merged results or merge train pipeline counts as
   the watched commit's only when its merge commit has that commit among
   its parents (`get_commit`). The write goes under the thread's task lock,
   only while no run of the thread is active and the watch is still the
   current generation; otherwise the next pass tries again. The watch
   checks the answer: the same merge request, open, at the watched head,
   with a title and no draft flag, or the outcome is unconfirmed; a
   reviewer GitLab left out (no access) is named for a person to ask. A
   refusal before anything was sent is tried again on the next pass, until
   the watch expires; GitLab's refusal or an unconfirmed outcome (also a
   failed check after the write was sent) ends it at once; a failure before
   the call (the lock, the admin settings read, the assignment, the
   runtime's readiness) keeps the watch for the next pass, like a failed
   read. Every end but a pass, a
   merge, a close, an unconfirmed ready write and an expiry (decided before the merge
   request is read) adds "!N stays a draft." while the merge request is a draft.
4. **Configuration (environment, no migration).** `CODING_MR_DRAFT=off|on`
   (default `off`; `on` needs `CODING_PUBLISH=on`) and
   `CODING_MR_REVIEWERS` (a comma list of at most 5 distinct usernames,
   checked against GitLab's username rule; needs `CODING_MR_DRAFT=on`).
   Upstream defaults stay off and empty; a deployment chooses both.
5. **`## How I verified`** replaces the `Verification:` line in the agent's
   section: a table of each `verify` command, its result and its tree, the
   failures declared pre-existing with their reasons, and on a draft
   "Pipeline: running; this merge request stays a draft until it passes."
   The model writes no verification section of its own.
6. **Pre-existing failures.** `verify` takes `preexisting: { reason }` (20
   to 240 characters). The result stays `failed` and keeps the reason;
   readiness accepts it at its tree when another check passed there; only
   a check that ran to a non-zero exit can be pre-existing, not one that was
   killed or timed out.
   `exec` records each check-like command that exits non-zero, is killed or
   times out,
   with its working directory, in the checkout's optional `failedChecks`:
   a program or a runner's script named like `test`, `lint`, `check`,
   `typecheck`, `knip`, `tsc`, `eslint`, `jest`, `vitest`, `phpunit`,
   `phpstan`, `pytest`, `mypy`, or `go test` and `go vet`; another
   program's arguments (a `grep lint`) don't count. Known trade-off
   (accepted in review): the heuristic has false positives such as
   `make -C test build` or `npm install eslint`; such a command that fails
   needs a `verify` before publication, which costs one step. Publication refuses
   until a `verify` of the same command in the same directory ran (fixed,
   or declared pre-existing) or a passing `verify` replaced it (below). Owner decision (YAGNI): no limit on active
   verifications or outstanding `exec` failures (a run is bounded by its
   steps, the workspace by its lifetime), no capacity checks, no eviction;
   only retired verifications are bounded, to the 50 most recent, as they
   never affect readiness. Verification
   records are kept per command (matched exactly after trimming its ends)
   and working directory. Owner decision (YAGNI): no migration of older
   records. `checkouts.json` moves to version 2; a checkout recorded by
   version 1 keeps its files, but its verification history starts empty,
   as for a fresh checkout, so publication refuses ("has no verification")
   until checks pass again under these rules. `replaces` takes the replaced check's
   `cwd`, needed when its command is a verification or a failed check in
   more than one directory, and the retired record keeps the replacing
   check's directory. A failed `exec` check keeps the tree it ran on, and
   `replaces` retires it under the same rule as a verification: a passing
   check on a changed tree; the failure stays as a retired record.
   A check that can never pass as written (a deleted test file, a pivot away
   from an install) needs no false `preexisting`.
7. **Title.** No `support-agent: ` prefix; a draft mark the model adds is
   dropped. The instructions tell the model to follow the repository's
   form (its `AGENTS.md`, `CLAUDE.md` or `CONTRIBUTING` and its recent
   merged titles), with a ticket key only when the thread names one. The
   branch stays `support-agent/<first 16 characters of the workspace>`:
   the guards depend on it.
8. **Thread texts.** The publish result says "Opened draft merge request
   !N (url) … It stays a draft until the agent sees its pipeline pass; then
   it marks it ready and requests review from @x." The fix run's prompt
   says that a job is pre-existing only when the same check fails with the
   same diagnostics on the target branch's latest pipeline (a different
   failure in the same job is the task's): change no code for it and,
   after the last change, declare it with `verify` where the sandbox can
   run the check. With only some failed jobs pre-existing, fix the others
   and publish as usual; with every one pre-existing, publish after those
   runs (the merge request lists them, without a new commit) once another
   check passed at that tree, or publish nothing when the sandbox can't run
   one of their checks or no other check passes there. Name a
   pre-existing failure in the thread and, with drafts on and every failed
   job pre-existing, say that the merge request stays a draft while its
   pipeline fails. A fix
   run's publication without a new commit is told that no new pipeline runs
   and, unless the run publishes a new commit, the watch ends with the failed
   one; the watch's end says the run ended without a confirmed change
   (main's wording, which also covers a publication left uncertain).

The instructions' publish section changes, so the instruction hash changes
and the execution policy is `sandbox-publish-draft-1` with drafts on.

### With #163's settings retries

Upstream #163 (bounded admin settings reads, CI fix retries after a
transient settings refusal) landed first; this branch is rebased onto it and
keeps both behaviours. A fix run's settings retry (`:r1`, `:r2`) keeps the
draft: the ready write follows only a passed pipeline, also one that passes
while a retry is pending. A settings outage at the ready write is a failure
before the call and keeps the watch. `config-unavailable` and
`pipeline-changed` end the watch like any other non-pass end, so a draft
gets "!N stays a draft.". A fix run that publishes only
a declared pre-existing failure (no new commit) leaves a publication
receipt, so #163 never retries it.

### With #161's drain fence and #160's repository rules

Rebased again onto `0a74190f` (#161 deploy drain fence, #164, #160
repository rules and 150 steps). The watch pass that sends the ready write
runs inside the tracked sandbox sweep, so it counts as admitted work:
`/native/status` is not idle and `close()` waits for it. The ready write
also starts only while #161's `admissionRefusal()` is clear: once the drain
fence or shutdown has begun it is refused before the task lock, and the
watch tries again on its next pass (owner decision, 2026-12-06, CodeRabbit
review). #160 shows the repository's rule files, which the title rule
already points the model at; the policy pins combine its 150 steps with
this change's instructions.

### Shared CI-watch and publisher behaviour (#155, #158, #163)

Merge order (owner, 2026-12-06): #155, then this change rebased onto it,
then #165. This branch, rebased onto #155 (`5cd5d5a3`), implements this
table. Main's behaviour is the baseline (the maintainer's review,
alignment issue #4): the table lists what the merge request's draft or
ready state adds, and marks with "(#158)" where this change deliberately
differs from main. Report texts are main's. With drafts on, #158 appends
"!N stays a draft." after "The CI watch ends." when this pass read the
merge request as a draft ("+ note" below). A report is sent at most once,
as on main: a stop between its admission and the Slack send, a refused
recipient authority or the end of the 48-hour report retries leaves none,
so a merge request can be ready with nobody told. With drafts off the
table holds without the draft states and the note. Tests:
`apps/agent/test/application/ci-watch.test.ts` ("draft merge requests
(CODING_MR_DRAFT=on)"), `watch-lifecycle.test.ts` (the cancel) and
`tests/integration/mastra/durable-answer-vertical.ts` (the retry guard).

| Case                                                                                                                                                                                                                                            | MR state                                  | Slack                                                                                                                                                                                                        | Retry                                                                                                                                                                                                                                                                                                                                                    |
| ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Watched pipeline passes: main's pick, the first pipeline of the head commit or a merged results or merge train pipeline created since the publication; (#158) a merge pipeline counts only when its merge commit has the head among its parents | Marked ready (#158), reviewers requested  | Main's "CI passed: pipeline <link> of !N succeeded on <sha> [after N fix runs]." plus (#158) "Marked ready; review requested from @x." or, when it was no draft, "!N is ready; …", then "The CI watch ends." | None                                                                                                                                                                                                                                                                                                                                                     |
| (1) Pipeline fails, `CI_FIX_MAX_ATTEMPTS=0`                                                                                                                                                                                                     | Draft                                     | Main's `repair-off` + note                                                                                                                                                                                   | None. Every failed read keeps the watch for the next pass (main), until the expiry                                                                                                                                                                                                                                                                       |
| Pipeline fails, budget left, fixable                                                                                                                                                                                                            | Draft                                     | The fix run's own answer; at the limit main's `max-attempts` + note                                                                                                                                          | As on main: one fix run per pipeline, the limit counts per watch                                                                                                                                                                                                                                                                                         |
| Fix run ends without publishing, or publishes no new commit because every failed job is pre-existing (#158)                                                                                                                                     | Draft                                     | With drafts the run says the MR stays a draft while its pipeline fails; then main's `unpublished` ("… ended without a confirmed change. A person must act: …") + note                                        | None: the watch ends at once (main). A pipeline a person reruns green later is not seen; the person marks the MR ready                                                                                                                                                                                                                                   |
| (2) Settings refusal during a fix run                                                                                                                                                                                                           | Draft                                     | The refused run may post main's generic "No confirmed answer …" notice. After the second retry: main's `config-unavailable` + note; another failed pipeline meanwhile: main's `pipeline-changed` + note      | `:r1`, then `:r2` (#163). A retry blocked by a receipt, an uncertain publication or a cancel ends with main's admission-time `unpublished` + note. A pass meanwhile marks ready                                                                                                                                                                          |
| (#158) The ready write waits: settings outage, a busy task, the drain fence or shutdown, GitLab 409 or 429                                                                                                                                      | Draft until written                       | None while it waits                                                                                                                                                                                          | The next pass, until the expiry, which reports main's "No pipeline result … within 24 hours" text, no note; an own text after a seen pass is a follow-up                                                                                                                                                                                                 |
| (3a) GitLab accepted the ready write                                                                                                                                                                                                            | Ready                                     | At most one report, as in the first row                                                                                                                                                                      | The end is saved under the task lock. A save that throws keeps the end in memory for that watch and saves it on the next pass; a crash before the save repeats the write, which then changes nothing ("!N is ready")                                                                                                                                     |
| (3b) Ready write unconfirmed: timeout, cut or `null` answer, failed check after sending                                                                                                                                                         | Unknown                                   | `ready-unconfirmed`: "… whether it was marked ready is unconfirmed. A person must act: check the merge request." No note                                                                                     | Never sent again; only a restart before its end was saved repeats it                                                                                                                                                                                                                                                                                     |
| (3c) Publication write unconfirmed (receipt `uncertain`)                                                                                                                                                                                        | Whatever GitLab took; a new MR is a draft | The run's answer: the outcome is unconfirmed                                                                                                                                                                 | As on main: the pending record stays until the next idle pass removes it, so the publication goes unwatched (#155's open item, the maintainer's after this change). With an existing watch a push that landed ends it as `pushed`, a fix run that did not land as `unpublished`. With drafts a new MR stays a draft, so nothing unverified becomes ready |
| `merged`, `closed` (also the agent's own close)                                                                                                                                                                                                 | As GitLab says                            | Main's "Task merge request !N was merged." (or closed), no note                                                                                                                                              | None                                                                                                                                                                                                                                                                                                                                                     |
| `pushed`: someone else pushed (no blocker)                                                                                                                                                                                                      | Draft                                     | Main's "Someone else pushed to … so no fix overwrites that push." + note                                                                                                                                     | None. (#158) A merge request answered without a valid head commit keeps the watch for the next pass; main ended it as `pushed`                                                                                                                                                                                                                           |
| Blockers: `manual`, `canceled`, `skipped`, `no-pipeline`, `unfixable`, `refused`, `delivery_unknown`                                                                                                                                            | Draft                                     | Main's "… A person must act: …" + note                                                                                                                                                                       | None                                                                                                                                                                                                                                                                                                                                                     |
| `expired`: no pipeline result within 24 hours of the last publication                                                                                                                                                                           | Draft                                     | Main's text, no note (the expiry reads nothing)                                                                                                                                                              | None                                                                                                                                                                                                                                                                                                                                                     |
| Cancel of the publishing run after its confirmation                                                                                                                                                                                             | Draft until the pass                      | The watch goes on (main); a later pass marks the draft ready and reports                                                                                                                                     | None                                                                                                                                                                                                                                                                                                                                                     |
| Follow-up publication to an MR a person marked ready                                                                                                                                                                                            | Ready: the update keeps the draft state   | On a pass: "!N is ready; …"                                                                                                                                                                                  | The ready write changes nothing                                                                                                                                                                                                                                                                                                                          |

Unchanged by #158, as on main: an acceptance blocker or an interrupted
candidate (publication refused until a fresh passing candidate; in a fix
run the watch ends `unpublished`); a cancel after GitLab took the write
(as 3c), of a fix run (`unpublished`) or during a routed reply
(`handoff_cancelled`); a restart with a confirmed receipt but no watch yet
(recovery starts it from the pending record); a publication refused while
an earlier pending record or unreported end exists (a waiting ready write
is neither: its watch has not ended); the age limit from the last
publication's start and the expiry's withdrawal of a fix run's open
question; a person's follow-up publication, which starts a new watch with
attempts 0 and no report for the superseded head.

Decisions (owner, 2026-12-06, preferring main's mechanisms):

- **Drafts with no repair budget.** #155 watches every publication, so
  `CODING_MR_DRAFT=on` needs only `CODING_PUBLISH=on`.
- **Draft note.** From the draft flag this pass read, after "The CI watch
  ends."; an end decided before the read (the expiry) has none.
- **Passing pipeline.** Main's pick; #158 adds only the parent check for a
  merge pipeline.
- **"How I verified".** It takes the place of main's `Verification:` line:
  after the `Task:` line, before the task marker.
- **Descriptions.** A publication sends the whole bot section (main). The
  ready write sends the description it read with only the "Pipeline:
  running" line replaced, with the title and the reviewers.
- **Failed reads.** Every failed read keeps the watch (main), not only one
  that failed on settings.
- **Repair limit.** Per watch (main): a person's publication starts again
  at 0.
- **Fix prompt.** Both additions: #155's acceptance candidate runs again
  (a failed or interrupted rerun refuses the publication, which ends the
  watch `unpublished`), and #158's pre-existing rules.
- **Report wording.** Main's texts stay, including `unpublished`'s
  "confirmed change"; #158's own ends (`ready-refused`,
  `ready-unconfirmed`) take #155's form.
- **Policy versions.** #155 merged the publish policies into one; drafts
  change the instructions, so drafts on get their own version.

### B. Egress tunnel limit per sandbox

In sandbox mode the proxy counts open tunnels per client address
(`EGRESS_MAX_TUNNELS_PER_CLIENT`, default 256) and in total
(`EGRESS_MAX_TUNNELS`, default 1024), read at startup; an invalid value
takes its default. A pod keeps its address through the Service, and
Compose inside a sandbox shows up as the sandbox, so one client is one
sandbox. The refusals are `limit` ("too many open tunnels from this
sandbox") and `limit-total`. `active.sandbox` stays the total, `/metrics`
adds `clients` (an address's entry goes at 0), and a CONNECT counts from
its admission, while it still resolves. The subnet mode is unchanged.

## Work

- [x] Contract v9: `draft` on create, the title compare and the kept draft
      state on update, `mark_merge_request_ready` (validation, request,
      the runtime's read, reviewer lookup and no-op answer).
- [x] `preexisting` on `verify`, `failedChecks` from `exec`, readiness.
- [x] Publication: title, `## How I verified`, draft on create, the draft
      state in the receipt and the publish result.
- [x] The watch's ready write and texts; the one allowed write of the
      assigned GitLab; the fix prompt's pre-existing rule.
- [x] `CODING_MR_DRAFT`, `CODING_MR_REVIEWERS`; the test stack's `babysit`
      mode turns drafts on (no reviewer: the test project has no second
      user yet).
- [x] Egress: per-client and total limits, `clients` in the metrics.
- [x] Tests: `gitlab-writes`, `cli-runtime-writes`, `verification`,
      `sandbox-publish`, `ci-watch`, `coding-config`, `native-deployment`,
      egress `proxy` and `config`; T3 `tools` (five writes) and `sandbox`
      (a draft, marked ready with a reviewer after the pipeline passed).
- [x] Docs: `docs/gitlab.md`, `docs/sandbox.md`,
      `docs/kubernetes-runtime.md`, `docs/testing.md`.
- [x] Review of the PR: the ready write under the task lock with the
      generation checked, reviewers looked up before the head read, merge
      commits checked by their parents, the answer validated, the
      description's pipeline line updated, an unconfirmed write no longer
      claims the draft state, a failed check after a sent write is
      uncertain, checks kept per working directory, timed-out checks
      outstanding, no eviction at 20.
- [x] Re-review: `replaces` by command and directory with ambiguity
      refused, a confirmed ready answer needs `draft: false`, an incomplete
      answer to a sent write is uncertain.
- [x] Second re-review: a record without a directory never matches
      implicitly (a failure needs an explicit `replaces`, a pass no longer
      counts); only GitLab's own "404 Commit Not Found" skips a merge
      pipeline.
- [x] Third re-review: records without a directory never count toward the
      20-record limit and passes among them are dropped on the next write;
      the commit 404 counts only from an error body read whole.
- [x] YAGNI pass: a not-sent ready write is retried on the next pass with
      no counter (the design's rule, bounded by the watch's expiry); no
      merge-commit cache; no special reviewer limit for the ready answer (a
      cut list names nobody as missing); no dead branch for two records
      without a directory.
- [x] Simplify pass: the task-completion sweep gets a read-only GitLab
      call and the pipeline watch one that may mark ready only with drafts
      on; records without a directory are converted once when read (passes
      dropped, failures flagged `legacy`), so every record has a `cwd`; the
      reviewer lookup is the controller read `find_user`; one draft check
      and one reviewer list parser; a commit 404 is a structured
      `notFound: 'commit'`, not a matched message.
- [x] Simplify follow-up (no behaviour change): the runtime's ready read
      answers the finished `PUT` body or the unchanged merge request; the
      watch passes whether the merge request was a draft as a value and
      sends the write through one `exclusive(...).catch(...)`; fewer
      conditional spreads, the policy version as a small function; shared
      helpers for a check's directory, notes, `@name` lists and the locked
      writes; the egress proxy counts clients in both modes (reported in
      sandbox mode only) and takes its default limits from its config;
      the refusal of a ready write without drafts names that rule.
- [x] Independent review at `3c9aec6`: no migration of older check
      records (version 2, history reset; findings 1, 2 and 8 of that review
      are moot with it); the verification section is redacted like the
      description; ready-write refusals no retry changes end the watch,
      others (and a 409 or 429) are tried again; a failed unlock after the
      write no longer replaces its outcome; "stays a draft" only for a
      merge request seen as one; commands matched exactly after trimming;
      one deadline for the runtime's ready read and write; a reviewer hidden
      by a cut reviewer list is reported as unconfirmed; strict integer
      egress settings.
- [x] Review at `083ff71`: the verification section redacts each command,
      directory and reason before cutting it; one limit of 20 for active
      verifications and outstanding `exec` failures, so every admitted
      failure can be verified; a write whose deadline passed before it was
      sent is not sent (tried again); `final` only for positively known
      conditions (and 401/403); a 409 or 429 keeps its meaning with a cut
      body; the rollback note covers every version 2 file.
- [x] Review at `d72a596`: the verification limit is gone (owner decision;
      findings 1, 2, 3 and 6 of that review are moot), only the 50 most
      recently retired verifications are kept; a missing reviewer or a
      moved head is final only from well-formed answers (records with id,
      username and state; a valid SHA); the watch keeps going on a head it
      cannot read; more redaction tests.
- [x] Review at `b52da8f`: the verification section is bounded to 8,000
      characters (failures and the newest checks first, then "… and N more
      checks"), and the title and whole description are checked before the
      push; the CLI runtime redacts its refusals; `final` needs positive IDs
      and non-empty names, branches and states; a merge pipeline needs a
      valid creation time; a missing or malformed reviewer list leaves the
      assignment unconfirmed; check detection reads every word after a
      runner, past its options.
- [x] Review at `24a2615`: a check killed in `exec` holds publication like
      a failed one, and a check that did not finish (killed or timed out)
      cannot be declared pre-existing; only string usernames count as
      assigned reviewers; current reviewer IDs must be positive or the read
      is transient; the instructions and the publish result report the
      draft or ready state, and a follow-up to a ready merge request keeps
      it ready (the heuristic's false positives stay, recorded above).
- [x] Bot review at `4d10435`: the pipeline watch saves the end of a ready
      write before it releases the task lock, so an unconfirmed write is
      never sent again; a 3xx or 4xx refusal stays a refusal when the check
      after the call fails; draft marks are exactly GitLab 19.6's
      (`Draft:`, `[Draft]`, `(Draft)`, any case), so a person's `WIP:`
      title stays theirs; a title with no text besides draft marks is
      refused. Check detection stays the accepted heuristic (no shell
      parser).
- [x] Second-model review at `ddbd1f7`: `replaces` retires a failed `exec`
      check on a changed tree (it keeps its tree digest, and the failure
      stays as a retired record); a draft mark after leading ASCII
      whitespace counts, as GitLab strips the title before reading it; a fix
      run's publication without a new commit says the watch ends.
      Declined: validating the title before staging, as no refusable title
      reaches a staged commit (the published title is trimmed, at most 120
      characters, never only a draft mark, and Git refuses a NUL byte in a
      commit message).
- [x] Rebase onto #163: the "unpublished" end takes #163's wording with
      "new commit". Tests with drafts: a pass while a settings retry is
      pending, after a settings outage at the ready write, and after a
      retry run that published a new commit marks the draft ready;
      `config-unavailable`, `pipeline-changed` and the `ci_fix_unpublished`
      refusal leave it for a person. Docs name the settings read as a
      failure before the ready write, and the ready write as the pass's only
      GitLab write.
- [x] CodeRabbit review on the rebased head (owner decisions,
      2026-12-06): the ready write refuses to start while fenced or
      shutting down; a failure is pre-existing only on matching evidence;
      a green watched pipeline marks the draft ready even with a declared
      pre-existing check. The independent reviews of that round asked to
      separate the pre-existing declaration from the publish rule in the
      fix prompt, state the mixed case, declare after the last change and
      name a pre-existing failure only when there is one.
- [x] CodeRabbit review at `c6d5fbfb`: the fix prompt says publication
      needs another check that passed at the same tree. Declined: binding
      the ready write to the head (GitLab 19.6 has no conditional update;
      the watch holds the task lock and ends `ready-unconfirmed` when the
      answer shows a moved head) and reading the pipeline before an
      `unpublished` end (a person who retries the job decides, as the end
      says). An `exec` check whose mirror sync throws was not recorded as
      failed then; fixed in the next round.
- [x] CodeRabbit review 6211413359 on the rebase onto #155 (owner
      decisions, 2026-12-06): a check that failed in `exec` or `verify` is
      recorded at the mirror's tree when the sync after it throws; a
      replacement retires failures only from other trees; a JSON `null`
      answer to a GitLab call is an invalid answer (the ready write ends
      `ready-unconfirmed`); a ready end whose save failed stays decided in
      memory for the watch it was decided for and is saved on the next
      pass, or dropped once a publication replaced that watch. A restart
      loses that memory: the next pass sends the write again, which the
      runtime answers without a change at the same head.

## Verification

Rebased onto `5cd5d5a3` (#155, after #166 and #167) on 2026-12-06 and
squashed to `bd0eccc2`; `717ea4df` aligns the tests with #155's report
wording and the watch of every publication, and `eb2bfeaa`, `cd93b375` and
`5a3bb15a` add the tests of the shared table's rows. An independent review
of the range-diff and the merged files found no merge defect; its findings
(the `expired` row, blocker ends without a draft test, stale plan and doc
wording) and its re-review's (a weak test, the ready `PUT`'s fields, an
untested retry guard) are fixed in those commits. GitHub Actions reruns
T0–T2 and T3 `application` and `tools` on the pull request's head.

- T0 at `717ea4df` and again at the head: typecheck, lint, knip and format
  passed.
- T1 at `717ea4df` (later commits add tests and change docs only): agent
  1618 tests natively, admin 189 (two skipped), egress 99, slack 336,
  model-stub 31. Ten tests of #155's `route` and `watch-lifecycle` fail on
  this Windows host (directory `fsync`, file modes) and pass on Linux; the
  test machine's Linux-only list now holds them. All Linux-only tests at
  `cd93b375`: agent 27 files, 605 tests (17 skipped), sandbox 209,
  tree-transfer 37, root 167; `ci-watch` again at `5a3bb15a`, 139 tests.
- T2 at `717ea4df`: root 73 natively, the Linux-only root tests above.
- T3 on images built from `717ea4df` (tag `dug18`; image IDs `runtime`
  `d4a7ffc55a05`, `sandbox` `27808567dd38`, `native-answer` `1619f5e80521`,
  `cli-runtime` `99a952d70cca`, `egress` `787ee0695300`; no source change
  since): `sandbox` 40 records, `tools` 21; `application` 95 at `5a3bb15a`
  (with the retry-guard check).
- T4: not run (as below).

Before that, rebased onto `0a74190f` (#160, #161, #164) on 2026-12-06. The only
conflicts were the policy pins and the T5 table in `docs/testing.md`; an
independent review of the range-diff and the CodeRabbit fixes found no
merge or code defect and one prompt finding, fixed in `0ba1fe74`; its
re-review's prompt and doc findings are fixed in `0780ae4e` and the
plan commit after it. GitHub Actions reruns
T0–T2 and T3 `application` and `tools` on the pull request's head.

- T0 at `0ba1fe74` and again at the head: typecheck, lint, knip and format passed.
- T1 at `676b154b` (`0ba1fe74`, `0780ae4e`, `c4eaff86` and `5c93ed53`
  change only the fix prompt text, its test and docs): agent 1594 tests,
  egress 99, admin 189 (two skipped), slack 336, model-stub 31. The
  Linux-only tests at `5c93ed53`: agent 16 files, 472 tests, among them
  `ci-watch` with the changed assertion; `native-live` and `mcp-enabled`
  (at `c4eaff86`), 124.
- T2 at `676b154b`: 104 of 105 root tests passed natively. #161's
  `native-deployment` test "writes a native drain marker only for
  authenticated idle status" fails on this Windows host on `origin/main`
  too, and passes in the Linux container on `0ba1fe74`.
- T3 at `0ba1fe74` (later commits change only prompt text): `sandbox` 34 records on images built from it (tag
  `dug17`; image IDs `runtime` `35a1bd871999`, `sandbox` `082c2ec761d8`),
  `application` 94 records.
- T4 and T5: not run, for the reasons below.

After the first rebase (onto `fe4ff113`, #163; SHAs of that branch state):

Rebased onto upstream `fe4ff113` (#163) on 2026-12-06; the SHAs under
"Before the rebase" are from the old branch (head `a277b9ae`). The rebase kept both
sides (see "With #163's settings retries"); an independent review of the
range-diff found no merge defect; `b6b41513` adds the first interaction
tests, and `db09f8b7` the review's test and doc findings. GitHub Actions reruns T0–T2 and T3
`application` and `tools` on the pull request's head.

- T0, T1, T2 at `b6b41513`: passed. Agent 1541 tests, egress 99, admin 189
  (two skipped), slack 336, model-stub 31; root 103, `native-live` and
  `mcp-enabled` on Linux 124. The Linux-only agent tests (16 files, among
  them `ci-watch`, `coding-binding` and `sandbox-publish`) passed there and
  again on the final test changes (`db09f8b7` and the re-review's added
  assertion, which only touch `ci-watch` tests and docs): 464 tests.
- T3 at `db09f8b7`: `sandbox` 34 records on images built locally from
  `b6b41513` (tag `dug15`; image IDs `runtime` `8a16abcf2ff1`, `sandbox`
  `9c6a85d4e9f3`; no source change since), `application` 93 records.

Before the rebase:

The fixes from the second-model review are in `5f8c2ba8`; the docs-only
commit after it changes no code.

- T0 at `5f8c2ba8`: typecheck, lint, knip and format passed.
- T1 at `5f8c2ba8`: passed. Agent 1527 tests, egress 99, admin 189, slack
  336, model-stub 31. The Linux-only agent tests the change touches ran in
  a Linux container on the same code (one comment and the native-only
  `verification` test changed after that run): 16 files, 451 tests, among
  them `ci-watch`, `coding-binding` and `sandbox-publish`.
- T2 at `5f8c2ba8`: passed. Root 103 tests; `native-live` and
  `mcp-enabled` on Linux, 124 tests.
- T3 `sandbox` at `5f8c2ba8`: passed on images built locally from that
  commit (tag `dug14`; image IDs `runtime` `944fbb4a5026`, `sandbox`
  `d89056d96a25`), 34 records. `tools`, `application` and `backup` last
  ran locally at `e70cdd3d` (below); GitHub Actions reruns `tools` and
  `application` on the head.
- T3 at `e70cdd3d` (before the review fixes): passed on images built
  locally from that commit (tag `dug13`; image IDs `native-answer` `cfc8528f1309`, `cli-runtime`
  `593a8be2d3f5`, `egress` `9ed12f8ff701`, `runtime` `f1a8cdbb27b3`,
  `sandbox` `909e8a7384de`): `tools` 21 records, `sandbox` 34 records (the
  draft, the pipeline watch's fix run and the ready write with a
  reviewer), `application` 92, `backup` 18.
- T4: not run. The stub stack runs without tool instances, so it reaches
  neither GitLab publication nor sandbox egress tunnels, the two parts this
  change touches; T3 `sandbox` and `tools` cover them on built images. The
  stack's only change is the test variable `NATIVE_TEST_CODING_MR_DRAFT`,
  set only in the `babysit` coding mode of T5 and off in a T4 stack.
- T5 (live): BLOCKED. `coding-publish` and `coding-babysit` need the
  designated test instance with a GitLab test project;
  `coding-babysit.json` now expects "Marked ready", and a reviewer check
  needs a second user on that project.
- Evidence: each T3 suite's `summary.json` stays in the local test
  volume of the machine that ran it and is not published; the GitHub
  Actions runs of the head are the public record. No live evidence yet.

## Rollout

The agent and the CLI runtime come from the same image and the agent
refuses a runtime with another contract version, so they roll out
together. Drafts stay off until a deployment sets `CODING_MR_DRAFT=on`
(with `CODING_PUBLISH=on`) and, if it wants reviews,
`CODING_MR_REVIEWERS`. The token's user needs the Developer role on the
projects to edit the title and the reviewers. The instruction hash
changes: deploy while the agent is idle.

Only workspaces open at deploy time carry version 1 records (an idle
workspace is parked after at most 2 days); their next publication needs
fresh checks. Deploy while the agent is idle, per the deployment runbook.
A rollback to the previous image cannot read any version 2 checkout file,
not even an empty one: there it refuses the thread's checkouts and tells
the user to start a new thread (a restart does not help). A parked sandbox
keeps its records, and every workspace this version used in sandbox mode
has such a file, so after a rollback every thread with checkout records
needs a new thread.

The egress limits apply on the next egress rollout. Each open tunnel holds
two sockets and their buffers: raise the proxy's memory with the total
limit.

## Open items

- [ ] T5 `coding-publish` and `coding-babysit` on the designated test
      instance; a reviewer check needs a second user on the test project.
- [ ] Deployment: set `CODING_MR_DRAFT`, `CODING_MR_REVIEWERS` and the
      egress memory.
