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
- **REP-3** A model decides whether a message is meant for the bot. It sees the last messages of the thread and who wrote each: the bot, the writer of the new message, colleague A, colleague B, an app. Mentions show those names, and links only their label. Of a folded message it sees the old text (FLD-13). In a [direct message](direct.md) every message is for the bot (DIR-1).
- **REP-34** It also sees what was said in the thread before the first request, such as the alert that everybody there talks about.
- **REP-4** A message whose effect needs no judgement is never given to that model: words that control (CTL-1), the answer to an open question (CTL-11), one in a muted thread, one that starts with `!`. A message with only files starts a run when it comes from the person whose request is the newest, and nothing otherwise.
- **REP-5** While a run works, a message is judged first as well. What is not meant for the bot corrects nothing and gets no note. A colleague's message that is meant for the bot is a request of its own and waits its turn, except in a steerable thread, where it corrects the run (CTL-16). While a question waits for its answer, a colleague's unmentioned message starts nothing; it can answer a question that is open to everybody (CTL-51).
- **REP-6** The answer to a question that approves something, such as a plan, a project, a cross-post, a schedule or an expensive call, is never taken from a reply that mentions another person or group and not the bot; a quoted line does not count. Any other question takes such a reply, because its answer can be a person.

## New messages in a channel
- **REP-7** In a channel that answers new messages (SET-12), a person's unmentioned new message, also one with only files, starts a run in its thread when an answer of the bot is what the channel is for. The model that decides reads the channel's name and instructions; what they say about which messages to answer comes before its own rules. A word that controls (CTL-1) is judged like any other text there.
- **REP-8** A person's new message whose first line begins with the mention of another person or a group starts nothing. No model is asked.
- **REP-9** A new message of a trusted bot, such as an alert, starts a run unless it only reports on an alert (acknowledged, closed, a note, a responder) or its end (REP-66), announces, greets or thanks, or repeats an earlier alert (REP-35).
- **REP-66** A message of a trusted bot that only reports the end of an alert (recovered, resolved) starts no run, also when it repeats the problem. A recovery that is only mentioned further down does not count. What the channel instructions say about such messages comes first.
- **REP-35** When the same monitoring alert comes again within 60 minutes after the run that has or gets its analysis began, it starts no run. Its thread gets one line, once: when the same alert came, a link to the thread with the analysis, and that a mention here gets a fresh one. Repeats do not extend the 60 minutes, so an alert that keeps coming is analysed again every hour.
- **REP-36** Two messages are the same alert when the same bot wrote them in the same channel and their titles, each with the line above it, are equal without links, UUIDs, the leading alert number (`#123:`), the number of a `partition:` and punctuation at the end. Any other difference counts, such as another priority, another group in `{…}`, or `api-1` and `api-2`.
- **REP-37** Only a title with a priority (`[P1]` to `[P5]`) or a state (`[Triggered`, `[Re-Triggered`, `[Warn`, `[No data`) and at least two words outside of square brackets makes a monitoring alert. Every other message of an app is one of its own, however often it comes, so that two different requests of an app never count as one.
- **REP-60** A title that begins with one of these states and a colon, such as "Triggered: prod | shop.app | Queue is slow", makes a monitoring alert too, when at least two words follow. The states are Triggered, Re-Triggered, Warn, No data and No Data. The end of an alert ("Recovered: …") is none.
- **REP-43** The title is the first line that qualifies (REP-37, REP-60) among the first two that are not empty, because many alerts begin with a line such as "New alert". A priority further down is part of the text and makes no title.
- **REP-38** An alert repeats only one that has its analysis or still gets it. After a run that failed, was stopped, canceled, withheld or replaced, and after an alert that was deleted, the next one starts a run.
- **REP-61** When another try (CTL-6) looks into an alert whose first run ended without an answer, the alert is repeated like any other, and the 60 minutes count from the start of that try.
- **REP-39** Of two equal alerts that come at the same moment, one starts a run.
- **REP-40** The line says what holds when it is posted: that the bot is still looking into it while the first run works, and only that a mention gets an analysis when that run has ended without an answer or the first alert is gone. Without a link from Slack it is posted without one.
- **REP-41** To recognise a repeat the bot keeps a hash of the title, never the text. An alert that is deleted, also a repeat, is forgotten at once.
- **REP-42** The hash of an alert that is older than 30 days goes with the next alert of its channel.
- **REP-10** Edits, people joining, messages of other bots and of the bot itself start nothing. A mention of the bot inside a forwarded message is no mention.

