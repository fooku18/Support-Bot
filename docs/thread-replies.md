# Automatic thread replies

Mention the bot in an enabled Slack channel to start a conversation.
Once a run has settled, the same requester can continue in the original
thread without another mention when **Automatic thread replies** is
enabled, also after a run that failed or whose answer was not delivered (a
plain "try again" works). Configure the setting on the **Settings** tab of the channel page in the admin UI or with
[`!config`](channel-commands.md#configure). Changes apply at admission,
including to existing threads. Already admitted work continues.

The adapter checks the original thread, requester and current channel
access. It ignores unrelated messages, copies of explicit mentions and
unmentioned `!` commands. A reply that is also sent to the channel counts
as a thread reply. Other participants can make an explicit mention
subject to channel policy. An unmentioned message that cannot start a
follow-up logs `automatic reply refused reason=…`. For other participants it
stays silent. The requester gets a thread reply while the current run is
still working (`task_busy`, naming the mention that adds to the run and
`stop`), for a reply with files while a posted question is open
(`thread_requires_explicit_control`; a text reply answers the question), at
capacity and during an update or shutdown. While a plan, a cross-post card or the
[card of an expensive MCP call](mcp.md#approve-an-expensive-call)
awaits the requester, a reply that @-mentions another user or a user group and
not the bot is left alone: it is not taken as the answer and gets no notice
(`question reply skipped reason=addressed_elsewhere`). Quoted lines do not
count, and an ordinary question still takes such a reply as its answer, which
can be a person. While a read-only run outside
planning and coding works, the requester's unmentioned reply corrects it
instead ([request progress](agent-progress.md)).
Mentions, request controls and service outages still get a private
refusal notice.

To quiet one thread, mention the bot there with
[`!mute`](channel-commands.md#thread-commands): it then answers only new
mentioned requests in that thread, until someone sends one or `!unmute`.
**Automatic thread replies** quiets every thread of the channel.

To continue a long thread in a new one in the same channel, mention the bot
there with [`!fork <prompt>`](channel-commands.md#fork). The new thread is
the sender's own: their unmentioned follow-ups get replies there as in any
thread they started. The bot's own root of the new thread is never answered
as a new thread.

Use `continue <answer>`, `cancel` and `status` for
[request controls](agent-progress.md). These controls are available when
automatic replies are off. Anyone in the thread can use them on the
current request, if their own authorization allows the control
(`task.cancel`, `task.steer` for `continue`, `task.read` for `status`).
Without a mention, controls from people other than the requester need a
reply decider, like every other unmentioned message.

## New threads

With **Answer every new thread** on, every new top-level message in the
channel starts a run as if the bot was mentioned: a person's message, a
file share, or a message of one of the installation's trusted bot senders
in one of its channels (for example an incident bot's card or a monitoring
alert). A trusted bot is identified by its bot ID alone. The run belongs to
the author of the message: its user, or for a classic integration that posts
without a bot user (Datadog's), its bot ID. Such a bot counts as a member of
exactly the channels it is trusted in, or of every channel when its entry is
set to **All channels**. Channel members choose the
[trusted bots](application-settings.md#trusted-bots) of their channel on its
**Settings** tab. The thread then follows the rules above. A bot that
is not a trusted sender in the channel starts nothing. A bot message that
is not a trusted sender in such a channel is logged (`bot message skipped
reason=sender_not_trusted`). Posts of the application itself and of trusted
senders leave no line.

Edits, joins, other bots, thread replies, unmentioned `!` commands and
messages that mention the bot (they take the mention path) start nothing.
Neither does a person's message whose first line starts with a mention of
another user or a user group (`new thread skipped
reason=addressed_elsewhere`); a trusted bot's message is not checked, because
alerts mention teams.
`cancel`, `status` and `continue …` at top level count as questions. The
adapter passes top-level messages on only for channels with the setting on
in its configuration; the agent checks the setting again at admission. A
refused or failed new thread stays silent; the adapter logs
`new thread not started reason=…`. With a [reply decider](#reply-decider)
configured, such a message starts a run unless the decider answers that it
needs none, which it should for status updates on alerts (acknowledged,
closed, note or responder added), announcements, greetings and thanks;
see below. With `THREAD_REPLY_MODEL` set, a chat model decides people's
messages instead, and a failed decision starts nothing
([below](#a-chat-model-for-peoples-messages)). Off by
default; configure it on the
**Settings** tab of the channel page in the admin UI, with [`!config`](channel-commands.md#configure)
or the channel API (`PUT …/channels/<id>/replies` with `newThreads`).

The [Slack app manifest](../deploy/slack-app-settings.json) includes the
public and private channel message events used by this feature. See the
[setup guide](slack-app-setup.md) for installation and reinstallation.

## Reply decider

With a decision model configured, the bot considers the unmentioned
messages of everyone in the thread, not only the requester's. A message
starts a follow-up only when the model judges it meant for the bot: a
request, also a short one such as "create MR" or "go ahead" or one about
its earlier work (such as its merge requests), feedback on that work such
as a correction or a problem found in it, a question or an answer. The
follow-up runs as the person who wrote it, with their authorization. It has
no coding tools: it can answer and, with `FOLLOWUPS=on`, schedule a
follow-up, but starting a code change needs a mention. Thanks, reactions,
remarks, small talk and messages meant for someone else stay silent.

Files without text from the requester and the request controls above skip
the model; files without text from others stay silent. The model is also skipped for a message that would
not start a follow-up anyway (replies disabled, or a posted question
awaits an answer). When the model fails or takes longer than 5 seconds, a
message of the requester starts the follow-up anyway, so an outage of the
model never swallows the requester's instructions; a message of anyone else
stays silent, and a mention still starts a run. The adapter logs
`thread reply decider unavailable; requester reply accepted|automatic reply skipped`.
With `THREAD_REPLY_MODEL` set, a failed decision leaves the requester's
message unanswered too ([below](#a-chat-model-for-peoples-messages)).

The decider is any model that serves a classification API (`POST /v1/classify`),
such as a self-hosted classifier. Configure it on the
adapter:

| Variable                         | Value                                                                                          |
| -------------------------------- | ---------------------------------------------------------------------------------------------- |
| `THREAD_REPLY_DECIDER_URL`       | Full endpoint URL, such as `https://decider.example/v1/classify`. Unset turns the decider off. |
| `THREAD_REPLY_DECIDER_MODEL`     | Model name, such as `decider-model`. Required with the URL.                                    |
| `THREAD_REPLY_DECIDER_CLIENT_ID` | Optional `x-client-id` header.                                                                 |

For a new thread the decider gets a different question: does the message
raise an alert or a problem, or ask something? It sees whether a person or
an app posted it and the first 120 characters of the message, with
whitespace collapsed and unlabelled links removed (the opening names the
kind of message; a longer excerpt let a note that repeats an alert's
description pass as a new alert, and an alert's link in its title line
used most of the 120 characters). The first call has 2 seconds, so that
Slack does not redeliver the event first. When it fails or times out, the
adapter acknowledges the event and asks again with 15 seconds; a message
without text or a second failure starts the run anyway, so the decider only
ever removes answers. The adapter logs
`new thread accepted|skipped [after retry] reason=… p=…`, a failed first
call as `new thread decider unavailable; retrying after acknowledgement`
and a failed retry as `new thread decider unavailable after retry`. A
restart of the adapter during the retry loses that message's run.

The adapter acknowledges a mention or thread reply only after handling it.
Answering a question waits for the resume, which can take longer than
Slack's 3 seconds, so Slack may redeliver the event with the same
`event_id`. The adapter remembers each event it is handling, and each it
handled, for 15 minutes (at most 10,000 events). A redelivery waits for
the first handling and is then acknowledged, logged as `reply|mention
redelivery joined event_id=…`. It never resumes or starts a second time. A
failed handling stays unacknowledged and is forgotten, so Slack's next
delivery handles it again. The memory is per process: a redelivery after
an adapter restart is handled again, as before.

The URL must use `https`. For a follow-up the adapter sends the message text (up to 2,000
characters) and the three thread messages before it (up to 500 characters
each), labelled as the assistant, the requester or another person. Mentions
appear as readable text (`@name`, `@someone`, `@here`), and the "Sent using
@app" attribution of a Slack app posting for a person is removed. It reads them with one `conversations.replies`
call; if that fails, the model sees the message alone. The adapter logs
the decision, its probability and a failure code (`http_<status>`,
`timeout`, `network`, `malformed`) without any text; every verdict line
ends with `channel=… message_ts=… thread_ts=…`. In Compose, the egress
proxy admits the decider's host on port 443 from the frontend network; recreate both `adapter` and `egress` after a change.

### A chat model for people's messages

A classifier with one question cannot tell a request to the bot from the
next turn of a conversation between people. Set `THREAD_REPLY_MODEL` on the
agent and on the adapter to the key of a catalogue model on the `anthropic`
route, and that model decides unmentioned thread replies and people's new
top-level messages instead. New messages of trusted bot senders keep the
classification API, and without the variable nothing changes.

The adapter reads the thread as the answering run reads it and sends the
agent the last 8 messages before the new one (500 characters each) and the
new message (2,000 characters). Authors appear as `Assistant`, `Writer`
(who wrote the new message), `Colleague A`, `Colleague B` and `App`;
mentions appear as those labels or `@someone-else`. The agent asks the
model over its Anthropic connection (one Messages call at low effort with a
JSON verdict, `reply` or `silent`), with 5 seconds a call and one more call
after a timeout, a network failure, a 429 or a 5xx. Fixed instructions tell
the model that the thread is data.

A failed decision leaves the message unanswered for everyone, the requester
too: the thread could not be read, both calls failed or the answer held no
verdict. A mention still starts a run. The adapter logs
`thread reply decider unavailable; automatic reply skipped` with
`failure=history|agent`, and the agent logs
`reply decision failed reason=…`. If only the adapter has the variable,
every decision fails this way. The test stack's stub mode turns the
variable off, because the scripted model gives no verdict.

For a person's new top-level message in a channel that answers every new
thread, the model gets the message (2,000 characters, with forwarded content
and the number of attached files) and the channel's name and
**Instructions**. The instructions count: a line such as "a posted merge
request is a review request" or "do not answer announcements" decides which
messages start a run. In an alert channel, people's messages without a
mention are taken as notes between colleagues unless the instructions say
otherwise. A failed decision starts nothing
(`new thread decider unavailable; new thread skipped`).
