# Optimizely

The `optimizely` tool kind lets the agent answer questions about Optimizely
Feature Experimentation flags and A/B tests. It can say:

- whether a flag is rolled out and for whom;
- the traffic split, the variations and their variable values;
- the audiences and their conditions;
- whether a test is running, paused or concluded, and its results;
- who changed a flag and when;
- why an SDK logs "Feature key … is not in datafile" (usually an archived
  flag).

It reads the Optimizely REST API (`api.optimizely.com`) with an API token
held only by the CLI runtime. It is **read-only by construction**: the only
request that can carry the token is a bodiless `GET` to one of the read
endpoints listed below.

## Model tools

| Tool                                                                | What it does                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| ------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `optimizely_search({ query, project?, archived? })`                 | Flags whose key, name or description contain the text (first 100). Each flag comes with its status and rules per environment, running experiments first. `archived` searches archived flags. If more flags match, the answer says "partial" and asks for a narrower query. An empty query lists the projects and their environments.                                                                                                                         |
| `optimizely_flag({ flagKey, project?, environment? })`              | One flag: description, owner, variables with defaults, and one line per other environment. For one environment (default `production`), the rules in order with type, status, audiences and conditions, traffic per variation, variable values, metrics, hypothesis, times, the results page URL and the number of allow-listed users.                                                                                                                        |
| `optimizely_results({ flagKey, environment?, ruleKey?, project? })` | Results of an experiment rule. Per metric (primary first) and variation: samples, value, lift with confidence interval and significance, as Optimizely last calculated them. Also the reach and whether the results are stale. The experiment is taken from the rule; the model never passes an experiment ID.                                                                                                                                               |
| `optimizely_changes({ flagKey?, project?, since?, until? })`        | With `flagKey`: up to 25 changes of the flag and its rulesets, optionally in a window. Without it: up to 25 changes of the whole project in the window `since`..`until` (RFC 3339; `since` required), each naming its flag and rule, for "what changed before this alert" when no flag is known. Newest first: time, environment, summary, source, author e-mail, and before and after for plain settings (enabled, status, traffic, variation percentages). |

The tool descriptions list the projects with their Optimizely name, ID,
description and environments. `project` is optional when there is one project.
Otherwise it is a listed project ID or name (an ID wins; a name two projects
share is refused); any other project is refused before a request.
Code Mode scripts call the same tools as `external_optimizely_*`.

The tools cannot bucket a user ID ("which variation does user X get") and do
not search event keys.

## Read-only

An Optimizely personal access token has no scopes. It can do everything its
user can, including writes. So the read-only guarantee is in code:

- **Closed operation set.** The model calls four typed operations. No path,
  method, header or URL comes from the model.
- **Two checks.** The agent and the CLI runtime both validate each call:
  - keys and IDs against fixed patterns;
  - the project against the projects the runtime listed;
  - the instance, workspace and credential binding.
- **One sender.**
  [`optimizely-api.ts`](../apps/agent/src/integrations/optimizely/optimizely-api.ts)
  builds every URL from a typed endpoint. It checks the URL against its
  template, then sends a `GET` with no body to `https://api.optimizely.com`.
  - Redirects are refused, not followed.
  - Bodies are capped at 2 MB, and each request times out after 10 s.
  - The sender never fetches a URL taken from a response.
- **Tests.**
  - Every crafted parameter (encoded slashes, dot segments, queries,
    non-numeric IDs) is refused before `fetch`.
  - A redirect causes exactly one request.
  - The T3 `tools` suite fails if any request reaching the fake Optimizely
    API is not a `GET`.

| Endpoint                                                                                                      | Used for                                            |
| ------------------------------------------------------------------------------------------------------------- | --------------------------------------------------- |
| `GET /v2/projects?per_page=100`                                                                               | Readiness probe, project list                       |
| `GET /flags/v1/projects/{project}/environments`                                                               | Readiness probe, environment list                   |
| `GET /flags/v1/projects/{project}/flags?per_page=100&query=…[&archived=true]`                                 | Search                                              |
| `GET /flags/v1/projects/{project}/flags/{flag}`                                                               | Flag details                                        |
| `GET /flags/v1/projects/{project}/flags/{flag}/environments/{environment}/ruleset`                            | Rules, audiences, traffic, experiment IDs           |
| `GET /flags/v1/projects/{project}/flags/{flag}/variations`                                                    | Variable values                                     |
| `GET /v2/audiences/{id}`                                                                                      | Audience conditions (IDs from a ruleset)            |
| `GET /v2/experiments/{id}/results`                                                                            | Results (ID from a ruleset)                         |
| `GET /v2/changes?project_id=…&per_page=25[&start_time=…][&end_time=…][&entity=flag:{id}&entity=ruleset:{id}]` | Change history (a flag, or the project in a window) |

A dedicated Optimizely user with a read-only project role would make the
token itself unable to write. That user is optional; the code bounds do not
depend on it.

## Privacy

Answers are built from typed fields; no API object is passed through.

- Allow-listed user IDs are only counted.
- Audience condition values on user-ID, e-mail, phone and IP attributes are
  hidden.
- The change history shows values only for plain settings. Audience, allow-list
  and variable changes are listed by name only.
- Change authors and flag owners appear as their e-mail addresses.
- The token never leaves the CLI runtime and is redacted from every answer.

## Set up

1. On the workspace's **Connections** page, choose **Optimizely** and press **Add connection**.
2. Enter an Optimizely API token
   ([personal access token](https://docs.developers.optimizely.com/feature-experimentation/docs/personal-access-tokens)).
   The agent reads with that user's access, so assign the tool only to
   channels whose members may see what that user sees.
3. Assign the instance to the channels that may use it.

There is no project setting. The CLI runtime lists the projects the token can
read and keeps the active ones with flags (Feature Experimentation), at most
10 by name. It then probes their environments and skips a project whose flags
the token cannot read. The token's user decides which projects the agent sees:
use a user with access to only those projects to narrow it. Name and describe
the projects in Optimizely; the agent reads both.

The instance is ready once at least one project is readable:

- a rejected token reads `invalid_auth`;
- a token with no readable flag project reads `no_projects`.

## Network

The host is fixed (`api.optimizely.com`), like Slack's; there is no host
setting or allowlist variable. In the Compose stack the egress proxy admits it
from the tools network. Kubernetes deployments need egress from the CLI
runtime pod to `api.optimizely.com:443`.

## Troubleshooting

| Status             | Meaning                                                                                          |
| ------------------ | ------------------------------------------------------------------------------------------------ |
| `invalid_auth`     | The token was rejected: renew it in Optimizely and enter it again.                               |
| `no_projects`      | The token's user can read no active project with flags.                                          |
| `rate_limit`       | Optimizely throttled the token. Readiness is kept for a while; answers say to try again shortly. |
| `redirect_refused` | Optimizely answered with a redirect, which the sender never follows.                             |
