# Feedback

People say with one click whether an answer helped. Who says no can have it
answered again: with what was missing, more thought or another model. The people
who run the bot see which answers failed and why. Written feedback about the bot
itself is `!feedback`, see [commands](commands.md).

## Votes
- **FBK-1** Every answer, and every notice of a run that ended without one, has the buttons **Helpful** and **Not helpful** as its last block. "Stopped." has none, and neither has the message of a schedule or a webhook.
- **FBK-2** Everybody who may use the bot in the channel can vote, once for each answer. A later vote of the same person replaces the earlier one.
- **FBK-3** Nothing about a vote is posted for others. **Helpful** is confirmed privately: "Thanks, your vote was saved: Helpful."
- **FBK-4** **Not helpful** counts at once and opens a form with one required reason (wrong or outdated, incomplete, didn't answer the question, too long or hard to follow, no answer needed, other) and optional details. Closing the form leaves the vote without a reason. When Slack does not open it, the voter is told that the vote was saved.
- **FBK-5** The reason is kept with the vote. Voting **Helpful** removes it, another click on **Not helpful** does not. The details are not kept with the vote.
- **FBK-6** The latest voted answers can be listed with their place, their counts and how often each reason was given.

## Answering again
- **FBK-7** After the form the voter is thanked privately and gets a button for each way to have the answer tried again: **Try again** with the same model and effort, **Think harder** with the next effort, **Upgrade to** the next model of its family, **Try** the model at the same place of the other family. A button that would change nothing is left out.
- **FBK-8** There are such buttons only for the newest answer of the thread that a message asked for, while no run works or waits there. A follow-up that said nothing since does not count. A thread that works on code has none, from the moment its planning model took over or its plan was confirmed: another model would start the same change once more, while a mention can say what is missing. Otherwise, after a run without an answer, and for the reason "No answer needed" the voter only gets the thanks.
- **FBK-9** The first press starts one run, whoever presses, and its answer appears in the thread. Whoever presses later is told so privately.
- **FBK-10** The run belongs to the person who asked, and to their message. It reads the original text, the reason, the details as quoted data, and what others wrote in the thread since, and is told to find out what the previous answer missed and to check it with tools.
- **FBK-11** Pressed by the person who asked, it has the tools of the first run, also when somebody else had it answered again before. Pressed by anybody else, it has none that change something or that act in the name of the person who asked, which are the search in Slack and planning a follow-up, and a mention sent while it works is a request of its own.
- **FBK-20** Pressed by anybody else, it reads no linked message of Slack either. SLT-2 would look at the channels of the person who asked, and whoever pressed, a guest for example, may not be in them, but can name a link in the details. What the first run read is still in the conversation.
- **FBK-19** The new answer to a message of an app asks no question, and when that run ends without an answer, its notice has no **Try again**: both would wait for the app, and nobody else could use them.
- **FBK-12** The run uses the model and effort of the button, and its footer names them. After a button that changes the model, later requests of the thread stay on that model until `!restart`; the conversation goes on.
- **FBK-13** The buttons work in a muted thread, and it stays muted.

## Failures
- **FBK-14** A press that comes too late is answered privately with the reason: the thread has moved on, the answer was answered again already, or the original message is gone.
- **FBK-15** A form of somebody who may no longer use the bot, or one that cannot be saved, says so and stays open.
- **FBK-16** A mistake in `REANSWER_LADDER` stops the start and is named.

## Limits
- **FBK-17** The details have at most 500 characters, because Slack carries them in the button.
- **FBK-18** `REANSWER_LADDER` names at most two families of models from `MODEL_CATALOG`, each from the weakest to the strongest: `{"claude":["sonnet","opus"],"gpt":["gpt"]}`. Without it there are no buttons for other models. **Think harder** goes up to `xhigh`.

## Dropped
- Not answering a request with files again. The conversation still holds the files.
- Starting a new conversation, with a notice, when a button changes the model. The conversation goes on (MDL-5).
- Refusing because the original message was edited. The text of the original request counts, as when it is tried again (CTL-6).
- "I'm still working in this thread. Press the button again when that is done." By then the thread has moved on, and that is what the presser is told.
