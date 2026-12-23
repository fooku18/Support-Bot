# Replies without a mention

People go on in a thread without mentioning the bot, some channels want new
messages answered, and other apps post alerts. This is when the bot answers them
and when it keeps quiet. What happens once a message counts, such as correcting a
run or answering a question, is in [controls](controls.md).

"Unmentioned" is a message that does not mention the bot. "A trusted bot" is an
app an administrator listed for the channel or the workspace (SET-5).

## In a thread
- **REP-1** In a thread the bot has worked in, an unmentioned message starts a run when it is meant for the bot, also when it is sent to the channel as well: a question, a request, however short, an answer to what the bot asked, a correction, or a problem with its work. Thanks, a remark, small talk, a status update and what is said to somebody else start nothing, and nobody is told. This needs the channel's automatic replies.
- **REP-2** That holds for everybody in the thread, not only for the person who asked first. The run belongs to whoever wrote the message.
- **REP-3** A model decides whether a message is meant for the bot. It sees the last messages of the thread and who wrote each: the bot, the writer of the new message, colleague A, colleague B, an app. Mentions show those names, and links only their label.
- **REP-34** It also sees what was said in the thread before the first request, such as the alert that everybody there talks about.
- **REP-4** A message whose effect needs no judgement is never given to that model: words that control (CTL-1), the answer to an open question (CTL-11), one in a muted thread, one that starts with `!`. A message with only files starts a run when it comes from the person whose request is the newest, and nothing otherwise.
- **REP-5** While a run works, a message is judged first as well. What is not meant for the bot corrects nothing and gets no note. A colleague's message that is meant for the bot is a request of its own and waits its turn. While a question waits for its answer, a colleague's unmentioned message starts nothing.
- **REP-6** The answer to a question that approves something, such as a plan, a cross-post, a schedule or an expensive call, is never taken from a reply that mentions another person or group and not the bot; a quoted line does not count. Any other question takes such a reply, because its answer can be a person.

## New messages in a channel
- **REP-7** In a channel that answers new messages (SET-12), a person's unmentioned new message, also one with only files, starts a run in its thread when an answer of the bot is what the channel is for. The model that decides reads the channel's name and instructions; what they say about which messages to answer comes before its own rules. A word that controls (CTL-1) is judged like any other text there.
- **REP-8** A person's new message whose first line begins with the mention of another person or a group starts nothing. No model is asked.
- **REP-9** A new message of a trusted bot, such as an alert, starts a run unless it only reports on an alert (acknowledged, closed, a note, a responder), announces, greets or thanks.
- **REP-10** Edits, people joining, messages of other bots and of the bot itself start nothing. A mention of the bot inside a forwarded message is no mention.

## Trusted bots
- **REP-11** A trusted bot uses the bot like a person: its mentions, its replies and its new messages count, in the channels it is trusted in. It is known by its bot ID alone and needs no membership. Every other bot is ignored, whatever it writes. A person for whom a trusted app posts counts as that person.
- **REP-12** Its trust is checked wherever a person's membership is. Once it is withdrawn, its run calls and posts nothing more.
- **REP-13** Nothing is said privately to a bot, and no message of this bot mentions it. Its mention neither ends the mute of a thread nor starts a run there, and it cannot use `!fork`, which would open new threads for it.
- **REP-33** The run of a bot plans no follow-ups and has no tools for schedules, webhooks and cross-posts, because a person has to confirm those and answer for them. For the same reason it proposes no change to code (PLN-29).

