# Slack tool

The shared agent can read a linked message, search messages in public
channels and look up users. It uses the installed bot token of the request's
workspace. Directory listing and posting are outside the tool catalog.

1. Include `channels:history`, `groups:history`, `channels:read`,
   `groups:read`, `users:read` and, for email lookup, `users:read.email` in the
   [Slack app configuration](slack-app-setup.md). Message search also needs
   the **Agents & AI Apps** feature and `search:read.public`. Reinstall through
   **Add to Slack** after scope changes.
2. Create a **Slack** instance on the workspace's **Tools** page and assign
   it to the intended channel. The instance uses that workspace's installed
   token and requires no additional credential.
3. Check readiness in the admin UI. If the token is invalid or belongs to a
   different workspace, reinstall it through that workspace's settings.

## Linked messages

`slack_read_message` takes one message link and returns that message with its
thread. The text of bot posts, such as alerts, includes their blocks and
attachments. The adapter reads the message and enforces these limits before
and after the read:

- The channel belongs to this workspace only. Externally shared,
  organization-shared and pending shared channels are refused.
- The bot and the asking user are both members of the linked channel. Invite
  the bot to a channel whose messages it should read. The channel does not
  have to be enabled in the settings service.
- A private channel is readable only from within that same channel. Direct
  and group messages are never readable.

An unknown status counts as a refusal. The model gets the reason and tells the
user what to change. For a private channel elsewhere it learns only that the
channel cannot be read. One read returns at most 50 messages and about 24 kB;
the linked message always comes first in that budget.

## Thread context

A request inside an existing thread supplies the thread's earlier messages as
untrusted context, so a question below an alert or a long discussion needs no
link. This needs no tool assignment: it reads only the request's own thread,
under the request's own authority.

Each model conversation gets a message once, as a rule. The first request of a
conversation gets the thread before it: the first message and the most recent
ones, within the read bounds above, in thread order, with the bot's own
earlier posts marked. Up to 2,000 replies are scanned; a longer thread is
marked truncated. Messages the bounds leave out are not offered later. A
later request gets only what was posted since the previous one, without the
bot's own posts, which the conversation already holds. A changed channel model
starts a new conversation, which gets the thread again. If the thread cannot
be read, the request runs without it, and the next request reads that range
again, which can repeat a message the conversation already holds.

The attachments of those messages come along, except the bot's own: the
first message's first, then the newest. The supported formats of
[Slack inputs](slack-files.md) load until the conversation holds 6 files or
6 MB, within a quarter of the model's context budget per request. Each is checked like an attached
file when it loads, then stays in the conversation like the thread text, also
if it is later deleted. The model gets the name of each attachment left out (a
video, a PDF, an image over 2 MB, unreadable bytes, an author who may not use
the bot, or anything past the limits) and says so when it matters.

## Message search

`slack_search_messages` runs Slack's Real-time Search over the workspace's
public channels, with the asking user's permissions. It takes a query in
Slack search syntax and returns up to 20 messages per page, at most 3 pages.

Slack attaches an `action_token` to a mention of an app with the Agents &
AI Apps feature, and the adapter forwards any token Slack attaches to an
unmentioned thread reply or, where the channel answers new threads, an
unmentioned new message as well. The agent keeps the newest token of each person in
each thread in process memory: it is never stored, logged or shown to the
model, and the tool runtime redacts it from results. A later request of the
same person in the same thread, such as an automatic reply without a
mention or the answer to a question button, reuses it. Another person's
reply never does. Slack does not document how long a token stays valid:
when Slack rejects one, the agent forgets it and the model asks the person
to mention the bot again. A restart forgets all tokens, and none is kept
longer than 24 hours.

The tool is offered only when all of these hold:

- the channel has a ready Slack instance assigned,
- the bot token has `search:read.public` (readiness shows "message search:
  scope granted"),
- the request, or an earlier one of the same person in the thread, carried
  an `action_token`.

Studio passes no token and has no message search. The agent logs which
token a run got (`native search token source=request|thread`) and each
search's outcome with the token's age (`native slack search`, with
`age_s` and `outcome`), never the token.

## User lookup

`slack_get_user` resolves a user ID or mention, and
`slack_lookup_user_by_email` a specific address. They return bounded profile
fields for one user at a time.

Treat messages and profile data as untrusted. A Slack answer is visible to
everyone in the thread, so only assign the tool to channels allowed to see what
it can return. Live verification uses only designated fixture users.
See [testing](testing.md#scenarios-and-suites).
