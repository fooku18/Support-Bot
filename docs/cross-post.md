# Cross-post a summary to other channels

In a thread of a public channel, a requester can ask the assistant to share a
summary in one or more other public channels of the workspace, for example to
tell other teams about an issue found here. The assistant writes the summary
and shows it on a card in the thread, with every destination. It posts the
summary as a new message in each of them only after the requester presses
**Post**, once for all. The tool is `slack_cross_post`; `slack_member_channels`
lists the channels for a request that [describes them](#describe-the-channels).

## Turn it on

Cross-posting is one switch per workspace, off by default. An administrator
turns it on in Application Settings: open **Workspaces → workspace →
Defaults** and press **Turn on** under **Cross-posting**. It then applies to
every enabled public channel of the workspace, also to channels enabled
later; a private or turned-off channel never cross-posts. Turning it off
stops cross-posting in every channel of the workspace at once: a card that
is already shown posts nothing when its **Post** is pressed. There is no
per-channel switch.

The REST API reads and sets the same switch with
`GET` and `PUT /api/installations/<team>/cross-post` and the body
`{"crossPost": true}` or `{"crossPost": false}`. Members who are not
administrators see the state but cannot change it. The audit log records
each change as `workspace.crossPost`, and live `/config` subscribers see it
at once. Removing the workspace drops the switch.

Settings migration `0027-workspace-cross-posts` adds the switch, off for
every workspace. It clears the per-channel switches of
`0026-channel-cross-posts` and records the cleared channels in the audit log
as `channel.crossPost.clear`. Their table stays, unused, so an older image
still starts after a rollback, with cross-posting off everywhere.

After a rollback to an agent image from before cards for several channels, a
card for several channels that still waits can't be posted: the older agent
does not find its rows, so **Post** posts nothing and uses up the question.
The requester has to ask again. An agent that knows cards for several channels
but not those for described channels does not know their keys and posts nothing
either. An adapter without the send route for described or more than 20
channels answers 404, so nothing is posted there and the reply says so.
A waiting card with more than 20 named channels has keys the older agent
knows: it sends the card through the plain route, which checks every single
channel with `conversations.info`.

The Slack app needs the `chat:write.public` scope to post in a public channel
it has not joined. The scope is optional:

- Without it, the bot still posts in public channels it was invited to, and
  every other feature works as before.
- With it, the bot posts in any eligible public channel of the workspace
  without joining.

To add the scope, update the app from the
[manifest](../deploy/slack-app-settings.json) and reinstall it in the workspace
through **Add to Slack** in the settings service, so the settings service
stores the new token. See [Slack app setup](slack-app-setup.md). A request for
an unjoined channel without the scope is refused with these instructions.

## Ask for it

1. In a thread of an enabled public channel of a workspace with
   cross-posting on, mention the assistant and name the
   destinations with Slack's `#channel` autocomplete, for example
   "@Support Agent post a short summary of this in #incidents and #builds".
   Every channel has to appear as a channel reference somewhere in the
   thread; one that does not refuses the whole request. One request takes at
   most 80 channels; more are refused with the number, never cut. For a
   channel named only in words ("cross-post this to incident updates") the
   assistant offers [matching channels](#name-the-channel-in-words) to choose
   from; it never picks one itself. A request can also
   [describe a set of channels](#describe-the-channels).
2. The assistant shows a card with the destinations, the exact message, the
   attribution line, the requester and a link to the source thread. The
   message is shown as preformatted text, character for character: a code
   block, a table or a mention in it looks on the card as it is sent.
3. The requester presses **Post**. The message goes out once in each channel the
   card shows, as a new top-level message, and the assistant replies in the
   thread with a link to each (without links for more than 20 channels) and the
   reason for every channel that got nothing. **Cancel**, a typed reply (also
   `continue Post`) or another person's click posts nothing, and neither does
   the card of an earlier request in the thread: each button carries the ID of
   its run.

`@Support Agent help` names the feature in a channel where it is on.

### Several channels

A request that names one channel gets a card without the parts below. With
several, the card also says:

- how many channels get the message, and which;
- under **Not possible in**, the named channels that are not allowed, each
  group with its reason. Private, unknown, archived and read-only channels
  share one text and appear only as the reference the requester used. With no
  channel allowed there is no card, only the reasons;
- how to change it: **Change channels** removes channels, a reply in the
  thread adds one or changes the text and leads to a new card.

**Change channels** is on a card that started with at least two channels. It
opens a window with one checkbox per channel, saved channels ticked. **Save**
stores the ticked ones and updates the card; a removed channel can be ticked
again as long as the card waits. The window needs at least one tick and can't
add a channel. Only the requester can open and save it.

The stored list counts, and **Post** carries a digest of the channels its card
shows. If that is not the stored list, for example because Slack could not
update the card, nothing is posted: the assistant shows the stored list on the
card and asks the requester to check it and press **Post** again. A save and
an answer exclude each other under the run's task lock.

A press on a card that no longer waits (posted, cancelled, answered by a reply
or of an earlier request) gets a private notice that its buttons no longer
work. This holds for the buttons of every question.

### Name the channel in words

The assistant searches Slack for public channels matching the words and asks
which one is meant, with a button for each of up to three channels, also when
only one matches. Its question names the channels as references, so the choice
counts as named in the thread. Pressing a button posts nothing: the
assistant then prepares the card of step 2 for the chosen channel, and the
requester checks the destination on it before pressing **Post**. The other
channels of the request can be references: the card then shows all of them.
With two or more channels named in words there is no search; the assistant
asks for `#` references.

- The search needs a Slack instance assigned to the channel and the same
  `search:read.public` scope and `action_token` as
  [message search](slack-tool.md#message-search). It is one request with the
  asking user's permissions, for at most 10 public channels.
- Of a search result only the channel ID in the permalink is used. The adapter
  then runs the checks [below](#who-and-where) for the switch, the source and
  the requester once, and those of the destination for each channel, until
  three pass. It takes their names from `conversations.info`. A channel that
  fails a check is left out and never named.
- A name longer than Slack's 75 characters for a button is cut there; of two
  channels with the same label the first is offered.
- Without the search, or when nothing allowed matches, the assistant asks the
  requester to pick the channel with `#`, as in step 1. With cross-posting off
  no search runs.

### Describe the channels

"@Support Agent post this to all channels that are not alert channels and where
you are a member" names no channel. The assistant then reads the list of the
public channels it is a member of, with their names, topics and purposes, and
picks those that match the description. The requester checks the choice on the
card.

- Only the bot's own public channels can be chosen. Private channels are never
  read, and shared channels, the source channel and the general channel are
  never offered. The card says so in one sentence; it does not list channels
  that were left out.
- The list comes from Slack's `users.conversations`, read by the adapter for
  each request. It is complete or refused: after a failed page, a repeated
  cursor, more than 20 pages of 200 channels, more than 30 seconds or a channel
  without one of the flags the checks need, there is no list and no card, and
  the assistant says so.
- The card is prepared from a second, fresh list. A channel that is not in it
  refuses the whole call, and the assistant chooses again. One request never
  mixes described and named channels.
- When the description matches more than 80 channels there is no card. The
  assistant gives the number and the limit, and the requester narrows the
  description or asks in parts.
- The card is one [for several channels](#several-channels), also when only one
  channel matches. The requester can untick channels there.

Names, topics and purposes are text people wrote, so they are marked as
untrusted for the model. A manipulated one can sway which of the bot's public
channels are chosen, also that one is missing without a hint on the card, and
the wording of the summary. It cannot add a channel outside the list, change
the text after the card or post without the requester's click. The list counts
as private data for the
[web lookup rule](native-answer.md#web-lookups-after-private-reads).

## What is posted

The message is the summary the card showed, at most 2,000 characters
including the attribution line:

> Shared at the request of @requester from a thread in #source

"a thread" links to the source thread. Mentions of people and user groups are
posted as plain names, nested forms included. Channel-wide mentions
(`@here`, `@channel`, `@everyone`) are removed, so the message notifies no
one. A longer summary is
refused, never cut; the assistant shortens it and prepares a new card.

The message is posted exactly as shown. The send uses the stored text of the
card, never text the model gives after the click. A changed or tampered
payload is refused.

## Who and where

Both the card and the send check, fresh each time (and so does the offer of
channels for a name, except that none has to be named in the thread yet):

- **The switch.** Cross-posting is on for the workspace and the source is an
  enabled channel of it. Turning the switch off between the card and the
  click stops the send.
- **The source.** A public channel of this workspace that the bot is a member
  of, with a thread link the bot can get.
- **The requester.** A full member of the workspace who is a member of the
  source channel. Guests, deactivated accounts and bots are refused. The tool
  is offered only in a person's own request, not to a bot sender, a webhook
  or schedule run, a fix run or the read-only turn after a stop.
- **Each destination.** A public channel of this workspace that is named in the
  thread (or, for a described set, in the bot's own channel list), is not the
  source channel, is not archived, is not read-only, is not shared with another
  organization (Slack Connect, organization-wide or a pending invitation) and is
  not the workspace's general channel. Private channels, direct messages and
  unknown channels all get the same refusal, so a refusal does not reveal a
  private channel.

`conversations.info` reports an archived (`is_archived`), read-only
(`is_read_only`) or general (`is_general`) channel, so these are refused
before the card and again before the send. Other posting restrictions, such
as an admin's posting permissions or a thread-only channel, are not on
`conversations.info`: Slack refuses the post itself (`restricted_action*`),
and the requester gets the same refusal as for an unavailable channel.
Nothing is posted in either case.

Up to 20 named channels are checked one by one like this, and no channel list
is read. A described set and a request with more than 20 named channels use the
channel list instead: once for the card, and again before the first send. A
named channel the bot has not joined is not in it and is still checked with
`conversations.info`; a described one that is gone from the list gets nothing.
The list has no flag for read-only channels, so those are on the card, Slack
refuses the post, and the reply names them.

A card runs the checks of the switch, the source and the requester once and
reads the thread once, then checks each destination. Between two sends of one
request, the adapter may reuse the checks of the source and the requester for
at most 10 seconds, never those of the card. The switch and the installation
are checked before every send.

How fresh the check of a destination is depends on the request:

- Up to 20 named channels: each one is checked with `conversations.info` right
  before its send, always fresh.
- A described set, or more than 20 named channels: a destination in the channel
  list is checked against that list, which is reused for the same at most 10
  seconds. A channel that the bot left or that became shared within that time
  can still get the post. This keeps 80 channels within Slack's rate limits.

## The sends

The channels get the message one after the other. Before each send the agent
checks the run's authority and the workspace switch again. It starts a send
only with at least 90 seconds left before the time it keeps for its answer,
which it checks once more right before the send. A channel that fails or that
Slack does not confirm does not stop the others. When the switch goes off, the
authority is lost or the time is over, the remaining channels get nothing, and
the reply names them with that reason.

When Slack limits the rate and asks to wait at most 20 seconds, the agent
waits once per channel, repeats every check, also those of the adapter, and
sends again. Otherwise the channel is reported as not posted. Slack took
nothing in this case; a send it did not confirm is never repeated.

When the run is stopped, also by a typed `stop`, or interrupted during the
sends, its notice names every channel that may already have the message.
Nothing sends the remaining ones later: the requester asks again for them,
with a new card.

An ordinary run has about two minutes for its sends. With 80 channels that is
enough when Slack answers at its usual speed; otherwise the channels not
reached are reported as not posted. To save time, the links are not looked up
when more than 20 channels get the message.

## Exactly once

The agent stores one row per destination in `native_agents.cross_posts`, with
the frozen text, a SHA-256 digest of it and an operation ID. The key is the run
and the tool call; for a card of several requested channels it is
`<tool call>:<channel>`, and for a described set, also of one channel,
`<tool call>:member:<channel>`. The send takes from the key which checks a
channel needs. All rows of a card are stored in one transaction and only once.
The same call prepared again shows the same card; with other channels, another
kind or another text it is refused, and the first card posts nothing any more. A
row whose key has another form is from a newer version: nothing of its card is
posted. Before the agent calls Slack, it claims the row from `prepared` to
`claimed` in one statement. A second click, a replay or a restart finds the
claim and returns the stored outcome:

| Outcome     | Meaning                                                                                                  |
| ----------- | -------------------------------------------------------------------------------------------------------- |
| `prepared`  | The card waits for the requester and shows this channel.                                                 |
| `claimed`   | The send started. A crash here is never retried: the message may or may not be posted.                   |
| `sent`      | Slack confirmed the message; the row keeps its timestamp, also when its link lookup fails or is slow.    |
| `failed`    | Nothing was posted: declined, removed from the card (`deselected`), or a check or Slack refused it.      |
| `uncertain` | Slack did not confirm the send (a timeout or a server error). The assistant asks the requester to check. |

The message carries the operation ID in its Slack metadata
(`support_agent_cross_post`). The runtime never deletes a row. After Slack
confirms the post, the link to it is looked up on the bounded transport for
at most 5 seconds; without it the outcome is still `sent`, never resent.

## Logs

Each step writes one line per channel without the message text:

```text
cross_post outcome=sent run_id=… tool_call_id=… source=C0123456789 destination=C0123456789 requester=U0123456789 ts=…
```

The outcomes are `suggested` (channels offered for a name, without a
destination), `listed` (the bot's own channels, with their number only),
`prepared`, `declined`, `refused` (before the card), `failed`, `sent` and
`uncertain`, with a `reason` code where one applies. A refusal of a whole
request has no destination, and neither has that of a channel outside the bot's
list. A refused list also writes
`native cross-post refused code=list_unavailable reason=…`; for a missing flag
or field, `field_missing:` and its name. A saved window writes
`outcome=channels_saved` with the number of channels left. A search for channels
also writes the `native slack search` line of [message
search](slack-tool.md#message-search).

## The bot's own membership

Every other posting path (answers, status messages, merge request status,
files, channel command receipts, thread command confirmations,
welcome messages, digest, budget and busy replies, webhook and
schedule posts) requires the bot to be a
current member of the channel. After the bot is removed from a channel, it posts nothing
there. Only the cross-post destination waives membership, and only with
`chat:write.public`.

## Checks

- T1 `npm test --workspace @support-agent/slack -- test/native-cross-post.test.ts`
  covers neutralization (nested mentions too), the prepare and send checks,
  the workspace switch, the destination named in the thread, a read-only destination,
  the missing scope, the message format, a tampered payload, a destination
  that changed visibility, restricted and uncertain sends, a slow link
  lookup after a confirmed send, the channels offered for a name (one round of
  shared checks, at most 10 checked and three returned, a private, archived,
  shared or general one never named), several destinations (one round of
  shared checks and one thread read, a code for each refused one, checks
  reused between sends for 10 seconds, a rate limit), the bot's own channels
  (every page, each reason that refuses the list, a channel outside it or
  changed after the card, more than 20 named channels, no list for up to 20)
  and the bot-removal
  refusals of other posting paths. `test/cross-post-window.test.ts` covers the
  window for 2, 11 and 80 channels and its submissions. `test/channel-commands.test.ts` and
  `test/native-channel-commands.test.ts` cover the receipts, thread command
  confirmations and welcomes in a channel the bot left; the latter also the
  **Change channels** window from its button to the card, an outdated card's
  **Post**, late and failed card updates and the notice of a closed card.
- T1
  `npm test --workspace @support-agent/agent -- test/application/slack-cross-post.test.ts`
  covers the card (a fenced code block shown verbatim), the send of the frozen
  text once, a duplicate click, a typed reply, a foreign or stale click, Cancel,
  the switch turned off after the card, a lost authority, a crash after the
  claim, uncertain sends, several channels (their keys, the saved list, a
  repeated call, a partial failure, the time limit, rate limits, a crash in the
  middle), a described set (the list, its card and keys, one channel, 80 and 81
  channels, an adapter without the route, stop and time before every send), and
  a channel named in words: the labels, each fallback to the `#` hint and no
  search with the switch off. `test/integrations/slack-search.test.ts` and
  `test/integrations/slack-runtime.test.ts` cover the channel search, the
  permalinks it trusts and the redaction of the action token.
- T1 `npm test --workspace @support-agent/admin -- test/app.test.ts -t "cross-posting"`
  covers the workspace switch (off by default, on for every enabled public
  channel and never a private or turned-off one, off for all at once), its
  API, the audit, the live `config` notification and the compiled document.
  `test/compile.test.ts` and `test/migrations.test.ts` cover the compiled
  flag and migration `0027-workspace-cross-posts`, and
  `apps/slack/test/installations.test.ts` the adapter's view of the switch.
- T3 `settings` applies the settings migrations on PostgreSQL.
- T3 `application` applies migration `0017-cross-posts`, checks the grants
  of the runtime role and runs a channel named in words up to the send: the
  buttons, the card after one press, nothing sent before **Post** and no
  stored or logged action token. For several channels it covers the rows on
  PostgreSQL from the window to the sends, a save against a **Post**, a
  repeated call, one claim per channel, the longest card with 80 channels, a
  described set from the list to the sends and the notices
  after a stop and a restart. T3 `tools` searches channels through the CLI
  runtime and the egress proxy against a synthetic Slack.
- The model stub's `STUB_CROSS_POST <#C…>… <text>` directive calls the tool.
  No stub or gateway scenario cross-posts: it would post outside the
  registered test channel. The [live test rules](live-test-rules.md) allow
  a manual check instead, from the test channel to the operator-designated
  `E2E_SLACK_CROSS_POST_CHANNEL_ID` and `E2E_SLACK_CROSS_POST_CHANNEL_ID_2`,
  after a person's own **Post** click.
  That check passed on 2026-12-17 with the per-channel switch of the time.
  Live acceptance of the workspace switch, of the channels offered for a
  name, of several channels and of a described set is BLOCKED until it passes
  again.
