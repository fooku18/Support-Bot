# Analytics

How much the bot is used, what its model requests cost and what people think of
its answers. Administrators read it to decide on models and budgets, members to
see how a channel uses the bot. The figures come from the ledger: one row for
each request to a model, see [models](models.md#usage).

## What the figures count
- **ANA-1** The page **Analytics** covers a range of days in UTC, all channels or one: today, the last 7 days, the last 30 days (also when nothing is chosen) or two dates. The choice stands in the address, so a link shows somebody else the same.
- **ANA-2** Channels marked as test channels are left out of every figure, unless **Include test channels** is on or the channel itself is chosen. The mark goes with a reset of the channel or the removal of its workspace; what was done there then counts until the channel is on and marked again.
- **ANA-3** A run counts once, on the day of its first model request in the range, however many requests it makes. A thread counts when it has a run in the range, and a run without a thread counts for its channel only. Requesters are the people and bots the runs belong to.
- **ANA-4** Model requests are all requests to a provider, with repeated ones and those that only decide whether a message was meant for the bot. A question with `lumi ask` (OPS-18) counts as a run without a thread. The page reader, which reads web pages and describes videos, is not among them, so it is in no figure and no budget. The page says how many of them did not complete.
- **ANA-5** The estimated cost is the sum of the prices in the ledger. When a request used tokens and has no known price, the page says how many requests are priced. An unknown cost is never shown as zero. A request that broke off before the provider named its tokens is among those that did not complete, and not among those without a price.
- **ANA-6** The cost per run is the median of the runs whose requests all have a price. The page says how many runs it leaves out.

## The page
- **ANA-7** **Overview** shows the totals, the runs of each day and one row for each channel, the busiest first: runs, threads, requesters, days with a run and the last of them, cost and cost per run. A row leads to the figures of that channel.
- **ANA-8** **Cost and models** shows the cost of each day by model, one row for each model with its requests, runs, cost, tokens, time per request and share that did not complete, what the requests were for, and the ten most expensive threads with a link to Slack.
- **ANA-9** A chart shows the three most expensive models and all others together. Its values can also be read as a table.
- **ANA-10** The latest 50 answers somebody voted on are listed with a link, the model, both counts and the reasons, for all channels and days.
- **ANA-11** Written feedback is listed for all channels and days, newest first and 50 on a page: when, channel, sender, a link to the thread and the text as it was written. An administrator can delete a report. The record names who deleted it, without its text.
- **ANA-12** The first page of the settings shows the runs, the requesters, the model requests and the cost of the last seven days.

## Export
- **ANA-13** `/costs.csv` and `GET /api/costs` give the ledger of a range by day, channel, purpose, model or route, for all channels, with the names of the TypeScript version. Both take an API token, the file also a session. No cell of the file is a formula.

## Failures
- **ANA-14** A date, channel, page or grouping that does not exist is refused with what is possible.

## Limits
- **ANA-15** The ledger keeps 400 days, which is a year and the month to compare it with. It holds IDs and numbers, no text of a message.
- **ANA-16** The time that 90% of the requests stay under and the cost that 90% of the runs stay under are shown from 20 on. With fewer they say nothing.
- **ANA-17** A chart shows at most 92 days. For a longer range the page says so and shows the rest.

## Dropped
- `COST_RETENTION_DAYS`. Nobody has to choose: the default of 400 days stays.
- Counting only the steps of a run in the cost, without the decisions about messages. The ledger knows their price now, and they are paid like the rest.
- The connection of a model as a part of each row. A deployment reaches a route in one way only, which its configuration names.
- `mode` as a grouping. It told answers from Mastra Studio, which is gone; `purpose` says what a request was for.
- The instance that delivered a row and when it arrived. There is one process, and it writes the row itself.
- A notice that the figures of an open page changed. Opening the page again shows them.
