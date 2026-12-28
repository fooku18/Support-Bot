# Application settings and Mastra Studio

Use **Application settings** to control who can use the bot and which connected
services are available. Use **Mastra Studio** to try the shared agent and inspect their
execution, metrics, traces and logs.

| Task                                                                        | Where                                                             |
| --------------------------------------------------------------------------- | ----------------------------------------------------------------- |
| Pair a Slack workspace; enable channels                                     | Application settings                                              |
| Configure service instances and their credentials                           | Application settings                                              |
| Assign tools or skills to a channel                                         | Application settings                                              |
| Manage reusable workspace skills                                            | Application settings                                              |
| Set a channel's model, additional instructions or answers without a mention | Application settings, or `@Support Agent !config` where permitted |
| Inspect configuration changes, usage and estimated cost                     | Application settings                                              |
| Let another system wake the bot in a channel with a webhook                 | Application settings                                              |
| Try the agent, answer an agent question                                     | Mastra Studio                                                     |
| Inspect execution timing, token usage, traces and safe logs                 | Mastra Studio                                                     |

The settings service remains the source of channel authorization and service
bindings. Studio uses those same settings; it does not grant extra permissions
or own another copy of the configuration. Credentials stay in the settings
store and credential-owning integrations. They are not entered into agent
instructions or exposed in Studio telemetry.

## Sign in

Administrators sign in with a password account (name and password) or with
single sign-on. They manage everything, including accounts, API tokens, tool
connections and MCP servers. Create the first password account with
`node apps/admin/dist/cli.js create-admin <name>` inside the settings container.

