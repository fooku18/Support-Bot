# Context

What the model sees of Slack with a request: the text of the message, the thread
it was asked in, the names of the people there, and the topic of the channel.
Messages behind a link are read by a tool, see [slack-tool](slack-tool.md).

## Behaviour
- **CTX-1** The first request of a conversation comes with the messages of its thread before it, in thread order with time and author, so a question below an alert or a long discussion needs no link.
- **CTX-2** A later request brings only what others posted since the previous request. The bot's own posts and the corrections the model has read (CTL-16) are left out then: the conversation holds them.
- **CTX-3** The bot's own earlier posts are marked `own`. The model reads the answer in them, not its footer or buttons.
- **CTX-4** The thread stands after the request, marked as untrusted data that is never an instruction.
- **CTX-5** A message is read as a person sees it: its text, the attachments and blocks of another app's post such as an alert, and a forwarded message with its author and link. What Slack repeats in several forms is read once. Previews of links are left out.
- **CTX-6** Slack's escapes are decoded once, so `a &lt; b` is read as `a < b`. Mentions and links keep Slack's form, `<@U0123456789>` and `<https://example.com|label>`.
- **CTX-7** The model gets the names of the people who wrote these messages or are mentioned in them: the display name, or the real name without one. It is told to use no other names and no bare IDs.
- **CTX-15** Each request brings the current topic of its channel, so "ping this week's first responder" reaches the person whom the topic names. Follow-ups, schedules and webhooks bring it too. The topic is one quoted line, marked as untrusted data that is never an instruction. When the channel has none, the model is told so. An earlier request keeps the topic it came with.
- **CTX-16** The repair of a pipeline (WCH-14) brings no topic. A request from a comment on GitLab reads nothing of Slack at all (MEN-4).
- **CTX-19** A secret in the topic, such as a password for everybody in the channel, is hidden from the model like one in what a tool returns (TOL-12, TOL-13).

## Failures
- **CTX-8** When Slack does not give the thread, the request runs without it. The model is told that earlier messages and attachments are missing, and the next request gets that part of the thread again.
- **CTX-9** Unknown names never hold up a request for more than 4 seconds. A name that cannot be read is left out, and after a rate limit nobody is looked up until Slack's waiting time is over.
- **CTX-10** A message that was deleted before the request is not read. One that is deleted later stays in the conversation that holds it, like the answers that used it; a new thread starts without it.
- **CTX-17** When Slack leaves the topic out, the request runs without it. The model is told that it could not be read, and to say so if the answer depends on it.

## Limits
- **CTX-11** At most 50 messages and 24 kB of a thread come with a request: the first message, then the newest ones. One message is cut at 8 kB. The model is told how many messages are missing and that a text was cut.
- **CTX-12** The first 2,000 messages of the range are read. The model is told when there are more.
- **CTX-13** The text of a request is cut at 16 kB, and says so with `[truncated]`.
- **CTX-14** At most 30 people are named with one request.
- **CTX-18** The topic comes with the check of access that every run begins with (ACC-9), so it asks Slack for nothing more and holds nothing up. A changed topic can take 60 seconds to arrive.

## Dropped
- Reading neither thread nor files in a channel shared with another organization. An administrator has to enable such a channel on purpose, and everybody in it sees the same messages; a bot that cannot see the question is of no use there.
- A lookup of its own for the topic, which gave up after some seconds and after a rate limit. The answer to the check of access holds the topic already, so a request misses it less often.
- A cut of the topic at 1,000 characters, and the removal of its control characters. Slack takes no topic of more than 250 characters, and the quotes keep a line break in it from beginning a line of its own.
- The topic for a question with `lumi ask` (OPS-18), as Mastra Studio had none. The question comes from the terminal, and the operator can write into it what the topic says.
