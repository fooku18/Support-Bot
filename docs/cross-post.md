# Cross-post a summary to another channel

In a thread of a public channel, a requester can ask the assistant to share a
summary in another public channel of the workspace, for example to tell
another team about an issue found here. The assistant writes the summary and
shows it on a card in the thread. It posts the summary as a new message in the
other channel only after the requester presses **Post**. The tool is
`slack_cross_post`.

## Turn it on

Cross-posting is off for every channel. An administrator turns it on per
source channel in Application Settings: open **Workspaces → workspace →
Channels**, open the channel and press **Turn on** under **Cross-posting** on
its **Settings** tab. The REST API offers the same toggle as
`PUT /api/installations/<team>/channels/<channel>/cross-post` with
`{"crossPost": true}`. Members who are not administrators see the state but
cannot change it. The audit log records each change as `channel.crossPost`.
Forgetting the channel drops the toggle.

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

1. In a thread of the turned-on channel, mention the assistant and name the
   destination with Slack's `#channel` autocomplete, for example
   "@Support Agent post a short summary of this in #incidents". The channel
   has to appear as a channel reference somewhere in the thread. The
   assistant never guesses a channel from a bare name and does not search
   the channel list.
2. The assistant shows a card with the destination, the exact message, the
   attribution line, the requester and a link to the source thread. The
   message is shown as preformatted text, character for character: a code
   block, a table or a mention in it looks on the card as it is sent.
3. The requester presses **Post**. The message goes out once, as a new
   top-level message in the destination, and the assistant replies in the
   thread with a link to it. **Cancel**, a typed reply (also `continue Post`)
   or another person's click posts nothing.

`@Support Agent help` names the feature in a channel where it is on.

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

Both the card and the send check, fresh each time:

- **The toggle.** It is on for the source channel. Turning it off between the
  card and the click stops the send.
- **The source.** A public channel of this workspace that the bot is a member
  of, with a thread link the bot can get.
- **The requester.** A full member of the workspace who is a member of the
  source channel. Guests, deactivated accounts and bots are refused. The tool
  is offered only in a person's own request, not to a bot sender, a webhook
  or schedule run, a fix run or the read-only turn after a stop.
- **The destination.** A public channel of this workspace that is named in
  the thread, is not the source channel, is not archived, is not read-only,
  is not shared with another organization (Slack Connect, organization-wide
  or a pending invitation) and is not the workspace's general channel.
  Private channels, direct messages and unknown channels all get the same
  refusal, so a refusal does not reveal a private channel.

`conversations.info` reports an archived (`is_archived`), read-only
(`is_read_only`) or general (`is_general`) channel, so these are refused
before the card and again before the send. Other posting restrictions, such
as an admin's posting permissions or a thread-only channel, are not on
`conversations.info`: Slack refuses the post itself (`restricted_action*`),
and the requester gets the same refusal as for an unavailable channel.
Nothing is posted in either case.

## Exactly once

The agent stores each card in `native_agents.cross_posts`, keyed by its run
and tool call, with the frozen text, a SHA-256 digest of it and an operation
ID. Before it calls Slack, it claims the row from `prepared` to `claimed` in
one statement. A second click, a replay or a restart finds the claim and
returns the stored outcome:

| Outcome     | Meaning                                                                                                  |
| ----------- | -------------------------------------------------------------------------------------------------------- |
| `prepared`  | The card waits for the requester.                                                                        |
| `claimed`   | The send started. A crash here is never retried: the message may or may not be posted.                   |
| `sent`      | Slack confirmed the message; the row keeps its timestamp, also when its link lookup fails or is slow.    |
| `failed`    | Nothing was posted: the requester declined, or a check or Slack refused it definitely.                   |
| `uncertain` | Slack did not confirm the send (a timeout or a server error). The assistant asks the requester to check. |

The message carries the operation ID in its Slack metadata
(`support_agent_cross_post`). The runtime never deletes a row. After Slack
confirms the post, the link to it is looked up on the bounded transport for
at most 5 seconds; without it the outcome is still `sent`, never resent.

## Logs

Each step writes one line without the message text:

```text
cross_post outcome=sent run_id=… tool_call_id=… source=C0123456789 destination=C0123456789 requester=U0123456789 ts=…
```

The outcomes are `prepared`, `declined`, `refused` (before the card),
`failed`, `sent` and `uncertain`, with a `reason` code where one applies.

## The bot's own membership

Every other posting path (answers, status messages, merge request status,
files, channel command receipts, thread command confirmations, re-answer
offers, welcome messages, digest, budget and busy replies, webhook and
schedule posts) requires the bot to be a
current member of the channel. After the bot is removed from a channel, it posts nothing
there. Only the cross-post destination waives membership, and only with
`chat:write.public`.

## Checks

- T1 `npm test --workspace @support-agent/slack -- test/native-cross-post.test.ts`
  covers neutralization (nested mentions too), the prepare and send checks,
  the toggle, the destination named in the thread, a read-only destination,
  the missing scope, the message format, a tampered payload, a destination
  that changed visibility, restricted and uncertain sends, a slow link
  lookup after a confirmed send, and the bot-removal refusals of other
  posting paths. `test/channel-commands.test.ts` and
  `test/native-channel-commands.test.ts` cover the receipts, thread command
  confirmations, re-answer offers and welcomes in a channel the bot left.
- T1 `npm test --workspace @support-agent/agent -- test/application/slack-cross-post.test.ts`
  covers the card (a fenced code block shown verbatim), the send of the
  frozen text once, a duplicate click,
  a typed reply, a foreign or stale click, Cancel, the toggle turned off
  after the card, a lost authority, a crash after the claim and uncertain
  sends.
- T1 `npm test --workspace @support-agent/admin -- test/app.test.ts -t "cross-posting"`
  covers the toggle, its API, the audit and the compiled document.
- T3 `application` applies migration `0017-cross-posts` and checks the grants
  of the runtime role.
- The model stub's `STUB_CROSS_POST <#C…> <text>` directive calls the tool.
  No stub or gateway scenario cross-posts: it would post outside the
  registered test channel. The [live test rules](live-test-rules.md) allow
  one manual check instead, from the test channel to the operator-designated
  `E2E_SLACK_CROSS_POST_CHANNEL_ID`, after a person's own **Post** click.
  Live acceptance is BLOCKED until that check passes.
