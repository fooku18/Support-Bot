# Agent model estimates in Admin and Mastra Studio

Status: In progress

## Summary

Admin → Costs → Channel sums the estimated USD cost of completed agent model
steps over the selected UTC dates. Mastra Studio shows the sum for each fully
priced generation. Both receive the same estimate from the agent.

## Decisions and approach

- Use the model's normalized usage at each completed step. Price uncached
  input, cache reads, cache writes and output once; reasoning is already in
  output. Missing applicable rates, conflicting deployments or incomplete
  token accounting leave a step unpriced. An explicit zero remains zero.
- Prefer rates for the exact gateway alias. If absent, use public list prices
  only for a recognized upstream model. Catalog refresh runs off the reply
  path. Persist the computed estimate so prices never change retrospectively.
- Admin attribution uses the existing run/channel binding. The dedicated step
  ledger deduplicates retried submissions. Partial channel sums show coverage.
  The reply decider, model-backed tools and hosted tool fees are outside scope.
- Mastra exports bounded numeric USD from this calculator only. Admin does
  not require Studio telemetry. Viewing Slack runs in Studio requires its
  shared observability store to be provisioned and selected.
- Review: two independent Opus plan reviews recommended per-step accounting;
  final code/YAGNI review of `f483770c` found no blocking estimate defects.
  Removed the experimental gateway-charge collection after it returned no
  prices on four live attempts. The retained test store already has migrations
  `0010-provider-request-spend` and `0011-agent-step-estimates`: preserve their
  identities; the nullable request column is unused.
- Removed the unused run ledger and billed column from code: the agent never
  recorded run rows and nothing wrote `billed_usd`, so the Costs API, CSV and
  pages only showed empty or zero runs, run estimates, cache tokens, billed USD
  and run rows. The `cost_runs` table and `billed_usd` column stay, with no
  migration, and retention still prunes `cost_runs`. Admin still accepts and
  ignores the `runs` list that agents released before this change send, so
  Admin can deploy first.

## Verification

- Linux T0–T2 passed at `f483770c`. Native T3 settings (`e044254e`),
  application (`7beb1928`) and telemetry (`cdc31bb3`) passed during development.
- Gateway continuity passed (`b9224898-689c-4a66-b0f6-c4f34d5aa59f`).
  Gateway `gitlab-discovery` passed on `b0fb329d`
  (`f978f0d7-adaf-4828-a2c9-6cbde06c35af`). Joining each test-channel run
  to its stored Studio metric gave identical unrounded estimates for
  5/5 steps ($0.05375942) and 3/3 steps ($0.20104799).
- T4 passed all eight scenarios (`suite-5111c37b-dd48-4a65-906e-ca23b6b4b336`)
  after fixing the stub's handling of quoted Slack history. Gateway mode restored.
- Run ledger removal on `b7ec5be9`: T0 passed (typecheck, lint, knip,
  format). T1–T2 passed natively with the Linux-only tests in a Linux
  container (admin 188 with 2 Postgres tests left to T3, agent 1370, root
  tests). T3 `settings` passed, covering the Postgres admin store
  (`10add9b7`), and T3 `application` passed (90 records, `6026dae2`).

## Rollout

- [x] Implement the shared estimate, review it and verify it on the designated
      test instance.
- [x] Verify the final cleanup and land the PR.
- [x] Verify the published image digest, back up settings, drain, deploy with
      admin ready before the runner, and record the deployed and rollback
      digests. Both migrations are additive. Deployed with deployment MR !81.
- [x] Verify production pricing coverage. On 2026-12-04 Admin held 81 priced
      Sonnet and 9 priced Opus steps and no unpriced step. Production Studio
      access is deferred: Admin is the record for spend per channel, Studio a
      per-run view of the same estimate.
- [x] Deploy the run ledger removal and check the Costs page on staging.
      Deployed 2026-12-04 with deployment MR !95 (`86c2690f`): no run
      interrupted, ledger rows arrive after the restart, and the CSV header has
      no removed column.
- [ ] In the next release, stop accepting the `runs` list in `parseCostBatch`:
      every agent then posts without it.
