# Import

An operator moves to this version once and wants to enter nothing again. The
settings of the TypeScript version come over from its PostgreSQL database or its
SQLite file into an empty database of this version, credentials included.

"The old store" is that database or file. What an operator sets and runs is in
[operations](../docs/operations.md#import-from-the-typescript-version).

## Running it
- **IMP-1** `lumi import` reads the old store from PostgreSQL when `ADMIN_DATABASE_URL` is set, or from the SQLite file that `ADMIN_DB` names, and opens its credentials with `ADMIN_STORE_KEY`. It changes nothing there and sees one state of it, also while the TypeScript version still works.
- **IMP-2** `lumi import --dry-run` does the same work, prints the same report and leaves nothing behind.
- **IMP-3** The report has three parts: what comes over, what does not and why, and what somebody has to do afterwards. No credential, password hash or token stands in it, also none that somebody typed into a text.
- **IMP-4** The import happens whole or not at all. One that fails or is cut off leaves the database empty and can be run again.
- **IMP-5** A second run changes nothing and says when the first one was. That is a success, so that a job which runs twice does no harm.

## What comes over
- **IMP-6** Workspaces with their bot token, defaults, trusted bots and the switch for cross-posting.
- **IMP-7** Channels with their state, own instructions, models and effort, when they answer without a mention, and the mark of a test channel.
- **IMP-8** Connections with label, note, settings, state and credential, and the channels that use each. A credential is encrypted again, with the key of this version. The age of a connection stays, because a new channel starts with the oldest ones (SET-8).
- **IMP-9** The notes of a channel with their numbers, who confirmed them and when. A number that was deleted there is not given again.
- **IMP-10** Webhooks keep their address: a sender goes on with the one it has. Schedules keep their next time.
- **IMP-11** Accounts with their role and state. A password works as before, and so does single sign-on. An API token works as before; a second one with the same name gets a number, because names are unique here.
- **IMP-12** Written feedback, also of a channel that was reset.
- **IMP-13** The record of changes with who, when and what, below the entry of the import itself. Left out are entries that only the old services needed: which one read a credential, the state of a connection, the compiled configuration.
- **IMP-14** The model requests with time, channel, thread, person, outcome, tokens and cost, so that usage does not start at zero. The cost of each day, channel, model and run is what it was. A cost that was unknown stays unknown; a request that the provider refused cost nothing, as here. Requests of the coding mode that an earlier TypeScript version had are among them, because they counted for its budgets.
- **IMP-27** Skills, those of a channel too, with their state and revision, and which channels chose one.
- **IMP-28** The monthly budgets of workspaces and channels. What the old version spent this month counts (BUD-2).
- **IMP-29** MCP servers, like other connections (IMP-8), with their tool permissions, the tools that are new since the last save (MCP-16), the sentences under **When to use** and the switches **Give to new channels** and **Channel members can add this server**. The second one is off when the old store is from before it. A selected tool needs no new review as long as the server offers it unchanged (MCP-15), also when the old version had no list of the server at the end. A server signs in as before, with its token or its client ID and secret. Until it has listed its tools here, none of them is offered, and the model reads why.
- **IMP-30** The daily limits of MCP tools, and the calls that were made: those of today go on counting.

## What does not
- **IMP-15** Whatever the old store holds comes over or is named in the report with its number and the reason: every table, and every record of a workspace or channel that was removed. The report also names what the other database of the TypeScript version keeps, because the import never reads that one.
- **IMP-16** A connection of a kind this version does not have, or with a setting it refuses, does not come over. The report names it, the reason and the channels that used it.
- **IMP-17** A credential that does not open although others do was stored with an earlier key, for another owner, or is damaged. Its workspace or connection comes over without it, and the report says to install the app again or to enter the credential. An MCP server without its credential does not take the other servers of a channel along (MCP-39).
- **IMP-18** A model the deployment does not offer comes over and is named, see UIX-22. A schedule whose pattern means nothing here comes over switched off and is named with the pattern.
- **IMP-19** The report says that a channel shared with another organization waits for one confirmation by an administrator (ACC-11), and how to give it, because the old store does not know which ones are.
- **IMP-31** When the switch for all remote MCP servers was off, they come over turned off, and the report says so. Otherwise the import would open what an administrator had closed.
- **IMP-32** Only the 16 oldest MCP servers of a workspace keep **Give to new channels**, because a new channel gets no more (MCP-35). The report names the others.
- **IMP-25** A note, a list of trusted bots, a connection, a webhook or an API token that is damaged does not come over. The report names each one, and everything else comes.

## Failures
- **IMP-20** A database that is not empty is refused, and the message names what is in it. So is one that a server works on, and one whose schema is not current.
- **IMP-21** An old store that lacks a migration of the last TypeScript version is refused, and the message says which version to start first. One with later migrations comes over, and the report names those this version does not know.
- **IMP-22** When no credential opens, the key is wrong, and nothing is imported.
- **IMP-23** A source that is missing, named twice or no old store is refused with what to set.
- **IMP-26** For PostgreSQL a role that may only read is enough. A table it may not read stops the import and is named, whatever the table holds.

## Limits
- **IMP-24** A year of a busy deployment, 200,000 model requests and 100,000 changes, takes less than two minutes.

## Dropped
- Conversations, runs, plans, checkouts and mutes. The bot reads a thread from Slack again when somebody mentions it there, and goes on from what stands in it. A mute is set again with `!mute`.
- Follow-ups. On the day of the [cutover](../docs/cutover.md#on-the-day) the operator lists the open ones with their threads and times, so that people can ask for them again.
- Following the merge requests of the old version. They are finished or closed [before the day](../docs/cutover.md#before-the-day). One that stays open is an ordinary merge request in GitLab, and a new thread opens a new one.
- Votes on answers. They say how good the answers of the old version were, and the list of voted answers fills again with those of this one.
- Webhook deliveries that wait. The old version has to work them off before it stops; the report counts them.
- Results of checks. The server checks every connection when it starts.
- Sessions, failed sign-ins and installation links. Everybody signs in once more.
- Forms and buttons that are open in Slack, and the replies to commands that were handled. Whoever needs one sends the command again.
- The switch for cross-posting of a single channel. The switch of the workspace had taken its place in the old version already.
- Costs of whole runs. They are older than the record of model requests, and no page showed them any more.
- The compiled configurations. Nothing reads them here.
- Tokens that a request read from the provider's cache. The old store never had them.
- Columns that no page showed or that this version finds out itself: when a row was written last, when a note or a skill was written first, the single trusted bot from before there was a list, the version of a credential, of an MCP server, of the notes and of the configuration behind a change, whether the bot is a member of a channel, who set up a webhook, a schedule, a skill or an MCP server (the record of changes says it), the connection, instance, attempt and place in its run of a model request, when its record arrived, and the amount that a gateway billed for it.
- What was requested through Mastra Studio. It did not count for the figures or a budget.
- An import into a database that is in use, or a second one that adds what changed since. Settings would need rules for who wins; an empty database needs none.
