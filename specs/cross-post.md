# Cross-post

A thread has found something other teams should know. The requester asks the bot
to share a summary in one or more other public channels, sees the exact message
and every channel on a card, and presses Post once for all of them.

An administrator turns cross-posting on for a whole workspace; it is off at
first. "The source" is the channel of the thread, "a destination" one of the others.

## Behaviour
- **XPO-1** The card in the thread shows the destination, the exact message character for character, the requester and a link to the thread, with the buttons Post and Cancel.
- **XPO-21** A request for several channels gets one card. It says how many channels get the message, and which.
- **XPO-22** Channels that are not allowed stand on that card under "Not possible in", each only as its reference and with the reason. When none is allowed, there is no card, and the model gets the reason for each.
- **XPO-2** After the requester pressed Post, the message goes out as a new message in every destination, and the model gets a link to each for its answer.
- **XPO-3** What is posted is what the card showed, whatever the model writes later.
- **XPO-4** Cancel, a typed answer and somebody else's click post nothing. Neither does a button of an earlier card. The model learns that an answer which adds a channel or changes the text needs a new card.
- **XPO-23** A card with at least two channels has the button Change channels. It opens a window with a tick for each, for the requester alone. Save shows the ticked ones on the card, and as long as the card waits, a channel that was taken off can be ticked again. The window needs at least one tick and adds no channel.
- **XPO-24** Post sends to the channels that the pressed card showed. When others were saved since, because Slack had not changed the card yet, nothing is posted: the card is shown again as it was saved, and the requester is asked to check it and to press again.
- **XPO-25** The model gets the outcome of every channel of the card, to repeat it: where the message is, where it is not and why, and where Slack did not confirm it. A channel that the requester took off is not among them.
- **XPO-5** The message ends with "Shared at the request of @requester from a thread in #source", where "a thread" is a link. It notifies nobody else: mentions of people and groups become plain names, and `@here`, `@channel` and `@everyone` call nobody, however they are written or nested.
- **XPO-6** A destination is a channel that is referred to with `#` in the thread, or one of a described set (XPO-26). The bot never picks one itself from a name. When one of several is not referred to, there is no card for any.
- **XPO-17** When the request names a channel only in words, the bot searches Slack for public channels with them and asks the requester which one is meant, with a button for each of up to three, also when only one matches. A name in capitals such as CRM is words too, and no channel ID. The question refers to the channels, so the chosen one counts as named in the thread. The press posts nothing: it leads to the card (XPO-1), together with the channels that the request referred to. With two or more channels in words nothing is searched, and the requester is asked for references.
- **XPO-34** When the request names a team and no channel, the model is told to pass the words for it as in XPO-17, also when the bot named a channel for that team before. A channel that the bot named is taken when the request refers to it, such as with "post it there".
- **XPO-18** Offered are only channels that a cross-post from this thread may go to (XPO-8, XPO-13), with the names they have now. One that may not is left out and never named, and so is one of another workspace.
- **XPO-26** A request can describe the channels, such as "all channels that are not alert channels and where you are a member". For that the model has `slack_member_channels`, the list of the public channels the bot is in, with names, topics and purposes, but without channels shared with another organization, the general channel and the source. It passes those that fit, and the requester checks them on the card, which says what such a set never has. A channel that is not in a new list refuses the whole set before the card, and gets nothing at the post.
- **XPO-7** The switch, the source, the requester and the destination are checked before channels are offered or listed, before the card and again right before the post. The switch is looked at once more after that, so nothing is posted when somebody turned it off meanwhile. When one of the first three does not pass, no search runs.
- **XPO-8** A destination is a public channel of this workspace alone. A private channel, a direct message, an unknown, an archived and a read-only channel get the same refusal, so that a refusal names no private channel. A channel shared with another organization, the general channel and the source itself are refused as well.
- **XPO-9** The source is a public channel of this workspace alone, and the requester a full member of the workspace who is in it. Once somebody else has corrected the request or answered a question of it, the model has no list of channels any more (CTL-41).
- **XPO-10** The model has the tools only in a request that mentions the bot, in a public channel of a workspace that has cross-posting on, and not right after a request that stopped without an answer.

## Failures
- **XPO-11** The message goes out at most once to each channel. When Slack does not confirm it, or the bot stops during the post, nobody posts it there again: the requester is asked to look into that channel. After a restart the channels that were not reached yet still get it.
- **XPO-12** When a check or Slack refuses, nothing is posted, and the requester learns why and what to change. One channel that fails does not keep the message from the others.
- **XPO-28** When Slack asks to wait at most 20 seconds, the bot waits once for each channel, checks everything again and posts. After a longer or a second wait the channel is named as not reached.
- **XPO-29** A stop ends the posts after the one that is under way. A channel that is only being checked gets nothing any more. When no channel was left, the next request in the thread knows what became of the message. The notice of a request that ended without an answer names every channel that may already have the message.
- **XPO-27** The list of the bot's channels is complete or refused. When a page fails or lacks what the checks need, or when reading takes more than 30 seconds, there is neither a list nor a card, and the requester is asked to try again.
- **XPO-13** A destination does not need the bot as a member when the app has the scope `chat:write.public` (SET-40). Without the scope the answer says how to add it or to invite the bot.
- **XPO-14** When Slack gives no link to the new message within 5 seconds, it counts as posted, without a link.
- **XPO-19** The search for channels needs what the search for messages needs (SLT-8). Without it, when it fails and when it finds nothing to offer, the requester is asked to pick the channel with `#`.

## Limits
- **XPO-15** The message has at most 2,000 characters with the line about its origin. A longer one is refused, never cut.
- **XPO-30** One request takes at most 80 channels. More are refused with both numbers, never cut, so that the requester chooses.
- **XPO-31** Slack allows only so many requests in a minute. So between the posts of one request the checks of the source and the requester count for 10 seconds, never those of the card. More than 20 channels, and a described set, are checked against the list of the bot's channels, which counts as long; only a channel that the bot is not in is looked at alone. For more than 20 no links are read. The switch is looked at before every post.
- **XPO-32** No further post begins when the request has less than a minute left, because the answer needs time too. The channels that were not reached are named.
- **XPO-16** The log has one line for each offer of channels, list, card, refusal, saved choice and post, with the channel and the requester and without the text. With several channels, a card and a post have a line for each. The line for an offer has no destination, because nobody has chosen one yet.
- **XPO-20** One request looks at the first 10 channels that Slack finds. A name is cut to the 75 characters that Slack allows on a button, and of two channels with the same label the first is offered.
- **XPO-33** A list of channels that is too long for the model loses the ends of topics and purposes first, and says so. When the names alone are too long, it is refused, because a part of it would look like all of it.

## Dropped
- A private note when Slack does not take the change of a card at once. The bot changes it as soon as Slack does, and until then its Post says that the channels are others now (XPO-24).
- Giving up the channels that a restart interrupted. The requester confirmed them, so they get the message after it (XPO-11) instead of a new card.
- Refusing a Save that lacks a group of ticks. Slack sends every group of the window, and the card shows the result before anything is posted.