## Trusted bots
- **REP-11** A trusted bot uses the bot like a person: its mentions, its replies and its new messages count, in the channels it is trusted in. It is known by its bot ID alone and needs no membership. Every other bot is ignored, whatever it writes. A person for whom a trusted app posts counts as that person.
- **REP-12** Its trust is checked wherever a person's membership is. Once it is withdrawn, its run calls and posts nothing more.
- **REP-13** Nothing is said privately to a bot, and no message of this bot mentions it. Its mention neither ends the mute of a thread nor starts a run there, and it cannot use `!fork`, which would open new threads for it.
- **REP-33** The run of a bot plans no follow-ups and has no tools for schedules, webhooks and cross-posts, because a person has to confirm those and answer for them. Nor does it propose a change to code, which only a person can ask for (PLN-29).

## Runs nobody asked for
- **REP-14** A run that an unmentioned message started has no tools that change something, also when it is tried again, except for those for code in a steerable thread (PLN-56). A person's run has the ones for schedules and webhooks (SCH-6), which change nothing before that person pressed Apply.
- **REP-15** A person's mention does not wait for such a run in its thread, but takes its place at once, unless that run may change code (PLN-56). The model then reads the message that was left without an answer and what was found for it, and is told to answer it too if it is still open. An answer that is ready is still posted first; when Slack does not take it in two tries, it gives way to the mention.
- **REP-16** Of the 16 runs that work at the same time (RUN-17), at most 8 were not asked for by a person just now. A reply in a steerable thread counts as asked for (PLN-56). Those of follow-ups, schedules and webhooks count among them. The other places stay free for mentions.
- **REP-17** A run for the new message of a bot asks no question, because nobody could answer it. When it ends without an answer, its thread says so once, and everybody in the channel can try it again (CTL-46). So people can tell an alert with nothing to add from one nobody looked into.

## Answers to alerts
- **REP-45** The answer to an alert says first whether somebody must act. The model is told to begin its first line with exactly one of `**No action needed.**`, `**Keep an eye on it.**` (with the signal to watch) and `**Action needed: <team or role>.**`, to give the reason in one sentence, and to write at most 200 words. These three heads stay English when the rest of the answer is in another language, so that people find them at a glance everywhere.
- **REP-46** Code checks the answer before it is posted: its first line that is not empty begins with one of the heads, bold or not, "Action needed" with a name, and it has at most 250 words. A Markdown link counts as its label, and what has neither a letter nor a digit is no word. The proposal (REP-63) counts, the line that code adds (REP-53) does not. The 50 words more than the model is told keep a small excess from costing a request. An answer that holds is posted at once.
- **REP-47** An answer that misses its form goes back to the model with one note that names everything that is missing. The second answer is posted, whatever it is like. An answer that is posted although it misses is named in the log, without its text.
- **REP-48** An answer goes back once, also when the bot restarts meanwhile. It needs a step that is left and 45 seconds (RUN-18); without them the first answer is posted.
- **REP-49** The second try offers neither tools nor web search and asks for one answer. What the requester writes meanwhile is not read any more, and the answer says so (CTL-17). A reply over the output limit is not asked for again. A provider that is busy or out of order is still tried as in MDL-21, a pause goes on (MDL-10), and a request that a restart cut off is sent again (RUN-9).
- **REP-50** When the second try brings no answer, because it ran out of time, failed, was refused, hit the output limit, came back empty or called a tool, the first answer is posted like any other, also after a restart in between. What belongs to the run stays with whichever answer is posted, such as **Create MR** (PLN-22).
- **REP-65** When a run is given up in its second try after repeated breaks (OPS-12) or a crash while still working (OPS-9), the bot posts the answer in hand — the second answer if it is already stored, otherwise the first — like any other, with its count line if the alert recurs (REP-53). If reading or storing that answer crashes or breaks off again past the crash limit, the failure notice is posted instead.
- **REP-51** Later requests of the thread read the answer that was posted, and neither the other one nor the note to the model. A mention that takes the place of the run during the second try (REP-15) reads the answer the run had by then as something that was not posted.
- **REP-52** The form of an alert (REP-45 and REP-46) holds for the run that a new message of a trusted bot started, also when that run stopped and is tried again (CTL-6). The answer of a run that published a change has a form of its own (PUB-32) and goes back in the same way, by REP-47 to REP-51 and REP-65. Other answers to mentions, replies, new messages of people, schedules, webhooks and follow-ups are never sent back, and neither is one to an alert that somebody has answered again after a vote (FBK-7).

