# Prompt tiers: workspace and channel prompts side by side

Status: Human review

## Summary

A run's instructions were the fixed rules, the channel's effective prompt and
channel memory, joined with blank lines. The effective prompt was the channel
prompt, else the workspace prompt, so a channel prompt silently dropped the
workspace prompt. Channel memory arrived as a bare JSON array, and the model
could not tell where one tier ended or what the JSON was.

The operator wants three tiers that add up: the fixed rules (generic), the
workspace prompt (the company and its deployment) and the channel prompt (the
team), followed by channel memory.

## Decisions and approach

- Operator, 2026-12-01: stack the prompts, workspace first, and label each tier.
- The compiled document carries `workspacePrompt` and `systemPrompt` (the
  channel's own prompt) per channel; both are optional and validated alike
  (1 to 4,000 characters, no control characters). A document compiled before
  this change has no `workspacePrompt` and reads as none until the next
  compile; startup recompiles, so no migration is needed.
- `composeInstructions` (`apps/agent/src/application/instruction-tiers.ts`)
  builds the instructions for both the agent and Studio: the fixed rules, then
  `<workspace_instructions>`, `<channel_instructions>` and `<channel_memory>`
  sections, each only when not empty. The memory section starts with one line
  saying these are notes people saved, not rules that override the
  instructions above.
- The execution-policy hash still covers the full instructions. Every channel's
  hash changes once with this release (empty tiers are no longer joined in),
  which rotates active sessions at their next run.
- The admin channel card says the channel prompt follows the workspace prompt
  and shows the workspace prompt as "sent first"; clearing a channel prompt no
  longer "inherits". The prompt API returns `channel`, `workspace` and the
  combined `chars`; `effective` and `source` are gone.
- The fixed rules (`instructions.ts`) are unchanged here; a separate change
  rewrites them.

## Work

- [x] Contract: `workspacePrompt` next to `systemPrompt`, generated mirrors.
- [x] Admin compile, prompt view, channel and workspace card wording.
- [x] Agent and Studio: labelled tiers through `composeInstructions`.
- [x] Tests: compile (both, one, none), document validation, admin API and UI,
      `composeInstructions` order, omission and memory label.

## Verification

- Deterministic (Linux container, `node:26.13.1-bookworm`):
  - T0: `npm run typecheck:all`, `lint`, `knip`, `format:check` pass.
  - T1/T2: `npm run test:packages` and `npm test` pass except
    `coding-config.test.ts` "explore with a read-only store", which fails the
    same way on `main` in that container (it runs as root, so the read-only
    store is writable); not related to this change.
  - T3: `application` (85 records) and `settings` (2 records) pass.
- Live: T5 pending on the operator's test instance.
- Evidence: kept in the local test volume, not in Git.

## Rollout

Ships with the next image. Before release, the operator's test instance runs
T5. On deployment every channel's execution-policy hash changes once.

## Open items

- [ ] T5 gateway suite on the test instance (BLOCKED until run by the operator's session).
