# Monthly budgets

An administrator caps what the bot may spend on models in a month, for a
workspace, for a channel or for both. The amounts are the estimates of
[analytics](analytics.md).

## Setting one
- **BUD-1** An administrator sets the budget of a workspace on its **Defaults** page and the budget of a channel on the channel's **Settings** page, in US dollars, and removes it by leaving the field empty. Everybody who can sign in sees the budget and what was spent this month. [Direct messages](direct.md) have one budget together, on their own page and for administrators only (DIR-18, DIR-21).
- **BUD-2** What counts is the cost of all model requests of the calendar month (UTC), those of a workspace with all its channels, test channels too. Requests without a known price add nothing, and the page says how many are priced.
- **BUD-3** A change is recorded with the old and the new amount, and the reset of a channel with the budget it had. A save that a colleague's change overtook is refused.
- **BUD-4** Removing a workspace or resetting a channel removes its budget.
- **BUD-5** `GET` and `PUT /api/installations/<team>/budget` and `/api/installations/<team>/channels/<channel>/budget` read and set a budget with the names in [operations](../docs/operations.md#api).
- **BUD-6** **Analytics** starts with the budgets of the month: spent, budget, share, and whether it is used up. The first page of the settings lists the ones that are used up.

## When it is used up
- **BUD-7** Once the spend has reached a budget, no new run starts in its workspace or channel: not from a mention, a reply or a new message without one, trying again, answering again, **Create MR** or `!fork`, and not from a follow-up, a schedule, a webhook, a failed pipeline ([WCH-20](pipeline-watch.md)) or a comment on a merge request ([MEN-18](gitlab-mentions.md)). For this all [direct messages](direct.md) count as one channel (DIR-18). A run needs room in both budgets.
- **BUD-8** Whoever wrote a message that would have been answered gets one message in the thread: "This channel has used its monthly budget. I can start new work again next month (UTC) or when an admin raises the budget." It says "This workspace" when only that budget is used up. Whoever pressed a button or sent `!fork` gets the same privately, and running a schedule now is refused with these words. A message the bot would not have answered stays without a word. In direct messages the text names them (DIR-18).
- **BUD-16** Nobody is told when a follow-up, a schedule or a webhook finds the budget used up; the log names it. A single follow-up is gone, a repeated one and a schedule go on to their next time, and a delivery is answered with 202 and dropped.
- **BUD-9** A refusal changes nothing. A request that stopped can still be tried again, **Create MR** can be pressed again, an open question stays open, a muted thread stays muted, and `!fork` posts nothing in the channel.
- **BUD-10** What has started goes on: a run that works, waits for its turn or waits for an answer finishes, with corrections, answers to its questions and controls. So the month can end above the budget.
- **BUD-17** While the bot asks about a plan or a project ([PLN-41](plans.md), PLN-49), the work has not started. An answer to that question is refused like a new request, whatever it says, and the question goes on waiting. It can be answered once there is budget again, and `cancel` ends it at any time. A change that needs no question is covered by the check at the start of its run, and a plan that is in force is carried out.
- **BUD-11** A higher budget, none or a new month lets the next request start. Nothing that was refused starts later. A budget of `0` stops new work at once.

## Failures
- **BUD-12** An amount that is none is refused, and the form keeps it: more than two decimals, a thousands separator, a negative number, more than the limit. A request of the API without the field changes nothing.

## Limits
- **BUD-13** A budget is at most 1,000,000 US dollars.
- **BUD-14** A bot that writes into a thread is refused without a message there. Otherwise two bots could answer each other without end, because no run counts them.
- **BUD-15** Whether a message without a mention was meant for the bot is still decided, at most 200 times in an hour and channel ([REP-27](replies.md)). Without it nobody would learn why the bot is quiet. It counts like every request. New messages in the channel itself are left alone once 30 messages were judged there in the hour: no run counts them any more, and a flood of alerts would get the same sentence under each.
