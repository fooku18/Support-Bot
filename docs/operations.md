# Operations

What an operator or administrator has to do outside the bot. What each capability
does stands in its [spec](../specs/README.md).

## Messages without a mention

The Slack app needs the events `message.channels` and `message.groups` beside
`app_mention`. Everything else is in the settings of a channel; the
[spec](../specs/replies.md) says when the bot answers.

- **The model that decides.** `THREAD_REPLY_MODEL` holds a key of `MODEL_CATALOG`.
  It has 5 seconds. Take a model of middle size, such as Claude Sonnet: the
  smallest ones answer more of what people say to each other.
- **Trusting another app.** Turn on new messages in its channel and let the app
  post something. The log line `bot message skipped` with
  `reason=sender_not_trusted` holds the bot ID to enter in the settings.
- **Why it answered or kept quiet.** The lines `automatic reply accepted` and
  `automatic reply skipped` name the reason, channel, message and thread. The reason
  `decider` is the judgement of the model, and `decider_unavailable` means that it gave
  none. The others name a rule or a limit.

## Models for another try

`REANSWER_LADDER` lists the models that the buttons after a **Not helpful** vote
offer: at most two families of keys of `MODEL_CATALOG`, each from the weakest to
the strongest, such as `{"claude":["sonnet","opus"],"gemini":["flash","pro"]}`.
Without it the buttons offer the same model again and more effort.

## Connections

An administrator adds a connection in the settings and assigns it to the
channels that may use it. Everybody in such a channel can ask for everything the
credential can read. So use an account whose access matches what these people
may see. The bot checks every connection when it starts and every five minutes,
and shows what is wrong with it.

To renew a credential, create the new one, enter it, wait for the check, then
revoke the old one. A field that stays empty keeps its credential. Note the date
on which a credential expires: the bot cannot see it coming.

### GitLab

Enter the host and an access token with the scope `read_api`. The bot reads every
project the token reaches. A personal token dies with the account of its owner; the
token of a group or a project does not.

The server needs HTTPS to the host, on port 443.

### Jira and Confluence

Create the tokens as the account the bot should read with, at
<https://id.atlassian.com/manage-profile/security/api-tokens>, with **Create API
token with scopes**. A token belongs to one product. One is enough if the bot
needs only that product.

| Product | App | Scopes |
| --- | --- | --- |
| Jira | Jira | `read:jira-work`, `read:jira-user` |
| Confluence | Confluence | `read:space:confluence`, `search:confluence`, `read:page:confluence` |

- Select no scope that writes, deletes or manages. A token without scopes, or
  one for the app "Atlassian MCP", does not work.
- A token lasts at most one year.
- The cloud ID is the `cloudId` that `https://<site>/_edge/tenant_info` shows.
- The server needs HTTPS to `api.atlassian.com`.

### Datadog

A connection needs the site, such as `datadoghq.eu`, and an access token. The bot
speaks with `https://mcp.<site>/v1/mcp` only, and the server needs HTTPS to that
host. Government sites have no such server.

Create the token under **Organization Settings → Access Tokens**. A personal token
dies with the account of its owner; a **service access token** of a service account
does not. Its expiry cannot be changed later. Give it the scope `mcp_read` and the
read scopes of what the bot should see. With `mcp_read` alone every tool fails for a
missing permission.

| Data | Scopes |
| --- | --- |
| Search logs | `logs_read_data`, `logs_read_index_data` |
| Count and group logs | the above and `timeseries_query` |
| Say that logs have expired | `logs_read_config` |
| Monitors | `monitors_read` |
| Metrics | `metrics_read`, `timeseries_query` |
| Traces | `apm_read` |
| Error tracking | `error_tracking_read` |
| Dashboards | `dashboards_read` |
| Incidents | `incident_read` |
| Events | `events_read`, `timeseries_query` |
| Hosts | `hosts_read`, `timeseries_query` |
| Real user monitoring | `rum_apps_read` |

Never give it `mcp_write` or another scope that ends in `_write`. The bot leaves out
the tools that change something, but only the token makes sure: some of Datadog's
tools read or change depending on their inputs. When an answer names a missing
permission, create a new token with that read scope too. The bot sees all that the
owner of the token sees.

Datadog allows 50 calls in 10 seconds and 100,000 a month.

### Cloudflare

A connection needs an API token. Prefer one of the account (**Manage Account →
Account API Tokens**), because one of a user dies with the user. Its permissions are
all `Read`:

| Scope | Permission | Needed for |
| --- | --- | --- |
| Zone | Zone | the list of zones; no connection works without it |
| Zone | Analytics | requests, traffic, cache |
| Zone | Logs | firewall events |
| Account | Account Settings | a connection with an account ID |
| Account | Account Analytics | datasets of the whole account |

Limit its zone resources to what the bot may see, and set no filter for client
addresses. Never use a token with an `Edit` permission or the global API key. Names
of zones in the connection narrow this further, but not for data of the whole
account: leave the account ID empty when the bot must not see other zones.

Cloudflare allows 1,200 requests and 300 queries in 5 minutes. The server needs
HTTPS to `api.cloudflare.com`.

### Opsgenie

Enter the API key of a user, or better of an API integration that may only read.
A key sees the routing, the schedules and the alerts of the whole account.
Accounts in the EU region do not work.

The server needs HTTPS to `api.opsgenie.com`.

### Optimizely

Enter a [personal access token](https://docs.developers.optimizely.com/feature-experimentation/docs/personal-access-tokens).
It has no scopes and can do what its user can; the bot only reads. The user's
access decides which projects the bot sees, so a user with a read-only role in
only those projects is the safest. The names and descriptions of the projects in
Optimizely are what the model chooses by.

The server needs HTTPS to `api.optimizely.com`.
