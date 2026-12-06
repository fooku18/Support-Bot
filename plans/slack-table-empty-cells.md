# Empty cells in native Slack tables

Status: Human review

## Summary

Since #162, the adapter sends Markdown tables in answers as native Slack
`table` blocks. A row with an empty cell, or a short row that the parser pads,
produced `{ type: 'raw_text', text: '' }`. Slack rejects the whole message
(`must be more than 0 characters`, `/blocks/0/rows/<n>/<m>/text`), and
`postMessage` reposts it without visual blocks, so the answer arrives with the
table as plain Markdown. The stub `answer-continuity` scenario failed with
`expected_table_missing`.

## Decisions and approach

- An empty cell becomes `{ type: 'rich_text', elements: [] }`. A probe against
  the Slack API on the test workspace (`chat.postMessage` with one table per
  candidate, deleted afterwards) gave:

  | Cell                                             | Result                                     |
  | ------------------------------------------------ | ------------------------------------------ |
  | `raw_text` `''`                                  | rejected, `must be more than 0 characters` |
  | `raw_text` `' '`                                 | accepted, stored unchanged                 |
  | `raw_text` U+00A0, U+200B                        | accepted                                   |
  | `rich_text` with no elements or an empty section | accepted                                   |
  | `rich_text` with an empty `text` element         | rejected                                   |

  Empty rich text reads back as `''` wherever the code reads a table from
  Slack: the live verifier (`tests/live/run.mjs`), which rebuilds the answer
  and compares its hash, and the thread history reader
  (`slack-message-content.ts`). A space would read back as `' '`, so the stub
  `answer-continuity` scenario would fail its hash check instead
  (`delivery_bytes_mismatch`).

- The change sits in `tableCell` in
  `apps/agent/src/domain/delivery/slack-charts.ts`, the only place that turns
  cell text into a block; the Slack mirror is regenerated with
  `npm run generate:protocol`. The text fallback is unchanged.

## Work

- [x] The short-row test expected `''`; it now expects empty rich text and
      failed before the fix (an explicit empty cell takes the same path)
- [x] Fix in `tableCell` and regenerated mirror
- [x] The live verifier test accepts an empty rich-text cell against the
      retained answer
- [x] T0 to T3 `application`
- [x] T4 stub suite
- [x] T5 gateway `answer-continuity`

## Verification

- Deterministic: on `dc5129b5`, T0 and T1 passed; T2 passed except
  `native-deployment.test.ts` ("writes a native drain marker only for
  authenticated idle status"), which fails on Windows and passes all 32 tests
  in a Linux container, untouched by this change. `native-live.test.ts` passed
  in Linux. T3 `application` passed (94 test records, Linux container).
- Stub (T4): all 9 scenarios passed on the designated test instance with
  images from `dc5129b5`. `stub-answer-continuity-correction-and-isolation`,
  whose table has an empty cell, failed `expected_table_missing` on
  `0a74190f`. It now passes its table and answer-hash checks.
- Live (T5): `answer-continuity` passed through the gateway with
  `claude-5.5-sonnet`, 4 model requests, on the same images. The scenario
  carries no table. The deterministic delivery path is covered by T4.
- Evidence: local test instance reports `suite-6f334f04` (T4) and
  `aff0d679` (T5); not retained in Git.

## Rollout

Ships with the next digest bump of the deployment repository.

## Open items

- [ ] Merge, then deploy with the next digest bump; set Status to Done
