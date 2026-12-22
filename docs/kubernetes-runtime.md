# Kubernetes runtime image

GitHub Actions publishes the unified `linux/amd64` runtime to `ghcr.io/fooku18/support-bot`, together with the [coding sandbox image](sandbox.md#the-sandbox-image) `ghcr.io/fooku18/support-bot-sandbox`. A push to `main` that changes either image's build inputs or the publish checks triggers the workflow. For an on-demand publish, select **Actions → Publish runtime image → Run workflow** and choose the ref to publish; a run on any ref other than `main` publishes only `sha-<full-commit>` tags. There are no release tags.

The workflow qualifies both images before it publishes either: the runtime smoke test and the sandbox contract test under runc and gVisor. It publishes both or neither. Both carry the same `sha-<full-commit>` tag and the same `org.opencontainers.image.revision` label. An image already published for the commit is reused, each image on its own. Pin the two images by digest to builds of the same commit: the publish job's summary lists both pinned references (`image@sha256:…`). The runtime image reports its commit to `sandbox-check` as `SUPPORT_AGENT_REVISION`.

On `main`, a separate promote job then records the pair and moves both `main` tags to it.

**Consumers pin both images by digest.** The deployment pins builds of one commit and its `pins:check` compares the two revision labels. To find the current `main` pair, read the promotion record; never deploy the `main` tags themselves.

**The promotion record** is the single source of the current `main` pair. It is the tag `main-pair` in the runtime repository: a small image of its own (one file that repeats the record), pushed with OCI media types so that its manifest carries three annotations:

| Annotation                                     | Value                                         |
| ---------------------------------------------- | --------------------------------------------- |
| `org.opencontainers.image.revision`            | The full commit of the pair                   |
| `io.github.fooku18.support-bot.runtime.digest` | The runtime manifest's `sha256:` digest       |
| `io.github.fooku18.support-bot.sandbox.digest` | The sandbox image manifest's `sha256:` digest |

GHCR cannot update two repositories in one write, but the record is one tag in one repository, so a reader sees either the previous pair or the new one. It does not wrap the runtime manifest: the pair is pushed with Docker media types, and a Docker manifest list cannot carry annotations. Read it with:

```sh
docker buildx imagetools inspect ghcr.io/fooku18/support-bot:main-pair --raw | jq .annotations
```

Then pin `ghcr.io/fooku18/support-bot@<runtime digest>` and `ghcr.io/fooku18/support-bot-sandbox@<sandbox digest>`. Both digests are also that commit's `sha-<full-commit>` tags.

The promote job works in this order:

- **Serialized:** every `main` promotion shares one concurrency group. A promotion waits for the running one and never cancels it. GitHub keeps one waiting job per group, and the last arrival takes it, even an older commit's run whose qualification finished later.
- **Newest qualified pair:** so the job does not promote just its own commit. It fetches `main` and walks its first-parent history from the head down to the run's commit, newest first. It promotes the first commit whose `sha-` pair is published in both repositories with matching revision labels. A later promotion of that commit then finds the record already there and writes nothing. A passed-over run's `sha-` pair stays published.
- **Forward only:** the record moves only to a commit that descends from the one it names (`git merge-base --is-ancestor`). If no such commit qualifies, or `main` no longer contains the run's commit, nothing moves and the summary says so.
- **Record first:** the job writes the record after both `sha-` tags are verified and before any `main` tag moves. If the write fails after three attempts, no `main` tag moves and the job fails.
- **Tags follow:** each `main` tag then moves to the record's digest, retried up to three times. Afterwards, both must hold those digests with the record's revision label.
- **Compensated:** if the second `main` tag cannot move, the job moves the first back to the digest it held before, so both `main` tags name the previous pair while the record already names the new one. The job then fails and its summary names the record and what each `main` tag holds. If moving back fails too, the summary says which tag points where. A re-run of the job or the next promotion moves both tags to the pair the record names.

After a successful run, copy the `FROM` line from the publish job's summary into your downstream deployment Dockerfile if you build a wrapper image. The digest pins the exact single-platform manifest that passed the runtime smoke test.

```dockerfile
FROM ghcr.io/fooku18/support-bot:sha-<full-commit>@sha256:<digest>
```

Each package publishes a `sha-<full-commit>` tag on every build and a `main` tag for default-branch publishes; the runtime package also holds the `main-pair` record. There are no release or `latest` tags. For a private GHCR package, configure the downstream CI builder's registry authentication for `ghcr.io` using an account with package read access and a read-only GitHub personal access token (classic) scoped to `read:packages`. Store it as a masked CI credential.

Use the published image (or a downstream wrapper image built from it) as the container image for each workload. Keep the image entrypoint and select each process with the container's `args`.

| Workload                | Container args       | Purpose                                                                                                                                 |
| ----------------------- | -------------------- | --------------------------------------------------------------------------------------------------------------------------------------- |
| Agent Deployment        | `["agent"]`          | Answers and, with the [coding switches](#coding-switches), coding runs. Use one replica and a Recreate rollout for the singleton lease. |
| Adapter Deployment      | `["adapter"]`        | Reads its configuration from the process environment. Run one Slack Socket Mode receiver per app. Use Recreate to avoid overlap.        |
| Admin Deployment        | `["admin"]`          | Settings service. Mount writable storage at `/var/lib/support-agent-admin` for local state.                                             |
| Admin Job               | `["admin-cli", ...]` | Pass admin CLI arguments as separate strings.                                                                                           |
| Provision Job           | `["provision"]`      | Explicit fresh-install hook for database and role creation.                                                                             |
| Upgrade Job             | `["upgrade"]`        | Framework schema and application migrations on an existing store. Run it with each new image.                                           |
| Telemetry Deployment    | `["telemetry"]`      | Optional long-running partition maintenance.                                                                                            |
| Tool runtime Deployment | `["cli-runtime"]`    | Starts the REST/MCP service with `--serve`. Explicit arguments replace that default.                                                    |
| Egress Deployment       | `["egress"]`         | Coding sandbox proxy with `EGRESS_MODE=sandbox`. See [sandbox egress proxy](#sandbox-egress-proxy).                                     |
| Registry proxy          | `["registry-proxy"]` | Pull-only TLS proxy for one private registry, so sandboxes pull without a credential. See [registry proxy](#registry-proxy).            |
| Code Mode Deployment    | `["code-mode"]`      | Runs [Code Mode](code-mode.md) scripts in isolates; holds no credentials. See [Code Mode worker](#code-mode-worker).                    |

Use `runAsNonRoot: true`, `runAsUser: 1000`, a read-only root filesystem, dropped capabilities and a writable `emptyDir` at `/tmp`. Set volume ownership for UID/GID 1000. Configure agent probes to send its service bearer token to `/healthz` and `/readyz` (for example via an exec probe reading the container environment). Set each workload's own env and service ports using [the Compose roles](../deploy/compose.yaml) as a reference. Omit `EGRESS_PROXY_URL` when cluster policy handles outbound traffic. Restrict ingress, egress and Secret references per role.

The unified image supports answer-only execution and REST/MCP tools. REST/MCP tools include GitLab reads: set `GITLAB_HOSTS` on the tool runtime. [Code Mode](code-mode.md) needs its channel assignment and `CODE_MODE_URL` on the agent; without it, or while the worker is unreachable or full, assigned reads still work as direct tool calls. For plain Slack and Studio answers omit both `CLI_RUNTIME_URL` and `CLI_RUNTIME_TOKEN`; configure both to use the tool service. Assigned CLI-backed tools are unavailable without it. Web fetch independently uses the page reader (`NATIVE_WEB_FETCH_MODEL`, `NATIVE_WEB_FETCH_API_KEY` and optionally `NATIVE_WEB_FETCH_BASE_URL` on the agent, see [native answers](native-answer.md)). The reader settings are for workloads; Compose does not pass them. [Optimizely](optimizely.md) and [Opsgenie](opsgenie.md) read through the tool runtime and need its egress to `api.optimizely.com` and `api.opsgenie.com`.

Supply `NATIVE_PG_PASSWORD`, `NATIVE_ANTHROPIC_API_KEY`, `NATIVE_OPENAI_API_KEY`, `NATIVE_VERTEX_CREDENTIALS` (service account JSON) and `NATIVE_OBSERVABILITY_PASSWORD` as needed via `valueFrom.secretKeyRef` or their respective `_FILE` variables pointing to absolute mounted paths. Select one source per secret. Provider credentials belong only in the agent and only active provider routes require them.

For TCP provisioning set `NATIVE_PG_HOST`, optional `NATIVE_PG_PORT` (default 5432), `NATIVE_PG_ADMIN_PASSWORD` or its `_FILE`, and the new runtime role's `NATIVE_PG_PASSWORD` or its `_FILE`. The Job connects as `postgres` to database `postgres` and initializes `native_answer`. Socket maintenance uses `NATIVE_PG_SOCKET` instead. The telemetry maintainer uses the same maintenance connection and its own observability password. Keep maintenance credentials out of the agent Deployment.

Enable the provision hook only for a fresh install. An existing role or database causes refusal, including on a retry after partial creation. Disable this hook for upgrades to an initialized store and run the upgrade Job instead: the agent waits up to 90 seconds at start for the [migrations](database-migrations.md) of its image, within the default liveness budget,, and its startup check fails when a new framework version reads columns the store lacks. The upgrade Job uses the same maintenance connection. If your cluster uses a service mesh sidecar, configure database connectivity and Job completion accordingly.

For managed PostgreSQL over TCP, set `NATIVE_PG_SSLMODE=verify-full` on the agent and both maintenance workloads. The telemetry reader uses the same port and TLS settings. Both `require` and `verify-full` validate the certificate chain and hostname. Use `verify-ca` only when chain validation without hostname verification is intentional. Set `NATIVE_PG_SSLROOTCERT` to an absolute mounted CA bundle path for private trust, or extend Node's default trust via `NODE_EXTRA_CA_CERTS`. An unset native mode honors `PGSSLMODE`, then defaults to `disable`. Unix socket maintenance uses disabled TLS. Blank secret sources, host and socket settings count as unset, and a blank port defaults to 5432.

## Code Mode worker

The `code-mode` role runs [Code Mode](code-mode.md) scripts for the agent, one
fresh V8 isolate per script. It reads no Secret and needs no store, tool or
model access: the agent sends each script over a WebSocket and answers its
tool calls itself.

| Item               | Value                                                                                                                    |
| ------------------ | ------------------------------------------------------------------------------------------------------------------------ |
| Container args     | `["code-mode"]`; the image's entrypoint adds `--no-node-snapshot`                                                        |
| Port               | `CODE_MODE_PORT`, default `9885`; name the Service port, for example `http`                                              |
| Concurrency        | `CODE_MODE_MAX_CONCURRENT`, default `8` (1–64). One more script gets HTTP 503; nothing queues                            |
| Health             | `GET /healthz` returns 200 with `status`, `active`, `capacity` and `rssBytes`; use it for both probes                    |
| Script path        | WebSocket `GET /v1/run`, protocol version 1, frames up to 2 MiB                                                          |
| Agent setting      | `CODE_MODE_URL=http://<service>:9885` on the agent, an `http` or `https` origin without a path                           |
| Shutdown           | `SIGTERM` refuses new scripts and waits up to 20 s for running ones; keep the grace period at 30 s                       |
| Configuration test | `support-agent admin-cli config-check --role code-mode`                                                                  |
| Measurement        | `support-agent admin-cli code-mode-probe` from the agent pod (see [measuring a worker](code-mode.md#measuring-a-worker)) |

Set `enableServiceLinks: false` and `automountServiceAccountToken: false` on
the pod, and give it no `envFrom`, Secret volume or Secret reference. The
worker refuses to start when its environment holds a credential or a service
setting (see [the worker](code-mode.md#the-worker)); Kubernetes service links
would otherwise add `*_SERVICE_*` and `*_PORT_*` variables for every Service
in the namespace. Run it like the other roles: non-root UID 1000, a read-only
root filesystem, all capabilities dropped and an `emptyDir` at `/tmp`. Allow
ingress only from the agent on the worker's port and no egress.

Request 250m CPU and 512 MiB, and limit it to 500m CPU and 1 GiB. A script
that hits its memory limit is disposed of alone; the worker keeps running.
An estimate of the worst case of one script, from the
[protocol bounds](code-mode.md#the-worker-protocol):

| Part                                            | Bound                    | Memory at most                                                            |
| ----------------------------------------------- | ------------------------ | ------------------------------------------------------------------------- |
| Isolate heap, array buffers included            | 64 MiB                   | 64 MiB, plus about 6 MiB of isolate overhead                              |
| Calls queued or waiting on the agent            | 4 MiB of JSON per script | 8 MiB: V8 keeps a string with non-Latin-1 text at two bytes per character |
| Read results not yet copied into a busy isolate | 16 in flight × 512 KiB   | 16 MiB, for the same reason                                               |
| The frame being received and decoded            | 2 MiB                    | about 10 MiB: the raw frame, its text and the parsed value                |
| **One script**                                  |                          | **about 104 MiB, estimated**                                              |

By that estimate, eight scripts need about 832 MiB, and Node with `ws` and
`isolated-vm` about 80 MiB more: about 910 MiB, under the 1 GiB limit.
These totals are estimates, not bounds. isolated-vm documents its isolate
memory limit as approximate: a script can exceed it, by two to three times,
before V8 ends it. If the worker's container goes over its memory limit,
Kubernetes kills the container, and that ends every script it is running,
not only the one that overshot.

Measure the worker before you rely on the estimate. Run the probe from the
agent's pod while the worker is otherwise idle, with each script holding
nearly the isolate limit and `--expect-capacity` set to the worker's
`CODE_MODE_MAX_CONCURRENT`:

```sh
support-agent admin-cli code-mode-probe --hold-mb 62 --hold-ms 5000 --expect-capacity 8
```

`--hold-mb` takes up to 64, the isolate limit. Read `concurrency.peakRssMiB`
in the report. The probe fills each isolate but does not exercise the queued
calls, results and frames in the table, so add about 34 MiB per script for
them. Set the memory limit with a margin above that total, or lower
`CODE_MODE_MAX_CONCURRENT` until the total fits. If the cap is raised, raise
the memory limit by at least the measured amount per extra script, and measure
again.

One replica is enough. With more, the Service spreads connections across
them, and each replica keeps its own cap.

## Coding switches

Coding is off by default. Each step has its own switch on the agent, and merged code never turns one on by itself:

| Setting                  | Values                  | Default | Turns on                                                                                                                                                                                                                                                                                       |
| ------------------------ | ----------------------- | ------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `CODING_MODE`            | `off`, `sandbox`        | `off`   | `sandbox`: develop in a sandbox                                                                                                                                                                                                                                                                |
| `CODING_PUBLISH`         | `off`, `on`             | `off`   | [Publication](sandbox.md#publication) (`publish`); needs `CODING_MODE=sandbox`. Set the same value on the tool runtime: it refuses the [GitLab writes](gitlab.md#publication-writes) unless `on`                                                                                               |
| `CI_FIX_MAX_ATTEMPTS`    | integer 0–10            | `0`     | The repair budget of [the pipeline watch](sandbox.md#the-pipeline-watch): at most this many fix runs per task merge request's watch. The watch itself runs and reports whenever `CODING_PUBLISH=on`; above 0 needs it                                                                          |
| `CODING_MR_DRAFT`        | `off`, `on`             | `off`   | Also start [merge requests with no open items](sandbox.md#draft-merge-requests) in draft until their pipeline passes. Publications with open items always use drafts. Requires `CODING_PUBLISH=on`                                                                                             |
| `CODING_MR_REVIEWERS`    | comma list of usernames | empty   | Up to 5 GitLab usernames (without `@`) the watch requests review from when it marks a draft ready; needs `CODING_MR_DRAFT=on`                                                                                                                                                                  |
| `CODING_MR_STATUS`       | `off`, `on`             | `off`   | [One status message per task merge request](sandbox.md#the-status-message) in its thread, kept current after the pipeline watch ends. Requires `CODING_PUBLISH=on`                                                                                                                             |
| `CODING_MR_MENTIONS`     | `off`, `on`             | `off`   | [A narrow change from a `@<bot>` comment](sandbox.md#gitlab-mentions) by a Developer or higher on a task merge request, answered in its discussion. Requires `CODING_MR_STATUS=on`. Rotate the group token, never re-create it: [the To-Dos belong to its bot user](gitlab.md#gitlab-mentions) |
| `GITLAB_REVIEW_COMMENTS` | `off`, `on`             | `off`   | [Review comments](gitlab.md#review-comments): a review that a person started in Slack posts its points as comments on the merge request. Requires `CODING_PUBLISH=on`. The tool runtime needs no new setting                                                                                   |
| `CODING_MR_DIGESTS`      | `off`, `on`             | `off`   | [Comment digests](sandbox.md#comment-digests) of a task merge request in its thread, opted in there with `@<bot> watch !<number>`. Requires `CODING_MR_STATUS=on`                                                                                                                              |

`FOLLOWUPS` (`off`, `on`, default `off`) turns on [scheduled follow-ups](native-answer.md#slack-and-operations).

`WEBHOOKS` (`off`, `on`, default `off`) turns on the runs of [channel webhooks](application-settings.md#channel-webhooks).

`WEB_LOOKUP_TAINT_MODE` (`off`, `log`, `enforce`, default `enforce`) sets the [web lookup policy](native-answer.md#web-lookups-after-private-reads) of Slack runs and Studio. `log` reports what `enforce` would refuse without refusing it, and changes nothing the model sees; `config-check` refuses another value.

`REANSWER_LADDER` (default empty) lists model families for [answering again after a Not helpful vote](native-answer.md#slack-and-operations): a JSON object of at most two families, each an array of `MODEL_CATALOG` keys from weakest to strongest, for example `{"anthropic":["claude","opus"],"gemini":["gemini-flash","gemini-pro"]}`. A key may appear once; an unknown key stops startup. Empty or unset offers only Try again and Think harder.

The agent refuses to start when a switch enables something whose prerequisite is missing. `CODING_MODE=sandbox` needs `CLI_RUNTIME_URL`, `CLI_RUNTIME_TOKEN` and `NATIVE_CODING_STORE`: an absolute path to a writable directory on a persistent volume. `CODING_WORKSPACE_TTL_DAYS` (1–365, default 7) sets how long an unused workspace is kept. While `CODING_MODE` is `off`, `NATIVE_CODING_STORE` and the other coding settings are ignored, so a deployment can stage them early.

`CODING_MODE=sandbox` also needs the [sandbox settings](sandbox.md#settings) and valid template files; startup and `config-check` check them alike, and ignore them while `off`. A sandbox run gets 150 steps and 3600 seconds (answers 25 and 300). The former `explore` value is refused at startup. At startup the agent checks its service account's sandbox permissions and reconciles its sandboxes before it serves coding runs; a failure there (no service account, missing RBAC, an unreachable API) leaves the sandbox tools refusing with the logged reason and is retried every minute, never a crash. See [sandbox mode](sandbox.md#sandbox-mode) for the tools and the plan confirmation.

The agent holds no GitLab credential. Its clones, fetches, `ls-remote` checks and pushes go to the CLI runtime's [Git broker](#git-broker), which adds the credential. `ADMIN_SECRET_TOKEN` stays with the settings service and the CLI runtime (see [Settings deployment](settings-deployment.md)); the agent refuses to start while it holds it. The removed `ADMIN_CODING_SECRET_TOKEN` is ignored with a warning (`config-check: warning: ...`); remove it from the agent and the settings service.

## Git broker

The CLI runtime serves Git's smart HTTP for the agent on its own port (`CLI_RUNTIME_PORT`, default 9877), under `CLI_RUNTIME_TOKEN`:

- `GET /git/<instance>/<project>.git/info/refs?service=git-upload-pack|git-receive-pack`
- `POST /git/<instance>/<project>.git/git-upload-pack`
- `POST /git/<instance>/<project>.git/git-receive-pack`

The agent's `git` sends the bearer and the run's pins only through its process environment (`http.extraHeader`): `x-support-agent-team`, `x-support-agent-credential-version` and `x-support-agent-gitlab-host` on every request, and `x-support-agent-workspace` on a push. The instance must be a ready GitLab instance of that team, at that credential version and on that host, and the host must be in `GITLAB_HOSTS`. The pins are checked again after the push's command section is read and right before the upstream request, so a credential rotated or an instance removed meanwhile is never used. The project resolves through the instance's own `get_project` read; the path, at most 255 characters, must be GitLab's canonical `path_with_namespace`. The runtime then requests `https://<host>/<project>.git/...` with the credential, through `EGRESS_PROXY_URL` (`egress-tools`), never following a redirect. Only Git's protocol headers pass either way; an upstream error body is cut short and redacted, the request's own credential included.

A push needs `CODING_PUBLISH=on` on the CLI runtime and a workspace. Before anything goes upstream, the runtime reads the push's command section and refuses anything but one update of the workspace's task branch, `refs/heads/support-agent/<16 hex>`: no delete, tag, other or extra ref, push option or push certificate. A section without a command passes only as Git's probe before a large push: a flush packet and nothing else. The receive-pack advertisement is a read and needs neither.

| Route              | Deadline | Idle | Request                                | Response |
| ------------------ | -------- | ---- | -------------------------------------- | -------- |
| `info/refs`        | 30 s     | 30 s | none                                   | 10 MiB   |
| `git-upload-pack`  | 360 s    | 60 s | 16 MiB                                 | 2 GiB    |
| `git-receive-pack` | 180 s    | 60 s | 64 KiB command section, 256 MiB in all | 4 MiB    |

Bodies stream with backpressure; the runtime never holds a whole pack. A client that stops reading is cut at the idle timeout or the deadline, also after the last chunk or a refusal: the bounds hold until the answer is flushed, and then the request's slot is free. At most 4 Git requests run at once; more get `503` with `Retry-After: 5`, while the tool routes keep answering. A refusal answers `401` (bearer), `400` (malformed route or push), `403` (pins, write gate, refused command, upstream `401`/`403`), `404` (unknown instance or project), `413` (a bound), `415`, `502` (redirect, upstream failure, also an upstream `5xx`), `503` (instance not ready, busy) or `504` (deadline, idle). Every `503` the broker generates is its own refusal before GitLab, and its body starts with `support-agent-git-broker refused before upstream:`; only that marker identifies one. A `503` without it, for example from the mesh, says nothing about whether GitLab got the request. The agent's publication treats a push as not sent only when the broker refused its first request, the receive-pack advertisement, that way: Git then stops with `fatal: unable to access` and sends no receive-pack request. Any other failed push, also a `503` on the receive-pack request itself (the mesh answers one when the runtime goes away after forwarding the push), stays uncertain. A read of the publication (`ls-remote` before and after a push, the staging `fetch`) whose advertisement the broker refused as busy is tried again, at most three tries within its own timeout; a push never is. Each request logs one line before it goes upstream and one at its end, never a credential:

```text
git broker allowed service=git-receive-pack rpc instance=ti_0123456789abcdef project=group/app branch=support-agent/0123456789abcdef
git broker refused service=git-receive-pack instance=ti_0123456789abcdef status=403 reason=push updates a ref other than the task branch
git broker stream end service=git-upload-pack instance=ti_0123456789abcdef outcome=ok request_bytes=1520 response_bytes=48213 ms=812
```

`outcome` is `ok`, `refused`, `deadline`, `idle`, `request bound`, `response bound` or `client gone`. Size the CLI runtime for four streams at once: request 250m CPU and 256 MiB, limit 500m CPU and 512 MiB. Its NetworkPolicy admits the agent on the runtime port; the agent needs no route to GitLab.

## Sandbox egress proxy

The coding sandboxes reach the internet only through the egress proxy. Run it from the same image with container args `["egress"]` and these settings:

| Setting                         | Value                                                                                                    |
| ------------------------------- | -------------------------------------------------------------------------------------------------------- |
| `EGRESS_MODE`                   | `sandbox` (required; without it the proxy applies the Compose stack's subnet policy)                     |
| `EXECUTOR_EGRESS_HOSTS`         | Comma-separated host names builds fetch from, such as package and container registries: the `build` list |
| `EXECUTOR_EGRESS_RUNTIME_HOSTS` | Comma-separated host names the target project's running apps need: the `runtime` list                    |
| `EGRESS_PROXY_PORT`             | Listen port, default `3128`                                                                              |
| `EGRESS_MAX_TUNNELS_PER_CLIENT` | Open tunnels one client address (one sandbox pod) may hold, default `256`                                |
| `EGRESS_MAX_TUNNELS`            | Open tunnels of all clients together, default `1024`                                                     |
| `EGRESS_CONNECT_PASSTHROUGH`    | Comma-separated `<host>=<upstream>:<port>` entries, default none: see below                              |

Every client gets the same allowlist, the union of both lists, by exact host name and on port 443 only. A NetworkPolicy decides which pods may reach the proxy. The proxy refuses to start with an unknown `EGRESS_MODE`, an entry that is not a host name, no host in either list, or an invalid port, and prints `egress startup refused: <reason>`. An admitted host may resolve to a cluster-private address; loopback, link-local and cloud metadata addresses are refused. Plain HTTP requests are not forwarded (405). Use a `tcpSocket` probe on the proxy port; the status port listens on loopback only.

A sandbox pod keeps its own address through the proxy's Service, and Compose inside a sandbox shows up as that sandbox, so one client address is one sandbox. A CONNECT beyond a client's limit gets 503 `egress failed … too many open tunnels from this sandbox` (reason `limit`), one beyond the total 503 `… too many open tunnels in total` (`limit-total`); other sandboxes keep their own limit. A CONNECT counts from its admission, while it still resolves. An invalid limit takes its default. `/metrics` reports `active.sandbox` (all open tunnels) and `clients` (the open tunnels of each address that holds one). Each open tunnel holds two sockets and their buffers: size the proxy's memory for the total.

A refusal names the target, in the status line and in the body: `HTTP/1.1 403 Forbidden (egress denied example.org:443)`. An admitted host that does not resolve or answer gets 502 or 504 with `egress failed` instead, so an upstream failure stays apart from a policy refusal. Each decision logs one JSON line with the host, the port and, for an admitted host, the list that matched:

```json
{"ts":"…","event":"allowed","source":"sandbox","host":"registry.npmjs.org","port":443,"list":"build","client":"10.0.4.17"}
{"ts":"…","event":"denied","status":403,"source":"sandbox","reason":"host","host":"example.org","port":443,"client":"10.0.4.17"}
```

The `allowed` line is the policy decision and comes before the tunnel limits, DNS, the address check and the dial; when one of those fails, the same CONNECT also logs a `denied` line (403 `private-address`, 502, 503 or 504). The tunnel's later `open`, `tunnel` and such `denied` lines carry the list too. A plain-HTTP refusal logs the request's host and port, never its path or query. See [the egress workspace](../apps/egress/README.md#sandbox-mode) for the details.

`EGRESS_CONNECT_PASSTHROUGH` sends the tunnels of an allowed host to a fixed upstream instead of the host's own addresses, for the [registry proxy](#registry-proxy): `registry.example.com=registry-proxy.<namespace>.svc.cluster.local:8443`. The host must be on one of the two lists, each host may appear once, the upstream is a host name (a Service name too) or an IPv4 address, and the port is 1–65535; anything else refuses startup, and so does the setting without `EGRESS_MODE=sandbox`. A client's CONNECT still needs port 443. The proxy splices the bytes without terminating TLS. When the upstream does not resolve or answer, the CONNECT fails with 502 (`egress failed … the host is unreachable`); the proxy never dials the host itself instead. The lines of such a tunnel carry `"via":"<upstream>:<port>"`, and the `listening` line lists the mapping.

## Registry proxy

Sandboxes pull private images without any registry credential in the pod. Run the registry proxy from the same image with container args `["registry-proxy"]`. It serves the private registry's own host name with a leaf certificate from a CA that only the sandboxes trust ([private registry images](sandbox.md#private-registry-images)), and the sandbox egress proxy's `EGRESS_CONNECT_PASSTHROUGH` sends `CONNECT <registry host>:443` to it. It holds the registry's pull login, exchanges it for a token with pull scope only, and serves only `GET` and `HEAD` on `/v2/` and on the manifests and blobs of allowed repositories.

| Setting                           | Required | Meaning                                                                                                                                                                       |
| --------------------------------- | -------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `REGISTRY_PROXY_HOST`             | yes      | The registry's host name, exactly as image references name it. The only TLS name (SNI) and authority (`Host`, with or without `:443`) served.                                 |
| `REGISTRY_PROXY_ALLOWED_PREFIXES` | yes      | Comma-separated repository paths, such as `group/shared-images/`; a repository is allowed when its path starts with one on whole path segments                                |
| `REGISTRY_PROXY_TOKEN_REALM`      | yes      | The token service's `https://` URL, without credentials, query or fragment. The registry's `Bearer` challenge must name exactly this realm                                    |
| `REGISTRY_PROXY_TOKEN_SERVICE`    | yes      | The `service` the challenge must name, without a wildcard                                                                                                                     |
| `REGISTRY_PROXY_REDIRECT_HOSTS`   | yes      | Comma-separated host names blob downloads may be redirected to, such as the registry's object storage; `https://` on port 443 only                                            |
| `REGISTRY_PROXY_CREDENTIALS_FILE` | yes      | Absolute path of a mounted Docker config JSON with the pull login under `auths`, keyed `<host>`, `https://<host>` or `https://<host>/` (`auth`, or `username` and `password`) |
| `REGISTRY_PROXY_TLS_CERT_FILE`    | yes      | Absolute path of the PEM leaf certificate for the host (the chain may follow)                                                                                                 |
| `REGISTRY_PROXY_TLS_KEY_FILE`     | yes      | Absolute path of the leaf's PEM private key                                                                                                                                   |
| `REGISTRY_PROXY_PORT`             | no       | Listen port, default `8443`                                                                                                                                                   |

The proxy refuses to start, with `registry-proxy startup refused: <reason>`, when a required setting is missing or blank, a host name or prefix list is empty, holds a wildcard or an entry that is not a host name or repository path, the realm is not a plain `https://` URL, the token service holds a wildcard, the port is invalid, the login file has no username and password for the host, the certificate or key is not PEM as the TLS server loads it (a DER file is refused), or the leaf does not name the host exactly (a wildcard or common-name match does not count), does not match the key, is a CA, has expired or is not valid yet. A refusal names the setting, never a value from a file. It runs as UID 1000 and writes nothing, so a read-only root filesystem fits.

Requests:

- Only the configured name gets a TLS handshake; another authority gets 421. `/v2/` is answered by the proxy itself: dockerd starts with a `HEAD` of the manifest, which the proxy answers with the registry's `Docker-Content-Digest`, `Content-Length` and `Content-Type`.
- Other methods get 405; other paths (tag lists, the catalog, uploads), a query string, percent-encoding and an invalid tag or digest get 404 or 400; a repository outside the prefixes gets 403 `DENIED`. Nothing of that reaches the registry.
- Client `Authorization` and `Cookie` headers are dropped; only `Accept` and a byte `Range` go upstream. Before the first request of a repository, and once after a 401 whose challenge names the configured realm and service, the proxy fetches a token for `repository:<name>:pull` with the login. The challenge's quoted values are compared after decoding their quoted pairs (`\\` and `\"`). A challenge that names another realm or service, or another scheme, fails the request with 502, and the login goes nowhere else. Tokens are reused per repository until 15 seconds before they expire. A 401 evicts only the token it rejected: when a concurrent request has already cached a newer one, the request retries with that one without another exchange. The login file is read on each exchange, so a rotated Secret takes effect without a restart.
- Blob redirects are followed by the proxy, at most three, only to `https://` URLs on a redirect host on port 443, and never with the token or a cookie. Any other redirect fails with 502. A manifest redirect fails with 502 for `GET` and `HEAD` alike, before its target is contacted.
- Every upstream request asks for `Accept-Encoding: identity`. A manifest or blob answered with any other content coding fails with 502 before a success header goes out, since the proxy does not pass `Content-Encoding` on.
- Responses carry the status, the content type and length, `Content-Range`, `Accept-Ranges`, `Docker-Content-Digest`, `ETag` and `Last-Modified`, and the body; never `WWW-Authenticate`, `Set-Cookie`, `Location`, a token, a signed URL or an upstream error body. Upstream 404 stays 404, 401 and 403 become 403, 416 and 429 stay, anything else becomes 502, each with the proxy's own registry-style JSON error.
- Bounds: manifests up to 4 MiB, by `Content-Length` before the body and by counting a body without one; blobs up to 16 GiB; a body idle for 60 seconds is cut; at most 256 upstream requests at once (then 503 with `Retry-After: 1`). Each upstream request must have its response headers within 30 seconds of being sent, including any wait for a pooled connection; the deadline ends when the headers arrive and never cuts a body. A request that reaches the deadline while it waits for a pooled connection gets its 502 then, but stays queued for that connection until one frees, and counts against the 256 until it has closed. An upstream response the proxy replaces with its own (an error, a challenge, a redirect) is not drained: unless it has already arrived in full, its connection is closed, so a stalled body cannot hold a pooled connection.

The proxy dials the registry, the token service and the redirect hosts directly and verifies them against the system roots (add a private root with `NODE_EXTRA_CA_CERTS`); it ignores the proxy variables, so its NetworkPolicy must allow those hosts on 443. Only the sandbox egress proxy needs to reach its port. Use a `tcpSocket` probe on the port.

Each request logs one JSON line, without header values, query strings, tokens or upstream bodies:

```json
{
  "ts": "…",
  "event": "request",
  "method": "GET",
  "kind": "blob",
  "repository": "group/shared-images/base",
  "reference": "sha256:…",
  "upstreamStatus": 200,
  "redirectedTo": "storage.example.com",
  "bytes": 3145728,
  "status": 200,
  "ms": 412
}
```

A refused or failed request carries `reason` (`method`, `query`, `path`, `reference`, `repository`, `authority`, `tls-name`, `limit`, `challenge`, `token`, `credentials`, `redirect`, `redirect-limit`, `manifest-redirect`, `connect`, `timeout`, `upstream-status`, `content-coding`, `too-large`, `idle`, `client-closed`, `body`); a request that came with client credentials carries `"strippedCredentials":true`. At startup and once a day the proxy logs the leaf's expiry, `{"event":"tls-leaf","host":"…","notAfter":"…","daysLeft":…}`, as `tls-leaf-expiring` when fewer than 30 days are left: renew the leaf then. The proxy reads the certificate and key once, at startup: after renewing them, run `admin-cli config-check --offline --role registry-proxy` on the new files and restart the proxy (`kubectl rollout restart deployment/<registry proxy>`); until then it serves the old leaf, also past its expiry.

## Egress proxies for the agent and the CLI runtime

The agent and the CLI runtime send every external HTTPS request through a proxy of their own role, so a credential can reach only the hosts that role's proxy admits. Three proxies run from the same image:

| Proxy          | Container args   | Mode                         | Caller                               | Caller setting                                          |
| -------------- | ---------------- | ---------------------------- | ------------------------------------ | ------------------------------------------------------- |
| `egress-agent` | `["egress"]`     | `EGRESS_MODE=allowlist`      | the agent                            | `EGRESS_PROXY_URL=http://<egress-agent Service>:3128`   |
| `egress-tools` | `["egress"]`     | `EGRESS_MODE=allowlist`      | the CLI runtime's fixed tools        | `EGRESS_PROXY_URL=http://<egress-tools Service>:3128`   |
| `mcp-egress`   | `["mcp-egress"]` | `MCP_EGRESS_MODE=kubernetes` | the CLI runtime's remote MCP servers | `MCP_EGRESS_PROXY_URL=http://<mcp-egress Service>:3128` |

Set the CLI runtime's two settings together: a CLI runtime with `EGRESS_PROXY_URL` and without `MCP_EGRESS_PROXY_URL` refuses every remote MCP server (`Dedicated MCP proxy unavailable`). Without `MCP_EGRESS_PROXY_URL` and without `EGRESS_PROXY_URL` it dials remote MCP servers directly with the same validated-address checks. All three proxies speak CONNECT and never terminate TLS: a mesh sidecar on the caller must treat the proxy port as opaque TCP, so name the Service port `tcp-proxy`.

### `egress-agent` and `egress-tools`

Both run the [allowlist mode](../apps/egress/README.md#allowlist-mode) of the egress role:

| Setting                         | Required | Format and default                                                                                                         |
| ------------------------------- | -------- | -------------------------------------------------------------------------------------------------------------------------- |
| `EGRESS_MODE`                   | yes      | `allowlist`                                                                                                                |
| `EGRESS_ALLOWED_HOSTS`          | yes      | Comma-separated host names, matched exactly and case-insensitively; at least one. No wildcards, IP literals, ports or URLs |
| `EGRESS_PROXY_PORT`             | no       | Listen port, default `3128`                                                                                                |
| `EGRESS_MAX_TUNNELS_PER_CLIENT` | no       | Open tunnels one client address may hold, default `256`                                                                    |
| `EGRESS_MAX_TUNNELS`            | no       | Open tunnels of all clients together, default `1024`                                                                       |
| `EGRESS_STATUS_PORT`            | no       | Loopback status port for `/healthz` and `/metrics`, default `3129`                                                         |
| `EGRESS_IDLE_TIMEOUT_MS`        | no       | A tunnel idle in both directions this long is closed, default `600000`                                                     |

The proxy refuses to start, with `egress startup refused: <reason>`, on an empty list, an entry that is not a host name, an invalid port, or a sandbox setting (`EXECUTOR_EGRESS_HOSTS`, `EXECUTOR_EGRESS_RUNTIME_HOSTS`, `EGRESS_CONNECT_PASSTHROUGH`). It needs no token, no credential, no service account token and no mesh sidecar: it resolves the host itself and dials the resolved address on port 443. Its NetworkPolicy needs ingress from its one caller on 3128, and egress to DNS and to TCP 443. Use a `tcpSocket` probe on 3128; the status port listens on loopback only.

An allowed host may resolve to a cluster-private address, such as an internal model gateway; loopback, link-local, unspecified and cloud metadata addresses are refused before any dial. A host outside the list, any port but 443, an IP literal and plain HTTP are refused.

What each allowlist holds:

- `egress-agent`:
  - for each model connection the catalogue's routes use, the host of its base URL, or its default host when the base URL is unset: `api.anthropic.com` without `NATIVE_ANTHROPIC_BASE_URL`, `api.openai.com` without `NATIVE_OPENAI_BASE_URL`, and without `NATIVE_VERTEX_BASE_URL` the Vertex host of `NATIVE_VERTEX_LOCATION` (`aiplatform.googleapis.com` for `global`, `<location>-aiplatform.googleapis.com` otherwise). A configured gateway's price catalogue uses the gateway's host;
  - `oauth2.googleapis.com`, the token endpoint of the Vertex service account credentials, whenever Vertex runs without `NATIVE_VERTEX_BASE_URL` (a Vertex gateway uses an API key instead);
  - for the web page reader, the host of `NATIVE_WEB_FETCH_BASE_URL`, or `generativelanguage.googleapis.com` when `NATIVE_WEB_FETCH_MODEL` is set without it;
  - no GitLab host: the agent's Git goes through the CLI runtime's [Git broker](#git-broker).
- `egress-tools`: the hosts of the configured tool instances: `GITLAB_HOSTS` (also for the Git broker), `api.atlassian.com` (with `ATLASSIAN_SITES`), `mcp.<site>` for each `DATADOG_SITES` entry, `api.cloudflare.com` (with `CLOUDFLARE_HOSTS`), and `slack.com`, `api.optimizely.com` and `api.opsgenie.com` for the Slack, Optimizely and Opsgenie instances. Never the hosts of remote MCP servers or their OAuth endpoints: those go through `mcp-egress`.

Each CONNECT ends in exactly one terminal JSON line on stdout: `allowed` once the upstream connection is open, then `open` and, when the tunnel ends, `tunnel`; or `denied` when any check fails, the allowlist's or a later one (tunnel limit, DNS, address check, dial). A listed host that then fails logs only `denied`, never `allowed` too; a client that hangs up first logs neither. No line carries a path, a query, a header, a credential or tunnelled bytes:

```json
{"ts":"…","event":"listening","mode":"allowlist","port":3128,"statusPort":3129,"maxTunnelsPerClient":256,"maxTunnels":1024,"hosts":["gateway.example.com","gitlab.example.com"]}
{"ts":"…","event":"allowed","source":"allowlist","host":"gateway.example.com","port":443,"client":"10.0.4.17"}
{"ts":"…","event":"open","source":"allowlist","host":"gateway.example.com","port":443,"mode":"pinned"}
{"ts":"…","event":"tunnel","source":"allowlist","host":"gateway.example.com","port":443,"mode":"pinned","bytesIn":5120,"bytesOut":2048,"ms":1834,"end":"client-closed"}
{"ts":"…","event":"denied","status":403,"source":"allowlist","reason":"host","host":"example.org","port":443,"client":"10.0.4.17"}
```

To watch refusals, filter `"event":"denied"`. `reason` is `host` (not on the list), `port` (not 443), `malformed` (not a host name, 403; a target that does not parse as `host:port` gets 400; the host is logged only when it holds host-name and address characters alone) or `plain-http` (405); `private-address` (403) for a refused address; `unresolved` (502, with the resolver's `code`), `upstream` (502 or 504) when an allowed host fails; `limit` or `limit-total` (503) at a tunnel limit. The client gets the target and the reason in the status line and body: `HTTP/1.1 403 Forbidden (egress denied example.org:443)`.

### `mcp-egress`

The dedicated listener for remote MCP servers ([MCP egress](../apps/egress/README.md#mcp-egress)):

| Setting                 | Required | Format and default                                                                                                            |
| ----------------------- | -------- | ----------------------------------------------------------------------------------------------------------------------------- |
| `MCP_EGRESS_MODE`       | yes      | `kubernetes`. Unset or `compose` is the Compose stack's mode, which needs `SUPPORT_AGENT_MCP_SUBNET` and an interface in it   |
| `ADMIN_URL`             | yes      | The settings service's `http(s)` origin, without credentials, path, query or fragment, such as `http://admin:9883`; see below |
| `ADMIN_INTERNAL_TOKEN`  | yes      | The settings service's internal token: at least 32 printable ASCII characters. A Secret                                       |
| `MCP_MESH_ROUTED_HOSTS` | no       | Comma-separated host names or `*.` suffixes the mesh routes; refused before DNS. Keep equal to the CLI runtime's              |
| `MCP_DENY_CIDRS`        | no       | Comma-separated IPv4 or IPv6 ranges refused in addition to every private and special range. Keep equal to the CLI runtime's   |

`SUPPORT_AGENT_MCP_SUBNET` refuses startup in the Kubernetes mode; a NetworkPolicy, not the client's address, decides who may connect. Startup and `config-check` refuse with `mcp-egress refused: <reason>`.

The listener binds port 3128 on every interface; the port is fixed. There is no status port: use a `tcpSocket` probe on 3128. It reads the host list every three seconds from `GET <ADMIN_URL>/internal/mcp-servers` with the internal token, the only request that carries it. It admits only listed hosts of enabled MCP settings, resolves the host itself, refuses the whole connection when any answer is private, special, in `MCP_DENY_CIDRS` or the host is mesh-routed, and dials a validated address on port 443. After every poll it closes the open tunnels whose host is no longer listed. Ten seconds after the last successful poll the list expires on its own timer, whether or not a poll is still running: every open tunnel closes and nothing is admitted until a fresh list arrives. A removed or disabled server, or a settings service unreachable for ten seconds, fails closed.

It needs a network path to the settings service, DNS and TCP 443. Every poll sends `ADMIN_INTERNAL_TOKEN`, in cleartext unless the settings service is reached over TLS (`https://`) or an encrypted mesh path: on a network you do not trust, use one of the two. When the settings service accepts only mesh identities, run `mcp-egress` with the mesh sidecar and exclude outbound port 443 from the sidecar (`traffic.sidecar.istio.io/excludeOutboundPorts: "443"`), so MCP connections go straight to the validated address instead of being rerouted by the mesh. That exclusion also takes an `https://…:443` `ADMIN_URL` out of the mesh, so keep `ADMIN_URL` on the settings Service's own port inside the mesh, such as `http://admin:9883`. It needs no service account token. Until the sidecar is ready the polls fail and every CONNECT is refused. On SIGTERM it exits at once; clients reconnect through another replica.

Log lines (JSON, stdout; the container runtime adds the time):

```json
{"event":"mcp-egress-listening","mode":"kubernetes","port":3128}
{"event":"mcp-hosts-loaded","enabled":true,"hosts":["mcp.example.com"]}
{"event":"mcp-hosts-unavailable","reason":"status 401"}
{"event":"mcp-connect","decision":"admitted","host":"mcp.example.com","port":443,"serverIds":["0123456789abcdef01234567"]}
{"event":"mcp-connect-refused","reason":"Endpoint host is not listed","host":"other.example.com","port":443}
```

`mcp-hosts-loaded` appears at the first successful poll, whenever the list changes and after a failure; it names hosts, never endpoint paths. `mcp-hosts-unavailable` appears once when polling starts to fail (`status <code>`, `invalid response` or `request failed`). A refusal's `reason` is `HTTPS port 443 required`, `Invalid MCP hostname`, `Endpoint host is not listed`, `Admin host list unavailable`, `Endpoint routed by the cluster mesh`, `Endpoint resolves to a denied network`, `DNS lookup failed`, `Destination connection failed` or `MCP destination connection limit reached` (503); `host` appears once it holds host-name characters alone, and `port` once the target parses. No line carries a URL, a header, a token or tunnelled bytes.

### External calls and their route

With `EGRESS_PROXY_URL` set, the agent's and the CLI runtime's `fetch` goes through the proxy for every dotted host name and IP literal. A single-label name (`admin`, `cli-runtime`), a name under `.svc` or `.cluster.local`, and loopback stay direct, so address internal services by a Service name. The exceptions are credential-bearing requests: `modelFetch` (model routes, price catalog, web page reader) and `toolFetch` (the CLI runtime's tool calls, readiness probes and Git broker requests to GitLab) always go through the proxy, also for a `.svc` or `.cluster.local` name, a single label or loopback, so the proxy's host, port and address policy decides each one. Calls over `node:http(s)` and PostgreSQL never use the proxy.

| Role        | Call                                                                                                                        | Client                                                        | Route          |
| ----------- | --------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------- | -------------- |
| agent       | Model routes (Anthropic, OpenAI and Vertex through a gateway), including provider-hosted web search                         | `modelFetch` (global `fetch`)                                 | `egress-agent` |
| agent       | The gateway's price catalog (`/model/info`)                                                                                 | `modelFetch`                                                  | `egress-agent` |
| agent       | The web page reader (`NATIVE_WEB_FETCH_BASE_URL`)                                                                           | `modelFetch`                                                  | `egress-agent` |
| agent       | The Vertex token endpoint, only with service account credentials                                                            | global `fetch`                                                | `egress-agent` |
| agent       | Git clone, fetch, `ls-remote` and push through the CLI runtime's Git broker, and `admin-cli gitlab-probe`                   | `git` (`http.proxy` empty); `fetch` to a Service name         | direct         |
| agent       | The settings service, the adapter, the CLI runtime, the Code Mode worker                                                    | `fetch`, `undici` to a Service name                           | direct         |
| agent       | PostgreSQL                                                                                                                  | `pg`                                                          | direct         |
| agent       | The Kubernetes API (`KUBERNETES_SERVICE_HOST`)                                                                              | `node:https`                                                  | direct         |
| agent       | Sandbox daemons (pod addresses)                                                                                             | `node:http(s)`                                                | direct         |
| agent       | Tracing                                                                                                                     | none in the application; the mesh sidecar reports to the node | direct         |
| cli-runtime | GitLab, Atlassian, Datadog (`mcp.<site>`), Cloudflare, Slack, Optimizely and Opsgenie tool calls and their readiness probes | `toolFetch`                                                   | `egress-tools` |
| cli-runtime | The Git broker's smart HTTP requests to GitLab                                                                              | `toolFetch`                                                   | `egress-tools` |
| cli-runtime | Remote MCP servers and their token URLs                                                                                     | a per-endpoint `ProxyAgent` (`MCP_EGRESS_PROXY_URL`)          | `mcp-egress`   |
| cli-runtime | The settings service (tool instances, credentials, MCP configuration)                                                       | `fetch` to a Service name; a direct dispatcher for MCP        | direct         |

The CLI runtime's OAuth token requests for [remote MCP servers with client credentials](mcp.md#client-credentials) go through `mcp-egress` too. The token URL has the MCP endpoint's host, so the host list needs no other entry.

## Configuration check

`admin-cli config-check` runs a role's startup configuration rules on the container's environment, without a database or network, and exits non-zero with the refusal reason. It reports setting names and refusal reasons. A malformed MCP destination range identifies the invalid entry. Secret values are never printed. Run it from the same image and env as the workload, for example as a CI gate before a deploy:

- `["admin-cli", "config-check", "--offline", "--role", "agent"]`: every setting the agent validates before it connects: the coding switches, the required service settings and URLs, the model catalog and its credentials, PostgreSQL, telemetry, the web reader, the egress proxy and the listening port. Secret files must be mounted as for the workload; they are read to validate them, never printed. `--offline` skips only the filesystem check of `NATIVE_CODING_STORE`.
- `["admin-cli", "config-check", "--offline", "--role", "cli-runtime"]`: the tool runtime's rules: no controller credentials, a `CLI_RUNTIME_TOKEN`, the listening port (1–65535), `EGRESS_PROXY_URL`, the MCP egress settings below and `CODING_PUBLISH` (`off` or `on`).

For remote MCP clients, `MCP_MESH_ROUTED_HOSTS` lists comma-separated hostnames or wildcard suffixes such as `*.example.com`. Matches are case-insensitive, ignore a trailing dot, and are refused before DNS. `MCP_DENY_CIDRS` adds comma-separated IPv4 or IPv6 destination ranges. A bare address means /32 or /128. Whitespace around entries is allowed. Malformed or empty elements in a nonempty list prevent startup. Unset or empty lists add no exclusions. If any DNS answer is denied, the entire connection is refused. Without a proxy, cli-runtime dials a validated IP and verifies TLS for the endpoint hostname. `MCP_EGRESS_PROXY_URL` selects the dedicated [MCP proxy](#mcp-egress), which runs the same checks. A runtime configured with `EGRESS_PROXY_URL` requires that dedicated URL to contact MCP servers.

`admin-cli config-check --offline --role registry-proxy` checks the [registry proxy](#registry-proxy)'s settings and files as its startup does, without listening or contacting the registry, and prints the leaf's expiry (a warning under 30 days). Mount the same files.

`admin-cli config-check --offline --role egress` checks the egress proxy's settings for any `EGRESS_MODE` without listening, and prints `config-check: egress configuration accepted (<mode> mode, <n> hosts)` or `config-check: egress configuration refused: <reason>`.

`admin-cli config-check --offline --role mcp-egress` checks the [dedicated listener](#mcp-egress)'s `MCP_EGRESS_MODE`, `ADMIN_URL`, `ADMIN_INTERNAL_TOKEN`, `SUPPORT_AGENT_MCP_SUBNET` (Compose mode only) and destination restrictions, and prints `config-check: mcp-egress configuration accepted (kubernetes mode)`. The listener polls the admin host list every three seconds. A successful empty list takes effect immediately, and a cached list expires ten seconds after its last successful poll.

`--role` defaults to `agent`. Every other `admin-cli` subcommand still runs the admin CLI. The Compose-only `admin` image contains neither `config-check`, `gitlab-probe` nor `sandbox-check`.

## Sandbox check

`["admin-cli", "sandbox-check"]`, run as a Job from the runtime image with the agent's service account, template and `SANDBOX_*` settings, creates one sandbox under its own owner, checks the workspace, the egress paths, Docker, Compose, a screenshot and a suspend and resume, closes it and prints a JSON report. It needs no `CODING_MODE`, model or GitLab token, and exits non-zero on any failure. See [the coding sandbox](sandbox.md#admin-cli-sandbox-check) for its settings, steps and report.

## GitLab probe

`admin-cli gitlab-probe --project <path> --service upload-pack|receive-pack [--instance <id>]`, run inside the agent container, checks that the bot's GitLab credential reaches a project's fetch (`upload-pack`) or push (`receive-pack`) advertisement over Git's smart HTTP, the transport clones use. Both are reads: a `receive-pack` pass shows access to the push advertisement, not that publication is on (`CODING_PUBLISH`) or that GitLab will accept a branch update. It goes the way a clone does: to the CLI runtime's [Git broker](#git-broker) with `CLI_RUNTIME_URL`, `CLI_RUNTIME_TOKEN` and the instance's pins from the runtime's readiness; it reads no credential. It requests `info/refs` without following redirects and passes only on HTTP 200 with the service's advertisement; a refusal prints the broker's reason (`fail (refused: <reason>)`). Without `--instance` it uses the single ready GitLab instance and refuses with `ambiguous` when there are several. It prints the HTTP status and the result, never the credential, and exits non-zero on any failure.

## Model gateways

Choose the catalog route by the HTTP API the gateway exposes. A Claude model backed by Vertex can use the `anthropic` route when the gateway exposes Anthropic Messages. For example, this agent environment configures Messages and OpenAI Responses on the same gateway using separate mounted Kubernetes Secrets.

```yaml
env:
  - name: MODEL_DEFAULT_KEY
    value: claude
  - name: MODEL_CATALOG
    value: >-
      [{"key":"claude","route":"anthropic","model":"vertex_ai/claude-sonnet-5-5"},
       {"key":"gpt","route":"openai","model":"gpt-5"}]
  - name: NATIVE_ANTHROPIC_BASE_URL
    value: https://ai-gateway.example.com/anthropic
  - name: NATIVE_ANTHROPIC_AUTH_MODE
    value: bearer
  - name: NATIVE_ANTHROPIC_API_KEY_FILE
    value: /run/secrets/anthropic/key
  - name: NATIVE_OPENAI_BASE_URL
    value: https://ai-gateway.example.com/openai/v1
  - name: NATIVE_OPENAI_API_KEY_FILE
    value: /run/secrets/openai/key
```

Each catalog entry can set `contextTokens`, the estimated prompt tokens one model request keeps. The default is 64,000 and the allowed range is 8,000 to 1,000,000. The estimate counts the system prompt and messages but not tool schemas or the answer, so leave headroom below the model's context window. A higher budget keeps more history but costs more per request. When a request exceeds the budget, older tool results shrink to a short note first, then older turns are left out with a note. The thread's opening request, the current request and the latest step are always kept.

Each entry can also set `label`, the name the answer footer and the admin model select show, for example `"label":"Claude Sonnet 5.5"`. Up to 48 letters, digits, spaces and `.()+-`, starting with a letter or digit and not ending with a space; without it they show the key. The footer appends the run's effort as `Low`, `Mid`, `High`, `XHigh` or `Max`, and nothing when the run used the provider's default effort.

The example sends POST requests to `/anthropic/v1/messages` and `/openai/v1/responses`. A blank base selects the public provider. Trailing slashes are removed and a final `/v1` is used once. Anthropic accepts `x-api-key` (default) or `bearer`. OpenAI uses bearer authentication.

For a Vertex-compatible gateway, use the same connection for both publishers. This example reads the gateway key from a Kubernetes Secret.

```yaml
env:
  - name: MODEL_DEFAULT_KEY
    value: claude
  - name: MODEL_CATALOG
    value: >-
      [{"key":"claude","route":"vertex-claude","model":"claude-sonnet-4-5@20250929"},
       {"key":"gemini","route":"vertex-gemini","model":"gemini-2.5-pro"}]
  - name: NATIVE_VERTEX_BASE_URL
    value: https://ai-gateway.example.com/vertex
  - name: NATIVE_VERTEX_PROJECT
    value: example-project
  - name: NATIVE_VERTEX_LOCATION
    value: global
  - name: NATIVE_VERTEX_API_KEY
    valueFrom:
      secretKeyRef:
        name: vertex-gateway
        key: api-key
```

The resulting base is `https://ai-gateway.example.com/vertex/v1/projects/example-project/locations/global/publishers`. You can set that entire URL as `NATIVE_VERTEX_BASE_URL` and omit project and location. If supplied with the full URL, those settings must match it. A complete resource path may also start with `v1beta1/projects` after the gateway prefix. If the proxy injects project and location, set the base to its publisher root (for example, `https://ai-gateway.example.com/vertex/v1/publishers` or `https://ai-gateway.example.com/vertex/publishers`) and omit both settings. The agent appends `/anthropic/models/<model>:rawPredict` or `:streamRawPredict` for Claude, and `/google/models/<model>:generateContent` or `:streamGenerateContent?alt=sse` for Gemini.

Set exactly one of `NATIVE_VERTEX_API_KEY` and `NATIVE_VERTEX_API_KEY_FILE` together with the gateway URL. Omit both service-account credential variables. Set `NATIVE_VERTEX_AUTH_MODE` to match the gateway. The default `bearer` sends `Authorization: Bearer <key>`. The modes `x-goog-api-key` and `x-api-key` send the key in the named header. Both Vertex routes send only the selected credential and need no OAuth or metadata access. A key alone is rejected. The Gemini SDK's Express Mode uses a different endpoint and the `x-goog-api-key` header. For direct Vertex access, use the service account, project and location.

Use a trusted HTTPS DNS name and a nonsecret path prefix. The normalized base is part of the conversation identity and cost records. Switching paths or hosts starts fresh model history. If using the application egress proxy, give its container the same catalog and nonsecret URL and location settings. It admits the selected host on port 443. With cluster-managed egress, allow traffic to the configured gateway through your cluster policy. These optional Kubernetes settings are supplied on the workloads and do not require additional entries in the Compose env parity files.

The deployment-wide switch in admin defaults to off. Before enabling it, configure the mesh-routed hosts and denied destination networks for the cluster. A server resolving to any denied address fails discovery. Its failed connection checks show on the server's page under the workspace's **Connections**. Switching off publishes the legacy channel configuration and disables runtime access. See [Remote MCP servers](mcp.md) for channel assignments and credential rotation.
