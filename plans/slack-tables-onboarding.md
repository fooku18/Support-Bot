# WP10 Slack tables and channel onboarding

Status: Human review

## Summary

Render Markdown tables in Slack answers and tell channel members how to obtain missing tools.

## Decisions and approach

Slack permits 100 rows including the header, 20 cells per row and 10,000 cell characters across a message. Render the first table that fits with raw text cells for plain values and rich text for links, bold and inline code. For the text fallback, use the list only when it is shorter than the table source. Otherwise keep the source lines. Retry a rejected visual payload once with its footer. [Slack table block](https://docs.slack.dev/reference/block-kit/blocks/table-block/) · [Slack’s one-table-per-message guidance](https://github.com/slackapi/slack-skills-plugin/blob/main/skills/block-kit/references/common-patterns.md#data-table-m)

In production scenario 9, the reported raw table followed the wrapper pin’s `markdown` delivery path, where Slack’s documented pipe-table rendering did not hold. [Adapter at 791b78d](https://github.com/fooku18/Support-Bot/blob/791b78d/apps/slack/src/slackclient.ts#L154-L160) · [Slack Markdown block](https://docs.slack.dev/reference/block-kit/blocks/markdown-block/)

## Work

- [x] Parse unfenced tables, render them and retain their contents for notifications and subsequent replies.
- [x] Show unavailable capabilities from the channel's ready assignments and ask an admin to enable them.
- [x] Direct the agent to look up a repository before requesting its path.

## Verification

Focused tests on base 504390a reproduced the missing table rendering, retry, help and discovery instructions. The T4 driver on that revision rejected the table assertion. The existing stub continuity scenario now requires Slack to return the actual table before checking the correction in the next turn.

Tests on `68f4247` reproduced altered inline code and fallback growth. On the round-five fix, the final cell preserves `a || b` and `^(foo|bar)$` exactly, and an 11,999-character table keeps its source lines when a list would exceed Slack’s Markdown limit. Round six reproduced overflow from joining surrounding prose on `28dd364`. The 12,000-character reply remains byte-identical. Round seven reproduced the misplaced description on `5c5daca`. The round-seven Slack rendering tests passed, including first-column code containing a pipe within matching single or double backtick delimiters. Round eight verified that the native block explicitly enables wrapping for each column, including cells with line breaks. Round nine reproduced a totals table splitting at a body divider and a single-dash placeholder row disappearing on `1d1685d`. All 52 Slack rendering tests now pass. The verified `apps` Git tree is `849c77c17795db6af021619b4afb6ea10f36d9bf` (compare with `git rev-parse HEAD:apps`). [PR #162](https://github.com/fooku18/Support-Bot/pull/162) records the verified commit SHA.

On that tree, `npm run typecheck:all` (including generated mirrors), `npm run lint`, `npm run knip` and `npm run format:check` passed. `npm run test:packages` passed 2,776 tests on rerun with two optional admin PostgreSQL tests skipped because their fixture URLs were unset. The first run missed an expected Code Mode log entry. Its 12-test file passed in isolation and the full rerun passed without changes. The root suite passed 238 tests. The T3 application suite passed 92 records (`artifacts/native/application/b04ed135/summary.json`). The previous T3 tools run at `28dd364` passed 21 records (`artifacts/native/tools/b2e0aa6b/summary.json`).

The execution-policy snapshot tests pass against the original pins on `main` for answer-only, explore, sandbox and sandbox with publication. Only the model-facing GitLab read catalog digest changed with the `list_projects` description.

T4 and T5 are **BLOCKED**. This work order excludes the designated stack and Slack traffic.

### Blank-cell release fix

T4 on `4c9cc8e` caught Slack rejecting the final empty cell in the continuity fixture. The adapter retried with text. The release gate retains the rejection in `artifacts/release-4c9cc8e/table-slack-rejection.log`.

A blank cell now contributes one ASCII space to the native table and its character budget. History and the verification driver decode that exact value as empty. Slack's [blocks.validate](https://docs.slack.dev/reference/methods/blocks.validate/) accepted the generated table with blanks in each column and an all-blank row. The empty-string control failed with a minimum length of one. Both requests used synthetic data without credentials. Live delivery on the fixed revision awaits the release gate owner.

T0 passed. T1 passed 2,868 tests with two optional PostgreSQL tests skipped. T2 passed 240 tests. T3 application passed 94 checks (`artifacts/native/application/5a9007f1/summary.json`).

## Rollout and operator checklist

- [ ] Confirm Slack returns the native table in `message.blocks` in the same order as the surrounding answer content.
- [ ] Confirm Slack accepts empty cells in a short row and displays the remaining values in the correct columns.
- [ ] Qualify the table answer with the stub scenario and run the eligible non-GitLab gateway scenarios. The release gate applies only to a pin delta without WP3–WP9.
- [ ] Check the channel's ready assignments in settings. Mention the bot with `help` and confirm the available tools and admin guidance match.
- [ ] Release WP10 with WP1 and WP2a before WP3 merges. Deploy the agent, adapter and settings service with the deployment fence or the manual first-fence procedure.
