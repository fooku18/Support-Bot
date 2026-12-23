# Cross-post

A thread has found something another team should know. The requester asks the bot
to share a summary in another public channel, sees the exact message on a card,
and presses Post.

An administrator turns cross-posting on for a whole workspace; it is off at
first. "The source" is the channel of the thread, "the destination" the other one.

## Behaviour
- **XPO-1** The card in the thread shows the destination, the exact message character for character, the requester and a link to the thread, with the buttons Post and Cancel.
- **XPO-2** After the requester pressed Post, the message goes out as a new message in the destination, and the model gets a link to it for its answer.
- **XPO-3** What is posted is what the card showed, whatever the model writes later.
- **XPO-4** Cancel, a typed answer and somebody else's click post nothing. Neither does a button of an earlier card.
- **XPO-5** The message ends with "Shared at the request of @requester from a thread in #source", where "a thread" is a link. It notifies nobody else: mentions of people and groups become plain names, and `@here`, `@channel` and `@everyone` call nobody, however they are written or nested.
- **XPO-6** The destination is a channel that somebody referred to with `#` in the thread. The bot does not guess from a name.
- **XPO-7** The switch, the source, the requester and the destination are checked before the card and again right before the post.
- **XPO-8** A destination is a public channel of this workspace alone. A private channel, a direct message, an unknown, an archived and a read-only channel get the same refusal, so that a refusal names no private channel. A channel shared with another organization, the general channel and the source itself are refused as well.
- **XPO-9** The source is a public channel of this workspace alone, and the requester a full member of the workspace who is in it.
- **XPO-10** The model has the tool only in a request that mentions the bot, in a public channel of a workspace that has cross-posting on, and not right after a request that stopped without an answer.

## Failures
- **XPO-11** The message goes out at most once. When Slack does not confirm it, or the bot stops during the post, nobody posts it again: the requester is asked to look into the destination.
- **XPO-12** When a check or Slack refuses, nothing is posted, and the requester learns why and what to change.
- **XPO-13** The destination does not need the bot as a member when the app has the scope `chat:write.public`. Without the scope the answer says how to add it or to invite the bot.
- **XPO-14** When Slack gives no link to the new message within 5 seconds, it counts as posted, without a link.

## Limits
- **XPO-15** The message has at most 2,000 characters with the line about its origin. A longer one is refused, never cut.
- **XPO-16** The log has one line for each card, refusal and post, with the channels and the requester and without the text.

## Dropped
- A table of all cards with a hash of each text. The card is stored with its question, and the post with its outcome.
