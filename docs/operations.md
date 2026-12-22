# Operations

What an operator sets up outside the bot. What each capability does stands in its
[spec](../specs/README.md).

## Datadog

A connection needs the site, such as `datadoghq.eu`, and an access token. The bot
speaks with `https://mcp.<site>/v1/mcp` only. Government sites have no such server.

Create the token under **Organization Settings → Access Tokens**. A personal token
dies with the account of its owner; a **service access token** of a service account
does not. Give it the scope `mcp_read` and the read scopes of what the bot should
see. With `mcp_read` alone every tool fails for a missing permission.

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

The expiry of a token cannot be changed later, so note its date. To renew it, enter
the new token in the connection, wait until the connection shows no problem, then
revoke the old one.

Datadog allows 50 calls in 10 seconds and 100,000 a month.

## Cloudflare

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

Note the date on which the token expires. To renew it, enter the new one in the
connection, wait until the connection shows no problem, then delete the old one.

Cloudflare allows 1,200 requests and 300 queries in 5 minutes.
