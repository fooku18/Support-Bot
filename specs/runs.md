# Runs

A person mentions the bot in Slack; the bot works on it with a model and tools,
and answers in the thread. A run is that work, from the message to the answer.

## Behaviour
- **RUN-1** A mention in an enabled channel starts one run, and its answer is posted in the thread of the message.
- **RUN-2** A message starts one run, however often and in however many events Slack reports it.
- **RUN-3** An event is stored before Slack gets its acknowledgement, and an event that was stored but not handled is handled at the next start.
- **RUN-4** All requests of a thread share one conversation: the model sees the earlier requests, tool results and answers of the thread, and nothing of another thread except short [operational notes](operational-cache.md), which it reads with a tool, as leads to verify, and how often the same alert came in the channel, since when, and links to the answers it got (REP-56, REP-62).
- **RUN-5** Two requests in one thread run one after the other, in the order they arrived. Only a mention overtakes the run of a message without one (REP-15). A correction of the first (CTL-16) is no request of its own.
- **RUN-6** The model gets the channel's name, the requester's mention and the current time with each request, also in the requester's time zone.
- **RUN-7** What the model wrote before is sent back unchanged, including its thinking, so the provider's cache and its checks keep working.
- **RUN-8** The answer names the model it ran on, and its effort if one is set: `✅ Done · *Claude Opus 5.5 High*`.

## Restart
- **RUN-9** Every step is stored before the next one starts. After a restart, or a crash at any point, an unfinished run continues from its last stored step.
- **RUN-10** A read that was cut off runs again. A write that was started and not confirmed does not: the model is told that its outcome is unknown.
- **RUN-11** An answer is posted once. When a crash hides whether the post reached Slack, the bot looks for it in the thread and posts only if it is certainly absent: a minute after the last moment at which the first post could have been sent.
- **RUN-12** One process works at a time. A second one waits until the first has gone.

## Failures
- **RUN-13** A run that cannot finish says so in its thread and offers to try again: "Something went wrong and I couldn’t finish this."
- **RUN-14** A run that ends without an answer says why and offers to try again: all steps used, out of time, the model's output limit, or no text.
- **RUN-15** Unfinished text of a step that was cut off or ended in a tool call is never posted as the answer.
- **RUN-19** Nothing open waits for a restart. When the connection to the database breaks while it confirms a change, the bot cannot know that there is something to do. So every 5 seconds it looks for open runs, messages, clicks and status messages nobody works on, and goes on with them.
- **RUN-20** A run whose step or answer the database refuses to store ends at once as in RUN-13, because trying again would bring the same refusal. A character that no text in the database can hold becomes "�".
- **RUN-22** When Slack does not say whether the requester may still use the bot, because it is asked too often or is out of order, the run waits and then goes on from its last stored step. It waits as long as Slack asks, else at most a minute between two tries. Until Slack answers, nothing may be posted (ACC-7), so the thread keeps the ⏳ and the status message it has, and a request that has just come in has neither yet. After six hours of waiting, as long as a finished answer is kept (CTL-39), the run ends as in RUN-13. When Slack refuses the check for another reason, it ends at once.
- **RUN-23** When the database answers but cannot store, for example because its disk is full, the run keeps the answer of the model or the result of the tool and tries every 5 seconds to store it. Until then it asks the model nothing more and calls no tool, so nothing is paid or done again, and `/readyz` tells the operator (OPS-6). A change whose end cannot be noted counts as cut off (RUN-10).
- **RUN-21** When the database stops answering without closing its connections, as when its machine or the network fails, the server ends within 30 seconds, even if it is waiting to write. Whatever keeps it running starts it again, and open work goes on from its last step. When the database answers again in that time, the server first finishes the change a tool has begun.
- **RUN-24** An attempt to connect that gets no answer in time counts as such a silence, so it does not put off the end of the server. A database that refuses the connection, closes it or answers with an error is not silent: the server waits for it as in OPS-30.

## Limits
- **RUN-16** Where a sandbox is configured, a run takes at most 150 model steps and 60 minutes of work, also one that only answers or looks into an alert, because a long investigation needs them. Elsewhere, and always for a schedule or a webhook (SCH-19), it takes at most 25 steps and 300 seconds. Waiting for a restart, a person, Slack (RUN-22) or the database (RUN-23) does not count.
- **RUN-18** The last step of a run, and one that begins with less than 45 seconds left, offers no tools, so the model has to answer with what it has.
- **RUN-17** At most 16 runs work at the same time. Others wait their turn; none is refused.

## Dropped
- Refusing a request while many others run. It waits its turn, so nobody has to send it again.
- Telling people that the bot is being updated. A run continues after a restart by itself, with the status message it has.
- Refusing a run because the channel's settings changed between the message and its start. It runs with the settings of its first step.
