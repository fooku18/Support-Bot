# Readable model and effort in the answer footer

Status: Done

## Summary

The footer under every answer named the catalog key: `✅ Done · Model: *claude*`.
Users cannot tell which model or version answered, nor with what effort. The
footer now names the model by a readable label with its version and appends
the effort the run used:

| Channel setting                         | Footer                              |
| --------------------------------------- | ----------------------------------- |
| Opus, effort high                       | ✅ Done · **Claude Opus 5.5 High**  |
| Sonnet, effort medium                   | ✅ Done · **Claude Sonnet 5.5 Mid** |
| Sonnet, effort max                      | ✅ Done · **Claude Sonnet 5.5 Max** |
| Gemini 4 Carbon, effort high            | ✅ Done · **Gemini 4 Carbon High**  |
| Sonnet, effort inherited to the default | ✅ Done · **Claude Sonnet 5.5**     |
| Catalog entry without a label           | ✅ Done · **opus High**             |

## Decisions and approach

- **Label in the catalog.** `MODEL_CATALOG` entries take an optional `label`:
  1 to 48 letters, digits, spaces and `.()+-`, starting with a letter or digit
  and not ending with a space.
  The pattern keeps Slack mrkdwn (`*`, `_`, `<`) out of the bold footer. Without
  a label the footer shows the key. The label is deployment configuration, so
  it is part of the coordinator config and its hash only when set; catalogs
  without labels keep their hash.
- **Effort stored with the run.** Execution already records the model key once
  as the action `model:<key>`, before the first segment. It now records
  `model:<key>:<effort>` when the resolved model carries an effort (channel,
  else workspace). `runModel` returns both, from the first record. Delivery reads the effort from that
  record, never from current settings, so an answer delivered after a settings
  change names the effort it ran with. A run on the provider default records no
  effort and the footer names none. Admission refuses a run whose settings,
  effort included, changed before execution, so a resume always runs on the
  recorded effort.
- **Label at delivery.** Delivery looks the run's key up in the current catalog
  for its label. The catalog only changes with a deployment, and the label is
  display text.
- **Effort words:** `Low`, `Mid` (for medium, the user's choice), `High`,
  `XHigh`, `Max`.
- **Admin model select** shows `label (key)` when an entry has a label. The view
  carries a `labels` map; the live driver reads it to check the footer after a
  model change.
- Footers are posted once with the answer and never edited, so older answers
  keep the model and effort they ran with.

## Work

- [x] `label` in the catalog parser, config validation and hash; generated mirrors.
- [x] `model:<key>:<effort>` record and `runModel`.
- [x] `buildAnswerFooter(label, effort)` and the delivery lookup.
- [x] Admin model select label; live driver footer check by label.
- [x] Tests: footer table, parser, delivery unit, T3 vertical (label, effort,
      held answer after a reset to Inherit).
- [x] Docs: `docs/kubernetes-runtime.md`, `docs/native-answer.md`.
- [x] T0 to T3 `application`, PR [#89](https://github.com/fooku18/Support-Bot/pull/89).
- [x] Deploy with labels in staging's `MODEL_CATALOG`, live check in #test-1234.

## Reviews

- YAGNI: one cut. The config hash passes `label` as is; `JSON.stringify`
  drops it when unset, so the conditional spread was redundant. Kept the admin
  select label (owner allowed it; the live driver reads the same map) and the
  label pattern (keeps mrkdwn out of the bold footer).
- Astra (GPT-6.2 Astra, high). Fixed:
  - `runModel` reads the first `model:` record (`ORDER BY created_at`). Two
    keys for the same provider model share an execution policy, so a resume
    after such a switch could add a second record.
  - The live driver matches the footer's bold name exactly (label, or label
    and one effort word), not a prefix.
  - The label pattern allowed `.()+-` everywhere but rejected `-` and `(` at
    the end; it now refuses only a trailing space. Documented.
- Astra, declined:
  - "The footer shows the configured effort, not what the provider SDK sends"
    (the OpenAI SDK maps `max` to `xhigh` for some models and drops it for
    others). The footer names the effort setting the run used, which is what
    the admin chose; staging serves only the `anthropic` route.
  - "A `constructor` model key reads the inherited property of the labels
    map." No catalog uses such a key; not worth code.
  - "Config validation accepts any label string." Configs come only from the
    catalog parser, which enforces the pattern.

## Verification

- Deterministic (2026-12-01, `975d276`): T0 passes. T1 in a Linux container
  passes except `coding-config.test.ts` "config-check and startup agree:
  explore with a read-only store", which fails the same way on `main` (agent
  837 of 838). T2 passes (129). T3 `application` passes (85 records),
  including the Slack wire footer `✅ Done · *Synthetic Alt 2 Mid*` for an
  answer held until after the channel was reset to Inherit.
- T4: not run. T3 checks the footer on the Slack wire; the staging check below
  covers Slack's rendering.
- `main` CI on the merge commit `f57fa76`: T3 `tools` failed once with
  "tools client exited 1" and 0 records; the tree is identical to the PR head,
  whose CI passed, and the rerun passed.
- Live: T5 BLOCKED (no gateway test instance). Staging, #test-1234 (Inherit
  model and effort, config v51), 2026-12-01 08:58 UTC: "what is 17 times 3?
  Answer in one line." (`1796115524.672769`) answered "17 × 3 = 51." in 12 s
  (`1796115536.536909`) with the footer `✅ Done · Claude Sonnet 5.5`. An
  effort word was not checked live; T3 covers it.

## Rollout

Deployed 2026-12-01 08:50 UTC with deployment MR
[!52](https://gitlab.real-digital.de/code/support-agent-backend/app/-/merge_requests/52)
(merge `ac8312c2`), which pins `f57fa76` and adds the labels `Claude Sonnet 5.5`
(`claude`) and `Claude Opus 5.5` (`opus`) to staging's `MODEL_CATALOG`. The
agent was idle at the merge; all four workloads came up on the new digest with
0 restarts. Rollback: revert !52 as a whole (pin `164c58a`, digest
`75fa2fc`, and the labels), because older images refuse a catalog entry with
`label`.