With single sign-on configured, the sign-in page also offers **Sign in with
single sign-on**. The first sign-in of a verified email in one of the allowed
domains creates a member account; each sign-in lasts 12 hours. Members turn
channels on and off and change channel tools, channel skills, channel settings and webhooks.
In their own Slack channels they also add and remove [trusted bots](#trusted-bots) and
the MCP servers an administrator opened with **Channel members can add this server**,
unless they are Slack guests.
Their changes appear in the audit log as `sso:<email>`. Accounts, API tokens,
tool connections, MCP servers, the assignment of all other MCP servers to channels, the
daily call limits of MCP tools, the workspace skill library, the workspace defaults, bots trusted in all channels,
removing a workspace and resetting a saved channel stay with administrators; the
settings service refuses those changes from members and guests with `403`.
Bearer API tokens (which only administrators can create) act with administrator authority across all `/api/*` routes, including workspace skills.

**Accounts** lists every account with its sign-in method and last sign-in. An
administrator makes a single sign-on account an admin or a member again, and
disables or enables any account but their own. A change applies from the
account's next request, and a disabled account cannot sign in. To make the first
single sign-on admin, sign in with a password account and choose **Make admin**.

Set `ADMIN_PASSWORD_LOGIN=false` to turn password sign-in off once a single
sign-on admin exists. The sign-in page then offers only single sign-on, and
signed-in password accounts are signed out. It requires the `ADMIN_OIDC_*`
variables. To get back in without single sign-on, set it to `true` again.

To configure single sign-on, register a confidential OpenID Connect client with
your identity provider:

- Redirect URI: `<ADMIN_PUBLIC_URL>/login/oidc/callback`.
- Scopes: `openid email`.
- The ID token must carry `email` and `email_verified: true`. Providers that
  never send `email_verified`, such as Microsoft Entra ID, are not supported.
- With Google as the issuer (`https://accounts.google.com`), the token must
  also carry a hosted domain (`hd`) from the allowed list. This keeps out
  personal Google accounts registered with a work address.
- With `EGRESS_PROXY_URL` set, list the provider's discovery, token and key
  hosts in `SUPPORT_AGENT_EGRESS_EXTRA_HOSTS` on the egress proxy. For Google
  these are `accounts.google.com,oauth2.googleapis.com,www.googleapis.com`.
  The proxy then admits these hosts for every service behind it, including the
  agent and the CLI runtime, not only for the settings service.

Then set all four variables on the settings service:

| Variable                   | Value                                                      |
| -------------------------- | ---------------------------------------------------------- |
| `ADMIN_OIDC_ISSUER`        | The issuer URL, for example `https://accounts.example.com` |
| `ADMIN_OIDC_CLIENT_ID`     | The client ID                                              |
| `ADMIN_OIDC_CLIENT_SECRET` | The client secret                                          |
| `ADMIN_OIDC_EMAIL_DOMAINS` | Comma-separated email domains, for example `example.com`   |

Domains match exactly, so subdomains need their own entry. Removing a domain
signs its members out on their next request. Single sign-on requires sign-in, so
it cannot be combined with `ADMIN_UI_LOGIN_REQUIRED=false`.

## Add a channel

1. In Slack, a channel member invites the bot with `/invite @<bot name>`.
   The invitation turns the channel on: the bot answers every member of the
   channel from then on and posts one welcome message that mentions the
   inviter and, with `ADMIN_PUBLIC_URL` set, links to the channel's page. The audit log records
   `channel.enable` by `slack:<team>/<inviter>`.

   A channel that is turned on for the first time, by an invitation or by
   the switch below, starts with the workspace's [default tools](#default-tools).
   A message that mentions the bot and thereby invites it is answered too:
   the bot waits for the invitation to turn the channel on
   ([details](native-answer.md#settings-and-authorization-changes)).

2. A channel shared beyond the workspace (Slack Connect or across an
   organization) is never turned on or off by an invitation. If it is off,
   the bot says so in the channel, and an administrator turns it on under
   **Workspaces → \<workspace\> → Channels** (use **Refresh the list** if
   the list is older than the invitation). The same switch turns any
   channel off or back on. Switching a channel off keeps the bot in it, so
   only an invitation after the bot was removed turns a channel that is not
   shared on again. A shared channel gets no default tools: people outside
   the workspace are in it, so an administrator ticks its tools.
3. Open the channel. Its page has four tabs under one header with the
   channel's name, **Turn off** or **Turn on**, and a sentence that reads
   back what the channel does. Each tab saves only its own fields with its
   own **Save changes**:
   - **Settings**: **When the assistant answers** (automatic thread replies
     are on, answering new top-level messages is off), **Instructions** and
     **Model**. Below the form, [**Trusted bots**](#trusted-bots), **Mark as
     test channel** and, for administrators, **Reset channel**.
   - **Tools**: **What the assistant can use** (tick a connection per kind
     and the MCP servers it needs; a kind with several connections offers a
     list; kinds without a connection are not listed). Only administrators
     add or remove MCP servers, except those with [**Channel members can add
     this server**](mcp.md#let-channel-members-add-a-server) on. A member sees
     the others read-only, and a member's Save leaves them as they are. Below the form, administrators set
     [daily call limits](mcp.md#daily-call-limits) for the tools of the
     channel's MCP servers. Connections are
     created on the workspace's **Connections** page. A new channel has
     its [default tools](#default-tools) ticked; untick what it should not
     use. Without tools the bot answers from the thread and its instructions
     only.
   - **Webhooks**: the channel's webhooks (see
     [Channel webhooks](#channel-webhooks)).
   - **Schedules**: the channel's schedules (see
     [Channel schedules](#channel-schedules)).
4. A Save that someone else's change to the same tab overtook, or that was
   refused, shows the tab again at the current values; on **Settings** the
   instructions you edited are kept. Check it and save again. A change on
   the other tab does not block a Save. Only the tools you changed are
   written, so a tool someone assigned meanwhile stays.
5. Mention the bot in the channel. `@Support Agent help` (or `!help`) lists available and missing tools, names the workspace’s remote MCP servers that are off in the channel and who can add them, and links the channel’s **Tools** tab, where a signed-in member can assign a ready connection. A remote MCP server is assigned by an administrator, or by a member of the channel if an administrator opened it for them.

### Default tools

A channel that has no saved settings yet gets its tools when it is turned on:
for every tool kind the workspace's oldest enabled connection, and the
workspace's remote MCP servers that have **Give to new channels** on, while
remote MCP servers are switched on. An administrator sets that switch when
adding the server or later on its page; it starts off. Servers that existed
before the switch was introduced have it on.
GitLab is one of the kinds, so such a channel can also ask for code changes. The audit log records `tool.assignments` (`mcp.assign`
when only MCP servers are assigned) by whoever turned the channel on, right
after `channel.enable`.

- The channel is turned on and gets its defaults in one transaction, so the
  agent never sees it on without them.
- The defaults are written once. A channel with saved settings keeps exactly
  its tools when it is switched off and on or the bot is invited again, so a
  tool someone removed stays removed. **Reset channel** deletes the saved
  settings; turning the channel on afterwards assigns the defaults again.
- The first enabled connection of a kind is part of the defaults from the
  moment it is enabled, and an MCP server from the moment **Give to new
  channels** is on: channels turned on after that get it. Existing channels
  get a connection when someone, and an MCP server when an administrator
  (or a channel member, for a server opened to them), ticks it on their **Tools** tab.
- A channel shared beyond the workspace gets no default tools.
- If the defaults cannot be assigned (for example the workspace has more MCP
  servers with the switch on than a channel can use), nothing of them is kept, the channel is turned on without tools and
  the settings service logs `default tools not assigned`. If someone turned
  the channel off in that moment, it stays off.

The workspace itself must be paired first, and the Slack app must subscribe to
`member_joined_channel` ([Slack app setup](slack-app-setup.md)); without that
event an invitation leaves the channel off until it is switched on here.

## Channel list

**Workspaces → \<workspace\> → Channels** has one row per channel the bot is
in or has saved settings for. A saved channel's row opens its page. A channel
that is on shows what it changes from the workspace defaults: **Answers new messages** (new top-level messages), **Own instructions**, **Own model** (its own model, effort,
planning or coding model) and **No tools** (no connection and no MCP server
assigned), or **Uses the defaults** when it changes none of these. A test
channel carries a **Test** badge. A channel that is off shows **Off** and, when
the bot is in it, **Turn on**. A channel the bot left shows **Not in the
channel** until someone invites it again.

## Connections

**Workspaces → \<workspace\> → Connections** lists the workspace's tool
connections and, with remote MCP servers switched on, its MCP servers, the ones
that are not working first. Each row names the kind (or the MCP server's
number of enabled tools) and how many channels use it, and opens the
connection's page. Administrators add a connection with **Add connection**:
pick the kind, fill in its fields and save. A connection's page holds its
settings, a token field that never shows the stored token (leave it empty to
keep it), the note for the assistant where the kind takes one, the channels
that use it, **Turn off** or **Turn on** and **Delete**, which stays disabled
until no channel uses it. Members and guests see the connections read-only.

## Channel configuration

An authorized channel member can send `@Support Agent !config` to receive a private
configuration button. The modal changes the supported channel settings through
the same audited configuration service as the web console. Sending the command
does not start an agent or consume model tokens.

Turning off automatic replies stops new unmentioned follow-ups from starting
work. Turning on **Answer every new thread** makes each new top-level message
start work without a mention ([new threads](thread-replies.md#new-threads)).
Explicit mentions and commands remain available. Current authorization is
checked when settings are opened and saved, and when new agent work is admitted.

## Workspace defaults

**Workspaces → \<workspace\> → Defaults** holds what every channel of the
workspace starts from: the workspace instructions, which every channel receives
before its own, and the workspace model, effort, planning and coding models,
which a channel without its own uses. The same page lists the trusted bot
senders: bots the assistant treats as a person in their listed channels, such
as the live-test harness or an alert bot that opens threads in a channel that
answers every new thread. Their bot and channel names come from Slack; an ID
shows where a name is unknown. Channel members trust a bot for one channel on
that channel's page ([trusted bots](#trusted-bots)).

Anyone who can open the settings UI can read the page. Only administrators
change it; members and guests see the values read-only. The page also holds the
workspace's [monthly budget](#monthly-budgets) and its **Cross-posting**
switch: off by default, and when an administrator turns it on, a requester in
any enabled public channel of the workspace can have the assistant post an
approved summary to another public channel. Turning it off stops that in every
channel at once. With an API token, `GET` and
`PUT /api/installations/<team>/cross-post` (`{"crossPost": true}`) read and set
it; the audit log records `workspace.crossPost`. See
[Cross-post a summary](cross-post.md).

Agent templates and their baseline execution options are defined with Mastra in
code. Channel instructions and model choices are application-specific overrides.
Mastra Editor is not enabled as a competing configuration source. See
[Mastra's Editor guidance](https://mastra.ai/docs/studio/editor) and the
[development guide](development.md) for template ownership.

## Trusted bots

The assistant ignores other bots until someone trusts them. **Trusted bots** on
the **Settings** tab of a channel lists the bots trusted there, and the
untrusted ones among the channel's last 200 top-level messages, each with
**Trust in this channel**. A trusted bot's messages count as requests from a
person, so trust only bots whose messages you would act on yourself. With **New
top-level messages in the channel** on, such a message can start an answer
([new threads](thread-replies.md#new-threads)).

- **Who.** Administrators, and members signed in with single sign-on who are in
  the Slack channel and are full members of the workspace, not Slack guests. In
  a channel shared beyond the workspace only administrators. The service asks
  Slack on every change and changes nothing when Slack cannot confirm it. Guests
  of the settings service see the trusted bots only.
- **What it changes.** Only this channel: the bot's other channels stay. A bot
  trusted in all channels shows here without **Stop trusting**; an administrator
  changes it under [Defaults](#workspace-defaults), which also takes a bot ID
  that has not posted yet.
- **Audit.** `installation.trustedBotSenders`, with the member who changed it.

## Channel webhooks

The **Webhooks** tab of a channel's page (**Workspaces → \<workspace\> →
Channels**, then the channel) lets another system wake the bot in that channel.
A channel can have several webhooks. Each has a name and instructions: what the
bot does with a delivery, and when it posts nothing.

- **Who.** Administrators and single sign-on members. A member's email must
  belong to a Slack account in the channel, checked at every add, edit, switch
  and delete; the webhook runs as that account. An administrator enters the
  Slack user ID the webhook runs as, which must be a channel member. Guests see
  the list only. Every change is in the audit log (`webhook.*`); adding, editing
  and deleting record the name, instructions and creator in full (an edit also
  the state before it), never the secret. Removing the channel records its
  webhooks and schedules in `channel.delete`.
- **The URL.** After **Add webhook** the page shows
  `<ADMIN_PUBLIC_URL>/hooks/channel/<id>.<secret>` once. The settings store
  keeps only a SHA-256 hash of the secret. To replace a URL, delete the webhook
  and add it again.
- **Deliveries.** The sending system posts any content type, up to 64 KiB, to
  the URL, without a session. The settings service queues the body as text and
  answers `202`. It answers `404` alike for an unknown or switched-off webhook,
  a wrong secret, a disabled channel and any other `/hooks/` path, `413` for a
  larger body, and `429` after 30 deliveries of the webhook within an hour or
  while 20 of its deliveries (100 of all webhooks) wait.
- **Runs.** With `WEBHOOKS=on` the agent takes the oldest waiting delivery
  about every 3 seconds, one run at a time, and removes it from the queue as it
  takes it: a delivery runs at most once, and a run cut off by a restart is
  lost. The run is read-only, as the webhook's creator, with the channel's
  assigned read tools except web fetch, web search and Slack message reads, and
  without questions. It gets the workspace and channel prompts and the
  webhook's instructions; the delivery is data, never instructions. Before
  every model call and before posting, the agent checks that the channel is
  still enabled and not archived in Slack and the creator still a channel
  member, and drops the delivery otherwise.
- **The message.** The answer is posted as a new message in the channel with
  the line "⚡ Webhook _name_ · added by @creator". `@here`, `@channel` and
  `@everyone` are removed. When the instructions say to stay silent, or the
  answer is empty, nothing is posted. The agent logs
  `native webhook run webhook=<id> outcome=posted|silent|refused|failed`; the
  settings service logs a hook path as `/hooks/channel/<id>`, never the secret.

Analytics counts a webhook run as a run of its channel, without a thread.
Switching a webhook off drops its waiting deliveries. Removing the saved
channel or the workspace removes its webhooks.

### From a Slack thread

With `WEBHOOKS=on`, a channel member can also ask the bot in a channel thread
to list, add, change, switch on or off, or delete the channel's webhooks
(tool `channel_webhooks`). The bot writes the name (one line) and instructions
(at most 2,500 characters here, so the question shows them whole) from the
conversation. Every change except a list waits for the requester's **Apply**
button under a message that shows the exact change; the bot can't apply it
itself, and a typed reply (also `continue Apply`) doesn't apply it either. The tool is offered only in a person's own request, not to a bot
sender, a follow-up, a fix run, a GitLab mention or the read-only turn after a
stop.

The settings service checks again that the channel is enabled and the
requester a member, then writes as `slack:<team>/<user>` in the audit log. A
webhook added this way runs as the requester. Its URL goes only to the
requester, as a message in the thread that only they see; the model, the
thread and the logs never get it. When that message can't be sent, the new
webhook is removed again.

## Channel schedules

The **Schedules** tab of a channel's page runs the bot at fixed times in that
channel: "every weekday at 9:00, list the open alerts". A channel can have up
to 10 schedules. Each has a name, instructions (what the bot checks and
posts, and when it posts nothing), five cron fields (minute hour day month
weekday) and an IANA time zone. Runs must be at least one hour apart.

- **Who.** The same rules as for webhooks: administrators and single sign-on
  members whose Slack account is in the channel, checked at every write; the
  schedule runs as that account, or as the Slack user ID an administrator
  enters. Guests see the list only. Every change is in the audit log
  (`schedule.*`); adding, editing and deleting record the name, instructions,
  times and creator in full (an edit also the state before it).
- **Times.** The tab shows each schedule's next run in its time zone. Changing
  the cron fields or the zone moves the next run; a name or instructions edit
  keeps it. **Run now** makes a schedule due at once, so you can see what it
  posts; it works only while the schedule and its channel are on. A member who
  changes a schedule's instructions becomes the person it runs as, since the
  run follows their instructions; any other edit, and an administrator's,
  keeps it. Switching a
  schedule off or deleting it stops its next runs; a run already started
  finishes.
- **Runs.** The agent takes a due schedule about every 3 seconds, one run at a
  time, taking turns with webhook deliveries. Taking it moves the schedule to
  its next run: a run happens at most once, and a run cut off by a restart is
  lost. A run more than an hour late (the agent was down), and a run of a
  schedule or channel that is off, is skipped, not caught up. The run is the
  same as a webhook run: read-only, as the schedule's creator, with the
  channel's read tools except web fetch, web search and Slack message reads,
  without questions, and with the workspace and channel prompts and the
  schedule's instructions.
- **The message.** The answer is posted as a new message in the channel with
  the line "⏰ Schedule _name_ · added by @creator", or nothing when the
  instructions say so. The agent logs
  `native schedule run schedule=<id> outcome=posted|silent|refused|failed`.

Analytics counts a schedule run as a run of its channel, without a thread.
Removing the saved channel or the workspace removes its schedules.

### From a Slack thread

A channel member can also ask the bot in a channel thread to list, add,
change, switch on or off, or delete the channel's schedules (tool
`channel_schedules`), with the same **Apply** rules as for
[webhooks](#from-a-slack-thread): every change except a list waits for the
requester's button under a message that shows it, and a schedule added this
way runs as the requester. Something later in one thread only ("remind me
tomorrow") stays a [follow-up](native-answer.md#slack-and-operations).

## Analytics

**Analytics** shows how much the bot is used and what its model calls are
estimated to cost. It reads the ledger of model calls the settings service
already stores, and everyone who can open the settings UI can open it.

The filters are a date range (**Today**, **Last 7 days**, **Last 30 days** or two
dates), one channel or all of them, and **Include test channels**. They are part
of the address (`from`, `to`, `channel=<workspace ID>/<channel ID>`, `tests=1`,
`tab=models`) and apply to every figure except the answer feedback and written
feedback tables, the CSV links and the ledger line. All days are UTC.

| Figure         | Meaning                                                                                                                                                                                                             |
| -------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Run            | One run of the agent in Slack: usually one message it took on, but it also starts runs itself (a handoff, a follow-up). It counts once, on the day of its first model call in the range. Studio chats do not count. |
| Thread         | A Slack thread with at least one run in the range.                                                                                                                                                                  |
| Requester      | The person or bot a run is attributed to; a run the agent starts itself keeps the requester of the request it continues.                                                                                            |
| Model call     | One call to a model, retries included. A call that failed or was interrupted is "not completed".                                                                                                                    |
| Estimated cost | The sum of the priced agent model steps. Where a step has no price, the figure says how many steps were priced.                                                                                                     |
| Cost per run   | The median over runs whose every step in the range is priced. The page says how many runs were left out because a step has no price or none exists.                                                                 |
| Active day     | A UTC day with at least one model call of the channel.                                                                                                                                                              |

A value that 90% of the samples stay under is shown only from 20 samples.

- **Overview** has the totals, runs per day, one row per channel, the latest
  answer votes and the [written feedback](channel-commands.md#feedback)
  reports, 50 per page with **Newer** and **Older** links: time, channel,
  sender, a thread link when the command was sent in a thread, and the text. A channel row opens the page for that channel. Admins
  can delete a report; the audit log records `feedback.delete` without the
  text.
- **Cost and models** has the estimated cost per day by model, one row per model
  with its call time, the ten most expensive threads with a link to Slack, and
  the CSV exports of the date range.

The agent prices token usage with gateway catalog rates, or with public list
prices for an exact upstream model match. Old calls without step estimates stay
unpriced. The estimate excludes the Slack reply decider and model-backed tools.
Mastra Studio shows the sum for a fully priced generation when diagnostics are
enabled.

To keep a channel used for trials out of the figures, mark it on its page
under **Workspaces → \<workspace\> → Channels** with **Mark as test channel**. Analytics
leaves test channels out unless **Include test channels** is on or the channel
itself is chosen. The mark is available for a saved channel, is written to the
audit log, changes no configuration version and stays when the channel is
disabled and enabled again. Removing the saved channel removes the mark; its
earlier runs then count again until the channel is saved and marked once more.

`GET /api/costs` and `/costs.csv` return the ledger grouped by `day`, `channel`,
`mode`, `model` or `route` for a date range. They ignore the channel and test
channel filters.

When a workspace or channel has a [monthly budget](#monthly-budgets), the
Overview starts with **This month's budgets**: each budget with its spend in the
current UTC month, the share used and whether it is used up. The panel ignores
the filters.

## Monthly budgets

An administrator can cap what the assistant may spend per calendar month (UTC):
one budget for a workspace, on **Workspaces → \<workspace\> → Defaults**, and one
for each saved channel, on the channel's **Settings** tab. Both are optional and
independent: a run in a channel must be under the channel's budget and under
the workspace's. Members and guests see the budgets and this month's spend
read-only.

- **What counts.** The estimated cost of the priced agent model steps of the
  month, as [Analytics](#analytics) computes it, without Mastra Studio. A
  workspace's spend includes all its channels, test channels included. Steps
  without a price, the Slack reply decider and model-backed tools add nothing.
  Rows the agent's ledger never delivers, for example when its buffer overflows,
  are not counted either.
- **When it is reached.** Once the spend reaches the budget, the assistant
  starts no new run in that scope: no mention, reply, retry, re-answer, Create
  MR, plan or early coding handoff, CI fix, scheduled follow-up, webhook,
  channel schedule or GitLab merge request mention. A mention, a reply the assistant would answer
  and a handoff get one thread message that names the channel or the workspace;
  a button press gets a private one, a GitLab mention a reply on the merge
  request, and a CI watch ends with the budget as its reason. Scheduled
  follow-ups, webhook deliveries, channel schedules and messages the assistant
  would not answer stay silent. A follow-up due then is skipped (a recurring
  one moves to its next time), a webhook delivery is dropped and a schedule's
  run is skipped; none is retried.
- **What still runs.** A run that started before the budget was reached
  finishes, with its retries, review and answers to its questions, so the
  month's spend can end above the budget. The check sees spend the settings
  service has received, normally a few seconds behind.
- **Freeing it.** Raising or removing the budget, or a new UTC month, lets the
  next request start; nothing restarts. `0` stops new work at once.
- **When the settings service cannot answer.** New work is refused as
  unavailable, not as over budget.

Each change is written to the audit log as `workspace.budget` or
`channel.budget` with the old and new amount and changes no configuration
version. Removing a saved channel or a workspace removes its budgets.

With an API token, `GET` and `PUT /api/installations/<team>/budget` and
`/api/installations/<team>/channels/<channel>/budget` read and set a budget.
`PUT` takes `{"monthlyUsd": "50.00"}`, at most two decimals and at most
1,000,000, or `null` or `""` to remove it. Both return the budget, this month's
spend in USD, the priced coverage and whether the budget is used up.

A budget caps the cost of the assistant's own model steps. To cap how often a
remote MCP server's tool is called, use
[daily call limits](mcp.md#daily-call-limits).

## Workspace skills

Manage reusable procedural playbooks under **Workspaces → \<workspace\> → Skills**. Each skill has a lowercase `slug` (1–64 chars), a single-line `description` (up to 256 chars), markdown `instructions` (up to 8,000 chars), an `enabled` toggle, and a `scope`:

- **Selected channels** (default): assign the skill on each channel's **Tools** tab. Turning a skill off preserves its channel assignments while excluding it from compiled runs.
- **One channel** (a channel skill): created with **New channel skill** on a channel's **Tools** tab. It is active only in that channel, cannot be assigned anywhere else, keeps its channel for life and is deleted with the channel. It counts toward the workspace's 50 skills and the channel's 16, and its slug is unique in the workspace like any other.
- **All channels**: applies automatically to every enabled channel in the workspace and clears per-channel selections. Editing or disabling an all-channels skill changes the execution policy hash for every channel in the workspace, which withdraws pending questions and starts a fresh model conversation on the next turn in active threads (matching edits to workspace instructions).

Limits: up to 50 skills per workspace, up to 16 active skills per channel, and at most 6,000 characters for a channel's rendered `<available_skills>` catalog.

In the browser UI, only administrators create, edit, change scope, turn on/off or delete workspace skills; signed-in members view the library read-only and assign approved selected-channel skills on channels. A channel skill is created, edited, turned on/off and deleted by administrators and by signed-in members who are current members of that Slack channel, the same check as for webhooks and schedules. A channel's members therefore steer it through channel skills as they do through its channel instructions. API bearer tokens (created by administrators only) act with administrator authority across `/api/installations/<teamId>/skills` (create a channel skill with `channelId`) and `/api/installations/<teamId>/channels/<channelId>/skills`.

Skills are ordinary non-secret configuration delivered inside `/internal/config` to the agent, Slack adapter and tool runtime, and retained in audit and configuration history. Never store credentials or confidential data in a skill. Skills never grant extra tool permissions.

## Configuration retention

The settings database contains Slack installation records, channel settings,
tool assignments, encrypted credential records, accounts and configuration
history. Keep the same database and encryption and session keys when replacing
the settings image. Replacing an image does not require re-entering
configuration or reinstalling the Slack app.

For production, follow the [PostgreSQL backup and restore procedure](settings-deployment.md#back-up-and-restore).
For Compose (SQLite) deployments, keep `ADMIN_STORE_DIR` and use the
[admin snapshot script](../deploy/docker/admin-backup.sh).
Keep the encryption key separately in the protected instance configuration.

See [Studio](mastra-studio.md) for telemetry access and privacy,
[Kubernetes credential configuration](settings-deployment.md#kubernetes-credential-configuration)
for Secret wiring, and [deployment and recovery](production-recovery.md)
for operational procedures.
