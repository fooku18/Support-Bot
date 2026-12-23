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
- **IMP-14** The model requests with time, channel, thread, person, outcome, tokens and cost, so that usage does not start at zero. The cost of each day, channel, model and run is what it was. A cost that was unknown stays unknown; a request that the provider refused cost nothing, as here.

## What does not
- **IMP-15** Whatever the old store holds comes over or is named in the report with its number and the reason: every table, and every record of a workspace or channel that was removed.
- **IMP-16** A connection of a kind this version does not have, or with a setting it refuses, does not come over. The report names it, the reason and the channels that used it.
- **IMP-17** A credential that does not open although others do was stored with an earlier key, for another owner, or is damaged. Its workspace or connection comes over without it, and the report says to install the app again or to enter the credential.
- **IMP-18** A model the deployment does not offer comes over and is named, see UIX-22. A schedule whose pattern means nothing here comes over switched off and is named with the pattern.
- **IMP-19** The report says that a channel shared with another organization waits for one confirmation by an administrator (ACC-11), and how to give it, because the old store does not know which ones are.
- **IMP-25** A note, a list of trusted bots, a connection, a webhook or an API token that is damaged does not come over. The report names each one, and everything else comes.

## Failures
- **IMP-20** A database that is not empty is refused, and the message names what is in it. So is one that a server works on, and one whose schema is not current.
- **IMP-21** An old store that lacks a migration of the last TypeScript version is refused, and the message says which version to start first. One with later migrations comes over, and the report names them.
- **IMP-22** When no credential opens, the key is wrong, and nothing is imported.
- **IMP-23** A source that is missing, named twice or no old store is refused with what to set.
- **IMP-26** For PostgreSQL a role that may only read is enough. A table it may not read stops the import and is named, whatever the table holds.

## Limits
- **IMP-24** A year of a busy deployment, 200,000 model requests and 100,000 changes, takes less than two minutes.

## Later capabilities
Their settings are in the old store already. Until they have a place here the report
says so for each (IMP-15); the function that takes them over belongs into
`internal/settings/legacy`, one for each kind of record.

| Old tables | Comes with |
| --- | --- |
| `skills`, `channel_skills` | skills |
| `workspace_budgets`, `channel_budgets` | budgets |
| `mcp_servers`, `mcp_server_credentials`, `mcp_reviewed_inventory`, `channel_mcp_servers`, `workspace_mcp_limits`, `channel_mcp_limits`, `mcp_usage`, `mcp_settings` | mcp |
| `tool_instances` of the kinds `webSearch` and `webFetch` | web; nothing to do here, the kinds are known as soon as they exist |

## Dropped
- Conversations, runs, plans, checkouts, mutes and follow-ups. They are in another database, in the form of another program. The bot reads a thread from Slack again when somebody mentions it there, and an open merge request stays in GitLab.
- Votes on answers. Each belongs to an answer of the old version, which does not come over.
- Sessions. Everybody signs in once more.
- The compiled configurations. Nothing reads them here.
- Tokens that a request read from the provider's cache. The old store never had them.
- Columns that no page showed or that this version finds out itself: when a row was written last, the version of a credential, of the notes and of the configuration behind a change, whether the bot is a member of a channel, the account that set up a webhook or a schedule (the record of changes says it), the connection, instance and attempt of a model request, and the amount that a gateway billed for it.
- What was requested through Mastra Studio. It did not count for the figures or a budget.
- An import into a database that is in use, or a second one that adds what changed since. Settings would need rules for who wins; an empty database needs none.
