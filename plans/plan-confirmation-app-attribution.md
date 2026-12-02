# Plan confirmation with an app's attribution

Status: Human review

## Summary

On 2026-12-02 the deployment's sandbox-mode scenario stopped at the plan
confirmation. The requester answered the plan question with a thread reply
`@assistant Confirm plan`, posted through Claude's Slack app. The plan was
proposed again 14 s later, reworded and with an added "Please reply
"Confirm plan" to proceed.", and no sandbox started. A press of the
button on the second question confirmed it, and the run then finished.

A Slack app that posts for a person ends the person's text with its
attribution, `*Sent using* <@U…>`, on the same line. A one-line reply's
`event.text` is then `<@BOT> Confirm plan *Sent using* <@U…|Claude>`. The
confirmation rule (decision of 2026-12-01, [k8s-coding-sandbox](k8s-coding-sandbox.md))
compared the whole first line without its leading mentions, so the
attribution made the reply feedback: `propose_plan` told the model the plan
was not confirmed, and the model proposed it again. The shared case table
listed exactly this form as not confirming.

## Decisions and approach

- After its leading mentions, the first line is `Confirm plan`
  (case-insensitive), followed by nothing or by one app attribution exactly
  as the app appends it: whitespace, `*Sent using*` or `Sent using`,
  whitespace, one raw user mention (`<@U…>` or `<@W…>`, uppercase, with or
  without a label), to the line's end. Everything else on the line still
  counts, so `Confirm plan, but use yarn *Sent using* <@U…>`,
  `Confirm plan @assistant *Sent using* <@U…>`,
  `Confirm planSent using<@U…>` and two attributions stay feedback.
- The attribution check is anchored at both ends and runs only on the text
  after the phrase, so a long reply is scanned once (review round 1,
  F121-01 and F121-02).
- The adapter is unchanged: it forwards Slack's `text` as delivered, and the
  agent decides (the shared case table covers both).
- This changes the decision of 2026-12-01 (two cases of the table flip from
  feedback to confirmation). Jakob approved the amended rule on 2026-12-02
  (handover revision 33, amendment to decision 101).

## Work

- [x] `isPlanConfirmation` accepts the phrase followed by one app
      attribution in its exact form
      (`apps/agent/src/contracts/plan-confirmation.ts`).
- [x] Case table (`tests/fixtures/plan-confirmation-cases.json`): the
      deployment's reply and the plain-reply form confirm; a condition, a
      trailing mention before the attribution, text after it, a malformed
      attribution and two attributions don't. The
      agent's matcher test and the adapter's routing test both read it; the
      adapter test proves the mention route resumes the plan with the text
      as typed and starts no request.
- [x] `propose_plan`: the deployment's reply confirms and the sandbox tools
      run (`apps/agent/test/runtime/sandbox-tools.test.ts`).
- [x] Docs: `docs/sandbox.md`; the rule in
      [k8s-coding-sandbox](k8s-coding-sandbox.md).

## Verification

- Deterministic: T0–T2 pass. Without the matcher change, the new cases fail
  in the agent's matcher and tool tests (5) and in the adapter's case-table
  test (3).
- Reproduction on the test instance before the fix (images of `ca620ba`,
  sandbox mode, static provider; the `coding-sandbox` scenario with the
  confirming reply posted as a mention through the harness sender, driver
  checks relaxed locally for the reply only):
  - `<@BOT> Confirm plan`: confirmed, the sandbox work ran (passed).
  - `<@BOT> Confirm plan` and the attribution on a second line: confirmed
    (passed).
  - `<@BOT> Confirm plan *Sent using* <@U…|Claude>` on one line: the adapter
    resumed the plan with it (`question answered`), no confirmation, and
    13 s later the plan question was posted again with its buttons, as on
    the deployment.
  - The attribution only in blocks needs no run: a plan reply is decided on
    `event.text` alone, which is then the first case.
- Live acceptance, passed (2026-12-02, gateway mode on the designated test
  instance, images of `441768b`, sandbox mode, static provider): the
  `coding-sandbox` scenario with the confirming reply posted as a mention
  and carrying the same-line attribution,
  `<@BOT> Confirm plan *Sent using* <@U…|Claude>` (driver checks relaxed
  locally for that reply only, as in the reproduction). The adapter resumed
  the plan (`question answered`), the plan was confirmed, and the same run
  cloned the fixture project and ran `exec` in the sandbox (5 sandbox
  calls); the answer followed 17 s after the reply. Report
  `native-live/9ec9ff56-2c6a-48e3-9f13-75256f4110a7/report.json` in the test instance's artifacts; the channel's tools and coding mode were
  restored.

## Rollout

Jakob merges after review. The deployment picks it up with
its next pin; sandbox mode then accepts the reply its test sender posts.

## Open items

- [x] Jakob approves the rule change (2026-12-02, handover revision 33).
- [x] **Live acceptance:** the gateway `coding-sandbox` scenario on the
      designated test instance with this branch's images, the confirming
      reply carrying the same-line attribution (passed, see Verification).
- [ ] **Deployment (after merge):** its sandbox-mode scenario passes with a
      confirming reply.
