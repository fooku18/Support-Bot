# Admin-selectable reasoning effort

Status: In progress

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
- **API.** `PUT .../model` takes an optional `effort` (a level, or
  `null`/`"inherit"`). Omitted leaves it unchanged. Saves are audited as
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
  Mastra 1.86 documents `modelSettings.reasoning` but does not forward it
  to the provider (checked on the wire), so the model wrapper sets it.
- **Output budget.** Thinking shares the 6,000 output tokens per step
  (`bootstrap/application.ts`). At `max`, long thinking can shorten or cut
  an answer. Raise the limit only if this shows up.

## Work

- [x] Contract, admin store, compile, API, UI
- [x] Agent parser, run definition, Studio, model wrapper
- [x] Tests: admin API, form and audit; agent document parser; Anthropic
      wire request with and without effort

## Verification

- Deterministic: T0 (`typecheck:all`, `lint`, `knip`, `format:check`), T1
  `test:packages` and T2 `npm test` on Linux. Results below.
- Live: BLOCKED until deployed. Check: set a channel's effort in #test-1234,
  ask a question, then check the run's request in the admin ledger and the answer.

## Rollout

Ships with the next image bump in the deployment repo. The new table is
created at admin start. A document without `effort` parses as null.

## Open items

- [ ] Live check after deployment.
