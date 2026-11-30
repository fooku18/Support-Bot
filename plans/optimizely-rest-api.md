# Optimizely through the REST API, read-only

Status: Done

## Summary

The `optimizely` kind ([optimizely-datafile.md](optimizely-datafile.md)) reads
the public SDK datafiles in the agent. A datafile only holds what an SDK needs
right now. It has no results, metrics, change history, start dates,
descriptions, or paused, concluded and archived rules. Of 66 Optimizely
requests in one deployment's feedback channels (2026-05 to 2026-11), 9 needed
exactly that. The datafile also cannot say why a key is missing ("Feature key
X is not in datafile"): archived, deleted or never created.

The operator asked to switch the kind to the Optimizely REST API with an API
token, **strictly read-only**.

Goal: the `optimizely` kind reads `api.optimizely.com` with a token held only
by the cli-runtime. It answers what the datafile tool answered, plus results,
metrics, change history, descriptions and archived flags. Two properties
hold:

- The only request that can leave the cli-runtime with the token is a `GET`
  to one of a fixed set of read endpoints.
- Only data of the configured projects is returned.

Out of scope:

- any write;
- bucketing a user ID;
- a reverse metric lookup ("is event X a metric in any running experiment");
- Optimizely Web (classic) projects.

### The endpoints (probed 2026-11-30 with a personal token, GET only)

| #   | Call                                                                               | Used for                                                                                       |
| --- | ---------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------- |
| 1   | `GET /flags/v1/projects/{p}/environments`                                          | Probe, environment list                                                                        |
| 2   | `GET /flags/v1/projects/{p}/flags?query=…&per_page=100[&archived=true]`            | Search. Matches key, name and description; gives per environment the status and rule summaries |
| 3   | `GET /flags/v1/projects/{p}/flags/{flag_key}`                                      | Flag: description, owner, times, variables, per-environment rule details                       |
| 4   | `GET /flags/v1/projects/{p}/flags/{flag_key}/environments/{env}/ruleset`           | Rules with audiences, traffic in basis points, allow list, metrics, `layer_experiment_id`      |
| 5   | `GET /flags/v1/projects/{p}/flags/{flag_key}/variations`                           | Variable values per variation                                                                  |
| 6   | `GET /v2/audiences/{id}`                                                           | Audience name and conditions                                                                   |
| 7   | `GET /v2/experiments/{id}/results`                                                 | Results per metric and variation, reach, start, `is_stale`                                     |
| 8   | `GET /v2/changes?project_id={p}&per_page=25&entity=flag:{id}&entity=ruleset:{id}…` | Change history of one flag and its rulesets (the flag filter alone omits ruleset changes)      |

The probe showed that the token's `role` is `publish` on every environment, so
**the token can write**. The `/v2` listing of experiments per project returns
400 and `/v2/features/{id}` returns 404, so flag search is the way in.

## Decisions and approach

### Replace the datafile

The `optimizely` kind becomes a token-backed cli-runtime kind. Cloudflare's
transport mechanics are the model: TLS, deadline, body cap and the
provider/registry wiring. Its send predicate is not, because it admits any
`GET` under the base path and a GraphQL `POST`
(`cloudflare-api-adapter.ts:632-662`).

The following are removed (greenfield rule in `AGENTS.md`):

- the datafile reader and `optimizely_lookup`;
- the `datafiles` setting;
- `cdn.optimizely.com` in the egress tools set.

### Read-only by construction

The operator's token can write, and Optimizely personal tokens have no
scopes. The egress proxy is CONNECT-only (`apps/egress/src/proxy.ts:131`), so
it never sees methods. Read-only holds in code:

1. **Closed operation set.** The model calls four typed tools. No path,
   method, header or URL parameter exists in the tools, in the agent-to-runtime
   request or in the provider.
2. **Validation in both processes.** The agent validates the call, and the
   cli-runtime handler validates it again: strict body keys, instance and team,
   and the project allowlist from its own snapshot.
3. **One sender.** `optimizely-api.ts` turns a typed endpoint (the eight above)
   into a URL itself:
   - IDs must match `^[0-9]{1,20}$`;
   - keys must match `^[A-Za-z0-9_-]{1,64}$`;
   - `query` has at most 100 printable characters;
   - `page` is 1 to 10.

   It sends a literal `GET` with no body and only its own headers. It uses
   `redirect: 'manual'` and refuses any 3xx without a follow-up, caps bodies
   at 2 MB and has a 10 s deadline. It never fetches a URL taken from a
   response: pagination builds the next page from the typed endpoint.

4. **Tests.**
   - Crafted parameters are refused before `fetch`: an encoded `/`, `..`, `?`
     or `#`, a non-numeric ID, an out-of-range page.
   - A 3xx results in exactly one `fetch`.
   - A table test builds every endpoint and asserts `GET`, no body and the
     template.
   - The handler refuses an unknown operation, an extra key and a foreign
     project.
   - In T3, the fake upstream asserts that every request it received was a
     `GET` on a template.

The Optimizely API reference lists all eight as read operations
(`GET`). This includes the ruleset and the results, which have separate
`PATCH` and export endpoints that are not on the list.

### Project allowlist

Superseded by [optimizely-discover-projects.md](optimizely-discover-projects.md):
the runtime now lists the projects the token can read.

- Setting `projects`: 1 to 10 lines of `name projectId`. This is the same
  textarea and parser shape as `datafiles`. The name is what people call the
  project.
- Endpoints 1 to 5 and 8 carry the project in the path or query, which is
  checked first.
- The global IDs of endpoints 6 and 7 are never taken from the model. Audience
  IDs come from a ruleset just read for an allowed project. Results take
  `flagKey`, `environment` and an optional `ruleKey`; the runtime takes the
  rule's `layer_experiment_id` from that ruleset.

### Kind and readiness

- `optimizely` joins `CREDENTIAL_KINDS` and `CLI_RUNTIME_KINDS`.
- Its host is fixed at `api.optimizely.com`, like Slack's:
  - there is no host env variable and no deployment-repo setting;
  - the egress tools set admits it in place of `cdn.optimizely.com`.
- It joins the assigned list that triggers the cli-runtime readiness fetch
  (`application/bindings/read-services.ts:93`).
- Probe: endpoint 1 for each configured project.
  - `401` gives `invalid credential`.
  - `403` or `404` names the project.
  - Retry and grace reuse `readiness-grace.ts`.
- The agent's verifier checks the adapter, the contract version, a credential
  fingerprint and the credential version, as `verifyAtlassianInstance` does.
  The runtime enforces the project allowlist itself.
- Old rows: `compile.ts` maps `settings.projects ?? []`, so a leftover datafile
  row cannot crash admin startup (`store.ts:184`). It has no credential and is
  never ready. The rollout deletes it first.

### Model-facing tools

Each tool is also available in Code Mode. `project` is optional with one
configured project; otherwise it is a configured name or ID.

| Tool                                                                | Endpoints  | Answer                                                                                                                                                                                                                                                                                                                                                                 |
| ------------------------------------------------------------------- | ---------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `optimizely_search({ query, project?, archived? })`                 | 2          | Flags (first 100): key, name, archived, per environment status and rules (key, type, status, traffic, primary metric, days running), running experiments first. "Partial: N of M" when capped; never "missing" on a capped page. An empty query lists the projects and their environments. `archived: true` searches archived flags, which explains "not in datafile". |
| `optimizely_flag({ flagKey, project?, environment? })`              | 3, 4, 5, 6 | Description, owner, times, archived, variables with defaults, and the other environments as a line each. For one environment (default `production`): rules in order with type, status, enabled, audiences with conditions, traffic per variation in percent, variable values, metrics, hypothesis, results URL, and the number of allow-listed users.                  |
| `optimizely_results({ flagKey, environment?, ruleKey?, project? })` | 4, 7       | Per metric (primary first) and variation: samples, value, lift, confidence interval and significance as reported; reach; start, `is_stale`, last calculated. Without `ruleKey`, uses the only experiment rule, or lists them.                                                                                                                                          |
| `optimizely_changes({ flagKey, project? })`                         | 3, 4, 8    | The last 25 changes of the flag and its rulesets: time, environment, summary, source, author e-mail, and before and after for plain settings (rule changes reduced to enabled, traffic and variation percentages).                                                                                                                                                     |

The search matches flag key, name and description only. The datafile tool
also matched rule keys, experiment and variation IDs, and audience names; rule
keys usually contain the flag key. The descriptions say what the search does
not match, that there is no bucketing, and that results are only as fresh as
Optimizely's last calculation.

### Privacy

Output is built from typed fields; no API object passes through.

- Allow-listed user IDs are only counted.
- Audience condition values on user-ID and e-mail attributes are hidden (the
  current datafile logic, moved).
- Change history shows before and after values only for scalar properties on
  an allowlist (status, enabled, traffic and percentages, keys, priorities),
  each at most 200 characters. Every other property is listed as "changed".
- Authors and flag owners are shown as e-mail addresses (decision 2).
- The provider reports its token to the existing `redactRuntimeOutput`
  registry. The `Bearer` pattern is redacted already.
- Each answer is valid JSON of at most 48 KB.

### Limits

- Requests within a call run one after another.
- One call makes at most 10 requests (a flag read: flag, ruleset, variations and up to 7 audiences).
- `429` gives "Optimizely rate limit, try again shortly", with no retry.
- No cache. Each answer is live.

### Rejected or cut (YAGNI, 2026-11-30)

| Cut                                                                 | Why it can go                                                                                                                                 |
| ------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------- |
| Token-optional kind (datafile plus REST)                            | Two paths for no question the API cannot answer.                                                                                              |
| `OPTIMIZELY_HOSTS` env variable, deployment-repo setting            | Fixed host like Slack's. Add the variable if a second Optimizely host appears.                                                                |
| Probe of `/v2/projects` with pagination, project-set hash           | Names come from the settings. Endpoint 1 per project proves both access and flag read. The runtime enforces the allowlist itself.             |
| Per-instance request budget, concurrency limit, call budget, caches | At most 10 sequential requests per call. A `429` becomes a readable error. Add a budget if a 429 shows up in the logs.                        |
| Project-wide change history, `since`, `limit`                       | The requests were "when was X turned on", which is always about a flag.                                                                       |
| Hide-by-default condition values                                    | The datafile tool's hide-list is live and reviewed. A default-hide allowlist would drop the storefront and platform values that answers need. |
| Experiment ID or results URL input                                  | Global IDs bypass the allowlist. The flag tool returns each rule's results URL.                                                               |
| A generic `optimizely_get(path)`                                    | The read-only proof would rest on one regex over free input.                                                                                  |
| The Optimizely MCP server                                           | It exposes writes.                                                                                                                            |

### Operator decisions (2026-11-30)

1. **Token owner: the operator's personal token** from `OPTIMIZELY_API_TOKEN`.
   It can write, so the code bounds are the only guard against a write.
   - As with Jira/Confluence (B82), the agent reads as the operator. Assign the
     tool only where channel members may see what the operator sees.
   - A Viewer-role user remains an optional hardening step.
2. **Authors and owners: e-mail addresses.**
3. **Credential custody: ship now.**
   - Every internal caller shares `ADMIN_INTERNAL_TOKEN`, and the secret route
     trusts a caller header (`apps/admin/src/app.ts:100-110`). A compromised
     internal process could therefore read the token.
   - That is true today for Atlassian, Cloudflare and Datadog.
   - A cli-runtime-only secret-read credential is a separate work item.

### Review

- Sol (GPT-6.2 Sol, high), 2026-11-30: "go with changes".
  - Every finding was checked against the code and adopted, or cut above with
    a reason.
  - The custody finding is decision 3.
- YAGNI pass, the same day: the cuts in the table above.

### Implementation deviations (2026-11-30)

- **Event search dropped.** `/v2/events` has no key filter and at most 100
  per page. The shop project has more than 900 events, with the newest past
  page 9. A live check found no match for a current key prefix. A search that
  misses current keys would mislead, so the tools do not search events.
  Revisit with a cache of the full list if event questions come up.
- **Change history covers the rulesets.** `entity=flag:{id}` returns only flag
  changes. "Who turned it on" is a ruleset change, so the call also passes
  `entity=ruleset:{id}` for each environment (at most 3) and reads the
  ruleset IDs first.
- **Old rows.** Compile projects `projects` only when the stored settings
  carry them. It does not emit `[]`, which the agent's assignment parser would
  reject for the whole document.

## Work

- [ ] Contracts: `tool-kinds.ts` (kind lists, fixed host, `projects`,
      assigned tool), `dto.ts`, regenerated mirrors.
- [ ] Admin: the `projects` textarea, the token field, compile with
      `?? []`; tests.
- [ ] cli-runtime: `optimizely-api.ts` (endpoints, sender, probe),
      `optimizely-runtime.ts` (the four operations, projections), registry
      entry, `handleOptimizely`; tests including the refusals.
- [ ] Agent: readiness trigger and verifier, `optimizelyViaRuntime`, the
      four tools, read allowlist, discovery, assignment parser, admin
      document; delete `datafile.ts` and its tests.
- [ ] Egress: `api.optimizely.com` in place of `cdn.optimizely.com`; test.
- [ ] T3 `tools`: Optimizely fake upstream, instance, GET-only assertion.
- [ ] Docs: `docs/optimizely.md`, `docs/authorization.md`,
      `docs/kubernetes-runtime.md`; mark the datafile plan superseded.

## Verification

- Deterministic: T0 to T2, T3 `application` and `tools`, T4 stub suite. The
  suites use synthetic upstreams only.
- Live acceptance: an operator-approved smoke check on staging in the test
  channel.
  - Questions: a rollout (`mp_enable_one_webview`), an archived "not in
    datafile" key, running "pdp" tests, the results of one running experiment,
    and "who changed X and when".
  - The operator's token is entered by a script that reads
    `OPTIMIZELY_API_TOKEN` and prints nothing.
- Evidence: Slack thread timestamps and test artifacts.

## Rollout

Staging is production. Follow the deployment repo's runbook, which drains the
service first.

1. Snapshot the legacy instance's settings, its assignment and the workspace
   prompt. Unassign and delete the datafile instance.
2. Merge upstream, then merge the digest bump.
3. Check that the cli-runtime pod can reach `api.optimizely.com:443`
   (read-only).
4. In the staging admin:
   - create the `optimizely` instance with the three projects and the token;
   - assign it to the test channel;
   - update the workspace prompt, which names `optimizely_lookup`.
5. Rollback:
   - while the new image runs, unassign and delete the REST instance;
   - roll back to the previous digest;
   - recreate the datafile instance from the snapshot, and restore the
     assignment and the prompt.

Done 2026-11-30 on staging: merged as #67, deployed with a digest bump, legacy
instance deleted first, REST instance Ready and assigned to the test channel,
workspace prompt updated. The live check in the test channel answered a
rollout and change-history question correctly in 36 s.

## Open items

- [x] Separate item: a cli-runtime secret-read credential in admin (#69).
- [ ] Optional: a Viewer-role Optimizely user for the agent.
- [ ] Bucketing and the reverse metric lookup, if requests grow.