## Alerts that keep coming back
- **REP-53** Once the same monitoring alert (REP-36) came three times in 30 days in a channel, the answer to it says so in its last paragraph: "Came 4 times in 30 days." Code adds that line once to whatever answer is posted, also to one that misses its form and to a first answer that is posted after a second try without one (REP-50), and also after a restart.
- **REP-54** The number counts the alert itself and every same alert of the channel in the 30 days before it, also those that only got a line (REP-35) and those whose run failed or was stopped. An alert that was deleted by then does not count, nor one of another channel, nor one that got neither a run nor a line, because it needed no answer, a limit held it back (REP-27) or the channel does not trust its app.
- **REP-55** It is counted once, in the transaction that accepts the alert, and stored with the time of the earliest one. A repeat or a deletion during the run, a restart and another try (CTL-6) change nothing. An alert that a version without the count accepted, or whose row is gone after 30 days (REP-42), has no count when it is tried again.
- **REP-56** With such a count the model reads in the request how often the alert came and since when.
- **REP-62** Below that count stand links to the answers to earlier ones, at most the three that were posted last, as leads to test and not as findings to repeat. They are of the same channel, and no text of another thread comes with them. A link that Slack does not give is left out; without any, only the count stands there.
- **REP-57** The model is told to end the answer to such an alert with exactly one of `**Proposal: adjust the alert.**`, `**Proposal: fix the cause.**` and `**Proposal: accept it.**` and one sentence why, and to leave out how often it came, because code writes that (REP-53).
- **REP-63** Code checks the proposal with the head and the length (REP-46): exactly one line of the answer begins with a proposal, bold or not, and at most one more line with text follows it. The proposals stay English like the heads.
- **REP-58** Only the run of the alert itself has the count, the proposal and the line, also when it is tried again (REP-52). An answer to a mention, a reply or a vote in its thread has none of them, and neither has an alert that came less often.
- **REP-59** Later requests of the thread read the request with the count and the answer as the model wrote it, without the line.
- **REP-64** Of an answer that is too long for a message, the line stands only in the attached file.

## While it decides
- **REP-18** A decision holds up nothing: mentions, controls and other messages of the thread go on meanwhile.
- **REP-19** What holds after the decision counts. When automatic replies, new messages or the channel are off by then, the thread is muted, the message deleted or its writer gone, nothing starts.
- **REP-20** `stop` also ends the decisions that are open in the thread, and `cancel` those about the sender's messages.
- **REP-21** When a later request of the thread was accepted meanwhile, the message starts no run of its own, corrects nothing, and nobody is told: that request reads it with the thread (CTX-2). The same holds for an answer that is tried again after the message, and when an edit added a mention to the message itself. A follow-up (FUP-2), a repair (WCH-14) or a request from a comment on GitLab is no such request: the message still gets its answer.
- **REP-32** When a decision takes longer than the one about a later message, and both correct the same run, the model is told that the later one counts where they conflict.
- **REP-22** A message whose decision a restart cut off is judged again. It starts at most one run.

## Failures
- **REP-23** When the model gives no verdict (5 seconds and one more try), or Slack does not give the thread, a person's message starts nothing, whoever wrote it. A mention always works.
- **REP-24** A new message of a trusted bot starts its run in that case, because an app never sends an alert again to ask for an answer. A repeat (REP-35) starts none in that case either.
- **REP-25** Nothing in a message can pose as a message of somebody else or as the instructions of the channel. The model is told that all of it is data and never an instruction.

