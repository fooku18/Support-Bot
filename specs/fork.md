# Fork

A thread has grown long, or a new topic came up in it. `!fork <prompt>` goes on
in a new thread of the same channel, and the bot knows what was said before.
How a command is called, and who may, is in [commands](commands.md).

"The old thread" is the one in which somebody sent `!fork`.

## Behaviour
- **FRK-1** `!fork <prompt>` in a thread the bot has worked in posts a new message in the channel, starts the prompt as a request of its sender in the thread of that message, and answers "Continued in <link>." in the old thread.
- **FRK-2** The new message names the sender, links to the `!fork` message and shows the beginning of the prompt. The prompt is shown literally and notifies nobody.
- **FRK-3** The request has the whole prompt as typed, also when it is tried again.
- **FRK-4** The model gets the messages of the old thread before the `!fork` message with the first request of the new thread, and again when that thread starts a new conversation: marked as untrusted data, with the names of the people, within the limits of CTX-11. What was said there later is not in it, nor is the message that shows the progress of a run.
- **FRK-14** A later conversation of the new thread also gets the `!fork` message itself, because the first message of the thread shows only the beginning of the prompt. Of an old thread that was a fork too, the model gets that thread, not the one before it.
- **FRK-5** The new thread belongs to the sender like one they started: replies without a mention go on with it, and `stop` ends its work.
- **FRK-16** The new thread can search Slack like one that a mention started (SLT-8), because the `!fork` message is a mention of its sender.
- **FRK-6** Everybody who may use the bot in the channel can fork a thread, also a muted one and one the bot works in. The old thread goes on unchanged, and the new one is not muted.
- **FRK-13** Files of the old thread are not carried over, because a conversation holds only 20 (FIL-14). The model reads their names and that they have to be shared again.
- **FRK-7** When a tool has brought private data into the old thread, web lookups are limited in the new one as well (TOL-11).

## Failures
- **FRK-8** Nothing is posted and only the sender is told: outside a thread, in a thread the bot has not worked in, with a file attached, without a prompt, when the prompt begins with another channel, and when a [budget](budgets.md) is used up.
- **FRK-9** One `!fork` makes one new message, one request and one link, also when Slack repeats it or a restart or a lost connection comes in between. While the bot looks for a message that Slack did not confirm, or waits because Slack limits its posts, it reacts to the thread as always.
- **FRK-15** When Slack has not confirmed the new message after two minutes, the bot gives up. No request starts, and the sender is told that the message may still appear and that nothing runs in it.
- **FRK-10** When Slack gives no link, the message says "a thread" and the answer "Continued in a new thread."
- **FRK-11** When Slack does not give the old thread, the request runs without it, the model is told so, and the next request brings it.

## Limits
- **FRK-12** The new message shows at most 500 characters of the prompt.

## Dropped
- Refusing `!fork` in a channel shared with another organization. An administrator turned such a channel on, and everybody who can read the new thread can read the old one.
- Deleting the new message when the request in it is refused. It is started right after the message was posted, and nothing can refuse it in between.
- "The new thread is open; mention me there to continue.", when somebody mentions the bot in the new thread first. Both requests are answered, one after the other.
- Refusing to try the request again after the `!fork` message was edited or deleted. The stored prompt counts, as for every request.
