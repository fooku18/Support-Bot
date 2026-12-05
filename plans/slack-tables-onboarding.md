# WP10 Slack tables and channel onboarding

Status: Human review

## Summary

Render Markdown tables in Slack answers and tell channel members how to obtain missing tools.

## Decisions and approach

Slack permits 100 rows including the header, 20 cells per row and 10,000 cell characters across a message. Use raw text cells and a compact list with the column names once. Keep the list for oversized tables and retry a rejected visual payload once with its footer. [Slack table block](https://docs.slack.dev/reference/block-kit/blocks/table-block/)

The adapter reserves room for the footer and interactive controls within Slack’s 50-block message limit. [Slack message blocks](https://docs.slack.dev/reference/block-kit/blocks/)

## Work

- [x] Parse unfenced tables, render them and retain their contents for notifications and subsequent replies.
- [x] Show unavailable capabilities from the channel's ready assignments and ask an admin to enable them.
- [x] Direct the agent to look up a repository before requesting its path.

## Verification

Focused tests on base 504390a reproduced the missing table rendering, retry, help and discovery instructions. The T4 driver on that revision rejected the table assertion. The existing stub continuity scenario now requires Slack to return the actual table before checking the correction in the next turn.

On the WP10 change based on 504390a, `npm run typecheck:all` (including generated mirrors), `npm run lint`, `npm run knip` and `npm run format:check` passed. `npm run test:packages` passed 2,756 tests with two optional admin PostgreSQL tests skipped because their fixture URLs were unset. The root suite passed 238 tests. The final T3 application run passed all 92 records. Local evidence is retained under `artifacts/native/application/06106401/summary.json`.

T4 and T5 are **BLOCKED**. This work order excludes the designated stack and Slack traffic.

## Rollout and operator checklist

- [ ] Qualify the table answer with the stub scenario and run the eligible non-GitLab gateway scenarios. The release gate applies only to a pin delta without WP3–WP9.
- [ ] Check the channel's ready assignments in settings. Mention the bot with `help` and confirm the available tools and admin guidance match.
- [ ] Release WP10 with WP1 and WP2a before WP3 merges. Deploy the agent, adapter and settings service with the deployment fence or the manual first-fence procedure.
