# Controls

How people steer a request from Slack: stop it, try it again, correct it, answer
its question, or go on in the thread. "The requester" is the person whose message
started the run. "The thread" is one the bot has worked in.

## Words that control
- **CTL-1** In the thread, a message that says only `status`, `cancel`, `stop`, `continue`, `retry` or `try again` controls the bot, with or without a mention, in any case and with a final `.` or `!`. The "Sent using" line that an app adds at the end does not count, as in CMD-4. It starts no request. Inside a sentence, or outside such a thread, the words mean nothing special.
- **CTL-2** `cancel` ends the sender's own unfinished request, otherwise the one the bot works on. The model and lookups stop at once; a change that has begun is finished first, so that its outcome is known. The answer is never posted, and the thread says "Stopped." When the request still waited behind another one, only its sender is told.
- **CTL-3** `stop` ends everything unfinished in the thread, also what waits for its turn. The thread says once: "Stopped by <@U0123456789>."
- **CTL-4** `status` tells only the person who sent it what the bot does in the thread: works, waits for its turn, waits for an answer, finishes a change after a stop, stopped without an answer, or nothing.
- **CTL-5** With a mention everybody who may use the bot in the channel can use these words. Without one the requester can, for their own request and also when a colleague has asked something since, everybody can for a bot's stopped request (CTL-46), and `stop` works for everyone in the thread. Who may not gets the reason privately; without a mention nobody but the requester hears anything.
- **CTL-44** What nobody else could notice is not told to the thread. When `stop` or `cancel` ends nothing, only a request that had stopped already, or only follow-ups of the sender, the sender reads "There’s nothing here to stop." or "Stopped." privately.
- **CTL-43** A private note stands where its reader is: in the thread, or in the channel below a message that has no thread yet, because nobody opens a thread without replies.

## Trying again
- **CTL-6** A run that ended without an answer has the button **Try again** below its notice. The button, `continue`, `retry` and `try again` run the request again, once: with its original text, as its requester.
- **CTL-7** Only the requester can try a request again or drop it with `cancel`, except for that of a bot (CTL-46). When several stopped, the words mean the sender's own, then the newest of a bot, then the newest. `stop` and the deletion of the message drop it too.
- **CTL-46** The stopped request of a bot, such as an alert, belongs to every person who may use the bot in the channel, because its sender presses nothing. They have the button, and `continue`, `retry` and `cancel` also without a mention, once Slack confirms that they are in the channel. It runs again as the request of that bot, with what that bot may do and nothing of the person who pressed. Another bot can neither try it again nor drop it.
- **CTL-8** After such a run an unmentioned message starts nothing. When it was meant for the bot (REP-1), the requester, and after a bot's request whoever wrote it, is told privately to mention the bot. A mention is answered; the model knows that the earlier request ended without an answer, and has no tools that change something. That stays so when this mention is tried again.

