# Optimizely through the REST API, read-only

Status: Proposed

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
- bucketing a user ID ("which variation does user X get");
- a reverse metric lookup ("is event X a metric in any running experiment");
- Optimizely Web (classic) projects.

### What the API offers (probed 2026-11-30 with a personal token, GET only)

| Need | Call | Notes |
| --- | --- | --- |
| Projects visible to the token | `GET /v2/projects?per_page=100` | Three projects: Kaufland Marketplace `15115760175`, Native App `27569750524` and KEC B2B `5461509917114368`. All have `is_flags_enabled: true`. |
| Environments | `GET /flags/v1/projects/{p}/environments` | Includes `archived`. The token's `role` is `publish` on every environment, so **the token can write**. |
| Flag search | `GET /flags/v1/projects/{p}/flags?query=…&per_page=100[&archived=true]` | Matches key, name and description. Gives per environment the status, the rules (key, type, status, traffic, primary metric, days running, results URL) and the variation names. 1,277 flags in the shop project, of which 877 are archived. |
| One flag | `GET /flags/v1/projects/{p}/flags/{flag_key}` | Description, owner, created and updated times, variable definitions and per-environment `rules_detail`. |
| Ruleset | `GET /flags/v1/projects/{p}/flags/{flag_key}/environments/{env}/ruleset` | Per rule: audiences, variations with `percentage_included` (basis points), `allow_list`, metrics, hypothesis, enabled, created and updated times, and `layer_experiment_id`. |
| Variations | `GET /flags/v1/projects/{p}/flags/{flag_key}/variations` | Variable values per variation. |
| Audience | `GET /v2/audiences/{id}` | Name and JSON conditions. |
| Experiment | `GET /v2/experiments/{layer_experiment_id}` | `project_id`, `feature_key`, metrics, variations, status, `earliest` (start). |
| Results | `GET /v2/experiments/{id}/results` | Per metric and variation: value, samples, variance and lift; plus reach, start time and `is_stale`. About 5 KB. |
| Change history | `GET /v2/changes?project_id={p}[&entity=flag:{id}][&start_time=…]&per_page=…` | Before and after per property, the author's e-mail, the source, the environment. `entity=flag:{id}` and `entity=ruleset:{id}` filter. |
| Events | `GET /v2/events?project_id={p}&per_page=100&include_classic=true` | Returns a bare array. Paginated through `Link`. |

