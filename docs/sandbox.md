# Coding sandbox

A coding sandbox is a disposable pod in which the agent develops: it holds the
task's checkouts, runs commands, background processes, Docker and Compose,
and takes screenshots with a headless browser. The pod runs under gVisor,
reaches the internet only through the [sandbox egress proxy](kubernetes-runtime.md#sandbox-egress-proxy),
and holds no application credential. Its files live on a PersistentVolumeClaim, so
a sandbox can be suspended (pod deleted, claim kept) and resumed warm.

`CODING_MODE=sandbox` is not released yet: the agent still refuses it. The
providers, the daemon and `admin-cli sandbox-check` exist so a deployment can
prepare and prove the sandbox path before the agent uses it. The design and
its status are in [the plan](../plans/k8s-coding-sandbox.md).

## The daemon

The sandbox image (`deploy/Dockerfile` target `sandbox`) runs the sandbox
daemon as PID 1. It serves the agent an authenticated HTTP API on port 8080:
checkout uploads and changes, tree digests, start-then-poll commands, port
checks, screenshots and git dependencies, and it supervises `dockerd`. Every
request needs `Authorization: Bearer <SANDBOX_TOKEN>`, the health check too.
The daemon listens only once `dockerd` is ready, so a `tcpSocket` readiness
probe on 8080 means "ready for work".

`GET /v1/health` answers `{protocol, version, revision}`. The agent refuses a
daemon whose `protocol` differs from its own (the pod is deleted and both
values are reported) and logs a different `revision`. The wire contract is
[`apps/sandbox/src/protocol.ts`](../apps/sandbox/src/protocol.ts); the
endpoints, the workspace layout and the Docker supervisor are described in
[the daemon's README](../apps/sandbox/README.md).

No request is silent for 30 s or more: long work is start-then-poll, and long
synchronous calls (an upload, a screenshot) stream NDJSON keep-alive lines.
The agent's client gives up on a connection that stays silent for 30 s.

## Settings

The agent and `sandbox-check` read these (handover contract "Sandbox
settings"). They are validated without network access; a refusal names the
setting, never its value.

| Variable                        | Default       | Meaning                                                                                |
| ------------------------------- | ------------- | -------------------------------------------------------------------------------------- |
| `SANDBOX_PROVIDER`              | (required)    | `kubernetes-pods`; `static` (one fixed daemon) is for the Compose test instance        |
| `SANDBOX_NAMESPACE`             | own namespace | Namespace of the sandbox pods and claims; read from the service account when unset     |
| `SANDBOX_TEMPLATE_FILE`         | (required)    | `pod.yaml`, the deployment's Pod template                                              |
| `SANDBOX_CLAIM_TEMPLATE_FILE`   | (required)    | `pvc.yaml`, the deployment's PersistentVolumeClaim template                            |
| `SANDBOX_IMAGE`                 | (required)    | The sandbox image, pinned by digest to a build of the same commit as the runtime image |
| `SANDBOX_MAX`                   | `5`           | Running sandbox pods per owner                                                         |
| `SANDBOX_MAX_PARKED`            | `5`           | Suspended claims per owner                                                             |
| `SANDBOX_IDLE_TTL_SECONDS`      | `1800`        | A hot sandbox without a step for this long is suspended                                |
| `SANDBOX_PARK_TTL_DAYS`         | `2`           | A suspended sandbox is closed after this long; at most `CODING_WORKSPACE_TTL_DAYS`     |
| `SANDBOX_READY_TIMEOUT_SECONDS` | `300`         | Bound of every wait: a pod Ready and healthy, an object gone                           |
| `SANDBOX_COMMAND_TIMEOUT_MS`    | `600000`      | Default timeout of one command                                                         |
| `SANDBOX_STATIC_URL`            | –             | `static` only: the daemon's URL                                                        |
| `SANDBOX_STATIC_TOKEN`          | –             | `static` only: its token (or `SANDBOX_STATIC_TOKEN_FILE`)                              |
| `SUPPORT_AGENT_INSTANCE`        | (required)    | The owner label value; reaps and limits act only on objects with exactly this owner    |

The agent's service account needs `create`, `get`, `list` and `delete` on
pods, the same plus `patch` on persistentvolumeclaims, and `list` on events,
in the sandbox namespace.

## The template

The deployment owns two manifests in one directory, `pod.yaml` (a Pod with
`generateName`) and `pvc.yaml` (a PersistentVolumeClaim with `generateName`).
The agent fills in, per workspace:

- the names `sandbox-<workspace16>` (pod) and `sandbox-ws-<workspace16>`
  (claim), where `<workspace16>` is the first 16 hex characters of the
  workspace id; `generateName` is dropped;
- the labels `support-agent/sandbox: "true"`, `support-agent/sandbox-owner`
  and `support-agent/workspace` on the pod and the claim;
- `claimName` on the pod volume named `workspace`;
- the image and `SANDBOX_TOKEN` on the container named `sandbox`.

It refuses a template with `hostNetwork`, `hostPID` or `hostIPC`, a privileged
container, no `runtimeClassName`, no `sandbox` container, a `workspace`
volume that is not a `persistentVolumeClaim`, any `ephemeral` volume, a claim
without `storageClassName` or a storage size, a missing
`support-agent/sandbox: "true"` label on the pod or the claim, or a `{{` or
`}}` anywhere. The template carries the proxy variables (`HTTPS_PROXY`,
`HTTP_PROXY`, `NO_PROXY`, both cases); the agent injects none.

## Lifecycle

Each workspace has a lease record, `workspaces/<id>/sandbox.json`, in the
agent's store. A sandbox is **hot** (pod and claim), **suspended** (claim
only) or **closed** (neither):

- **Acquire** resumes a suspended claim or creates claim and pod, then waits
  until the pod is Ready, the daemon healthy with the same protocol, and its
  start work settled.
- **Suspend** deletes the pod and keeps the claim: after
  `SANDBOX_IDLE_TTL_SECONDS` without a step, or when a user cancels.
- **Close** deletes the pod, then the claim, and waits until both are gone:
  when the task is complete, after `SANDBOX_PARK_TTL_DAYS`, by the parked
  limit, or before workspace retention deletes the workspace.

A transition records its intent before its first change, so a restarted
agent finishes it. On start the agent adopts its own hot pods, finishes
interrupted transitions and reaps its own objects that no record names; it
never touches another owner's. A pod that cannot be scheduled, does not start
or dies is deleted and the claim kept; the next step resumes on it (a second
consecutive schedule timeout or Docker reset failure closes the claim).

## `admin-cli sandbox-check`

The deployment's self-test of the sandbox path: run from the runtime image as
a Job, with the agent's service account, template and `SANDBOX_*` settings,
after every deploy and on branch images before a merge. Without a model or a
GitLab token, and without `CODING_MODE`.

```yaml
args: ['admin-cli', 'sandbox-check']
```

### Settings

Besides the `SANDBOX_*` settings above (only `kubernetes-pods`):

| Variable                       | Required | Meaning                                                                                            |
| ------------------------------ | -------- | -------------------------------------------------------------------------------------------------- |
| `SANDBOX_CHECK_OWNER`          | no       | Owner label of the check's sandbox; default `<SUPPORT_AGENT_INSTANCE>-check-<6 random hex>`        |
| `SANDBOX_CHECK_ALLOWED_URL`    | yes      | `https://` URL on the proxy's allowlist                                                            |
| `SANDBOX_CHECK_BLOCKED_URL`    | yes      | `https://` URL that is not on the allowlist                                                        |
| `SANDBOX_CHECK_RUNTIME_URL`    | no       | `https://` URL of a runtime host (`EXECUTOR_EGRESS_RUNTIME_HOSTS`)                                 |
| `SANDBOX_CHECK_DENIED_URLS`    | yes      | Comma-separated `http(s)://` URLs or `tcp://host:port` entries the sandbox must not reach directly |
| `SANDBOX_CHECK_CLUSTER_URL`    | no       | `http(s)://` or `tcp://` address of an in-cluster service the sandbox must reach directly          |
| `SANDBOX_CHECK_REGISTRY_IMAGE` | no       | An image to `docker pull` through the proxy with the mounted registry configuration                |
| `SUPPORT_AGENT_REVISION`       | no       | The runtime image's source commit, reported as `agentRevision` (`unknown` when unset)              |

URLs must not carry credentials. The report names only `host:port` of each
target, never a path or query.

### Isolation

Each run uses a fresh random workspace id, so two concurrent checks never
share pod or claim names, and its own owner, so its sandbox never counts
against the agent's limits. Its lease record lives in a temp directory that
is removed at the end. The check calls only acquire, suspend, close and a
read of its own pod and claim: it never lists, reaps or deletes another
owner's objects, nor another check's under the same owner. The close runs in a
`finally` path: after a failed step and after `SIGTERM` or `SIGINT` (the
remaining steps are reported `not-run`). A second signal exits at once and
the report is lost; give the Job a termination grace period that covers a
close (pod and claim deletion, up to `SANDBOX_READY_TIMEOUT_SECONDS`).

### Steps

1. **acquire**: the service account's access, then a sandbox (Ready, healthy,
   same protocol, settled) within `SANDBOX_READY_TIMEOUT_SECONDS`; the Ready
   time is reported. A lost or unscheduled pod (`scheduleTimeout`,
   `startFailure`, `podLost`, `claimLost`) gets one retry on the kept claim.
2. **workspace**: upload a small tree, run `node --version`, start a
   background page server, wait for its port, read its log, stop it, edit a
   file and see it reported as changed.
3. **proxy**: through the proxy, the allowed URL answers (tunnel, TLS
   verified for the host, HTTP 2xx or 3xx) and the blocked URL gets the
   proxy's own refusal, `403 Forbidden (egress denied <host>:<port>)`;
   direct, the allowed URL is unreachable. The runtime URL, when set, must
   get an origin answer within 30 s: any HTTP status through a verified TLS
   tunnel passes (an origin 403 or 503 too); a proxy refusal or no answer
   fails as "runtime host unreachable through the proxy".
4. **direct**: every denied URL is unreachable; the cluster URL, when set, is
   reachable.
5. **registry**: `docker pull` of the registry image, when set (otherwise
   `skipped`).
6. **compose-screenshot**: a two-service Compose stack (the daemon's sentinel
   image, host networking, no pull) up, both running, down; a screenshot of a
   page the sandbox serves on localhost.
   6a. **suspend-resume**: a marker file outside the checkout and a kept image
   (step 5's, or one built locally from the sentinel); suspend (pod gone,
   claim still `Bound`), resume (same claim, new pod Ready); the marker, the
   image and the checkout's tree digest survived, and `docker run --rm` of the
   sentinel with `--exit` works. Reports the resume time (suspend request to
   a healthy, settled daemon) and the daemon's `networkStateReset` and
   `dockerStateReset`.
7. **close**: pod and claim deleted and gone. Always runs.

The network probes run **inside the sandbox**: a small Node script sent with
the command. "Direct" means a command with `noProxy`, which removes the
proxy variables for that command only. "Unreachable" means no TCP connection
within 5 s; any connection counts as reachable and fails, whatever it then
answers (an HTTP 403 too). A denied host name must still resolve (a DNS
control), so a name that does not resolve never passes as unreachable. A
`tcp://host:port` entry gets a raw TCP connect under the same rule. The first
network call of steps 3 and 4 and the pull of step 5 are retried once.

### Report and exit code

stdout carries one JSON document; progress and the provider's log lines go
to stderr. The document starts with the sandbox's identity and the two
revisions, then one line per step, then the result:

<!-- prettier-ignore -->
```json
{
  "owner": "agent-a-check-3f9c2e",
  "podName": "sandbox-5b1d0c7e9a2f4b16",
  "claimName": "sandbox-ws-5b1d0c7e9a2f4b16",
  "nodeName": "node-pool-a-7x2k",
  "agentRevision": "0f1e2d3c4b5a69788796a5b4c3d2e1f00f1e2d3c",
  "sandboxRevision": "0f1e2d3c4b5a69788796a5b4c3d2e1f00f1e2d3c",
  "steps": [
    {"step":"1","name":"acquire","status":"pass","ms":21480,"readyMs":21470,"readyTimeoutSeconds":300,"attempts":1,"protocol":1,"sandboxVersion":"0.1.0","nodeName":"node-pool-a-7x2k"},
    {"step":"2","name":"workspace","status":"pass","ms":4120,"node":"v26.13.1","files":3,"port":34127,"changed":1},
    {"step":"3","name":"proxy","status":"pass","ms":5630,"checks":[{"target":"registry.npmjs.org:443","via":"proxy","expect":"success","pass":true,"detail":"origin answered 200","retried":false,"ms":412}]},
    {"step":"6a","name":"suspend-resume","status":"pass","ms":48210,"suspendMs":9120,"resumeMs":37800,"readyMs":28400,"image":"built","networkStateReset":true,"dockerStateReset":false,"nodeName":"node-pool-a-7x2k","checks":[{"check":"the marker survived","pass":true}]},
    {"step":"7","name":"close","status":"pass","ms":11050}
  ],
  "result": "pass"
}
```

(Shortened: a real report has every step and every check.)

- `podName` and `claimName` are the deterministic names of the run's
  workspace; `nodeName` is the `spec.nodeName` of the last pod, read before
  it was deleted (`null` if it never scheduled). After an acquire retry they
  name the final pod.
- `status` is `pass`, `fail`, `skipped` (an optional setting is unset) or
  `not-run` (step 1 failed, or the check was interrupted); a failed step has
  a `detail`.
- The report carries no token, no daemon endpoint and no full URL.

Exit code: `0` when every step passed or was skipped; `1` when any step
failed or did not run, and when the settings or the Kubernetes connection
are refused (the report then has a single `settings` or `connection` step);
`64` for an unknown argument. `--develop` (the B2 level) is not available yet.

The Compose-only `admin` image has neither `config-check`, `gitlab-probe`
nor `sandbox-check`; run them from the runtime image.

### What the tests prove and what they cannot

T1 tests run every step against the Kubernetes provider over a simulated
API, the real daemon behind each pod, the real egress proxy in sandbox mode
and local origins; the probe script runs as plain Node against local
servers. Only a cluster proves gVisor, the NetworkPolicies, real Docker and
Compose, Chromium, the volume across a suspend and the real resume time: the
deployment's `sandbox-check` Job on staging.
