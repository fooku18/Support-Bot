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

| Tool                                                                | What it does                                                                                                                                                                                                                                                                                                                                    |
| ------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `optimizely_search({ query, project?, archived? })`                 | Flags whose key, name or description contain the text (first 100). Each flag comes with its status and rules per environment, running experiments first. `archived` searches archived flags. If more flags match, the answer says "partial" and asks for a narrower query. An empty query lists the configured projects and their environments. |
| `optimizely_flag({ flagKey, project?, environment? })`              | One flag: description, owner, variables with defaults, and one line per other environment. For one environment (default `production`), the rules in order with type, status, audiences and conditions, traffic per variation, variable values, metrics, hypothesis, times, the results page URL and the number of allow-listed users.           |
| `optimizely_results({ flagKey, environment?, ruleKey?, project? })` | Results of an experiment rule. Per metric (primary first) and variation: samples, value, lift with confidence interval and significance, as Optimizely last calculated them. Also the reach and whether the results are stale. The experiment is taken from the rule; the model never passes an experiment ID.                                  |
| `optimizely_changes({ flagKey, project? })`                         | The last 25 changes of the flag and its rulesets: time, environment, summary, source, author e-mail, and before and after for plain settings (enabled, status, traffic, variation percentages).                                                                                                                                                 |

`project` is optional when one project is configured. Otherwise it is a
configured project name or ID; any other project is refused before a request.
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
  - the project against the instance's allowlist;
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

| Endpoint                                                                           | Used for                                  |
| ---------------------------------------------------------------------------------- | ----------------------------------------- |
| `GET /flags/v1/projects/{project}/environments`                                    | Readiness probe, environment list         |
| `GET /flags/v1/projects/{project}/flags?per_page=100&query=…[&archived=true]`      | Search                                    |
| `GET /flags/v1/projects/{project}/flags/{flag}`                                    | Flag details                              |
| `GET /flags/v1/projects/{project}/flags/{flag}/environments/{environment}/ruleset` | Rules, audiences, traffic, experiment IDs |
| `GET /flags/v1/projects/{project}/flags/{flag}/variations`                         | Variable values                           |
| `GET /v2/audiences/{id}`                                                           | Audience conditions (IDs from a ruleset)  |
| `GET /v2/experiments/{id}/results`                                                 | Results (ID from a ruleset)               |
| `GET /v2/changes?project_id=…&per_page=25&entity=flag:{id}&entity=ruleset:{id}`    | Change history                            |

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

1. In the workspace's **Tools** page, add an **Optimizely** instance.
2. Under **Projects**, list one line per project: the name people use, a space,
   and the project ID (from the project URL in Optimizely, for example
   `Shop 1001`).
3. Enter an Optimizely API token
   ([personal access token](https://docs.developers.optimizely.com/feature-experimentation/docs/personal-access-tokens)).
   the assistant reads with that user's access, so assign the tool only to channels
   whose members may see what that user sees.
4. Assign the instance to the channels that may use it.

The CLI runtime probes the environments of every configured project. The
instance is ready once each project is readable:

- a rejected token reads `invalid_auth`;
- a project the token cannot read reads `project_not_visible`.

## Network

The host is fixed (`api.optimizely.com`), like Slack's; there is no host
setting or allowlist variable. In the Compose stack the egress proxy admits it
from the tools network. Kubernetes deployments need egress from the CLI
runtime pod to `api.optimizely.com:443`.

## Troubleshooting

| Status                | Meaning                                                                                          |
| --------------------- | ------------------------------------------------------------------------------------------------ |
| `invalid_auth`        | The token was rejected: renew it in Optimizely and enter it again.                               |
| `project_not_visible` | The token's user has no access to the named project, or the project ID is wrong.                 |
| `rate_limit`          | Optimizely throttled the token. Readiness is kept for a while; answers say to try again shortly. |
| `redirect_refused`    | Optimizely answered with a redirect, which the sender never follows.                             |
