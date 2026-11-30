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
by the cli-runtime. It answers everything the datafile tool answered, plus
results, metrics, change history, descriptions and archived flags. No request
other than a `GET` to a fixed set of read endpoints can leave the process.

Out of scope:

- any write;
- bucketing a user ID ("which variation does user X get");
- a reverse metric lookup ("is event X a metric in any running experiment");
- Optimizely Web (classic) projects.

### What the API offers (probed 2026-11-30 with a personal token)

| Need | Call | Notes |
| --- | --- | --- |
| Projects visible to the token | `GET /v2/projects?per_page=100` | Three projects: Kaufland Marketplace `15115760175`, Native App `27569750524` and KEC B2B `5461509917114368`. All have `is_flags_enabled: true`. |
| Environments | `GET /flags/v1/projects/{p}/environments` | Includes `archived`. The token's `role` is `publish` on every environment, so **the token can write**. |
| Flag search | `GET /flags/v1/projects/{p}/flags?query=…&per_page=100[&archived=true]` | Matches key, name and description. Gives per environment the status, the rules (key, type, status, traffic, primary metric, days running, results URL) and the variation names. 1,277 flags in the shop project, of which 877 are archived. |
| One flag | `GET /flags/v1/projects/{p}/flags/{flag_key}` | Description, owner, created and updated times, variable definitions and per-environment `rules_detail`. |
| Ruleset | `GET /flags/v1/projects/{p}/flags/{flag_key}/environments/{env}/ruleset` | Per rule: audiences, variations with `percentage_included` (basis points), `allow_list`, metrics, hypothesis, enabled, created and updated times. |
| Variations | `GET /flags/v1/projects/{p}/flags/{flag_key}/variations` | Variable values per variation. |
| Audience | `GET /v2/audiences/{id}` | Name and JSON conditions. |
| Experiment | `GET /v2/experiments/{layer_experiment_id}` | Metrics, variations, status, `earliest` (start). |
| Results | `GET /v2/experiments/{id}/results` | Per metric and variation: value, samples, variance and lift; plus reach, start time and `is_stale`. About 5 KB. |
| Change history | `GET /v2/changes?project_id={p}[&entity=flag:{id}][&start_time=…]&per_page=…` | Before and after per property, the author's e-mail, the source, the environment. 31,512 pages of 3 for the shop project. |
| Events | `GET /v2/events?project_id={p}&per_page=100&include_classic=true` | Returns a bare array. Paginated through `Link`. |

The `/v2` listing of experiments per project returns 400 and `/v2/features/{id}`
returns 404 (the `optimizely` skill records both). Flag search is the way in.

## Decisions and approach

### Replace the datafile, do not add to it

The `optimizely` kind becomes a token-backed cli-runtime kind like
`cloudflare`, its closest model: a fixed public API host, one bearer token,
GET-only REST, and a provider that probes, binds and re-validates every call.

The datafile reader, `optimizely_lookup`, the `datafiles` setting and
`cdn.optimizely.com` in the egress tools set are removed (greenfield rule in
`AGENTS.md`). The API covers every datafile question. It also adds archived
flags, paused rules and descriptions.

A token-optional kind (datafile without a token, REST with one) was considered
and rejected. No kind has an optional credential today. It would need a new
readiness rule, a runtime skip and an `api` flag in the assigned tool, all to
keep a second code path the operator asked to replace.

### Read-only: four independent bounds

The operator's token belongs to a user with `publish` rights, and Optimizely
personal access tokens carry the user's full permissions. No scope can be
removed from them. The egress proxy is CONNECT-only with TLS end to end
(`apps/egress/src/proxy.ts`), so it sees hosts, never methods. Read-only must
therefore hold in code, by construction and by test.

1. **Closed tool surface.** The model calls four typed tools (below). There is
   no generic path or method parameter. Each operation maps to fixed path
   templates whose every variable segment is validated: project and experiment
   IDs `^[0-9]{1,20}$`, flag and environment keys `^[A-Za-z0-9_-]{1,64}$`,
   audience IDs numeric. The query string is built from typed values only.
2. **Validation in both processes.** The agent validates the call before it
   sends it to the cli-runtime (`read-services.ts`), and the cli-runtime
   handler validates it again against its own snapshot. This is the same as
   `handleCloudflare` and `cloudflare-api-provider.ts`: strict body key
   allowlist, instance and team match, binding match.
3. **Pinned send function**, the only code that attaches the token
   (`optimizely-api-adapter.ts`, modelled on `cloudflare-api-adapter.ts`). It
   refuses before `fetch` unless **all** of these hold:
   - the method is `GET` and the body is `null`;
   - the origin is `https://api.optimizely.com`, with no user info and no hash;
   - the path matches one of the read templates above, and nothing else
     (`/ruleset` only as a whole final segment, and never `/archive`,
     `/unarchive`, `/enabled`, `/disabled` or `/results/…/export`);
   - the query keys come from a per-template allowlist, with `per_page` at
     most 100.

   It also sends `redirect: 'manual'` and refuses 3xx, caps bodies at 2 MB,
   uses a 10 s deadline, and returns fixed error sentences.
