# Close and reopen task merge requests

Status: Human review

## Summary

In a sandbox coding thread the agent opens one task merge request per
project with `publish`, but it could not change their state: asked to "close
the MRs" in the thread, it had no way to. The GitLab contract (v7) had
`create_merge_request`, `update_merge_request` (title and the agent's
section) and `upload_project_file`, and no state change.

Goal: on a request in the thread, the agent closes the thread's own task
merge requests and reopens ones it closed. It never closes, reopens or
otherwise changes anyone else's merge request.

## Decisions and approach

Decided with the operator (2026-12-04):

- **Close and reopen.** A council (GPT-6.2 Sol, Claude Fable 5.2, Kimi
  K3.1 Pro) recommended close only; the operator chose both. To keep a
  person's close a person's decision, a reopen only applies to a merge
  request that the token's own user closed (GitLab's `closed_by`).
- **No confirmation step.** An explicit request in the thread is enough: the
  change is limited to the thread's task merge requests and is reversible.
- **Anyone in the thread** may ask, as for `publish`.

Design:

- **A fourth trusted write, `set_merge_request_state`** (contract v8):
  `PUT /projects/:id/merge_requests/:iid` with only `state_event`
  (`close` or `reopen`), for a numeric project, a task (workspace ID) and
  the expected target branch. Never a model-supplied ID, never another
  field. The CLI runtime refuses it unless its own `CODING_PUBLISH` is `on`,
  like the other writes.
- **The runtime's guard** (`readMergeRequestForStateChange`), right before
  the write, on a whole, unredacted read without redirects: the same IID in
  the same numeric project, not from a fork, the expected target branch,
  the task's branch `support-agent/<ws16>`, a description whose one section
  ends with the task's marker; `opened` for a close; `closed` by the token's
  user (`GET /user`) for a reopen. It shares the read and the task checks
  with `update_merge_request`'s guard.
- **Two model tools**, `close_merge_request` and `reopen_merge_request`
  (`domain/publication/task-mr-state.ts`), with `CODING_PUBLISH=on` only and
  not in a CI fix run (a job log is untrusted input). The targets are the
  workspace's publication intents (all, or the one of a named project by
  path, ID or checkout name). Each reads the merge request first and leaves
  an already closed, open or merged one alone. A write without a definite
  answer is read once more and never resent; if the state did not change,
  the result says it is unconfirmed and a person checks GitLab. Neither tool
  needs the sandbox or a confirmed plan, and neither writes the intent.
- **Sandbox and CI watch.** Nothing new: `publish` already reads the state
  and stops on a closed merge request (and works again after a reopen); the
  pipeline watch ends at its next check with its report; the task-completion
  sweep closes the sandbox once no task merge request of the thread is
  open. After a reopen the next run starts a new sandbox from the mirror,
  and a new watch starts with the next publication.
- **Prompt.** No instruction change: the tool descriptions say when to use
  them (system prompt design: tool usage belongs in tool descriptions).

## Work

- [x] Contract v8: `set_merge_request_state` validation, request, normalized
      answer; the runtime's guard and gate.
- [x] `close_merge_request` and `reopen_merge_request` in sandbox mode with
      publication, not in fix runs.
- [x] Tests: contract and request (`gitlab-writes`), the runtime's guard
      (`cli-runtime-writes`), the tools' logic (`task-mr-state`), the tools
      end to end with publish (`sandbox-publish`), the T3 `tools` suite
      (the write refused with publication off and sent with it on) and the
      T3 `sandbox` suite (close, refused publish, reopen, publish).
- [x] Docs: `docs/gitlab.md`, `docs/sandbox.md`, `docs/testing.md`.

## Verification

- Deterministic (2026-12-04, head `6de1c45` on `main` `67fea9a`, Windows
  host plus a Linux container, images built from the head):
  - T0 typecheck, lint, knip and format, and T1 for every workspace, passed
    (agent 1370 tests).
  - T2: 209 of 213 passed. The 4 failures, all in
    `tests/integration/native-live.test.ts` (L2 MCP switch tests), fail the
    same way on `main` `67fea9a` on this Windows host; this change doesn't
    touch them.
  - Linux-only unit tests (as user `node`): 376 of 376, including
    `task-mr-state` and `sandbox-publish`.
  - T3 `tools` passed (21 records) and T3 `sandbox` passed (32 records,
    including the new close, refused publish, reopen and publish run).
    T3 `application` passed (90 records) on the first commit `290ec2e`.
- Live: not run. T5 `coding-publish` doesn't exercise a state change, and
  the live-test rules forbid closing anything in the live-test project.
  Live acceptance is the request that started this, in #test-1234 after the
  deployment: close the thread's two task merge requests, then reopen one.

## Rollout

Both images (agent and CLI runtime) come from the same revision; the agent
refuses a runtime with another contract version, so they roll out together
as usual. No setting or migration changes.

## Open items

- [x] T0 to T3 on the head.
- [ ] Live acceptance in the thread that asked for it (#test-1234, the two
      task merge requests), after the deployment.
