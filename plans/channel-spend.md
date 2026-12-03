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
- Live: the first stub suite (`suite-40349c54-7ad0-4d54-929c-46554f7392cc`)
  was blocked by the test proxy CA. Retrying after refreshing its public
  certificate, then checking gateway continuity and the test channel's price.

## Rollout

Take a settings dump before the new migration. Bring admin up before the runner.
The nullable column can remain after an image rollback.