The `/v2` listing of experiments per project returns 400 and `/v2/features/{id}`
returns 404 (the operator's `optimizely` skill records both). Flag search is
the way in.

## Decisions and approach

### Replace the datafile, do not add to it

The `optimizely` kind becomes a token-backed cli-runtime kind like
`cloudflare`: a fixed public API host, one bearer token, and a provider that
probes, binds and re-validates every call. Cloudflare's transport mechanics
(TLS, deadline, body cap, fingerprint, grace) are the model. Its send
predicate is not, because it admits any `GET` under the base path and a
GraphQL `POST` (`cloudflare-api-adapter.ts:632-662`).

The datafile reader, `optimizely_lookup`, the `datafiles` setting and
`cdn.optimizely.com` in the egress tools set are removed (greenfield rule in
`AGENTS.md`).

A token-optional kind (datafile without a token, REST with one) was rejected.
No kind has an optional credential today. It would need a new readiness rule, a
runtime skip and an `api` flag in the assigned tool, all to keep a second code
path the operator asked to replace.

### Read-only by construction

The operator's token belongs to a user with `publish` rights, and Optimizely
personal access tokens carry the user's full permissions. No scope can be
removed from them. The egress proxy is CONNECT-only with TLS end to end
(`apps/egress/src/proxy.ts:131`), so it sees hosts, never methods. Read-only
must therefore hold in code.

1. **Closed operation set.** The model calls four typed tools (below). There is
   no path, method, header or URL parameter anywhere: not in the tools, not in
   the agent-to-runtime request, not in the provider.
2. **Validation in both processes.** The agent validates a call before it
   sends it to the cli-runtime, and the cli-runtime handler validates it again:
   strict body key allowlist, instance and team match, binding match, and the
   project allowlist (as `handleCloudflare` does for its own checks).
3. **One private sender** in `optimizely-api-adapter.ts`, the only code that
   holds the token at request time. It takes a typed endpoint value (one of
   the eleven calls in the table above, with its parameters), never a string
   path or URL. It builds the canonical URL itself:
   - origin `https://api.optimizely.com`;
   - path segments validated **before** encoding: project, experiment, flag
     and audience IDs `^[0-9]{1,20}$`, flag and environment keys
     `^[A-Za-z0-9_-]{1,64}$`;
   - query keys and **values** validated per endpoint (`per_page` 1 to 100,
     `page` 1 to 50, `archived` `true`, `query` at most 100 printable
     characters, `start_time` ISO 8601, `entity` `flag:<digits>`), with no
     duplicate keys.

   It sends a literal `GET` with no body and no caller-supplied headers. It
   uses `redirect: 'manual'`, refuses any 3xx without a follow-up request, caps
   bodies at 2 MB and has a 10 s deadline. Pagination never fetches `Link`,
   `next_url` or any URL from a response: it reads the page number and builds
   the next request from the typed endpoint. The readiness probe uses the same
   sender.
4. **Vendor documentation.** For each of the eleven endpoints, the plan
   records the Optimizely reference page that documents it as a read without
   side effects. This matters most for `/ruleset` and `/results`.
5. **Tests that prove it.**
   - Sender unit tests: the endpoint type admits no method. A crafted
     parameter is refused before `fetch`: an encoded `/`, `..`, `?` or `#` in
     a key, a non-numeric ID, an unknown query key, a duplicate key, or an
     out-of-range value. A 3xx gives exactly one `fetch` call and no
     follow-up.
   - A table test builds every endpoint with sample values and asserts that
     each URL is `GET`, has no body and matches its documented template.
   - Handler tests: an unknown operation, an extra body key or a project
     outside the allowlist is refused.
   - In T3 `tools`, the fake upstream records every request. The suite
     asserts each was a `GET` on a template, for direct calls, Code Mode
     calls, pagination and the probe.

A token of a dedicated Viewer-role Optimizely user would make the token itself
unable to write. The operator chose their personal token for now (decision
1), so nothing in this plan depends on it.

### Credential custody (decision 3, open)

The token is safe from the model and from every request path above. It is not
isolated from the other internal processes. Every internal caller shares
`ADMIN_INTERNAL_TOKEN`, and `GET /internal/tool-instances/<id>/secret` trusts a
caller-supplied `x-support-agent-caller` header (`apps/admin/src/app.ts:100-110,
691-723`). The code says so: "defense in depth against a confused caller, not
an isolation boundary". A compromised agent or slack process could therefore
read any cli-runtime credential. That is true today for the Cloudflare,
Datadog and Atlassian tokens; the Atlassian token is also the operator's
personal, write-capable token (B82).

A fix gives the cli-runtime its own secret-read credential that only admin
checks, with a test that the shared token cannot read a secret. It changes
admin authentication for every kind, so it is proposed as its own work item,
not as part of this one. The operator decides whether Optimizely waits for it.

### Project allowlist

- Settings: `projects`, 1 to 10 numeric project IDs, a textarea with one ID per
  line. The token may see more projects. lumi reads and returns only the
  listed ones, checked in both processes.
- Endpoints under `/projects/{p}` carry the project in the path, which is
  checked against the allowlist before the request.
- `/v2/experiments/{id}` and `/v2/audiences/{id}` are global. Their IDs are
  never taken from the model directly:
  - Audience IDs come only from a ruleset the runtime has just read for an
    allowed project.
  - For results, the model names `project`, `flagKey`, `environment` and
    optionally `ruleKey`. The runtime reads that ruleset and takes the rule's
    `layer_experiment_id` from it. A results-page URL holds the project ID,
    and the flag tool returns each rule's results URL, so the model can map
    one to the other without a global lookup.

### Kind, settings and old rows

- `optimizely` moves into `CREDENTIAL_KINDS` and `CLI_RUNTIME_KINDS`. The
  policy code stays `op`.
- The host is fixed at `api.optimizely.com`. An empty host is normalized to it,
  like `CLOUDFLARE_API_HOST`.
- Token: the shared credential rule.
- `AssignedTool` and `ChannelToolDto` carry `projects` in place of `datafiles`.
  The generated admin and Slack mirrors are regenerated.
- Old rows would break startup. Admin recompiles at startup
  (`store.ts:184-190`), and `assignedTool` maps the stored settings even for
  unready instances (`compile.ts:244, 282-284`). A row that still holds
  `datafiles` would throw on `projects`, and the old image would throw on a new
  row in the reverse direction.
  - The new compile treats an `optimizely` row without valid `projects` like a
    legacy web search row: not ready, detail "recreate this instance", no
    settings projected. A startup test covers it.
  - The rollout deletes the legacy instance before the upgrade anyway, and the
    rollback deletes the new one first (see [Rollout](#rollout)).
  - The cli-runtime already skips rows that fail validation
    (`parseSyncedInstance` returns null).

### Readiness

- `optimizely` joins the assigned list that triggers the cli-runtime readiness
  fetch (`application/bindings/read-services.ts:93`). Without it, an
  Optimizely-only channel never qualifies.
- Probe: `GET /v2/projects` with pagination through the sender, then
  `GET /flags/v1/projects/{p}/environments` for each configured project, which
  proves flag read access, not just visibility.
  - Ready when every project is listed, flags-enabled and readable.
  - `401` gives `invalid credential`.
  - `403` on a project names that project.
- The binding records the credential version, a credential fingerprint and a
  hash of the exact configured project set; `verifyOptimizelyInstance` checks
  all three, like `verifyCloudflareInstance`.
- A stale binding is re-probed at most every 60 s, and `invalid_auth` forces a
  re-probe. Grace comes from `readiness-grace.ts`.

### Model-facing tools

There are four tools, also in Code Mode as `external_optimizely_*`. `project`
is optional when one project is configured, and otherwise is a configured
project ID. The project names come from the probe and appear in the tool
description.

| Tool | Calls | Answer |
| --- | --- | --- |
| `optimizely_search({ query, project?, archived? })` | Flag search (first page of 100); the events list, filtered on its key by the cli-runtime | Matching flags: key, name, archived, per environment enabled/status and its rules (key, type, status, traffic, primary metric, days running). Running experiments come first. Then matching event keys. `archived: true` searches archived flags (explains "not in datafile"). An empty query lists the projects with their environments. |
| `optimizely_flag({ flagKey, project?, environment? })` | Flag, the ruleset of one environment (default `production`), variations, the rule audiences | Description, owner, created/updated, archived; variables with defaults; the other environments as a one-line summary each (from the flag read). For the chosen environment: the rules in priority order with type, status, enabled, audience logic with names and conditions, traffic per variation in percent, variable values per variation, metrics, hypothesis, times, results URL, and the number of allow-listed users. |
| `optimizely_results({ flagKey, environment, ruleKey?, project? })` | Ruleset, experiment, results | The rule (the only experiment rule when `ruleKey` is omitted, otherwise an error listing them). Start time, status, `is_stale`, last calculated. Per metric (primary first) and variation: samples, value, lift with confidence interval and significance as the API reports them, and the winning direction. Reach per variation. |
| `optimizely_changes({ project?, flagKey?, since?, limit? })` | Change history (one page, at most 50), with `entity=flag:{id}` when a flag is named | Newest first: time, environment, summary, source, author e-mail, and per changed property its name with before and after for safe properties only (see [Privacy](#privacy)). |

What the search cannot find, and the description says so:

- The datafile tool also matched rule keys, experiment and variation IDs, and
  audience names. Flag search matches flag key, name and description only.
  Rule keys usually contain the flag key; the parity test records which of
  the datafile tool's live questions still resolve.
- One page of 100 flags. When the API reports more matches, the answer says
  "partial: N of M" and asks for a narrower query. It never says a key is
  missing or deleted on a capped page.

Each tool description also says what is missing: no bucketing, and results
are only as fresh as Optimizely's last calculation.

### Privacy

All output is built from projected, typed fields. No API object is passed
through.

- Allow-listed user IDs are only counted.
- Audience conditions show attribute names and match types. Values are shown
  only for an allowlist of non-personal attributes (storefront, platform,
  device, app version and the like). Every other value is hidden by default,
  including unknown and custom attributes.
- Change history: property names always. Before and after values only for an
  allowlist of properties (status, enabled, traffic and `percentage_included`,
  rule and variation keys, priorities), each capped at 200 characters. Audience
  conditions, allow lists and variable values are reported as "changed", with
  no values.
- Authors and flag owners: e-mail addresses (decision 2).
- The cli-runtime registers the exact token of every Optimizely instance, plus
  the request's own token, in `redactRuntimeOutput`, so a rotation mid-call
  cannot unmask it.
- The 48 KB cap is applied after projection, redaction and serialization, and
  the result is always valid JSON.

### Limits

- One tool call makes at most 8 API requests and has one 20 s budget. At most
  4 requests run at once.
- The cli-runtime limits each instance to 120 requests per minute. Above that
  it answers "Optimizely request budget used up, try again shortly". This
  bounds Code Mode (50 reads per script) and protects the operator's own rate
  limit.
- `429` is answered the same way, with no retry inside the call.
- Only the events list is cached: 5 min per instance and credential version.
  Everything else is fetched fresh, so "is it running now" and "who changed it
  a minute ago" are answered from live data.

### Egress and deployment

- The cli-runtime admits the host through `OPTIMIZELY_HOSTS=api.optimizely.com`
  (`ADMITTED_ENV`). Compose passes it to the cli-runtime and the egress proxy.
  `.env.example` and the T3 DNS, runtime and proxy wiring (`run-native.mjs`)
  get it too. `cdn.optimizely.com` is removed from the tools set.
- Kubernetes has no proxy. The deployment repo sets `OPTIMIZELY_HOSTS` next to
  `CLOUDFLARE_HOSTS` in `values-base.yaml`. That setting is application
  admission, not network policy. Before rollout, a read-only check from the
  cli-runtime pod confirms `api.optimizely.com:443` is reachable.

### Rejected alternatives

- **Keep the datafile and add REST beside it:** two paths and an optional
  credential, for no question the API cannot answer.
- **Run it in the agent like the datafile reader:** the agent would hold the
  token in memory. Every other credential lives only in the cli-runtime.
- **A generic `optimizely_get(path)`:** the read-only proof would rest on one
  regex over free input.
- **Taking experiment IDs or results URLs from the model:** global IDs bypass
  the project allowlist.
- **The Optimizely MCP server:** it exposes writes, and the operator's skill
  rules it out.

### Operator decisions

1. **Token owner: the operator's personal token** from `OPTIMIZELY_API_TOKEN`
   (2026-11-30). It can write, so the code bounds are the only guard against a
   write. A Viewer-role user for lumi remains a later hardening option.
   - Like Jira/Confluence (B82), lumi then reads as the operator. Assign the
     tool only where channel members may see what the operator sees.
2. **Authors and owners: e-mail addresses** (2026-11-30).
3. **Credential custody: open.** Ship Optimizely now on the existing
   shared-token custody (as Atlassian, Cloudflare and Datadog are today), or
   only after the separate cli-runtime secret-read credential lands.

### Review

Sol (GPT-6.2 Sol, high) reviewed the first draft on 2026-11-30: "go with
changes, no rollout until the must-fixes are verified". Each finding was
checked against the code. All are folded in above:

| Finding | Outcome |
| --- | --- |
| Shared admin token can read the secret | Confirmed (`app.ts:100-110`), pre-existing for every cli-runtime kind. Decision 3 and a separate work item. |
| Copy Cloudflare's mechanics, not its predicate; typed sender; query values; no URL following; zero follow-ups on 3xx | Adopted. |
| Global experiment and audience IDs bypass the allowlist | Adopted: IDs only from a ruleset of an allowed project; results take flag, environment and rule. |
| Old rows break startup, rollback reverse | Confirmed (`compile.ts:282-284`, `store.ts:184`). Compile guard, plus delete before upgrade. |
| History values and unknown conditions can leak | Adopted: value allowlists, everything else hidden. |
| Live tests with a productive token conflict with the test rules | Adopted: suites stay synthetic; live acceptance is an operator-approved staging check. |
| Readiness trigger list, probe pagination, 401 vs 403, T3 wiring, pod egress | Adopted. |
| Search parity, partial pages, one environment per read, fan-out | Adopted. Code Mode stays exposed, bounded by the per-instance request budget instead of a new exclusion mechanism. |

## Work

- [ ] Contracts: `tool-kinds.ts` (kind lists, host, `projects`, assigned tool),
      `dto.ts`, regenerate the mirrors.
- [ ] Admin: form textarea and token field, compile `projects` with the
      old-row guard; tests including startup with a legacy row.
- [ ] cli-runtime: `optimizely-api-adapter.ts` (typed endpoints, the one
      sender), `optimizely-api-provider.ts` (probe, fingerprint, project-set
      hash, grace, request budget, events cache), registry entry,
      `handleOptimizely`, `OPTIMIZELY_HOSTS`, redaction; tests including the
      refusals and the endpoint table.
- [ ] Agent: readiness trigger and `verifyOptimizelyInstance`,
      `optimizelyViaRuntime`, the four tools in `service-catalog.ts`, the
      allowlist in `mastra/tools/read-services.ts`, discovery, assignment
      parser, admin document; projections and privacy allowlists; delete
      `datafile.ts` and its tests.
- [ ] Egress: drop `cdn.optimizely.com`, admit `OPTIMIZELY_HOSTS`; compose,
      `.env.example`; test.
- [ ] T3 `tools`: Optimizely fake upstream (fixtures shaped from the probed
      responses, with no real personal data), instance, GET-only assertion
      over every path.
- [ ] Docs: `docs/optimizely.md` (including the vendor reference per
      endpoint), `docs/authorization.md`, `docs/kubernetes-runtime.md`; mark the
      datafile plan superseded.
- [ ] Deployment repo: `OPTIMIZELY_HOSTS` for the cli-runtime.

## Verification

- Deterministic: T0 to T2, T3 `application` and `tools`, T4 stub suite. The
  suites use synthetic upstreams only; no productive credential enters a test
  (`AGENTS.md`, `docs/live-test-rules.md`).
- Live acceptance: after deployment, with the operator's approval, the
  operator's token is entered into the staging admin by a script that reads
  `OPTIMIZELY_API_TOKEN` and prints nothing. Then questions in the test
  channel:
  - a rollout (`mp_enable_one_webview`);
  - an archived "not in datafile" key;
  - running "pdp" tests;
  - the results of one running experiment;
  - "who changed X and when".

  This is an operator smoke check on production, not a test suite.
- Evidence: Slack thread timestamps and test artifacts.

## Rollout

Staging is production. Each step needs the operator's approval and follows the
deployment repo's runbook (drain first).

1. Snapshot the legacy instance's settings, its assignments and the workspace
   prompt. Unassign and delete the datafile instance.
2. Merge upstream. Merge the deployment MR (`OPTIMIZELY_HOSTS`) together with
   the digest bump.
3. Run the read-only egress check from the cli-runtime pod.
4. In the staging admin:
   - create an `optimizely` instance with the three projects and the token
     (by the script above);
   - assign it to the test channel only;
   - update the workspace prompt, which names `optimizely_lookup`.
5. Rollback: while the new image runs, unassign and delete the REST instance.
   Roll back to the previous digest. Recreate the datafile instance from the
   snapshot, and restore the assignment and the prompt.

## Open items

- [ ] Operator: decision 3 (credential custody).
- [ ] Separate item: a cli-runtime secret-read credential in admin.
- [ ] A Viewer-role Optimizely user for lumi (hardening, optional).
- [ ] Bucketing and the reverse metric lookup, if requests grow.
