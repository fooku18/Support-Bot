# Settings

What an administrator or a channel member decides: which workspaces and channels
the bot serves, how it answers there, and which services it may use. This part
is about the settings themselves; pages, API and accounts build on it.

## Workspaces
- **SET-1** Pairing a workspace stores its bot token. Pairing it again replaces the token and keeps every other setting.
- **SET-2** Removing a workspace removes its channels, connections and credentials.
- **SET-3** A workspace has defaults: instructions, model, planning model, coding model and effort. A channel uses each of them until it sets its own.
- **SET-4** The model reads the workspace's instructions and then the channel's own, both with every request.
- **SET-5** A trusted bot counts as a sender in the channels listed for it, or in all channels of the workspace. The bot itself cannot be one.
- **SET-6** Cross-posting is off until an administrator turns it on for the workspace, and never holds for a private channel.

## Channels
- **SET-7** Inviting the bot turns the channel on, also one that was turned off before. The bot says so once, thanks the inviter and explains how to use it, with a link to the tools of the channel when the settings pages have a public address.
- **SET-8** A channel that is turned on for the first time starts with the workspace's oldest enabled connection of each kind, and with the MCP servers that new channels get (MCP-35). It is never seen on without them.
- **SET-9** A channel with saved settings keeps exactly its tools when it is turned off and on again.
- **SET-10** An invitation never turns on a channel that is shared beyond the workspace; the bot says that an administrator has to. Such a channel starts without tools, because outsiders are in it.
- **SET-11** A mention that invites the bot is answered, whichever of the two events Slack delivers first.
- **SET-12** A channel answers follow-ups in its threads without a mention unless it turns that off, and new messages without a mention only if it turns that on.
- **SET-13** Resetting a channel deletes its settings. Turned on again, it starts like a new one.
- **SET-27** A channel can be marked as a test channel, so that its use is left out of the figures. The bot works there like anywhere else, and the mark stays when the channel is turned off and on.

## Connections
- **SET-14** A connection belongs to one workspace and has a kind, a label, a note for the assistant, the settings of its kind and a credential. What does not fit the kind is refused with a message that says what to enter.
- **SET-15** A credential is stored encrypted, for this one connection. Nothing that lists or describes a connection contains it.
- **SET-16** Saving a connection without a credential keeps the stored one. Saving a part of its settings keeps the others.
- **SET-17** A channel has at most one connection of each kind, an enabled one of its own workspace. Assigning another one replaces it. Only of MCP servers it can have several (MCP-34).
- **SET-18** A connection that a channel uses cannot be deleted; the message names the channels.
- **SET-19** A connection shows whether its service accepted it, and why not. A changed setting or credential makes that unknown again, and so does pairing the workspace again for a connection that uses its bot token. A check that began before the change does not count.
- **SET-26** A connection whose credential is lost or no longer opens can still be turned off and renamed. It works again after its credential is entered again.
- **SET-28** A connection remembers, also after a restart, when it was last used and in which channel. A call of one of its tools counts, also one that fails or that a script makes. A check (SET-19) does not. When the use cannot be stored, the tool runs all the same and the log says so.
- **SET-30** A web search of the model counts as a use of the connection that allows it.
- **SET-31** Work on code counts as a use of the channel's GitLab connection.
- **SET-32** A call to a remote MCP server counts for this server. One that is refused before it is sent does not.

## Changes
- **SET-20** Every change is recorded with who made it, what changed from what to what, and when, together with the change itself. A save that changes nothing records nothing.
- **SET-21** No record of a change contains a credential, also not one that somebody typed into a text. Of a changed credential it says only that it changed.
- **SET-22** A change of a channel's settings that was made on older settings is refused and changes nothing, so nobody overwrites a colleague unseen.

## Limits
- **SET-23** Instructions have at most 4,000 characters, a label 64, a note 500, and a workspace trusts at most 100 bots.
- **SET-24** A model has to be one the deployment offers, and an effort one of `low`, `medium`, `high`, `xhigh` and `max`.
- **SET-25** A mention in a channel that is off waits at most 3 seconds for the invitation to arrive.
- **SET-29** The last use of a connection is stored to the minute, and written only when the minute or the channel is another one, so that a script with many reads does not write at each.

## Dropped
- The numbered, compiled configuration and its history. Every request reads the settings themselves; the record of changes says who changed what.
- Turning a channel on without tools when its default tools do not fit. Nothing limits them any more, so that cannot happen.
- Fixed addresses as a setting of Slack, Cloudflare, Optimizely and Opsgenie connections. There was only one value to enter.
- A note whether the bot is a member of a channel. Slack is asked when it matters.