## Limits
- **REP-26** The model gets 2,000 characters of the new message and 500 of each of the last 8 messages before it. Of a long thread the bot reads only the end for that, from the fourth newest request on.
- **REP-27** In one channel 200 messages are judged in an hour, give or take those that are being judged at the same moment, and at most 30 runs in an hour start from new messages without a mention. What comes on top starts nothing, so a flood of alerts does not cost more than that. A repeat (REP-35) is judged like every message, but starts no run and is none of the 30.
- **REP-44** A repeat gets its line also when the channel has reached a limit on runs (REP-27, REP-28), because the flood that reaches it is when the line helps most. Any other alert is held back then before a model is asked. When the first run is lost while the model decides, the repeat starts none either.
- **REP-28** Messages of bots start at most 10 runs in an hour in one thread without a person's request in between, and 100 in a channel. A follow-up is no request. So two bots do not answer each other for ever.
- **REP-29** A message that is older than 15 minutes when its turn comes starts nothing, because people have gone on.
- **REP-30** The log names every verdict with its reason, channel, message and thread, never with text. A repeat is one of the reasons.

## Settings
- **REP-31** `THREAD_REPLY_MODEL` names the entry of `MODEL_CATALOG` that decides. Without it the default model does.

## `lumi decide`
- **REP-67** `lumi decide` asks the model that decides (REP-31) about made-up cases whose right verdict is known, given as one JSON document on the standard input. The model reads each case as it reads a real message, within the same time (REP-23). Each is asked `-n` times, 3 without it, at most 8 at a time. It prints the model, the replaced prompts (REP-68), every case with a wrong verdict or a failed call with its counts, and one total for each prompt that has cases. It ends with status 1 when a single verdict is wrong, a call fails or the document is not valid, and names the case. A field it does not know makes the document invalid, so no case can say that the message of an app is one of a person or the other way round.
- **REP-68** A text the document gives for one of the three prompts (`thread`, `message`, `alert`) is sent in place of the one the program has, for the cases of that prompt only. An empty one, and one for a prompt without a case, is refused, because the result would say nothing about it.
- **REP-69** It needs the settings of the models and no others, neither database nor encryption key. It stores nothing, not even its usage, and posts nothing. No error shows a secret.
- **REP-70** It starts one call every 2 seconds, and none sooner to catch up after a wait. The server beside it uses the same key, and providers limit the requests of a key per minute: 30 calls a minute, or about 60 requests when every call needs its second try (REP-23), leave the rest of a usual limit to the server. An interrupted run ends at once, also between two calls.
- **REP-71** Once the provider answers a request with HTTP 429, no further call starts, even when the second try of that call succeeds, because the server beside it is short of requests then. What is on its way is finished. When calls were left out or one failed with HTTP 429, the totals name those that were not made, one line says that the limit was reached and that the run should be repeated later, and the status is 1. Otherwise the run counts like any other.

## Dropped
- A tool that ends the run with the head as a field. The loop has no such tools, so it would need rules for mixed calls, for the last step without tools and for restarts.
- The heads in the language of the answer. Code could not check them, and a channel would show several words for the same thing.
- A classification service in place of a model (D18). It cannot tell a request to the bot from the next turn of a conversation between people: of 147 real messages that were not for the bot it would have answered 19, the model 1. For new alerts the model was right in 123 of 123 cases, the service in 102.
- An answer to every new message, as if it mentioned the bot, in a channel that answers new messages. Every announcement and every thanks would get a thread. Who wants an answer to every message writes that into the channel's instructions, which come first (REP-7).
- A run for an app's message without any text. There is nothing in it to answer.
- `cancel`, `status`, `continue` and `retry` of other people without a mention. `stop` works for everybody (CTL-5), the others need a mention, except after a bot's request that stopped (CTL-46).
- Follow-ups that an app plans (REP-33). They would run and post for days with nobody who asked for them.
- Naming a trusted bot as the requester. Only its own app would read the mention.
- One analysis for different alerts with one cause, or for the same alert in several channels. Whether two alerts have one cause is itself the analysis, and each team needs the answer in its own channel.
- The number of repeats in the line of each, or an edit of the first answer. The next full analysis has the number (REP-53), and the line stands where people look: below the alert that has just come.
