# Follow-ups

Somebody asks in a thread for something later: a reminder, a second look in two
hours, a summary every weekday at 9. The bot does it in the same thread when the
time has come.

"The requester" is the person whose request planned the follow-up.

## Behaviour
- **FUP-1** In a person's request the model can plan one run at a time from 1 minute to 7 days ahead, or repeated runs with five cron fields in a time zone. It gets the time, and the end of repeated runs, as text that Slack shows in each reader's own time zone.
- **FUP-2** When the time has come, the bot runs in that thread as the requester and answers there. The run knows who asked, when, for which time and what, and has read the thread up to that moment.
- **FUP-3** Such a run only reads: it changes nothing, plans nothing and asks nothing. It shows no ⏳ and no status message, and its answer has no Try again.
- **FUP-4** When there is nothing to say this time, the model answers with exactly `NOTHING_TO_POST` and the run posts nothing. An empty answer is no such answer (RUN-14). A run in which the requester added something always answers, and never with `NOTHING_TO_POST`.
- **FUP-5** Repeated runs go on until the given end, 7 days without one.
- **FUP-6** `stop` in the thread cancels its planned follow-ups, and everybody there reads it when they were somebody else's. A request that was stopped plans nothing.
- **FUP-7** A follow-up that comes due in a muted thread is skipped. A repeated one goes on to its next time.
- **FUP-8** A follow-up ends without a word when its requester left the channel, deleted the request, or the channel was turned off.
- **FUP-9** A due follow-up waits while the bot works in the thread or a question is open there.
- **FUP-19** A follow-up that waits for its thread is not late (FUP-10), however long that takes: it runs once when the thread is free, and one for a single time still knows which time that was. A repeated one runs once for all the times that passed meanwhile, also when its end was among them.
- **FUP-16** While a follow-up works, a reply of its requester that is meant for the bot (REP-1) is added to it. A mention is a request of its own, which may change something, and waits until the follow-up has ended.
- **FUP-15** Cron times follow the clock of their zone. A time that the change to summer time skips comes the same number of minutes after the change; a time that the change back repeats comes once, unless the pattern runs every hour.
- **FUP-17** A range of weekdays can end with Sunday by its name, such as `SAT-SUN` or `MON-SUN`.

## Failures
- **FUP-10** After a restart, a follow-up that was due within the last hour runs once. One that is later is skipped, and a repeated one goes on to its next time: missed runs are not made up for.
- **FUP-11** One time gives at most one run and one answer, also when the bot stops in between, and one call plans one follow-up.
- **FUP-12** When a time, a pattern, a zone or an end cannot be used, nothing is planned and the model reads why.
- **FUP-18** When a pattern has five fields and one of them means nothing, the reason names that field and what it takes.
- **FUP-13** When Slack cannot say whether the requester still has access, the bot asks again until an hour has passed.

## Limits
- **FUP-14** A thread has at most 3 planned follow-ups. An instruction has at most 1,000 characters. Repeated runs are at least 10 minutes apart and end after 30 days or 50 runs, because nobody may be reading any more.

## Dropped
- Skipping, at the moment of `!unmute`, what came due while the thread was muted. It is skipped when it comes due.
