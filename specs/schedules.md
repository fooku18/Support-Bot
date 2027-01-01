# Schedules

A channel gets something at fixed times: the open alerts every weekday at 9, the
merge requests that wait for review every Monday. A schedule has a name,
instructions, five cron fields and a time zone.

"The creator" is the person as whom a schedule runs. "A member" is a person who
changes a schedule in a thread or signed in on the settings page; an
administrator is not a member.

## Behaviour
- **SCH-1** When a schedule is due, the bot follows its instructions and posts the answer as a new message in the channel, with the line "⏰ Schedule *name* · added by @creator". It posts nothing when the instructions say so, which the model answers with exactly `NOTHING_TO_POST`, or when the answer is empty.
- **SCH-2** The run only reads, with the tools of the channel but without those that need a person. It can list the earlier threads of its own channel (SLT-22), but reads no linked messages and does not search Slack (SLT-12). It has no web, through which a text that nobody checks could carry data out (WEB-6). It asks nothing, and shows no ⏳ and no status message. The instructions of the workspace and of the channel apply.
- **SCH-3** The run has the access of the creator: before every step and before the post, the channel is on and not archived, and the creator is in it. Otherwise it ends without a post, and the next time is tried again.
- **SCH-4** Times follow the clock of the zone. Patterns mean what they mean for follow-ups (FUP-15, FUP-17), and are refused like theirs (FUP-18).
- **SCH-5** In a thread, a member can ask the bot to list, add, change, switch on or off, or delete the schedules of the channel. A list comes at once. Everything else happens only after the requester pressed Apply under the exact change; a typed answer, Cancel or somebody else's click changes nothing.
- **SCH-6** The model has the tool for this in every request of a person, also one without a mention such as "post that every Monday at 9", because nothing changes before Apply. It does not have it right after a request that stopped without an answer, nor when somebody else has an answer tried again (FBK-11).
- **SCH-7** A new schedule runs as the member who added it, or as the person an administrator names. A member who changes the instructions becomes the creator, because the run follows their words. Every other change keeps the creator.
- **SCH-8** A changed pattern or zone moves the next run; another change does not. Switching a schedule off or deleting it stops its next runs, while a run that has begun ends normally. Switched on again, it goes on with its next time from now.
- **SCH-9** Run now makes a schedule due at once, while it and its channel are on.
- **SCH-10** The audit log has every change with the actor, and for adding, editing and deleting the whole schedule, for an edit also as it was before. Removing the channel records its schedules.
- **SCH-20** The log has one line for each run of a schedule or a webhook when it ends (OPS-7), with the ID of the schedule or webhook and its outcome: `answer` was posted, `silent` had nothing to post, `canceled` was not allowed to go on (SCH-3) or was switched off while it waited (HOK-7), `withheld` was not allowed to post or Slack did not take the post for hours (CTL-39), `failed` and `stopped` found no answer.

## Failures
- **SCH-11** A time that the bot comes to more than an hour late, or while the schedule or its channel is off, is skipped and never made up for. A run that only waits for a free place is not skipped.
- **SCH-12** One due time gives at most one run and one message, also when the bot stops in between. A run that a restart cut off goes on where it was.
- **SCH-13** When a run fails or ends without an answer, the channel reads the usual notice with the line of the schedule, and no Try again.
- **SCH-14** A change that is not possible is refused with the reason, and nothing changes: a missing or too long text, a pattern or zone that means nothing, a pattern that never runs, a schedule that is not in this channel.

## Limits
- **SCH-15** A channel has at most 10 schedules. Their runs are at least one hour apart, checked over the next 50.
- **SCH-16** A name has at most 80 characters in one line, the instructions 4,000. From a thread the instructions have at most 2,500, so that the question shows them whole.
- **SCH-17** At most 4 runs of schedules and webhooks work at the same time, so that they do not take the places of people's requests.
- **SCH-18** An answer that is too long for one Slack message is cut and says so.
- **SCH-19** A run takes at most 25 model steps and 300 seconds, also where other runs may take longer (RUN-16), because it comes again and again and nobody in the channel can stop it.

## Dropped
- One run at a time, in turns with webhooks. It would hold up one channel's report for another channel's.