## Questions
- **CTL-9** The model can ask the requester with `ask_user`. The question is posted in the thread, its options as buttons. Several choices at once, more than 25 options and options longer than 75 characters are listed as text.
- **CTL-10** The run waits for the answer as long as it takes, also across restarts, and lets other runs work meanwhile.
- **CTL-42** A question or a plan can be answered whatever changed since it was asked: the version of the bot, or the notes, instructions, skills, models and tools of the channel. The run goes on with the instructions, notes and tools of now. If the answer needs something that is gone, such as the GitLab connection of a plan, the model reads that and can say so.
- **CTL-11** The requester answers with the next message in the thread, no mention needed, or with a button. That message may also say `continue` or `retry`. Everybody else who may use the bot can answer with a mention and `continue <answer>`; a mention with only `continue` or `retry` is no answer of theirs. An app cannot answer a question that is open to everybody (CTL-53). The model reads the answer, and who gave it if that was not the requester.
- **CTL-41** Once a run has read the answer of somebody else to its question, or their correction (CTL-16), it no longer searches Slack, reads no linked message, lists no channels and plans no follow-up, and of the operational notes it reads only those of the channel and records none. That holds from the step that reads it on, and after a restart. All of these act with the rights of the requester, and whoever wrote, a guest for example, may not be in the requester's channels. What the requester confirms with a press works as before.
- **CTL-12** A question takes one answer. The chosen option then stands where the buttons were, until the question folds in a thread with a code change (FLD-2). A later click gets a private note.
- **CTL-13** When somebody else presses the button of a question that is not open to everybody, that person is told privately that only the requester can answer, and unmentioned messages of others are no answer. Cross-posts, schedules, webhooks and expensive calls are never open to everybody.
- **CTL-50** A question is open to every person who may use the bot in the channel when the thread is steerable (PLN-52), when the model says that the answer decides what code is changed, or when it is about a plan or a project (PLN-7). The model can say so only in a run that may change code.
- **CTL-52** The first answer to such a question that is stored counts, whoever gave it. A later one changes nothing.
- **CTL-53** An app answers no question that is open to everybody, also not one of its own request: neither with `continue <answer>` nor with its next message. Like every question, it ends with the answer of a person, with `stop`, or with a new request by mention (CTL-14), also one of that app.
- **CTL-51** A colleague's reply without a mention answers such a question when it is meant for the bot (REP-1), also with a word that controls if that is the text of a button. Only `stop` always stops (CTL-3), whoever writes it and whatever the buttons say. It counts only when the question stood in Slack before the reply was written, still waits, and the reply has no files. When the question was answered meanwhile, the writer is told privately, and the reply does nothing else. When its run was stopped, nothing happens. To a reply from before the question, or one with text and files, the bot says privately that a question waits.
- **CTL-45** Where a question asks to allow a change, only the press of the button that names it does so, and only by the requester, or by any person when the question is open to everybody (CTL-50). Another button and a typed answer, also with the same words, change nothing; the model reads the answer as untrusted text.
- **CTL-14** A new request in the thread by mention ends an open question. The model reads that nobody answered it. A run that anything else starts in the thread waits until the question is answered or stopped. A question before a change to code is not ended this way (PLN-8).
- **CTL-34** A reply with files and without a mention neither answers nor ends an open question. The requester is told privately that it waits. This needs the channel's automatic replies.
- **CTL-15** While another request waits in the thread, nothing is asked: the model is told to answer with what it has and to name the open point.

## Corrections
- **CTL-16** While a run works or waits for its turn, a message of its requester corrects it: a mention when a mention started the run, and when a reply started it, a reply that is meant for the bot (REP-1). In a steerable thread (PLN-52) every person corrects a run that may change code, with a mention or with a reply that is meant for the bot; a request from a comment on GitLab is corrected by nobody. A correction gets 👀 and no answer of its own. The model reads it before its next step, and who wrote it if that was not the requester; where messages differ, the later one counts.
- **CTL-35** While a run that a mention started works or waits for its turn in a thread that is not steerable, a reply without a mention corrects nothing, because such a run may change something and a remark to a colleague must not steer that. In a steerable thread the same holds for a reply that mentions another person or a group and not the bot, and for that of an app. When the reply was meant for the bot, its requester is told privately to mention the bot or to reply `stop`.
- **CTL-48** A correction that arrives while the model writes its last reply is read too. That reply is dropped and the model answers again, so the thread gets one answer that includes what was added. This needs a step that is left, and as much time as the dropped reply took, but at least 45 seconds. A reply that goes on after a pause of the provider (MDL-10) is not dropped.
- **CTL-17** A correction that arrives later still, or when the reply is not dropped (CTL-48), is not lost silently: the answer ends with a line that says so.
- **CTL-18** A correction nobody has read yet survives a restart and a question.
- **CTL-19** A message with files corrects nothing. It is a request of its own and runs afterwards, like the mention of a colleague in a thread that is not steerable.
- **CTL-47** When a person's mention has to wait for another request of its thread, it gets 👀 at once, also when it says `retry`. The sign only means that the message was taken, for a correction (CTL-16) as for a request that gets an answer of its own.