4. **Tests that prove it.**
   - Adapter unit tests: `POST`, `PUT`, `PATCH` and `DELETE` on every template,
     a `GET` with a body, a write-shaped path (`…/ruleset` `PATCH`,
     `…/archive`), an encoded or `..` segment, a foreign origin and a 3xx are
     all refused **without calling `fetch`**.
   - Runtime and handler tests: an unknown operation or an extra body key is
     refused.
   - The T3 `tools` fake upstream records every request and the suite asserts
     each one was a `GET` on a template.

An optional fifth bound is a token of a dedicated Optimizely user with the
Viewer role, which makes the token itself unable to write. The operator chose
their personal token for now (see
[Operator decisions](#operator-decisions-2026-11-30)), so the plan does not
depend on it.

### Kind and settings

- `optimizely` moves into `CREDENTIAL_KINDS` and `CLI_RUNTIME_KINDS`. The
  policy code stays `op`.
- The host is fixed at `api.optimizely.com`. An empty host is normalized to it,
  like `CLOUDFLARE_API_HOST`.
- Token shape: 8 to 4,096 characters, no whitespace (the shared credential
  rule). Personal tokens start with `2:`; the plan does not require that.
- Settings: `projects`, 1 to 10 numeric project IDs, a textarea with one ID per
  line. It is an allowlist: the token may see more projects, but lumi only
  reads the listed ones, and every call is checked against it in both
  processes. Names, environments and platform come from the API.
- `AssignedTool` and `ChannelToolDto` carry `projects` in place of `datafiles`.
  The generated admin and Slack mirrors are regenerated.
- Old rows. A stored instance with `datafiles` fails `validateToolInstance`,
  so the cli-runtime skips it (`parseSyncedInstance` returns null). The admin
  shows it as "no credential", and it is never ready, so it fails closed. The
  rollout replaces the one staging instance, so no migration is needed.

### Readiness probe

The probe calls `GET /v2/projects?per_page=100` with the token. It is ready
when every configured project is listed and `is_flags_enabled` is set.
Otherwise the detail names the missing project, and `401` or `403` gives
`invalid credential`.

The probe also records a credential fingerprint (a sha256 prefix) and a hash
of the project set, as Cloudflare records its zone set. A stale binding is
re-probed at most every 60 s, and an `invalid_auth` answer forces a re-probe.
Retry and last-good grace come from `readiness-grace.ts`.

### Model-facing tools

There are four tools, also in Code Mode as `external_optimizely_*`. Each
answer is JSON of at most 48 KB. `project` is optional when one project is
configured, and otherwise accepts an ID or a unique name prefix.

| Tool | Calls | Answer |
| --- | --- | --- |
| `optimizely_search({ query, project?, archived? })` | Flag search per project; the events list, filtered on its key by the cli-runtime (cached 5 min) | Matching flags: key, name, archived, per environment enabled/status and its rules (key, type, status, traffic, primary metric, days running). Running experiments come first, so "which tests run for X" survives the cap. Then matching event keys. With `archived: true` the search also covers archived flags, which explains "not in datafile". An empty query lists the projects with their environments. |
| `optimizely_flag({ flagKey, project?, environment? })` | Flag, ruleset per environment (only the named one if given), variations, audiences (cached 5 min) | Description, owner, created/updated, archived; variables with defaults; per environment the rules in priority order with type, status, enabled, audience logic with names and conditions, traffic per variation in percent, variable values per variation, metrics, hypothesis, start and update times, the `layer_experiment_id`, the results URL, and the number of allow-listed users. |
| `optimizely_results({ experimentId \| resultsUrl })` | Experiment, results | Start time, status, `is_stale`, last calculated; per metric (primary first) and variation: samples, value, lift with confidence interval and significance as the API reports them, the winning direction, and reach per variation. A results-page URL is parsed for its `experiments/{id}` segment. |
| `optimizely_changes({ project?, flagKey?, since?, limit? })` | Change history, with `entity=flag:{id}` when a flag is named | Newest first, at most 50: time, environment, summary, source, author, and the changed properties with before and after (each value capped at 500 characters). |

The descriptions tell the model what each tool lacks: no bucketing, and
results are as fresh as Optimizely's last calculation.

### Privacy

- Allow-listed user IDs are only counted, never returned (as before).
- Audience condition values on user-ID and e-mail attributes are hidden (the
  current datafile logic, moved).
- Authors in the change history and flag owners are employee e-mail
  addresses. "Who turned this on, and when" is a core request, so the author
  is returned (operator decision, below).
- The token never leaves the cli-runtime. Its shape is added to
  `redactRuntimeOutput`.

### Caching and limits

- The cli-runtime caches projects, environments, audiences and events for
  5 min per instance and credential version.
- Flags, rulesets, results and changes are fetched fresh, so "is it running
  now" and "who changed it a minute ago" are answered from live data.
- One tool call makes at most 12 API requests. An answer for every environment
  of a flag with audiences is about 6 requests.
- `429` is answered with "Optimizely rate limit, try again shortly", with no
  retry inside the call.

### Egress and deployment

- The cli-runtime admits the host through `OPTIMIZELY_HOSTS=api.optimizely.com`
  (`ADMITTED_ENV`). Compose passes it to the cli-runtime and the egress proxy.
  `cdn.optimizely.com` is removed from the tools set.
- Kubernetes has no proxy. The deployment repo sets `OPTIMIZELY_HOSTS` next to
  `CLOUDFLARE_HOSTS` in `values-base.yaml`, and the cli-runtime pod needs
  egress to `api.optimizely.com:443` (checked before rollout).

### Rejected alternatives

- **Keep the datafile and add REST beside it:** two paths and an optional
  credential, for no question the API cannot answer.
- **Run it in the agent like the datafile reader:** the agent would hold the
  token. Every other credential lives only in the cli-runtime.
- **A generic `optimizely_get(path)`:** smaller code, but the read-only proof
  would rest on one regex over free input. The fixed operations make the
  allowed set enumerable and testable.
- **The Optimizely MCP server:** it exposes writes, and the operator's
  skill rules it out.

### Operator decisions (2026-11-30)

1. **Token owner: the operator's personal token** from `OPTIMIZELY_API_TOKEN`.
   It can write, so the code bounds are the only guard. A Viewer-role user for
   lumi remains a later hardening option.
   - Like Jira/Confluence (B82), lumi then reads as the operator. Assign the
     tool only where channel members may see what the operator sees.
2. **Authors: e-mail addresses.** Change authors and flag owners are returned
   as the API gives them.

## Work

- [ ] Contracts: `tool-kinds.ts` (kind lists, host, `projects`, assigned tool),
      `dto.ts`, regenerate the mirrors.
- [ ] Admin: form textarea and token field, compile `projects`; tests
      (`tool-kinds.test.ts`, `app.test.ts`, `compile.test.ts`).
- [ ] cli-runtime: `optimizely-api-adapter.ts` (pinned GET-only send, path
      templates, query allowlists), `optimizely-api-provider.ts` (probe,
      fingerprint, grace, cache), registry entry, `handleOptimizely` route,
      `OPTIMIZELY_HOSTS`, redaction; tests including the write refusals.
- [ ] Agent: readiness binding and `verifyOptimizelyInstance`,
      `optimizelyViaRuntime`, the four tools in `service-catalog.ts`, the
      allowlist in `mastra/tools/read-services.ts`, discovery, assignment
      parser, admin document; move the condition redaction; delete
      `datafile.ts` and its tests.
- [ ] Egress: drop `cdn.optimizely.com`, admit `OPTIMIZELY_HOSTS`; compose
      and `.env.example`; test.
- [ ] T3 `tools`: Optimizely fake upstream, instance, GET-only assertion.
- [ ] Docs: `docs/optimizely.md`, `docs/authorization.md`,
      `docs/kubernetes-runtime.md`; mark the datafile plan superseded.
- [ ] Deployment repo: `OPTIMIZELY_HOSTS` for the cli-runtime.

## Verification

- Deterministic: T0 to T2, T3 `application` and `tools`, T4 stub suite.
- Local live (main instance, operator token from the environment, never
  printed): the four tools against the three projects; a recorded proof that
  no non-GET left the cli-runtime (egress proxy log of hosts plus the adapter
  refusal tests).
- Staging live in #test-1234: a rollout question (`mp_enable_one_webview`), a
  "not in datafile" key that is archived, running "pdp" tests, results of one
  running experiment, and "who changed X and when".
- Evidence: Slack thread timestamps, test artifacts.

## Rollout

1. Merge upstream. Merge the deployment MR (`OPTIMIZELY_HOSTS`) together with
   the digest bump, with the operator's approval, following the deployment
   repo's runbook.
2. With approval, in the staging admin:
   - delete the datafile instance;
   - create an `optimizely` instance with the three projects and the token, by
     a script that reads `OPTIMIZELY_API_TOKEN` and prints no secret;
   - assign it to #test-1234;
   - update the workspace prompt, which names `optimizely_lookup`.
3. Rollback: the previous image digest, and recreate the datafile instance
   from the recorded SDK keys.

## Open items

- [ ] A Viewer-role Optimizely user for lumi (hardening, optional).
- [ ] Bucketing and the reverse metric lookup, if requests grow.
