# Settings

What an administrator or a channel member decides: which workspaces and channels
the bot serves, how it answers there, and which services it may use. This part
is about the settings themselves; pages, API and accounts build on it.

## Workspaces
- **SET-1** Pairing a workspace stores its bot token. Pairing it again replaces the token and keeps every other setting.
- **SET-40** What the bot token may do is what Slack said last: every answer of Slack names the scopes of the token. So a scope that the app got or lost on Slack's own pages counts without **Add to Slack**, for cross-posts (XPO-13), the search (SLT-8), the check of the Slack connection (SLT-21) and the settings pages (UIX-50), also when the list came with an import.
- **SET-41** The known scopes stay when Slack does not answer or names none.
- **SET-42** An answer of Slack to a token that was replaced meanwhile does not change the known scopes.
- **SET-2** Removing a workspace removes its channels, connections and credentials.
- **SET-3** A workspace has defaults: instructions, model, planning model, coding model and effort. A channel uses each of them until it sets its own.
- **SET-4** The model reads the workspace's instructions and then the channel's own, both with every request. For [direct messages](direct.md) their shared instructions take the place of those of the channel (DIR-16).
- **SET-5** A trusted bot counts as a sender in the channels listed for it, or in all channels of the workspace. The bot itself cannot be one.
- **SET-6** Cross-posting is off until an administrator turns it on for the workspace, and never holds for a private channel.

## Channels
- **SET-7** Inviting the bot turns the channel on, also one that was turned off before. The bot says so once, thanks the inviter and explains how to use it, with a link to the tools of the channel when the settings pages have a public address.
- **SET-33** That message says that a new channel starts with the tools the administrators give to new channels.
- **SET-34** That message points to `!help` for what else there is.
- **SET-8** A channel that is turned on for the first time starts with the workspace's oldest enabled connection of each kind, and with the MCP servers that new channels get (MCP-35). It is never seen on without them.
- **SET-9** A channel with saved settings keeps exactly its tools when it is turned off and on again.
- **SET-10** An invitation never turns on a channel that is shared beyond the workspace; the bot says that an administrator has to. Such a channel starts without tools, because outsiders are in it.
- **SET-11** A mention that invites the bot is answered, whichever of the two events Slack delivers first.
- **SET-12** A channel answers follow-ups in its threads without a mention unless it turns that off, and new messages without a mention only if it turns that on.
- **SET-13** Resetting a channel deletes its settings. Turned on again, it starts like a new one.
- **SET-27** A channel can be marked as a test channel, so that its use is left out of the figures. The bot works there like anywhere else, only without operational notes, and the mark stays when the channel is turned off and on.

## Connections
- **SET-14** A connection belongs to one workspace and has a kind, a label, a note for the assistant, the settings of its kind and a credential. What does not fit the kind is refused with a message that says what to enter.
- **SET-15** A credential is stored encrypted, for this one connection. Nothing that lists or describes a connection contains it.
- **SET-16** Saving a connection without a credential keeps the stored one. Saving a part of its settings keeps the others.
- **SET-17** A channel has at most one connection of each kind, an enabled one of its own workspace. Assigning another one replaces it. Only of MCP servers it can have several (MCP-34).
- **SET-18** A connection that a channel uses cannot be deleted; the message names the channels.
- **SET-19** A connection shows whether its service accepted it, and why not. A changed setting or credential makes that unknown again, and so does pairing the workspace again for a connection that uses its bot token. A check that began before the change does not count.
- **SET-26** A connection whose credential is lost or no longer opens can still be turned off and renamed. It works again after its credential is entered again.

## Changes
- **SET-20** Every change is recorded with who made it, what changed from what to what, and when, together with the change itself. A save that changes nothing records nothing.
- **SET-21** No record of a change contains a credential, also not one that somebody typed into a text. Of a changed credential it says only that it changed.
- **SET-22** A change of a channel's settings that was made on older settings is refused and changes nothing, so nobody overwrites a colleague unseen.

## Ignored bots
- **SET-35** When an untrusted bot posts in an enabled channel (a new message where new threads are on, a reply in a thread the bot takes part in, or a mention), the bot records its bot ID, sanitized name, message time and a best-effort count for that channel. It does so asynchronously, without extra database round trips or failure paths before the event is acknowledged. It never stores message text, its own bot ID, or events from disabled channels.
- **SET-36** At most 20 ignored bots are kept per channel; the one seen longest ago goes first.
- **SET-37** The record of an ignored bot expires 30 days after it was last seen. From then on it is not shown, a fresh sighting starts it again with the count 1 and the new name, and the hourly cleanup deletes it. It also goes when the channel is reset or the workspace is removed.
- **SET-38** Trusting a bot for a channel or the workspace removes its ignored-bot records for those channels. Trusting a bot from a channel keeps the other channels where it is already trusted, and is recorded like every change (SET-20).
- **SET-39** Ending the trust in a bot from a channel keeps its trust in other channels, and changes nothing for a bot that is trusted in all channels. A bot without a channel left is no longer among the trusted ones. It is recorded like every change (SET-20).

## Limits
- **SET-23** Instructions have at most 4,000 characters, a label 80, a note 500 on one line, that of an MCP server more (MCP-50), and a workspace trusts at most 100 bots.
- **SET-24** A model has to be one the deployment offers, and an effort one of `low`, `medium`, `high`, `xhigh` and `max`.
- **SET-25** A mention in a channel that is off waits at most 3 seconds for the invitation to arrive.

## Dropped
- Numbered versions of the configuration. Every request reads the settings themselves; the record of changes says who changed what.
- The address of Slack, Cloudflare, Optimizely and Opsgenie as a setting. There is only one value to enter.
- A note whether the bot is a member of a channel. Slack is asked when it matters.
