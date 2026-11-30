# Drop per-user policy bindings

Status: Done

## Summary

Since the blocklist went ([remove-blocked-members.md](remove-blocked-members.md)),
the admin compiles every binding with `users: ['*']`, and nothing else
writes a policy. The agent still parses `bindings[].users` and matches the
request's `user` against it. This removes the field from the policy
contract and `user` from `AuthorizationRequest`: a binding grants its roles
to everyone in its workspace and channels. Channel membership is still
checked separately by the source-authority checks, so who counts as a
channel member is unchanged.

## Decisions and approach

- **Contract.** Policy stays `version: 2`, as it did when `blocked` went.
  The parser rejects `users` as an unknown binding field. A version bump
  would not help: old and new agents reject each other's documents either
  way, and the rollout drains first.
- **Stored documents.** `AdminStore.open` recompiles when the stored
  sections differ from a fresh compile, so a stored document with
  `users` recompiles once on the first admin start (`config.recompile`).
  The preservation test now stores the previous release's exact shape:
  `blocked` plus `users: ['*']` bindings.
- **Callers.** `agent-authority`, `studio`, `tool-grant` and the admin's
  channel commands stop passing `user`. Channel commands still validate
  the actor ID.
- **Deny-all binding.** The empty document's binding no longer needs the
  never-issued user `U0`; workspace `T0` and channel `C0` still match no
  request.

## Work

- [x] Agent `policy.ts`: drop `users` (type, parse, match) and `AuthorizationRequest.user`; regenerate the admin mirror.
- [x] Admin `compile.ts`: drop `users` and `NO_USER`; callers stop passing `user`.
- [x] Tests: drop `users` and `user` from fixtures; agent test checks workspace and channel only and rejects per-user bindings; preservation test stores `users`.

## Verification

- T0 passes.
- T1 (Linux container): all pass except `coding-config.test.ts` "explore with a read-only store", which fails as root and on `main` too. T2: 129 passed.
- T3 `application`: 85 records passed.

## Rollout

Ships with the same digest bump as the blocklist removal (#79, #81), so one
drain covers both skews. Expect one `config.recompile` audit row.
Rollback: the previous digest; its admin recompiles once and puts `users`
back.

## Open items

- [x] Deployed to staging on 2026-11-30 with deployment MR !49 (upstream `927aa3f`), in the same drain as the blocklist removal. The first admin start wrote exactly one `config.recompile` row (v49, no `users`).
