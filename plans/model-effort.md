# Admin-selectable reasoning effort

Status: Human review

## Summary

Admins pick a channel's or workspace's model in the admin UI from the
deployment catalog (`MODEL_CATALOG`). They could not choose how much the
model reasons. The operator asked to select and change model and effort in
the admin UI.

Scope: one **Effort** select next to the existing **Model** select, on the
workspace and the channel model card, saved by the same form. The admin
compiles the effective effort into each channel's `toolAssignments` entry,
and the agent sends it with every model request of a run. Model selection
itself is unchanged. Which models a deployment offers stays in its catalog
(Helm values).

## Decisions and approach

- **Levels.** `low`, `medium`, `high`, `xhigh`, `max` (`MODEL_EFFORTS` in
  `contracts/model-catalog.ts`, mirrored to the admin). Inherit means the
  workspace's effort, else the provider default: no reasoning setting is
  sent, as before this change. `none` and `minimal` are left out until
  someone needs them.
- **Inheritance.** Channel, then workspace, then provider default, like the
  model and the prompt.
- **Storage.** A new table `effort_assignments` (team, channel, effort),
  shaped like `model_assignments`. The admin has no migrations, and
  `CREATE TABLE IF NOT EXISTS` would not add a column to staging's existing
  `model_assignments`. The channel fingerprint covers the effort, so the
  compare-and-set guards it like the other channel settings. Removing a
  workspace deletes its rows.
- **API.** `PUT .../model` still requires `key` and takes an optional
  `effort` (a level, or `null`/`"inherit"`). An omitted effort stays unchanged. Saves are audited as
  `channel.effort`, or inside `workspace.model`.
- **Agent.** The parser accepts `effort` (absent: null) and rejects unknown
  values. A run's definition carries the effort on its model selection, and
  the run hash includes it only when set, so deploying this changes no
  existing run's hash. An effort change after admission behaves like any
  other settings change.
- **Provider mapping.** `createAnswerModel` passes the effort as the AI
  SDK's provider-neutral `reasoning` call option. Each provider maps it:
  Anthropic sends adaptive thinking plus `output_config.effort`, also for
  the gateway's unlisted `claude-5.5-*` IDs; OpenAI sends reasoning effort.
  A level a model lacks is mapped to the nearest one with an SDK warning.
  With thinking on, the signed thinking block must precede a tool call in
  the next request. It does, within a run and after a cold `ask_user` resume
  (`effort-thinking.test.ts`).
  Mastra 1.86 documents `modelSettings.reasoning` but does not forward it
  to the provider (checked on the wire), so the model wrapper sets it.
- **Output budget.** Thinking shares the 6,000 output tokens per step
  (`bootstrap/application.ts`). At `max`, long thinking can shorten or cut
  an answer. Raise the limit only if this shows up.

## Work

- [x] Contract, admin store, compile, API, UI
- [x] Agent parser, run definition, Studio, model wrapper
- [x] Tests: admin API, form and audit; agent document parser; Anthropic
      wire request with and without effort; thinking replay within a run and
      after a cold resume

## Verification

- Deterministic, 2026-11-30:
  - T0 (`typecheck:all`, `lint`, `knip`, `format:check`): pass.
  - T1 on Linux: 814 of 815 agent tests pass, and every other workspace passes.
    The failure is `coding-config` "explore with a read-only store", which
    also fails on `main` because the container runs as root.
  - T2 on Linux: 129 pass.
  - T3 `application`: 84 records pass.
  - T4 stub suite on the local instance (images from `e21ee2a`): 7 of 8
    pass. `stub-cancel-control-stops-a-held-run` fails as on `main` since
    2026-11-27.
- Gateway, local test instance (images from `ec17a5f`), #test channel effort `high`:
  - The AI Gateway accepts adaptive thinking with `output_config.effort`
    for `claude-5.5-sonnet` and `claude-5.5-opus`. At `max` vs `low`,
    Sonnet thought for 432 vs 0 tokens and Opus for 305 vs 60 on the same
    question, all `end_turn`.
  - `answer-continuity` passed: 4 turns, `selectedModel.effort` `high`.
    A first attempt failed on one gateway HTTP 521, a gateway outage that
    `/v1/models` also returned at the time.
  - `gitlab-discovery` (tool steps) passed.
- Live (staging): BLOCKED until deployed. Check: set the effort of #test-1234,
  ask a question, then compare the run's answer and output tokens in the admin.

## Rollout

Ships with the next image bump in the deployment repo. The new table is
created at admin start. A document without `effort` parses as null.

## Open items

- [ ] Live check after deployment.
