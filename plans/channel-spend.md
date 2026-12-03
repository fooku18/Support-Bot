# Reported model spend per Slack channel

Status: In progress

## Summary

Show how much model usage each channel accounts for in Admin → Costs. Use the
gateway's reported USD for each observed attempt. Missing prices are unknown,
including on requests made before this change.

## Decisions and approach

- Read `usage.cost` from the provider response. For streaming requests opt in
  to [LiteLLM's final usage cost](https://docs.litellm.ai/docs/completion/usage).
  Non-streaming responses may instead report `x-litellm-response-cost`.
  Headers sent before streaming completes and cumulative API key spend are
  not reliable per-request charges.
- Reuse the request ledger, its retry deduplication, and existing groupings.
  Add one nullable amount to each request. Show the priced-attempt count so a
  subtotal cannot be mistaken for complete spend.
- Scope review: no price catalog, backfill, billing API, new page or settings.
  A gateway that doesn't return a price contributes no amount.

## Work

- [x] Record and persist prices, aggregate them, and expose coverage in the existing UI and exports.
- [ ] Verify missing, zero, partial and multi-channel spend; review and land.

## Verification

- Deterministic on the feature branch based on `cfb0e7da`: typecheck, lint,
  knip, formatting and the root tests passed. The Windows package run hit
  filesystem-mode and directory-fsync failures in sandbox/publication tests;
  `npm run test:packages` and `npm test` both passed on Linux (191 root tests).
- Native integration on that branch: `npm run test:native:integration -- --suite settings`
  passed (2 records, `artifacts/native/settings/0e3fff4d`); `--suite application`
  passed (83 records, `artifacts/native/application/6b196db4`).
- Live, PR head `713b87d`: the first stub suite was blocked by the test proxy
  CA. After refreshing the certificate, 7/8 passed (`suite-010d24fa-a2b8-4b28-82eb-920bfe6c5afd`);
  cancellation failed with `expected_answer_fact_missing`.
- Gateway continuity passed (`6c6bfdae-cb80-4aec-8f4c-888200246196`). The
  channel breakdown went from 31 to 35 requests but stayed at zero priced
  requests and null billed USD. **Spend acceptance blocked**: the tested
  route supplied no usable per-request price. Restore completed in gateway
  mode. Do not release this as verified spending until the source works.

## Rollout

Take a settings dump before the new migration. Bring admin up before the runner.
The nullable column can remain after an image rollback.

## Proposed revision: the same estimate in Admin and Mastra

The desired product is channel-level visibility in Admin and per-generation
visibility in Studio, as in Personal AI. Keep the two readers independent:
Admin already owns channel attribution and Mastra already owns trace navigation.
Connect them at the model call rather than querying one store from the other.

- Resolve a price for the exact gateway deployment/model. Prefer the gateway
  catalog; if it omits rates, use an approved list-price snapshot only on an
  exact upstream model match. Fetch/cache prices outside the reply path.
  An incomplete usage breakdown or missing applicable rate means unpriced.
- Price the SDK's final usage once per generation, separating ordinary input,
  cache reads/writes and output without counting inclusive totals twice.
  Record the estimate and price basis at completion so later changes to the
  catalog cannot rewrite history. A separately reported charge is a different
  fact and must never be added to the estimate.
- Forward the same result to the admin ledger with run/channel attribution and
  to the corresponding Mastra generation's numeric USD cost context. Preserve
  the existing telemetry projection: no raw Slack IDs, prompts, arbitrary
  metadata or responses in Studio. Ensure replay/export retries are idempotent.
  Keep transport attempts (including retries) distinct from priced generations.
- Use the existing Costs page and native Studio cost view. Display coverage for
  the estimate. Define coverage for auxiliary calls (reply decider, model-backed
  tools) explicitly before calling it total channel spend.
- Prove first that the active alias resolves to rates and that the pinned SDK
  can associate one final usage observation with its generation span and admin
  run. Use a single live test-channel run: the change in its Admin estimate
  must equal the sum of its Studio generation estimates before display
  rounding. Also check cache, missing usage, interrupted retries, and Admin
  accounting with optional Studio telemetry disabled.

The owner approved this revision and release. PR #130 currently implements
only gateway-reported spend. The accounting/release Opus review found that
the Studio exporter drops Mastra's numeric estimate. A failing then passing
`npm run test -w apps/agent -- studio-observability.test.ts` reproduces this:
one supplied USD estimate reaches one stored metric, without its arbitrary
metadata. This is a synthetic projection test, not a price-source proof.
The pinned package does not publicly export its internal pricing estimator.
Do not deep-import it or synthesize another provider's metadata. A run
summary keyed only by `(runId, attempt)` is not a safe place to insert
multiple observations from a suspended/resumed run. The integration review
is complete. A synthetic three-call test using the pinned durable runtime
confirmed that `processOutputStep` received steps 0, 1, 2, each with its own
9 input / 3 output tokens and a `model_generation` ancestor. Use that hook
for attribution, not summed run usage. Studio may retain only a USD estimate
marked by our calculator; dropping Mastra registry/partial estimates is
necessary to keep unknowns consistent in the two views.

On the revised working tree, typechecking and 97 focused tests passed. A
synthetic three-step durable run gave the ledger sink three estimates of
$0.000048 and the Studio metric query a total of $0.000144. Admin's page and
CSV tests exercise the stored estimate separately. Native T3 passed for
settings (`e2c59d0b`, 2 records), application (`d5bdabe2`, 83 records)
and telemetry (`cdc31bb3`, 8 records). These are not live acceptance.

Rebased onto `6286dcca` after #129 added `0009-mcp-servers`. That migration
stays unchanged; the unshipped cost migrations now follow as `0010` and
`0011`. A test store that previously ran the draft `0009-provider-request-spend`
is not a mainline upgrade fixture. Preserve it and verify its migration history
before reusing it for live acceptance.
The rebased PostgreSQL settings suite passed (2 records,
`artifacts/native/settings/e044254e`).

On `b0fb329d`, gateway continuity passed (`b9224898-689c-4a66-b0f6-c4f34d5aa59f`).
The designated gateway `gitlab-discovery` scenario passed
(`f978f0d7-adaf-4828-a2c9-6cbde06c35af`). Joining its two run IDs to Admin's
step ledger and the shared Mastra metric store showed **5/5 priced steps,
$0.05375942**, and **3/3 priced steps, $0.20104799**. Each run had one
corresponding priced generation metric for the identical unrounded amount.
This proof covers the test channel's Sonnet model.

The stub suite passed 7/8 before the fixture fix. On the request following
cancellation it returned `STUB_ERROR STUB_HOLD needs seconds`: it interpreted
the cancelled request in the attached Slack history as a new directive. A
regression test reproduced that exact reply; the stub now reads its directives
only from the request preceding the appended thread context.
After rebuilding the stub, all 20 model-stub package tests and all eight T4
scenarios passed (`suite-5111c37b-dd48-4a65-906e-ca23b6b4b336`), including
cancel and its follow-up; the instance returned to gateway mode.

## Release checklist for the revision

- [ ] Resolve the test deployment's actual model to applicable rates, recording
      their source and units. Do not copy company gateway URLs or internal
      model mappings into the public repository.
- [x] Record and address both plan reviews before committing to an integration.
- [ ] Implement the shared estimate; exercise the native Studio cost query
      as well as the Admin view, including the missing-price path.
- [ ] Run T0–T3 (settings, application and telemetry), T4, and the designated
      T5 scenario. Retain the matching positive estimates for the same run.
- [ ] Land the reviewed PR, verify main and its published image digest,
      back up settings, drain, deploy the pinned digest and verify the
      Costs page and running revision. Record the rollback digest.
