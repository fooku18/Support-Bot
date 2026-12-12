# Opsgenie

The `opsgenie` tool kind lets the agent answer who is on call and who
responded to an alert. Monitoring stays in Datadog: this kind reads only what
Opsgenie alone knows, the path from an alert to people.

- "Who is on call for this service right now?" or "tonight?"
- "Who gets notified when this breaks?"
- "Is someone aware of this alert?"

It reads the Opsgenie REST API (`api.opsgenie.com`) with an API key held only
by the CLI runtime. It is **read-only by construction**: the only request that
can carry the key is a bodiless `GET` to one of the read endpoints listed
below.

## Model tools

| Tool                                | What it does                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| ----------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `opsgenie_routing({ target, at? })` | `target` is a Datadog monitor's `@opsgenie-…` handle, an integration, team or schedule name, or a word from a team description. The answer for the matched team: its routing rules in order (criteria in words, time restriction, target), the steps of each escalation they use (delay, condition, notify type, recipient), a team recipient's own routing one level deep, the names of each team's enabled alert policies, and the logins on call at `at` (default now, up to 90 days ahead) for every schedule involved. Several matches give up to five candidates and no answer. |
| `opsgenie_alert_status({ alert })`  | `alert` is an Opsgenie alert link, a tiny ID, an alert ID or the alias Datadog set on the alert. The answer: status, acknowledged, snoozed, owner team, responders (team names, other kinds by type), created and updated times and the last 10 log entries (time, type, text, login). No message, description, details or tags: what fired and why is in Datadog.                                                                                                                                                                                                                    |

A target resolves in this order, case-insensitively, after a leading
`@opsgenie-` or `opsgenie-` is removed:

1. an integration name (the Datadog handle names the integration), giving its team;
2. a team name;
3. a schedule name, giving the team whose escalations use it (when exactly one
   does, with that schedule's on-call always included; otherwise only the
   schedule's on-call is answered);
4. a substring of integration, team and schedule names and team descriptions.

The first step with a match decides. One team (or schedule) resolves;
more give the candidate list. For a question about a service, the tool
description sends the model to the Datadog tool first: it finds the
service's monitors by their `service` or `team` tag, and the monitor's
message holds the `@opsgenie-…` handle.

Who is paged depends on the alert's priority and the time: routing rules
apply in order, and alert policies can re-route. The answer lists the rules
and the policy names; the deployment's conventions (office hours, what each
policy does) belong in its workspace prompt. Both tools tell the model to name
people, never to `@`-mention or page them; logins resolve to Slack users with
`slack_lookup_user_by_email`.

Code Mode scripts call the same tools as `external_opsgenie_*`.

## Read-only

An Opsgenie API key of a user can write. The read-only guarantee is in code:

- **Closed operation set.** The model calls two typed operations. No path,
  method, header, query or URL comes from the model.
- **Two checks.** The agent and the CLI runtime both validate each call
  (strict argument keys, the alert reference, the on-call time) and the
  instance, workspace and credential binding.
- **One sender.**
  [`opsgenie-api.ts`](../apps/agent/src/integrations/opsgenie/opsgenie-api.ts)
  builds every URL from a typed endpoint and checks it against its template
  (origin, path pattern, allowed query keys, no userinfo or fragment), then
  sends a `GET` with no body to `https://api.opsgenie.com`.
  - Path values are only team IDs from Opsgenie's own answers (UUIDs) and
    alert IDs (`^[0-9a-f-]{36}(-[0-9]{13})?$`, or a tiny ID `^[0-9]{1,10}$`).
  - A link is never fetched: the alert ID is taken from its
    `/alert/detail/<id>` path on `app.opsgenie.com`, `app.eu.opsgenie.com` or
    an account subdomain of either.
  - An alias is never a path value; it only goes into the alert search
    query `alias:"…"` and must match `^[A-Za-z0-9][A-Za-z0-9._:-]{0,255}$`.
  - Redirects are refused, not followed. Bodies are capped at 2 MB, and each
    request times out after 10 s. No URL taken from a response is fetched.
  - At most 8 requests per routing answer and 4 per alert answer, one after
    another; no cache, no retry.
- **Tests.** Crafted alert input (dot segments, encoded slashes, `?`, `#`,
  foreign link hosts, aliases with spaces or quotes) is refused before
  `fetch`; a redirect causes exactly one request; the T3 `tools` suite fails
  if a request reaching the fake Opsgenie API is not a `GET` on a read
  template.

| Endpoint                                                               | Used for                                                     |
| ---------------------------------------------------------------------- | ------------------------------------------------------------ |
| `GET /v2/account`                                                      | Readiness probe                                              |
| `GET /v2/integrations`                                                 | Datadog handle → integration → team                          |
| `GET /v2/teams`                                                        | Team names and descriptions                                  |
| `GET /v2/escalations`                                                  | Escalation steps and owner teams                             |
| `GET /v2/schedules/on-calls?flat=false[&date=…]`                       | Every schedule's on-call logins, overrides applied           |
| `GET /v2/teams/{teamId}/routing-rules`                                 | Rule order, criteria, time restrictions, target              |
| `GET /v2/policies/alert?teamId={teamId}`                               | Names and enabled flags of a team's alert policies           |
| `GET /v2/alerts/{id}?identifierType=id\|tiny`                          | Status, acknowledged, snoozed, owner team, responders, times |
| `GET /v2/alerts/{id}/logs?identifierType=id\|tiny&limit=10&order=desc` | Who acknowledged, escalated or closed, and when              |
| `GET /v2/alerts?query=alias:"…"&limit=1`                               | The newest alert with a Datadog alias                        |

No user, contact-method or notification-rule endpoint is called.

## Privacy

- The agent reads with the key's access. Every channel the tool is assigned
  to sees the account's routing, schedules and the response to any alert:
  assign it only where members may see that.
- People appear as logins; on-call is from now to 90 days ahead, never past.
- Alert log entries name who acknowledged or closed an alert. Notification
  entries are reduced to a fixed phrase ("received push notification",
  "viewed"), because Opsgenie's text names the person's device. Entries that
  add or remove alert details are dropped, and notes and comments become
  "note or comment added", since their text is alert content. Other log text
  is capped at 300 characters.
- Answers are built from typed fields; no API object is passed through.
  Alert content is not returned. The key never leaves the CLI runtime and is
  redacted from every answer. Each answer is valid JSON of at most 48 KB.

## Set up

1. On the workspace's **Connections** page, choose **Opsgenie** and press **Add connection**.
2. Enter an Opsgenie API key as its token. A user's key works and can write;
   an API integration key with only read access is an optional hardening step,
   since the code bounds do not depend on it.
3. Assign the instance to the channels that may use it.

The instance is ready once `GET /v2/account` succeeds; a rejected key reads
`invalid_auth`.

## Network

The host is fixed (`api.opsgenie.com`), like Slack's and Optimizely's; there
is no host setting or allowlist variable. In the Compose stack the egress
proxy admits it from the tools network. Kubernetes deployments need egress
from the CLI runtime pod to `api.opsgenie.com:443`.

EU-region accounts (`api.eu.opsgenie.com`) are not supported: their instances
cannot be created.

## Troubleshooting

| Status             | Meaning                                                                                      |
| ------------------ | -------------------------------------------------------------------------------------------- |
| `invalid_auth`     | The key was rejected: create a new one in Opsgenie and enter it again.                       |
| `rate_limit`       | Opsgenie throttled the key. Readiness is kept for a while; answers say to try again shortly. |
| `redirect_refused` | Opsgenie answered with a redirect, which the sender never follows.                           |
