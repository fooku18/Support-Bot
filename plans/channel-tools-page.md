# Channel tools page: what each tool does

Status: In progress

## Summary

The channel's Tools card listed kinds in a bare table (Kind, Instance,
Readiness) with no word on what a kind gives the agent, and an unassigned kind
showed only a dash. An operator asked what "Code Mode not enabled" meant, and
the page did not say that the GitLab assignment is also the channel's switch for
coding. Scope: the channel Tools card of the admin UI only. No stored data, API
or agent behaviour changes.

## Decisions and approach

- One row per kind in the admin's list style: kind icon, title, a one-sentence
  summary of what it gives the agent, the instance select and the readiness
  lamp. An unassigned kind shows the lamp "Not assigned".
- The summaries live in the admin view (`KIND_SUMMARIES` in
  `apps/admin/src/views/pages.ts`), not in the shared tool-kind contract: only
  this page uses them.
- The GitLab summary says that the assignment also enables coding when the
  deployment does (`CODING_MODE`, [sandbox mode](../docs/sandbox.md#sandbox-mode)).
- Remote MCP servers stay in the same form, as a section of the card instead of
  a card nested in a card.

## Work

- [x] Rows with summaries and the "Not assigned" lamp, desktop and phone layout
- [x] Admin test asserts the GitLab summary and the unassigned Code Mode lamp

## Verification

- Deterministic: at `62c05dcc` T0 (typecheck, lint, knip, format) and the
  admin package tests (189 passed) pass on Windows. The full T0 to T2 run
  before the review fixes passed except
  `tests/integration/native-deployment.test.ts` ("writes a native drain marker
  only for authenticated idle status"), which this admin-only change does not
  touch: it fails on Windows and passes on Linux (32 of 32).
- Visual: the page rendered with fixture data at 390 px (light), 820 px,
  1100 px and 1440 px (dark): no row wider than the card, no horizontal
  scroll. Below 1100 px the select and lamp take their own line under the
  summary.
- Independent review: the 768 to 1100 px overflow and four summary wordings
  (publication needs `CODING_PUBLISH`, Code Mode runs in an isolate and not in
  the coding sandbox, web fetch transports, Slack search) were fixed.
- Live: BLOCKED until the image with this change is deployed to staging; then check the #test-1234 tools page there.

## Rollout

Admin-only view change; ships with the next runtime image through the
deployment repository's digest bump.

## Open items

- [ ] Live check on staging after deployment