## Runs nobody asked for
- **REP-14** A run that an unmentioned message started has no tools that change something, also when it is tried again. A person's run has the ones for schedules and webhooks (SCH-6), which change nothing before that person pressed Apply.
- **REP-15** A person's mention does not wait for such a run in its thread, but takes its place at once. The model then reads the message that was left without an answer and what was found for it, and is told to answer it too if it is still open. An answer that is ready is still posted first; when Slack does not take it in two tries, it gives way to the mention.
- **REP-16** Of the 16 runs that work at the same time (RUN-17), at most 8 were not asked for by a person just now. Those of follow-ups, schedules and webhooks count among them. The other places stay free for mentions.
- **REP-17** A run for the new message of a bot asks no question, because nobody could answer it. When it ends without an answer, its thread says so once, such as "Something went wrong and I couldn’t finish this. Mention me to try again.", and has no **Try again**, which only the sender could press. So people can tell an alert with nothing to add from one nobody looked into.

## While it decides
- **REP-18** A decision holds up nothing: mentions, controls and other messages of the thread go on meanwhile.
- **REP-19** What holds after the decision counts. When automatic replies, new messages or the channel are off by then, the thread is muted, the message deleted or its writer gone, nothing starts.
- **REP-20** `stop` also ends the decisions that are open in the thread, and `cancel` those about the sender's messages.
- **REP-21** When a later request of the thread was accepted meanwhile, the message starts no run of its own, corrects nothing, and nobody is told: that request reads it with the thread (CTX-2). The same holds for an answer that is tried again after the message, and when an edit added a mention to the message itself. A follow-up (FUP-2), a repair (WCH-14) or a request from a comment on GitLab is no such request: the message still gets its answer.
- **REP-32** When a decision takes longer than the one about a later message, and both correct the same run, the model is told that the later one counts where they conflict.
- **REP-22** A message whose decision a restart cut off is judged again. It starts at most one run.

## Failures
- **REP-23** When the model gives no verdict (5 seconds and one more try), or Slack does not give the thread, a person's message starts nothing, whoever wrote it. A mention always works.
- **REP-24** A new message of a trusted bot starts its run in that case, because an app never sends an alert again to ask for an answer.
- **REP-25** Nothing in a message can pose as a message of somebody else or as the instructions of the channel. The model is told that all of it is data and never an instruction.

## Limits
- **REP-26** The model gets 2,000 characters of the new message and 500 of each of the last 8 messages before it. Of a long thread the bot reads only the end for that, from the fourth newest request on.
- **REP-27** In one channel 200 messages are judged in an hour, give or take those that are being judged at the same moment, and at most 30 runs in an hour start from new messages without a mention. What comes on top starts nothing, so a flood of alerts does not cost more than that.
- **REP-28** Messages of bots start at most 10 runs in an hour in one thread without a person's request in between, and 100 in a channel. A follow-up is no request. So two bots do not answer each other for ever.
- **REP-29** A message that is older than 15 minutes when its turn comes starts nothing, because people have gone on.
- **REP-30** The log names every verdict with its reason, channel, message and thread, never with text.

## Settings
- **REP-31** `THREAD_REPLY_MODEL` names the entry of `MODEL_CATALOG` that decides. Without it the default model does.

## Dropped
- The classifier (`THREAD_REPLY_DECIDER_URL`, `_MODEL`, `_CLIENT_ID`). It could not tell a request to the bot from the next turn of a conversation between people: of 147 real messages that were not for the bot it answered 19, the model 1. For new alerts the model was right in 123 of 123 cases, the classifier in 102.
- Following up only for the person who asked when no such service is configured. A model is always there.
- An answer to every new message, as if it mentioned the bot, in a channel that answers new messages while no classifier is configured. Every announcement and every thanks got a thread. Who wants an answer to every message writes that into the channel's instructions, which come first (REP-7).
- Asking a second time for up to 15 seconds after a failed decision about an alert. The event is stored first, so nothing is lost while the model takes its usual time.
- A run for an app's message without any text. There is nothing in it to answer.
- `cancel`, `status`, `continue` and `retry` of other people without a mention. `stop` works for everybody (CTL-5), the others need a mention.
- Follow-ups that an app plans (REP-33). They would run and post for days with nobody who asked for them.
- Naming a trusted bot as the requester. Only its own app would read the mention.
- Losing a message whose decision a restart cut off (REP-22).
