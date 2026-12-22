# Operations

What an operator or administrator has to do outside the bot. What each capability
does stands in its [spec](../specs/README.md).

## Connections

An administrator adds a connection in the settings and assigns it to the
channels that may use it. Everybody in such a channel can ask for everything the
credential can read. So use an account whose access matches what these people
may see. The bot checks every connection when it starts and every five minutes,
and shows what is wrong with it.

To renew a credential, create the new one, enter it, wait for the check, then
revoke the old one. A field that stays empty keeps its credential. Note the date
on which a credential expires: the bot cannot see it coming.

### Slack

The connection has no credential of its own: it uses the token of the installed app.
With it the bot follows links to messages, lists earlier threads of its channel,
searches public channels and looks up people. The
[manifest](../deploy/slack-app-settings.json) has everything it needs:

| What | Scopes |
| --- | --- |
| Links and threads | `channels:history`, `groups:history`, `channels:read`, `groups:read` |
| People | `users:read`, and `users:read.email` for addresses |
| Search | `search:read.public` and the feature **Agents & AI Apps** |

Install the app again through the settings after a change of its scopes. A link is
read only when the bot is a member of that channel, so invite it where people link to.
Slack allows a search only after somebody has mentioned the bot, and the bot forgets
that at a restart: a new mention brings the search back.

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

## Webhooks

A webhook lets another system wake the bot in a channel. Set `ADMIN_PUBLIC_URL` to
the public address of the server, such as `https://lumi.example.com`, without a
path. Without it there are no webhooks.

- The server speaks HTTP on `LISTEN`, so a proxy with a certificate stands in front
  of it. It must pass `/hooks/` on and set `X-Forwarded-Proto: https` itself, never
  the one of the sender: deliveries without it get a 403.
- The address of a webhook holds its secret. Keep the path out of the access log of
  the proxy. Whoever has the address can wake the bot; a new webhook replaces one
  that has leaked.
- 202 means that the delivery is stored and will run. A sender should repeat it after
  a 429 or 503, with the same `Idempotency-Key`, `Webhook-Id` or
  `X-GitHub-Delivery`, so that it never runs twice.
- When a run fails, the channel reads nothing. Look for `nothing is posted` in the log;
  the line has the ID of the webhook.

## Cross-posts

Cross-posting is off until an administrator turns it on for a whole workspace. It
then holds for every public channel in which the bot is on. When it is turned off, a
card that is open already posts nothing.

The Slack app may post in public channels that it has not joined only with the scope
`chat:write.public`. The [manifest](../deploy/slack-app-settings.json) has it. Without
it, invite the bot to the destination. A new scope counts after the app was installed
again through the settings, which store the new token.