## Deleted messages
- **CTL-22** When the message of a request is deleted, its run ends at once and nothing is posted, whether it works, waits for its turn or waits for an answer. The next request of the thread starts. A deleted correction that the model has not read is dropped.
- **CTL-23** When the first message of a thread is deleted, all requests in the thread are withdrawn, and a later one is refused. Who had mentioned the bot in a reply is told (ACC-13).

## Buttons and forms
- **CTL-24** A click is stored, then acknowledged, within Slack's 3 seconds, however long its handling takes. It takes effect once, also after a restart in between.
- **CTL-25** A form gets its answer while Slack waits, so that it can show what is wrong with an entry. A form that could not be handled is not acknowledged, and Slack lets the person send it again.
- **CTL-26** Every typed message takes effect once, however often and in however many events Slack reports it. An edit that adds a mention to a message that already started a run starts no second one.
- **CTL-37** Messages take effect in the order in which Slack delivers them, also when several arrive at once after a pause: a `stop` is not lost because it overtook the request.
- **CTL-33** Messages, clicks and restarts may come in any order and at the same moment. Every run still ends or waits for an answer, posts at most one answer, and makes no change twice.

## Failures
- **CTL-27** A mention in a channel where the bot is off, or in a thread whose first message is gone, gets a private note: "I can’t take this request right now."
- **CTL-28** When the requester has lost access while a question waits, the answer continues nothing and nothing is posted in the thread.
- **CTL-29** What a stopped run had done stays known. The next request of the thread reads the results of its calls; for a change nobody confirmed it reads that the outcome is unknown. Secrets are removed from these results as from all others.
- **CTL-30** When Slack cannot say whether somebody may use the bot, nobody else's request is stopped, dropped, corrected or answered, and no question of somebody else ended, on that person's word. The message is tried again.
- **CTL-38** A message or click that fails five times is given up, so that it does not hold up the thread. Who mentioned the bot or pressed the button is told privately: "I can’t take this request right now." Between two tries it waits at least a second, also while the database refuses everything or, as with a full disk, only what is new.
- **CTL-39** An answer that Slack does not take holds up the thread for six hours at most. `cancel` and `stop` drop it at once; when they end nothing else, only who sent them is told. An answer that is on its way at that moment may still appear.
- **CTL-40** A private note that answers a message or a click arrives also when Slack fails or the bot restarts in between: the bot tries for two minutes. When Slack does not confirm it, it is not sent again, so that nobody reads it twice.
- **CTL-49** A bot that stops while it sends a private note waits up to five seconds for the answer of Slack. A note that Slack put off is therefore sent after the restart, and not taken for one that may have arrived.

## Limits
- **CTL-31** A question has at most 3,000 characters, and 12,000 together with options that are listed as text, so that Slack shows it whole. A longer one goes back to the model.
- **CTL-32** The bot keeps a message it received only until it is handled, and does not store what is said in threads it has no part in.

## Dropped
- Refusing a mention or a file while the bot works in the thread. They wait their turn.
- Telling the whole thread that a run is active or a question waits. Only the person whose reply was not taken needs to know.
- Withdrawing a question because the bot was updated or the channel's settings changed. The answer still counts (CTL-42), so nobody has to ask again.
- Going on with the instructions and notes a question was asked under. The run reads those of now, so a rule that a new version brings, and a note that was deleted, count at once.
- Refusing `continue` when nothing waits and nothing stopped. It is an ordinary message then, and the conversation goes on.
- Refusing to try a request again whose message was edited. The text of the original request counts, as it does for the first run.
- `status` sending a stuck answer once more. The bot keeps trying by itself.
