# Slack tool

The shared agent can read a linked message, list the recent threads of its
own channel, search messages in public channels and look up users. It uses the installed bot token of the request's
workspace. Directory listing and posting are outside the tool catalog.

1. Include `channels:history`, `groups:history`, `channels:read`,
   `groups:read`, `users:read` and, for email lookup, `users:read.email` in the
   [Slack app configuration](slack-app-setup.md). Message search also needs
   the **Agents & AI Apps** feature and `search:read.public`. Reinstall through
   **Add to Slack** after scope changes.
2. On the workspace's **Connections** page, choose **Slack**, press **Add
   connection**, and assign it to the intended channel. The instance uses that workspace's installed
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
channel cannot be read. When only a membership is missing, the bot's or the
asking user's, the channel is a public one of this workspace: if
[message search](#message-search) is offered in that run, the refusal names
a search for the linked channel and day instead, with the message's
permalink id, channel and time to match, and the model reports the text from
the search result, without its images or full thread. Search runs with the
asking user's permissions, so it shows nothing that user could not open. One read returns at most 50 messages and about 24 kB;
the linked message always comes first in that budget.

## Channel threads

`slack_channel_threads` lists the recent threads of the channel the request
came from, so a run started by an alert can find an earlier alert like it, a
sibling alert or an earlier investigation, also without a person's
`action_token`. It is offered wherever `slack_read_message` is and takes no
channel: it reads only the request's own channel, under the authority of
[thread context](#thread-context), so it grants no access beyond what the
channel's members already have. Studio has no channel and does not offer it.

The adapter reads with the bot token. It takes a look-back of 1 to 8,760 hours
(one year; 48 by default), optional words that must all appear in one message,
and the `next` value of an earlier listing to continue with older threads,
together with the same look-back. Per thread, newest first, it returns the
first message's link, date, author and start, the reply count, the start of
the bot's latest answer and the two latest human replies; with words, the up
to three latest matching replies instead of the human replies when any reply
matches, cut around the match when the start leaves it out. The request's own
thread is left out.

Up to 168 hours, one listing reads one page of 200 messages, and words match
the first message or any reply. Beyond 168 hours with words, a listing reads up
to 5 pages (1,000 messages) and keeps only threads whose first message holds
every word, so an earlier case is found by its alert title or request; it reads
replies only for those threads. Either way it reads the replies of at most 15
threads. Together the listings of a workspace read at most 30 threads or
further pages a minute, which leaves Slack's rate limit for the authority
checks and the `!fork` check. A listing that finds that budget spent before it
found anything fails, and the model is told not to retry in this turn; one that
already found threads returns them with `next`.
Threads with replies take the 23 kB budget first; roots without replies fill
the rest up to 50 threads, and `omitted` counts the newer ones left out. A
thread deleted during the listing is left out. A long thread shows
its first 100 replies only. The model reads a listed message in full with
`slack_read_message` on its link.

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

<!-- coderabbit-ai-generated:v1 -->

<!-- coderabbit-ai-generated-section:v1:8b56af4edce986d216f678c0bf2928b7111069264e042be83cc97ba3ea25957d -->

The attachments of those messages come along, except the bot's own: after
the request's own files, the first message's first, then the newest.
Supported [Slack inputs](slack-files.md) load within the
[limits](slack-files.md#limits) they share with the request's files. Files that reach the model are recorded
and rechecked like files attached to the request. If a recorded file is
deleted or loses authorization, access to the retained conversation and its
results is refused. Older threads with an acquisition record that cannot
establish which files were shown
[require a new thread](slack-files.md#threads-with-an-old-file-record).

The model gets the name of each attachment left out (audio, a video that
could not be described, an encrypted PDF, an image over 3.5 MB, unreadable
bytes, an author who may not use the bot, or anything past the limits) and
says so when it matters.

<!-- /coderabbit-ai-generated:v1 -->

### Channel topic

These runs get the current topic of their own channel, for example with this
week's first responder:

- a request from Slack, in a new thread or as a reply;
- a follow-up from `schedule_followup`, one-off or recurring;
- a run of a channel webhook or a channel schedule.

GitLab mention runs, CI repairs and Studio get none. This needs no tool
assignment and no further scope, and the model cannot ask for another channel's
topic. The line is one of three:

- the topic, as a JSON string marked as untrusted data, never instructions.
  Mentions stay `<@ID>`, so the model can reuse them. Control characters are
  removed and at most 1,000 characters are kept. A link in the topic does not
  count as a link a person sent;
- the channel has no topic;
- the topic could not be read. The model is told to say so when the answer
  depends on it.

The adapter reads the topic with `conversations.info` on a Slack client of its
own, with a two-second timeout and no retry, and keeps it for a minute. So a
changed topic can reach requests up to a minute late. Three lookups run at a
time. A lookup that has waited two seconds is dropped the next time a lookup
joins the queue or finishes. After a rate limit the adapter drops the waiting
lookups and starts no other until Slack's waiting time is over, because the
authority checks use the same method. A dropped lookup counts as a topic that
could not be read. The agent waits at most five seconds, for a thread in
parallel with the thread read, and a failed lookup never fails the run.

Before it reads the topic, the adapter checks the requester's authority in the
thread. A webhook or schedule run has no request message: there the bot and the
creator of the webhook or schedule must be members of the channel.

### Names of people

Thread context, a fork's earlier thread, a linked message and a channel listing
carry `names`: the names of up to 30 people by user ID, the human authors and
the users their messages mention, in message order. A name is the person's
display name, or their real name without one. The model is told to refer to
people only by these names or by a mention, never by a bare ID. Names are
untrusted data, like the messages.

The adapter looks them up with `users.info` on a Slack client of their own, so
a lookup never holds up another Slack call. A name is kept for an hour. A
person whose lookup fails, is rate limited or takes over two seconds is left
out, and the read goes on without that name. Lookups delay a read by at most
about four seconds. After a rate limit the adapter starts no lookup until
Slack's waiting time is over, because file checks and cross-posts read people
with the same method and share its limit.

## Message search

`slack_search_messages` runs Slack's Real-time Search over the workspace's
public channels, with the asking user's permissions. It takes a query in
Slack search syntax and returns up to 20 messages per page, at most 3 pages.

Slack attaches an `action_token` to a mention of an app with the Agents &
AI Apps feature. In public channels an unmentioned message carries none: an
automatic reply gets message search only through the same person's earlier
mention in the thread, and a run on a trusted bot's post never has it. The
adapter forwards any token Slack attaches. The agent keeps the newest token of each person in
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

[Cross-posting](cross-post.md#name-the-channel-in-words) uses the same search
method, scope and token to find public channels by name. The model has no tool
for it: the agent gets channel IDs only.

## User lookup

`slack_get_user` resolves a user ID or mention, and
`slack_lookup_user_by_email` a specific address. They return bounded profile
fields for one user at a time.

Treat messages and profile data as untrusted. A Slack answer is visible to
everyone in the thread, so only assign the tool to channels allowed to see what
it can return. Live verification uses only designated fixture users.
See [testing](testing.md#scenarios-and-suites).
