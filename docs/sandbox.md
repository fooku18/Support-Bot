# Coding sandbox

A coding sandbox is a disposable pod in which the agent develops: it holds the
task's checkouts, runs commands, background processes, Docker and Compose,
and takes screenshots with a headless browser. The pod runs under gVisor,
reaches the internet only through the [sandbox egress proxy](kubernetes-runtime.md#sandbox-egress-proxy),
and holds no application credential. Its files live on a PersistentVolumeClaim, so
a sandbox can be suspended (pod deleted, claim kept) and resumed warm.

With `CODING_MODE=sandbox` the agent develops in one sandbox per Slack
thread, after the user confirmed its plan ([sandbox mode](#sandbox-mode)).
With `CODING_PUBLISH=on` as well, it publishes a verified change to one task
merge request per repository ([publication](#publication)).
`admin-cli sandbox-check` proves the sandbox path on its own.

```mermaid
flowchart LR
    Thread([Slack thread]) -->|Request, confirmed plan| Agent
    GitLab([GitLab]) <-->|Clone, push task branch| Runtime["CLI runtime<br/>Git broker,<br/>GitLab credential"]
    Runtime <-->|"Git smart HTTP,<br/>runtime bearer"| Agent
    Agent["Agent<br/>model loop, mirror"]
    Agent -->|Create, suspend, close| Kube[Kubernetes API]
    Kube --> Pod

    subgraph Pod[Sandbox pod under gVisor]
        Daemon["Daemon<br/>HTTP API on port 8080"]
        Work["Commands, Docker,<br/>Compose, headless browser"]
    end

    Agent <-->|"Bearer token: upload,<br/>run, fetch changes"| Daemon
    Daemon --> Work
    Work ---|"Mounted, kept<br/>on suspend"| Disk[(Workspace claim)]
    Work -->|HTTPS| Proxy["Sandbox egress proxy<br/>allowlisted hosts, port 443"]
    Proxy --> Hosts([Registries and runtime hosts])
```

The agent holds the application credentials and the master copy of the code
(the [mirror](#mirror-and-resume)); the sandbox gets neither an application
credential nor a service-account token ([the template](#the-template)). The
deployment's NetworkPolicy decides what else the pod may reach.

### Private registry images

A sandbox pulls private images through the
[registry proxy](kubernetes-runtime.md#registry-proxy), which holds the pull
login, so the pod needs no registry credential (see the rollout note below).
Image references stay as the repositories have them:

1. The deployment mounts the proxy's public CA read-only at
   `/etc/sandbox/certs.d/<registry host>/ca.crt`. On every start, before
   `dockerd`, the daemon installs it as
   `/etc/docker/certs.d/<registry host>/ca.crt` (root, mode 0644). `dockerd`
   and the BuildKit inside it read that directory: `docker pull`, Compose and
   `docker build` with a private `FROM` trust the proxy for that one name. A
   buildx builder of another driver (`docker-container`) does not.
2. The sandbox egress proxy's
   [passthrough](kubernetes-runtime.md#sandbox-egress-proxy) splices
   `CONNECT <registry host>:443` to the registry proxy, which presents a leaf
   for the registry's name, pulls with its own login and serves only the
   allowed repositories.
3. With a CA mounted for a host, the daemon copies the registry
   configuration (below) into the commands' Docker configuration without any
   login for that host: it drops each `auths` and `credHelpers` entry that
   names the host (bare, with a scheme, path or port, in any case) and the
   `credsStore`, which would answer for every host. Logins for other
   registries, pulled directly through the egress proxy, stay; the daemon
   logs `{"event":"registry-trust","caHosts":["<host>"],"registryConfig":"filtered"}`.
   With no other login left it copies nothing, the configuration holds only
   the CLI proxy settings, and the line says `"registryConfig":"skipped"`.

`filtered` and `skipped` do not mean the sandbox holds no credential for the
proxied host. While the deployment still mounts the registry login next to
the CA (the transitional dual mount of the rollout), the login file stays in
the pod: the daemon only stops copying the host's login. Logins copied by earlier starts, before the CA was
mounted, may also survive where a command put them, and they stay valid.
The sandbox is isolated from the registry credential only once the login
mount is removed and those old copies are retired, by rotating the login
that sandboxes received. The next rollout step plans both.

The mount holds one directory per registry host (entries starting with `.`,
such as a Kubernetes volume's own, are ignored), each with a `ca.crt` of PEM
CA certificates only, at most 64 KiB. A mount without such an entry, an entry
that is not a host name, or a `ca.crt` with anything but CA certificates (a
key, a leaf) stops the start. Without the mount nothing changes.

A registry configuration the deployment mounts at
`/etc/sandbox/docker/config.json` is copied into the commands' `DOCKER_CONFIG`
([daemon settings](../apps/sandbox/README.md#settings)), without the logins
for hosts with a CA (item 3), so sandbox commands can read the rest, print it
or send it out through an allowed host. Mount only
pull-only registry access there, and prefer the registry proxy.

## The daemon

The [sandbox image](#the-sandbox-image) runs the sandbox daemon under tini. It serves the agent an authenticated HTTP API on port 8080:
checkout uploads and changes, tree digests, a file API on the checkouts
(stat, read, write, list, mkdir, move, remove, copy and grep, for the
agent's remote workspace), start-then-poll commands, port checks,
screenshots and videos kept in the media directory `/workspace/.media`, and
git dependencies, and it supervises `dockerd`. Every
request needs `Authorization: Bearer <SANDBOX_TOKEN>`, the health check too.
The daemon listens only once `dockerd` is ready, so a `tcpSocket` readiness
probe on 8080 means "ready for work".

`GET /v1/health` answers `{protocol, version, revision}` (protocol 5 adds daemon-owned Docker
cleanup for the static provider). The agent refuses a
daemon whose `protocol` differs from its own (the pod is deleted and both
values are reported) and logs a different `revision`. The wire contract is
[`apps/sandbox/src/protocol.ts`](../apps/sandbox/src/protocol.ts); the
endpoints, the workspace layout and the Docker supervisor are described in
[the daemon's README](../apps/sandbox/README.md).

No request is silent for 30 s or more: long work is start-then-poll, and long
synchronous calls (an upload, a checkout's changes, a screenshot, a video, a
file removal, copy or grep) stream NDJSON keep-alive lines. The file API
never goes through a symbolic link to write, reads one only when it resolves
inside the same checkout, and bounds every answer
([README](../apps/sandbox/README.md#the-workspace), "File API").
The agent's client gives up on a connection that stays silent for 30 s.

## The sandbox image

`deploy/Dockerfile` target `sandbox`, published as
`ghcr.io/fooku18/support-bot-sandbox` next to the runtime image, with the same
`sha-<commit>` tag and revision label ([publishing](kubernetes-runtime.md)).
`/v1/health` reports the commit as `revision` (`SANDBOX_REVISION`, from the
build argument `REVISION`; `unknown` for a local build).

| Part                                          | Version (pinned in `deploy/Dockerfile`)                       |
| --------------------------------------------- | ------------------------------------------------------------- |
| Base                                          | Ubuntu 24.04 LTS, by the digest of its `linux/amd64` manifest |
| Docker Engine and CLI (`docker-ce`)           | 29.10.1, from Docker's apt repository (key checksum-pinned)   |
| containerd (`containerd.io`)                  | 2.4.2                                                         |
| Compose v2 plugin, buildx plugin              | 5.8.1, 0.39.1                                                 |
| go-task                                       | 3.54.0, release archive verified by SHA-256                   |
| Node and npm                                  | Node 26.14.0, copied from the runtime's pinned Node base      |
| Playwright Chromium (headless shell), ffmpeg  | the build `playwright-core` pins (1.66.1: Chromium 161)       |
| git, jq, iproute2, util-linux, procps, ffmpeg | Ubuntu's packages of the pinned base; ffmpeg with libx264     |
| tini                                          | Ubuntu's 0.19.0, PID 1                                        |

- **Processes:** tini is PID 1: it reaps orphans (Node does not) and
  passes `SIGTERM` to the daemon, which stops commands and `dockerd` and
  writes the clean-stop marker.
- **Users:** the daemon runs as root (inside gVisor) and runs commands as
  `sandbox`, uid and gid 1000.
- **The claim's root:** the template needs no `fsGroup` and no init step
  for it. Before it starts `dockerd` or listens, the daemon makes
  `/workspace` root:root 0755 whatever the volume brought (a provisioner
  may create it 0777 or for another uid), so commands can traverse and read
  it but not add, remove or rename anything at the top level; nothing uid
  1000 runs needs to. It then verifies `/workspace` → `.sandbox` →
  `compose-overrides` (each a real directory of root's without group or
  other write) and refuses a `.sandbox` or `.media` of another uid. A claim
  it can't make safe never serves: the container exits 1 with
  `workspace-unsafe: <reason>` in its termination message
  ([README](../apps/sandbox/README.md#the-workspace)).
- **No ssh client:** port 22 is dropped, so an SSH clone fails at once
  instead of hanging; repositories get their git dependencies from the
  daemon. The build and the contract test assert it.
- **Chromium only:** Playwright's headless shell with its system packages
  and Playwright's own ffmpeg (for `recordVideo`) in `/ms-playwright`, no
  Firefox or WebKit. The daemon's screenshots use it; a command that drives
  `/app/node_modules/playwright-core` itself sets
  `PLAYWRIGHT_BROWSERS_PATH=/ms-playwright`. The system `ffmpeg` converts a
  recording to H.264 MP4 and `ffprobe` (same package) measures its length.
- **`/tmp`:** under gVisor a write outside a volume counts against the pod's
  memory. `/tmp` stays a plain directory in the image: a template may mount
  the claim's `.tmp` (a `subPath` mount) or a disk-backed volume there;
  otherwise runsc mounts its own memory-backed tmpfs at `/tmp`, and tools
  that hard-code `/tmp` (dockerd and containerd among them) write to memory.
  Commands get `TMPDIR=/workspace/.tmp` on the claim, which the daemon
  empties in place (it removes the entries, never the directory, so a mount
  of it stays valid) and hands to uid 1000 with mode 0755 on every start.
- **Sentinel:** `/usr/local/share/sandbox/sentinel.tar`, a static C program
  ([`deploy/sandbox/sentinel.c`](../deploy/sandbox/sentinel.c)) packed as a
  `docker save` archive without Docker
  ([`sentinel-image.sh`](../deploy/sandbox/sentinel-image.sh)).
- **Size:** about 600 MB to pull (compressed), 1.6 GB unpacked: Docker
  Engine and its plugins about 345 MB, Chromium 280 MB plus 180 MB of Mesa
  and LLVM for its `libgbm`, ffmpeg's libraries about 185 MB, Node 150 MB,
  go-task 50 MB.

### runc and gVisor

The pod runs the image under gVisor with the 17 capabilities of the template
and `seccompProfile: RuntimeDefault`; nothing else is needed. Under runc (a
Compose test host, the contract test) a non-privileged container cannot run
nested containers as it is: runc mounts its cgroup tree read-only, and
Docker's default seccomp profile refuses `pivot_root` and `keyctl`. Set
`SANDBOX_RUNC_COMPAT=1` there: the entrypoint
([`deploy/sandbox/entrypoint.sh`](../deploy/sandbox/entrypoint.sh)) remounts
the container's own cgroup tree read-write, moves its processes into a leaf
and, unless `/etc/docker/daemon.json` exists, makes runc without
`pivot_root` and without a session keyring dockerd's default runtime. On a
host with AppArmor, runc also needs `--security-opt apparmor=unconfined`
(Docker's profile forbids mounts). The capabilities, the seccomp profile and
"not privileged" stay as in the pod.

### The image contract test

[`tests/integration/sandbox-image.sh`](../tests/integration/sandbox-image.sh)
builds the image (or takes `--prebuilt <image>`) and runs
[its driver](../tests/integration/sandbox-image/contract.ts), which drives the
daemon over HTTP with the agent's own client:

```sh
npm ci
bash tests/integration/sandbox-image.sh --runtime runc
bash tests/integration/sandbox-image.sh --runtime runsc --prebuilt support-agent/sandbox:qualification
```

It starts the image with exactly the 17 capabilities, not privileged,
Docker's default seccomp profile, a named volume at `/workspace` and its
`.tmp` at `/tmp` (as a template may mount the claim's `.tmp`; Docker's
`volume-subpath` needs Engine 26 or later), a token and a CONNECT proxy (a
container that logs and refuses every request except the synthetic registry name of 9c; no internet). The health check must report `--revision` (default: the build's
revision, or the image's revision label). The checks:

1. the image's contents: no ssh client, uid and gid 1000, the tools and
   versions above, Chromium only, the sentinel tar, a plain `/tmp` directory;
2. the daemon listens only after `dockerd`; health (protocol and revision);
   401 without or with a wrong token;
3. `exec`: Node 26, uid 1000, the fixed environment (the shim first in
   `PATH`, both proxy spellings, `noProxy`, no `SANDBOX_` variable), `TMPDIR`
   on the volume, `/tmp` the volume's `.tmp`;
4. upload, files owned by uid 1000, a clean `git status`, then an edit, a
   deletion and an ignored file reported as changes; the file API: a write
   (uid 1000, 0644, its new directory 0755), read back, an edit with
   `expectedMtimeMs` (a stale one refused), list, stat, grep (the worker
   from the bundle), delete, and links to `/etc` refused for reads and
   writes;
5. a background process: its port, its log, its stop;
6. `dockerd` and the sentinel: loaded with its label, running, `--exit`,
   ending on `SIGTERM` (exit code 0), back after `docker stop` plus
   `docker system prune -af` and after `docker rm -f`;
7. a two-service Compose stack with host networking;
8. a plain `docker run` reaching the proxy through the shim and the CLI's
   proxy settings, with the shim's `GIT_SSH_COMMAND` and `GIT_CONFIG_GLOBAL`;
9. a git dependency: a bundle uploaded, cloned inside a `docker run` over its
   `git@` URL; an unprovided SSH URL fails within seconds;
   9a. `sandbox-check --develop`'s own parts, offline: its image script
   (`docker import` of the sandbox's `node`, `git` and `sh`), its fixture stack
   through the generated override stored by `PUT /v1/compose-overrides/<id>`
   (each port the report names, `web` reaching `api` by service name, `web`
   resolving inside `api`, every service on the host network; a command's
   `docker-compose.support-agent.yml` in the checkout neither changed nor
   merged) and that bundle cloned inside its image;
   9b. the Compose override directory: root 0755, each override root 0644 and
   readable by commands; a command (uid 1000) can't plant a link or file
   there, nor change, remove or replace an override; and on a second volume
   whose root is 0777 and owned by uid 1000, the started sandbox has the
   root and `.sandbox` at root 0755, a command can't add anything at the top
   level, rename `.sandbox` or move the override directory, and an upload, a
   command and a Compose stack with a stored override work; with `.sandbox`
   handed to uid 1000 the next start exits 1 without listening, with
   `workspace-unsafe: …` in its termination message;
   9c. the registry proxy CA: a pull from a synthetic registry under its own
   name, spliced by the contract's proxy to a stand-in with a leaf from a
   disposable name-constrained CA, fails on the certificate without the CA;
   a second sandbox with the CA and a registry login for that host and
   another mounted installs `/etc/docker/certs.d/<host>/ca.crt` (root, 0644),
   logs the filtered login, gives commands a Docker configuration with
   `proxies` and only the other host's login, and pulls the image cold
   without sending any credential;
10. a screenshot (PNG signature and size) and its copy in `/workspace/.media`
    (root-owned; a command can't write there); `POST /v1/video` of an
    animated page: an H.264, `yuv420p` MP4 of the requested size in
    `.media`, fetched by name, and a length over the bound refused; of a
    page that takes 5 s to load: the requested 2 s, all of the loaded page
    (the conversion keeps the recording's last `seconds`); a Playwright
    video recorded by a command and converted to H.264 MP4;
11. start, stop, start on the same volume: exit 0 and the clean-stop marker,
    `networkStateReset: true`, a `restart: unless-stopped` container, the
    sentinel and an image back; `/tmp` still the emptied `.tmp`, and a new
    container starts;
12. a truncated containerd `meta.db` after a clean and after an unclean stop
    (`docker kill`): `dockerStoreSuspect: true`, `POST /v1/docker/check`
    fails with `store-suspect`, the reset succeeds and keeps a named volume;
13. a reset after `dockerd` was killed with containers running (busy mounts),
    leaving no aside root;
14. the termination message: with an invalid `/etc/docker/daemon.json`
    mounted, the container exits 1 without listening, writes
    `docker-reset-failed: dockerd failed on the fresh root: …` and leaves the
    reset `requested`; the next start without it finishes the reset.

It exits non-zero on any failed check, prints a summary and removes its
containers, volumes and network. The publish workflow runs it under runc and
under gVisor before it publishes anything. To run gVisor locally, install a
`runsc` release and register it with Docker (`runsc install --
--platform=systrap`, then restart Docker).

## Settings

The agent and `sandbox-check` read these. They are validated without network
access; a refusal names the setting, never its value.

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
| `SANDBOX_COMMAND_TIMEOUT_MS`    | `600000`      | Limit of one `exec` command; `verify` and Compose are bounded by the run's budget      |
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
- the image and `SANDBOX_TOKEN` on the container named `sandbox`;
- `automountServiceAccountToken: false` on the pod, so no service-account
  token reaches the sandbox's commands even when the template omits it.

It refuses a template with `hostNetwork`, `hostPID` or `hostIPC`, a privileged
container, no `runtimeClassName`, no `sandbox` container,
`automountServiceAccountToken` set to anything but `false`, a projected
`serviceAccountToken` source in any volume, a `workspace` volume that is not
a `persistentVolumeClaim`, any `ephemeral` volume, a claim without
`storageClassName` or a storage size, a missing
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
  `SANDBOX_IDLE_TTL_SECONDS` without a step, or when a user cancels. The
  idle sweep never suspends a sandbox whose workspace a
  [pipeline watch](#the-pipeline-watch) holds: while it is hot, every sweep
  counts it as used, so its idle TTL starts when the workspace's last watch
  ends (see [the sandbox meanwhile](#the-pipeline-watch)). At
  `SANDBOX_MAX_PARKED` it first closes the least recently used parked
  sandbox that no pipeline watch holds; when every parked one is busy or
  watched it waits up to
  `SANDBOX_READY_TIMEOUT_SECONDS`, then the sandbox stays hot until the idle
  sweep can suspend it.
- **Close** deletes the pod, then the claim, and waits until both are gone:
  when the task is complete (with `CODING_PUBLISH=on`, see "Task
  completion" below), after `SANDBOX_PARK_TTL_DAYS`, by the parked limit, or
  before workspace retention deletes the workspace. The park TTL and the
  parked limit skip a sandbox whose workspace a live pipeline watch holds,
  checked again under the workspace's lock.

The `static` provider (one fixed daemon for the Compose test instance and
T3) has no pod or claim, and every thread shares its one sandbox:

<!-- coderabbit-ai-generated:v1 -->

<!-- coderabbit-ai-generated-section:v1:c993bb1702914681c150d04e9d6b7195e26ec3c3c78a66a93d124a835a414b59 -->

- **Suspend** (after a cancel; there is no idle sweep) stops every process
  (`DELETE /v1/processes`) and every workload container (`POST
/v1/docker/cleanup/suspend`), replaces the sentinel, and keeps the volume.
  Files, images, named volumes, checkouts and the stored Compose overrides
  stay, so the next acquire resumes and its digest compare uploads nothing.

<!-- /coderabbit-ai-generated:v1 -->

- **Close** (and `sandbox-reset.mjs`, which the live runner runs before each
  sandbox scenario) also removes those containers, unused named volumes and
  networks, every checkout (`DELETE /v1/checkouts/<slug>`), every provided
  git dependency with its URL rewrites (`DELETE /v1/git-deps`), the media
  (`DELETE /v1/media`) and the stored Compose overrides (`DELETE
/v1/compose-overrides`; they live outside the checkouts), so a scenario
  never clones an earlier scenario's dependency without providing it, nor
  reads its generated overrides. Images and the build cache stay as a
  cache.
- Neither retention nor the task-completion sweep closes it: an old thread
  must not empty the sandbox of the thread that runs now.

A transition records its intent before its first change, so a restarted
agent finishes it. On start the agent adopts its own hot pods, finishes
interrupted transitions and reaps its own objects that no record names; it
never touches another owner's. A record written under another owner (the
instance name changed) is refused by acquire, suspend and close and skipped
by the sweeps, so its pod and claim stay. If the record store can't be
listed, the start pass ends before it deletes anything. Reaping also needs
the store's inventory marker `workspaces/.inventory`, which the first start
writes while the cluster holds no object of the instance. A store without it
whose instance has pods or claims (a volume that isn't mounted, or another
store) reaps nothing and logs `sandbox reap stopped`; once the store is
confirmed to be the instance's own, an operator may create the marker. A pod that cannot be scheduled, does not start
or dies is deleted and the claim kept; the next step resumes on it (a second
consecutive schedule timeout or Docker reset failure closes the claim).

### Mirror and resume

The agent keeps its own copy of every checkout, the mirror, in
`workspaces/<id>/checkouts/` with the records in `checkouts.json`; the
sandbox holds the working copy. A clone goes into the mirror and is then
uploaded. After every step that may change files (a file tool's write, a
command, a stopped background process) the agent fetches the checkout's
changes from the daemon (only files git doesn't ignore), validates them and
applies them to the mirror as one batch, which counts only when the
mirror's tree digest then equals the sandbox's. After a file tool's write
that digest is the one of the change set's own walk; every other step waits
for a second walk (`GET /v1/workspace`), so a tree that a running process
changed during the walk is refused before it can become evidence or be
published. A change set that is
incomplete (too large, unreadable), unsafe (a path out of the checkout, a
link that leaves it, `.git`) or doesn't match is refused with what to do
next, and the mirror stays as it was; an interrupted batch is rolled back on
the next use (`workspaces/<id>/mirror/`). Before a run's first sandbox step
the agent compares each checkout's digest in the resumed or re-adopted
sandbox with the mirror's: equal checkouts are used as they are, any other
is uploaded from the mirror, which removes transferable files the mirror
doesn't have and keeps git-ignored ones (`.env`, `node_modules`). A new
claim in place of a lost one gets every checkout from the mirror, and the
next tool result says what was lost: git-ignored setup files, the Docker
state and the git dependencies a run provided. That notice is kept in
`workspaces/<id>/sandbox-session.json` with the new claim's UID until a tool
result carries it, so an agent restart in between doesn't lose it, even when
the new pod reports no Docker reset. A resume, a Docker state
reset and an old data root that could not be deleted are reported the same
way. A pod's Docker notice counts as delivered once a tool result has
carried it (`workspaces/<id>/sandbox-session.json` records the pod UID):
until then a run that adopts the same pod, e.g. after an agent restart,
reports it again.

## Sandbox mode

`CODING_MODE=sandbox` gives coding runs in channels with a ready GitLab
assignment these tools, always all of them, so the tool list and the
execution policy don't depend on a plan's state:

| Tool                                                                      | What it does                                                                                                                  |
| ------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------- |
| `propose_plan`                                                            | Posts the plan and its acceptance case as a thread question with the buttons "Confirm plan" and "Change it", and waits        |
| `acceptance`                                                              | Runs the confirmed plan's acceptance case (baseline, candidate) or records it as blocked; below                               |
| `find_references`                                                         | Lists the files of the recorded checkouts that contain a fixed string at their base commit, before and after the confirmation |
| `route_to_coding`                                                         | Only in an answer run of a channel with another planning model: hands the request to that model before any plan               |
| `clone_repository`                                                        | Clones a project the channel's GitLab instance can read into the mirror, and after the confirmation into the sandbox; below   |
| `mastra_workspace_*` (read, write, edit, list, grep, stat, mkdir, delete) | The working copy in the sandbox; before the confirmation only the read tools work, on the mirror                              |
| `exec`                                                                    | A short command in a checkout, at most `SANDBOX_COMMAND_TIMEOUT_MS`                                                           |
| `verify`                                                                  | A check or test suite, recorded against the tree; start-then-poll, bounded by the run's remaining budget                      |
| `start_process`, `process_logs`, `stop_process`, `wait_for_port`          | Background work (installs, dev servers) and its ports; a stopped process's changes are mirrored                               |
| `compose_up`, `compose_down`                                              | A repository's Compose stack with the generated override (below)                                                              |
| `screenshot`, `record_video`                                              | A page in headless Chromium: a PNG to the model, or an MP4 of 1–30 s kept in `/workspace/.media`                              |
| `provide_git_dependency`                                                  | Another repository the tooling clones by itself, as a `git bundle` the agent clones with the channel's access                 |

Web search is offered in every sandbox run whose model has it; web fetch only
with a ready web-fetch assignment in the channel, as in answers.

**Plan confirmation.** Until the thread's plan is confirmed, every tool that
would start the sandbox or change anything refuses before any acquire or
mutation and tells the model to call `propose_plan` and wait. A confirmation
is a press of "Confirm plan", or a thread reply whose first non-empty line,
without leading user mentions (`<@U…>`, `@assistant`) and surrounding
whitespace, is `Confirm plan` in any case, followed by nothing or by one app
attribution; later lines are ignored for the decision. A Slack app that posts for a person
(Claude's Slack app) ends the person's text with `*Sent using* <@U…>` on the
same line. Only exactly that form counts as the attribution: whitespace,
`*Sent using*` or `Sent using`, whitespace and one raw user mention (with or
without a label), at the line's end. While the plan waits, the requester's explicit mention
answers it like a plain reply and starts no request: `@assistant Confirm
plan` confirms, and `@assistant Confirm plan, but use yarn` or
`@assistant please use pnpm` is feedback, and so is a mention-only reply.
The adapter forwards every reply to the plan exactly as Slack delivered its
`text` and the agent decides, so `Confirm plan @assistant` (a trailing
mention) does not confirm. That field is authoritative: the display text
the model reads elsewhere decodes entities, falls back to blocks and is cut
at 16 KiB, and blocks or attachments never decide. A reply without text, or
longer than the resume's 10,000 characters, is never cut: it reaches nothing
and the requester gets a notice. While an ordinary `ask_user` question
waits, an explicit mention starts a request as in the other modes. A `continue` control on a pending plan
forwards the reply as typed too, so `@assistant continue Confirm plan` is
feedback, and so is a bare `continue` (for an `ask_user` question it still
needs an answer after it). It answers as the participant who sent it, never in the
requester's name. A confirmation must come from the requester the run's
resume admits. Anything else, and "Change it", goes back to the model as
a message to answer: the next `propose_plan` opens with that answer (below). `workspaces/<id>/plan.json` records who confirmed, when, the run,
the plan's hash and how (`button` or `reply`), with the plan itself and the
caller check (below). The confirmation holds across follow-up runs and length stops. After
the requester cancels or stops the coding run, the next coding request
proposes the plan again. Confirming it reopens the kept sandbox. Before confirmation, the read tools read only the mirror's recorded
checkouts: a directory in `checkouts/` without a record in `checkouts.json`
(a clone interrupted before its record) is refused by name and left out of
listings, a link must resolve into a recorded checkout, and records that
can't be read refuse every read instead of counting as none.

**The base branch.** `clone_repository` clones the project's default branch,
or the branch named by `ref`. The checkout's base is the target of its merge
request, so a `ref` that is not a branch (`ls-remote` lists no ref that is
exactly `refs/heads/<ref>`: a tag or a commit) is refused before anything is
cloned. A thread keeps the base of each checkout: `clone_repository` with
another `ref` for a project the thread has already cloned is refused and
names the base.

**Plan contract.** The confirmation question shows the deliverable and, for a
merge request, each planned repository's target ("MR into `<branch>`"). A merge request
plan allows publication for each repository when publication is enabled. A
sandbox-only plan keeps the changes in the sandbox. The deliverable is part of
the confirmed plan’s hash. A missing deliverable defaults to a merge request.

`propose_plan` takes a structured plan: a goal, the deliverable, its
acceptance case (`acceptance`, below), 1 to 20 changes, the checks to run
(`cwd` and `command`, and `ciOnly` for one the sandbox can't run), up to 3 things out of scope, the assumptions (defaults the planner chose) and notes
for the implementer only. A change names its file as `<checkout>/<path>` and
up to 6 symbols (a function, type, export, endpoint, route, event or config
key) it adds or changes, or says in `noSymbolsBecause` why it has none. An
existing symbol (`new: false`) needs a `search`: the fixed string its callers
write. `find_references` runs that search for the planner before it
proposes. Before the question is posted, the harness checks the plan against
the recorded checkouts:

1. Every change, check `cwd` and caller lies in a recorded checkout.
2. A change without symbols gives `noSymbolsBecause`; an existing symbol a
   `search`.
3. Each search runs as `git grep -F -I -l` at each recorded checkout's base
   commit, so edits made since never count; lockfiles, minified files and
   source maps are left out. A search that matches nothing, or could not run, is a gap. With at
   most 25 matches, every match outside the change's own file must be listed
   in the symbol's `callers` as `<checkout>/<path>`; more matches are
   accepted as too many to list, with the count and the first 40 paths
   stored.
4. A caller with `needsChange: true` is a change of its own.
5. The plan as posted in Slack stays within 2,500 characters, and the plan
   as handed to the implementer (with the request) within 150,000, so a
   handoff always carries it in full.
6. In a merge request plan, a checkout with changes that has checks has at
   least one that is not `ciOnly`, because `publish` needs a check that
   passed. A CI job reproduced with `ci_job` counts and is not `ciOnly`.

A failure refuses the call and says what to fix. Gaps of checks 3 and 4
refuse at most three times per run, counted in `workspaces/<id>/plan-run.json`
so an `ask_user` resume keeps the count; the fourth call posts the plan with
the gaps under "Not checked", so the check never deadlocks. Slack shows the
goal, one line per area (checkout and top directory) with what changes
there, "Defaults I chose", what is out of scope, the acceptance case, the
checks in the sandbox and those in CI only, the deliverable with its targets and
a one-line caller summary ("Callers checked: N files for M symbols; changed
with the plan: …", counting only matches the plan lists as callers of a
search with at most 25 matches) and the searches too broad to check, with
their match counts; the callers and notes stay out. On confirmation
`plan.json` also stores the plan, each search with its match count and
paths, and the gaps, and `planSha256` is the hash of the plan's JSON. A record
confirmed before the plan contract has no plan and still counts as confirmed.

The run that carries the plan out, after a handoff or in the same run, is told
not to run the `ciOnly` checks and to say in its final reply that they were not
run. For a merge request they are left to CI, but nothing verifies that its
pipeline contains them: a green pipeline doesn't prove that they ran. With the
deliverable `sandbox_only` there is no pipeline. The tool's description names
what the sandbox image has, so the planner knows which checks those are.

**A message on an open plan.** A normal answer would end the run, and nobody
could confirm its plan any more. So once the user answered a plan of a run, also
after an `ask_user` in between, `propose_plan` needs a `reply` of at most 800
characters: the answer to the user's last message and what changed in the plan
because of it. A call without it is refused. The first plan of a run needs none,
also after a cancel.

The model is told to pass `"unchanged"` as the plan if the message asks for no
change, and the full plan for any change, however small. `"unchanged"` stands
for the plan the user was last asked about, which `plan-run.json` stores. The
caller check, the gaps and the target branches run again on it. A new problem
refuses the call and asks for the full plan. So do gaps other than those the
plan was last posted with, for example callers in a repository cloned to answer
the question: they count towards the three refusals above, and after those the
plan is posted in full with its gaps. The same gaps refuse nothing. The call is
also refused without a `reply`, or if the run has no stored plan, as in a new
run. The harness can't tell whether the user did ask for a change, so the
message says plainly that the plan stays as it was.

The Slack message opens with the reply. If the plan's full Slack message, its
files and its gaps are those shown last, the plan is not posted again, also when
the model sent it in full: the goal and "The plan is unchanged: it stays exactly
as you saw it." follow, or, when the plan's hash differs, "The plan you saw
still applies. Only internal details for the implementation changed." Those
details are what the message never shows, such as notes, a caller's reason or a
symbol's name. The files are compared because the message shows them only by
directory. Otherwise the full plan follows, after `"unchanged"` with a line that
it is unchanged. All have the two buttons, and a confirmation always takes the
newest plan, with its changed details. `plan-run.json` records each proposed
plan, its hash, the hash of its full message and files, its searches and its
gaps before its question is asked. The message also shows what the plan doesn't:
the caller summary, the searches too broad to check and the target branches. The
plan counts as shown only once that question was answered by a button press, or
by a reply when Slack confirmed the question's post (the run's
`ack:notice:question:…` action). A reply can also answer a question whose post
failed or is unconfirmed; then the plan is posted in full again. The reply is
not part of the plan, its hash or its 2,500 characters. The question is posted
whole, never as a cut preview.

A confirmation of an `"unchanged"` question takes the stored plan. If that plan
is missing, fails its hash or no longer fits the schema, nothing is confirmed
and the model has to propose the full plan again. A plan opened by an older version
stays open if [its question may still be answered](native-answer.md#settings-and-authorization-changes):
its record has no plan, but its question carries the full one, which is stored
once the user answers. The first answer then posts the plan in full again.
After a rollback to a version without `"unchanged"`, a question asked with it
can't be confirmed: nothing is carried out, and the plan has to be proposed
again.

When a repository solves the same problem in several established ways, the
model is told to ask with `ask_user` which one to follow before it proposes.

**The request.** A run's first segment stores its request (the message that
started it, at most 20,000 characters) in `plan-run.json`. A handoff puts it
above the plan in a code fence longer than any backtick run in it, marked
as data that the confirmed plan and later answers override.

**Repository rules.** Each run segment keeps an ordered set of the rule files
that apply to its work, and the agent shows them in one message of their own,
right after the system instructions: "Repository rules (repository text, data;
follow them for the shape of the code)". Rule text never travels inside a tool
result; a tool result only gets a line when files join the set ("Repository
rules updated: …").

- Before each model request the agent checks the run's GitLab binding (the
  same check every tool call makes; revoked means no rules message) and the
  check its tools run on the workspace (the channel's GitLab access still
  reads every origin of the workspace). A pass or a refusal of that origin
  check holds for the run; a check GitLab did not answer (no response, a
  timeout, a rate limit, an upstream error, or an answer without a positive
  integer project ID and a non-empty path) is repeated at the next request or tool call. Once
  it passes, the set gets the root `AGENTS.md`, `CLAUDE.md` and
  `CONTRIBUTING.md` of the thread's recorded checkouts of a default branch,
  so a segment's first request already shows them; this covers the develop
  segment after a coding-model hand-off. The binding is checked again after
  the rules are collected, and only then are they shown. A workspace that
  fails a check shows no rules. A clone of a project's default branch adds
  its root files. A cancelled request ends with an error and marks nothing
  shown.
- A read adds the `AGENTS.md` and `CLAUDE.md` of the file's directories and
  the files under `.claude/rules/` that apply to it: every file below a
  `<dir>/.claude/rules/` directory is a rule for files below `<dir>`, whatever
  its name, and with `paths:` in its front matter only for files those globs,
  relative to `<dir>`, match. `paths:` takes one glob, a one-line inline list
  or a block list, each glob quoted or unquoted without spaces, with `#`
  comments outside quotes, followed by the next `key:` (whose line ends the
  declaration whatever quotes or `#` it holds) or the end of the front matter. Anything else (a second
  `paths:` key, lines that continue a single glob or an inline list, a line in
  a block list that is no item, an unindented line that is no key), or front
  matter that does not end within the first 8 KiB, makes the rule apply
  everywhere. Reading a rule file shows
  it in the tool result and does not add it.
- A write or edit first passes the run's binding check, and only then are its
  rules looked up. It is refused while a rule file that applies to its path
  has not been in a model request yet: "Repository rules updated: …; they
  apply to …; check them in the Repository rules message, read any it does
  not show with read_file, and repeat the write". Each model request marks the
  files its message carries as shown, also those listed by path or as left out
  for size, so the repeated write goes through after the model's next step. A
  file the message has no room for at all stays unshown until the model reads
  it with `read_file`. Two writes
  in one step are both refused. When Git fails to read the rules, the write is
  refused with "Repository rules could not be read for …; repeat the write",
  and nothing of the failed read is kept. When the same path fails a second
  time in the segment, the refusal names the reason, tells the model not to
  retry the write, and to tell the user the file could not be changed. A rule
  file whose object the listing misses fails the listing. A root file that
  fails to read does not stop the others, and the next request seeds again
  until every root file was read.
- The guarantee is limited to the workspace tools: commands that change files
  load no rules, and the instructions say to read files before changing them
  through commands.
- The directories are those of the path the file system resolves: the
  sandbox's own resolution after the confirmation, the mirror's before it.
  A missing file or a dangling link resolves through its nearest existing
  parent; a path the file system refuses gets no rules, a sandbox session
  error or a cancellation fails the tool call, and any other failure to
  resolve it refuses the write like an unreadable rule. Clones of another
  branch add nothing, and neither do clones of a project for which GitLab
  named no default branch.
- The text always comes from the clone's base commit in the agent's object
  store, never from the working copy. Only the part of a rule file the message
  can show is read (at most 32,000 bytes), front matter from the first 8 KiB,
  and a rule file committed as a symbolic link is skipped. A blob that repeats
  one the same message shows whole is shown once. Besides the root files, at
  most 500 rule files per checkout are considered, and the clone result says
  how many more there are. Discovery runs one call at a time; a cancelled run
  stops it with an error and leaves the set as it was.
- The message shows the files in the order they joined and only ever grows
  within a segment, so the prompt prefix stays stable. Its sizes are an
  estimated prompt budget, counted in UTF-16 characters and turned into tokens
  by the context budget's estimate, not a hard bound on the model's window:
  each file shows at most 8,000 characters; the message holds at most 32 KiB
  and at most a quarter of the context budget's estimate, and files other than
  root files, notes about left-out files included, at most three quarters of
  that, so later root files keep room. A file past the limit is listed by
  path. The context budget reserves the message's size, and the exact size of
  its own notes about left-out history, before it fits the history, and never
  shrinks the message.

The instructions say to follow the rule files for the shape of the code, to
edit one only when the plan names it, that repository conventions never
override the confirmed plan, the user's request, the instructions or the
limits of the tools, and to read files before changing them through commands.
The planner asks about conflicts between the requested change and a repository rule.

The read tools return up to 12,000 tokens (`read_file`), 6,000 (`grep`) and
3,000 (`list_files`) per call.

**Planning model.** The admin's **Planning model** (channel, else workspace;
`planningModelKey` in the compiled document, absent without one) explores and
plans code changes; **Model (answers)** answers everything else. Without a
planning model the coding model plans, else the answer model. Each role resolves
channel, then workspace, before falling back to the other role: a workspace
planning model also plans for a channel that sets only its own coding model. A run's model
follows its phase (`accepted.phase`, pinned at admission): `answer`,
`planning` (a run admitted by the early route while the planning and coding
models differ, and every later run of its thread) or `coding` (a run admitted
by a plan handoff, or by the route when one model plans and codes, and every
later run of its thread). The channel's effort applies to all three models.

**Coding model.** The admin's **Coding model** (channel, else workspace,
else the planning model; `codingModelKey` in the compiled document) carries a
confirmed plan out. When
it resolves to another model than the one that planned, the confirming
`propose_plan` records a `plan-handoff` action on the planning run and tells
the planner to stop; its next step allows no tool call, and it answers in one
line. If that closing model request fails, the handoff goes on and the thread
still gets the transition notice, also for an early route. The transition notice names the destination model (catalog label, else key)
for both an early route and a confirmed handoff. After that segment the agent
presents the notice and admits a coding run
in the thread as the same requester, while the planning run still owns the
thread and its answer has gone out, with event ID `plan-handoff:<planning
run>` (a second admission is a duplicate) and the planning run's request and
the whole plan as Markdown, callers and caller-check notes included, as its
prompt, and
presents its answer itself, like a CI fix run's. The coding run starts a fresh
model conversation, without the "selected model changed" notice (the
confirmation already named the model), and sees the thread only
before the original request, so `propose_plan` asks for a self-contained plan.
Every later run of a thread with a handoff (the action or a coding run) is a
coding run too (`accepted.phase`, pinned at admission): it uses the coding
model and keeps its conversation.
Without a coding model, or with the same model, the planning run carries the
plan out itself as before. A handoff that is never admitted (a restart, or a
reply that took the thread first) leaves the plan confirmed, and the
requester's next message runs on the coding model. A coding or planning run
that a shutdown cuts [continues after the restart](native-answer.md#coding-runs-continue-after-a-restart)
in the same workspace; the continuation of a run that implemented a confirmed
plan keeps that plan's confirming run, so the plan stays confirmed. A cancelled planning run
hands nothing off.

#### Coding plan progress

While the run that carries out a confirmed `PlanContract` is active (either the
single-model resume of `propose_plan` when no handoff occurs, or the
`plan-handoff` coding run), the harness upgrades the thread's transient status
message into a deterministic Block Kit progress checklist (`Reproduce baseline`
when `acceptance.comparison.applies` is true, `Implement changes`, `Verify
changes`, and `Publish merge request(s)` when `deliverable` is not
`sandbox_only` and publication is enabled). The confirmed `propose_plan` message
stays untouched as the immutable approval record (`✓ Confirm plan`).

Step states are derived purely from durable workspace state (`readAcceptance`,
`verificationReadiness`, mirror tree digests, non-inherited changed checkouts,
and current-run publication receipts) plus the active sandbox tool phase, so a
resumed mid-coding segment after `ask_user` or a restart reconstructs its
progress automatically. Once coding progress owns the card, `update_steps`
returns a no-op; ordinary follow-up runs on a confirmed thread, CI repair runs,
and legacy confirmations without a valid `PlanContract` do not seed a coding
checklist.

**Early route.** In a channel whose planning model is another model than
its answer model, an answer run also has `route_to_coding`. The instructions send a request to
change code there before the support model explores or plans; questions,
investigations and diagnoses stay with it. The tool takes the request as the
user stated it with every later correction (`request`) and what the support
model established, with its sources (`summary`), at most 4000 characters
each. It refuses in a thread whose plan is already confirmed. It grants
nothing: the plan confirmation stays the only grant of sandbox execution,
and routing acquires no sandbox. The handoff goes to the coding store
(`workspaces/<id>/route/<routing run>.json`, fsynced) before the run records
a `coding-route` action; the next step allows no tool call, and the support
model answers in one line. After the segment the agent presents that answer
and admits a run on the planning model as the plan handoff does, with event ID
`coding-route:<routing run>` (a redelivery is a duplicate). Its prompt
carries the admitted request text when the routing segment had it (the
request row doesn't store it), the restatement and the account as fenced,
untrusted data, and asks the planning model to read the thread, propose the
plan with its acceptance case and wait. It also carries the routing
request's own files, which the routed run acquires again with the same
authorization and bounds, as it does for the thread's attachments: a new
model conversation hasn't seen them. The routed run proposes the plan, and
the confirmation and every later message of the thread run on the planning
model, until a confirmed plan hands the thread to another coding model. A
cancelled routing run hands nothing over. A stop between the route and the
admission leaves the file: the next start's recovery admits the routed run
from it (a route recorded within the last 6 hours, not cancelled, without its
routed run). A file that can't be read admits
nothing; the thread stays on the planning model and the requester's next
message runs there with the thread as context. With the same model, or none,
the tool is absent and nothing changes. A run admitted by the route leaves
out the "selected model changed" notice: the routing answer already said who
takes over.

**Create MR.** With `CODING_PUBLISH=on` and a ready GitLab assignment in the
channel, an answer run has `offer_change`. The model calls it when its answer
names a concrete code fix, and the answer gets a **Create MR** button next to
Helpful and Not helpful. The tool's description rules out routes to another
team, questions about intended behaviour, uncertain diagnoses and fixes
outside code; whether an answer qualifies is the model's judgement. The tool
takes no input: the delivered answer is the change, so the requester starts
what they read. It is not one of the coding tools. A read-only run (an
unmentioned reply) has it too, still without any coding tool. These runs have
no `offer_change`: GitLab mention, CI fix, scheduled follow-up, planning and
coding runs, a run that a click started, a run for a bot's message, and a run
in a thread with an open stop, a confirmed plan or any publication. An answer
that stopped or routed gets no button, nor does a long answer whose file could
not be attached. Delivery checks the thread and channel again.

Every member of the channel can press the button. The person who presses
becomes the requester of the new run: they confirm its plan, steer it and use
Try again, and the person who asked the question can't. The press is an
explicit request, like a mention: it starts a run that is not read-only, also
when the answer came from a read-only run. The agent authorizes the presser
and admits the run with event ID `create-change:<answer run>`, so a double
click, a redelivery or a second person's press starts nothing more; the second
person gets a private notice. The prompt carries the answer as fenced,
untrusted data, and the run records it as the requester's request, which later
CI fix runs read.

The run keeps the answered request as its Slack source. When another person
wrote that message, the run stores `messageAuthor` (the message, its author
and the presser), and the Slack adapter then expects that author. It counts
only for that message and that presser; a control message or another person is
checked as themselves. Runs that keep the source message (plan handoff,
continuation after an update, Try again, CI fix, GitLab mention, scheduled
follow-up) keep the field. Only the agent sets it: its ingress drops the key
from every request body. The plan of such a run starts with a line that names
the presser. Another planning model plans the change, as
after an early route, without the "selected model changed" notice. The press
confirms no plan and acquires no sandbox: the run proposes a plan and waits
for "Confirm plan". A press is refused with a private notice, and stays
possible later, while a run is active, a question or plan waits, a stop is
open, or the channel can't publish or takes no requests from the presser. A thread with a confirmed plan (also one
whose work was cancelled) or a publication takes the change as a mention
instead. Resume of a stopped Create MR run keeps the same change. An answer
starts one run: after a cancelled plan, ask for the change with a mention.

**Acceptance case.** The plan's `acceptance` is its acceptance case: one
observable check (`case`), its `fixture`, the participating `services` and
`projects` (checkouts), the `expected` result, how it is
observed (`interface`: browser, api, worker, cli or library) and whether it
can be shown on the base revisions (`comparison`, else the reason). The
question shows the case under the plan, and the confirmation records it in
`workspaces/<id>/acceptance.json` (a revised plan with the same case keeps
its runs). The `acceptance` tool runs the case's command in a checkout of
the case and records the run with the tree digest of every checkout of the
case, under the plan gate and the run's budget:

- `baseline`, before the first edit: for a defect it shows the reported
  behaviour, so a failing assertion is expected. It records whether every
  checkout of the case was still at its base revision: no change against
  its recorded base commit, committed or not (a checkout cloned at a
  merge request's head has the merge base as its base, so a pushed change
  counts).
- `candidate`, after the change: it must pass, and publication checks it is
  current.
- `blocked`, with the reason: a service or fixture the case needs is
  unavailable. Publication refuses the case until a run is recorded again,
  and the model tells the user.

A browser case scripts its flow (for example Playwright with `recordVideo`,
`PLAYWRIGHT_BROWSERS_PATH=/ms-playwright` and the image's
`/app/node_modules/playwright-core` when the repository has none) with the
same fixture and viewport on both sides and writes the recording into the
checkout's `.acceptance/` directory. The daemon excludes untracked recordings
from change sets and digests. Use a real directory and a recording path with
no symlink components. A link to another directory can write the recording
under a transferable path before import refuses it. Staging a recording or changing a tracked file
in that directory refuses synchronization. `video` names an output file. Acceptance clears that
file before each run so only the current command can supply its recording. The daemon converts
it (`POST /v1/media/import`, from the recording's start, at most 120 s) and
keeps it in `/workspace/.media` as a `video-…mp4`. A recording the daemon
can't convert is reported and the run is still recorded.

**Lifecycle.** A run of a confirmed thread holds the workspace's lifecycle
lock from its start (or, when confirmed during the run, from its first
sandbox step) to its end, so no sweep suspends its sandbox meanwhile; at the
end the sandbox stays hot and the idle sweep (every minute) suspends it after
`SANDBOX_IDLE_TTL_SECONDS`. A user's cancel suspends it once the cancelled run
has stopped. Close happens through task completion (with
`CODING_PUBLISH=on`), the park TTL, the parked limit and workspace
retention, which closes the sandbox (pod, then claim) before it
deletes the workspace. A thread's checkouts carry edits across runs and its
git dependencies their full history, so before a run exposes any of it
(mirror reads, the sandbox's resume, commands, clones) it checks every
recorded origin: the checkouts in `checkouts.json` and the dependencies in
`git-deps.json` must come from the channel's current GitLab host and still
be readable with its current access as the same project ID and canonical
path. Any that fails, a dependency as much as a checkout, refuses the whole
workspace: the agent can't take a repository back out of the sandbox, so
the user starts a new thread. A dependency's record lasts as long as the
workspace: a lost sandbox takes the repository in `/workspace/.git-deps` with
it, but what a build made from it can live on in a checkout, and so in the
mirror the next claim gets back.

A `kubernetes-pods` sandbox may hold only the checkouts the run
re-authorized. If its daemon reports a checkout without a record in
`checkouts.json` (the records were deleted or rolled back while the sandbox
kept its files), the agent can't tell where it came from, so it refuses the
session at the acquire, before any upload, read, command or clone (a clone
acquires before it records its checkout); the tool result says how many
checkouts lack a record, not their names, and nothing is removed: the user
starts a new thread. The mirror needs no such check after the confirmation,
since the agent uploads recorded checkouts only and a clone deletes an
unrecorded directory of its name first. The `static` sandbox is not
checked: every thread of the test instance shares it, so other threads'
checkouts are expected there, and it isolates no thread anyway.

A missing record never reads as "none" on a workspace sandbox mode has
used. Every sandbox-mode run, at its start, creates `checkouts.json`,
`git-deps.json` and `sandbox-session.json` empty (create-only) while the
workspace isn't established yet, so they exist before any clone,
confirmation, acquire or `provide_git_dependency`. Established means a
`plan.json`, the mirror's state `mirror/`, the provider's `sandbox.json`, or
a record in `checkouts.json` or `git-deps.json`. On an established workspace
a missing record file refuses the workspace at the run's access check and at
the session's start, before anything is exposed, and is not created again;
a later confirmation doesn't start it over either. The user starts a new
thread. The readers of `checkouts.json` and `git-deps.json` throw rather
than answer an empty list, and a missing `sandbox-session.json` read in
between gets the answer of an unreadable one (the run's reset used up, no
notice delivered). Not detectable: every local file of
a workspace lost while its claim survives holding a git dependency but no
checkout, since the daemon reports checkouts but not dependencies; the
provider reaps a claim without a lease record at its next start.

**Tool results** start with what changed since the last step: a resume, a
lost sandbox (what was lost), a Docker reset. The status line shows
"Starting the sandbox (up to 2 min)…" while a sandbox starts or resumes.

**A broken Docker store.** When `exec`, `verify`, `compose_up`
or a background process (as `process_logs` reads it) fails and its own
output contains the content-store signature (`content digest … not found`,
`parent snapshot … not found`, `failed to get reader from content store`),
the agent checks the store (`POST /v1/docker/check`) before the next sandbox
step. Only the process's non-zero exit and its raw output count: not the
result text around it (the command, the mirror's diagnostics), and a check
that exits 0 but whose changes were too large to mirror is no failed command
here. `process_logs` reads a finished process's output to its end before it
decides, and scans it page by page. A check that fails with `store-suspect`
or `image:<id>` leads to one `POST /v1/docker/reset` per run, counted
against the run's ID in `workspaces/<id>/sandbox-session.json` together with
a pending check, so neither a question's resume nor an agent restart allows
a second reset or forgets the check. The check stays pending until the daemon
itself answers it: its verdict, its refusal in the protocol's own error body
with `docker-reset` (a reset is in flight) or `docker-unavailable` (Docker's
API doesn't answer), or the reset's start, recorded together with the
used-up reset. Anything else leaves it pending, fails the step and makes the
next step acquire again and check before anything runs: no answer, an
abort, a status without the daemon's error body (a gateway's 502, 503 or
504), an NDJSON stream that ends without a final line, a malformed or second
final line, a result of the wrong shape, or another refusal such as
`stopping`. The agent's daemon client tells these apart: only an
`application/json` error body with a 4xx or 5xx status, or a stream's final
`{"error": {code, message}}` line, counts as the daemon's refusal. The same
distinction decides elsewhere: only the daemon's own 503 reports a command
as not run, and only its own 401 (`unauthorized`) counts as a refused token
for the providers. After a reset the tool result says that images,
containers and build cache are gone (named volumes kept unless the report
says otherwise) and setup must run again. A passing check, a second
signature in the run, and a check that fails with `ENOSPC` or `mount` (which
a reset doesn't repair) are only reported. The daemon's `dockerStoreSuspect`
alone never triggers anything. A failed reset ends the daemon
(`docker-reset-failed`); that step fails, and the next one resumes the
sandbox on its volume.

**Compose override.** `compose_up` reads the compose file (default: the
directory's `compose.yaml`, `compose.yml`, `docker-compose.yaml` or
`docker-compose.yml`, plus the repository's own override file, which `-f`
would otherwise skip) from the working copy, generates the override and has
the daemon store it outside every checkout (`PUT
/v1/compose-overrides/<project>`, [the daemon's
README](../apps/sandbox/README.md)): `/workspace/.sandbox/compose-overrides/<project>.yml`,
in a directory only the daemon can change and commands can read (its
parents too: the daemon makes and verifies `/workspace` and `.sandbox` its
own before it listens, and checks them again on every store). It runs
`docker compose -p <project> -f <the repository's files> -f <that path> …`
in the first compose file's directory, which stays Compose's project
directory, so the repository's relative paths (build contexts, `env_file`,
volumes, `.env`) resolve as before; the override has no relative path.
With a nonempty `GOPRIVATE`, `compose_up` reads the resolved project from
`docker compose config --format json` inside the sandbox. It fills missing
service environment and build argument keys, then starts that same model
from stdin. Compose has already applied inheritance, env files, profiles
and interpolation. If a service or build argument references `${GOPRIVATE}`,
Compose uses the command environment ahead of the project’s `.env` value.
To select repository-specific patterns for both, set their values explicitly
or reference a separate project variable such as `${PROJECT_GOPRIVATE}`.
With `GOPRIVATE` set, `--remove-orphans` also removes
existing project containers for services behind profiles that are not enabled.
Nothing is written into the checkout and nothing is added to git's ignore
files, so no file in the checkout, the repository's or one a command makes
at any moment (`docker-compose.support-agent.yml` included), is ever
changed, lost or used as the override. The id is the Compose project name
(`<slug>-<hash8>`), one per checkout: each `compose_up` stores it again
(replaced atomically), and `compose_down` stores it again from the same
files and runs `down` with the same path, so it uses the override of the
matching `compose_up` (the same YAML for the same files and profiles, and
one that still matches the repository's files if they changed since). The
daemon keeps the 32 stored last. The result shows the YAML, its path and
the command; the model can't edit the stored file. A change belongs in the
repository's compose files or environment, or in a file of the model's own
outside the checkout (for example in `$TMPDIR`) that it adds with another
`-f` after the override when it runs the shown command itself with `exec`.
That command skips the sandbox `GOPRIVATE` defaults; the file sets
`GOPRIVATE` for the services and build args that need it. The override sets host networking, maps the
other services' names to 127.0.0.1, passes the proxy settings and
`NODE_USE_ENV_PROXY=1`, `NX_NATIVE_COMMAND_RUNNER=false` and `NX_TUI=false`,
and resets `networks`, `ports`, `links`, `external_links` and `mac_address`
(`!reset`). Each checkout's stack is its own Compose project; the ports of
other checkouts' stacks and of dev servers the run waited for are reserved,
and the result reports each service's port, conflicts and what wasn't
analysed. Up is `up -d --build --remove-orphans`; down is
`down --remove-orphans`, without `-v`, so named volumes survive.

**Git dependencies.** `provide_git_dependency` resolves the
project through the channel's GitLab access (the same read policy as
`clone_repository`), clones its default branch with full history through the
agent's trusted Git transport, packs it as a `git bundle` and uploads it
(`PUT /v1/git-deps/<host>/<path>`). The daemon rewrites only that
repository's `.git` URLs to the local copy; every other repository on the
host, including `<path>-client.git`, is still cloned over the network through
the proxy. No credential reaches the sandbox. The dependency's origin is
recorded in `workspaces/<id>/git-deps.json` before the upload, and before
the call's acquire, which may find a replaced claim; no claim loss removes it.

**CI jobs.** After plan confirmation, `ci_job` lists the jobs selected from the base and candidate `.gitlab-ci.yml`. Supply `job` to run a definition's `before_script` and `script` in the checkout root. The tool resolves simple local inheritance and path-based `rules:changes`. Runner-only settings, includes and unreadable files appear as unknown; the MR's verification table lists them, but they are not open items: the pipeline verifies them. A job the change removes stays an open item. If the candidate CI configuration or changed paths cannot be read, an unresolved job failure still blocks publication. An unreadable base configuration is shown as unknown. Jobs removed by an edit to the CI file remain visible. A manual `verify` command supplies separate evidence.

Run jobs on the unchanged base before editing to capture an existing failure. In a single-checkout workspace, a candidate failure is recognized automatically when the job name, script digest, working directory, exit code and complete diagnostics match that baseline. The diagnostics must contain a `path:line:` or `path:line:column:` location, or a test name on a line starting with `--- FAIL:`, `FAIL`, `FAILED` or `not ok N -`. For diagnostics such as `src/app.ts(3,5)`, use the declaration below. When the same failure is verified on base or in the target pipeline, rerun the named job with `preexisting.reason` to record the evidence explicitly. If the same name runs different base and candidate scripts, the declaration applies only to the base definition. Use this declaration for a job that can read sibling checkouts. Either path requires another passing check on the current tree. The MR lists selected jobs with their statuses and full redacted reasons for pre-existing failures. The 8,000-character verification section reserves space for pre-existing manual and CI failures and their reasons before ordinary checks. It counts omitted rows. A job that times out supplies no passing evidence. A timed-out rerun preserves an earlier failure of the same job or an outstanding `exec` failure for that command. A pass on another tree leaves the failed tree blocked. When a candidate job becomes runner-only after a local failure, it needs a passing run of a runnable candidate definition. A separate base definition has its own result. Otherwise publication can proceed when another current check passes.

### Publication

`CODING_PUBLISH=on` (with `CODING_MODE=sandbox`; set the same value on the
tool runtime) adds the tools `publish`, `close_merge_request` and
`reopen_merge_request` to every sandbox run, whatever the plan's state (a
fix run of the pipeline watch gets `publish` only), and a publication
section to the instructions, which pins its
own execution policy (`sandbox-publish-8`; with
[draft merge requests](#draft-merge-requests), `sandbox-publish-draft-4`).
With `off`, sandbox mode stays exactly as above. Every publication starts
[the pipeline watch](#the-pipeline-watch), which reports the task merge
request's pipeline in the thread; `CI_FIX_MAX_ATTEMPTS` (0–10, default 0)
is only its repair budget, the fix runs it may start per watch.

`publish` takes a project, a title, a description (at most 8000 characters),
up to 4 media names that `screenshot` or `record_video` returned and
`planDeviations`. The
title is the merge request's as it is, in the repository's own form (the
instructions point the model at its `AGENTS.md`, `CLAUDE.md` or
`CONTRIBUTING` and its recent merged titles); a draft mark the model adds
(`Draft:`, `[Draft]` or `(Draft)`, as GitLab reads them) is dropped. In this order:

1. **Refusals before anything happens.** A cancelled run, a plan that isn't
   confirmed, a confirmed sandbox-only deliverable, a media name that isn't `screenshot-…png` or `video-…mp4` and
   an earlier publication of the thread whose outcome is unconfirmed refuse
   before any GitLab call, acquire or push.
2. **The mirror.** A sandbox that is hot in this run syncs its changes to
   the mirror first; a sync the mirror refuses refuses the publication. A
   sandbox that isn't hot (suspended or lost) is not acquired for the tree:
   the mirror is what is published. With a confirmed plan, the checkout's
   verification is checked next (as in step 3), so a publication refused
   for it costs no plan refusal. Then the files the mirror changed
   against the base commit (a rename by its new path, its old path never a planned file left unchanged; lockfiles, minified
   files and source maps left out) are compared with the confirmed plan's
   changes and the callers that need a change. Each changed file the plan
   doesn't list, and each planned file left unchanged, needs a one-line
   reason in `planDeviations`; the reasons for the files the comparison
   lists are kept for the plan (`plan-deviations.json`), also when the call
   is refused, so later publishes keep them. Files of earlier plans in the
   thread, files that had reasons under them and every file the thread had
   changed when a later plan was confirmed are left out unless this plan
   lists them. In the run that confirmed the plan and in
   its handoff run, a missing reason refuses with the list and the plan's
   acceptance case, at most twice per checkout and run; follow-up runs,
   CI fix runs, the third attempt and more missing reasons than
   `planDeviations` takes (100) publish anyway. The merge request's bot
   section lists those files under "Changes beyond the plan" (at most 4,000
   characters), with the reason or "no reason given". A record without a
   stored plan skips the comparison, and one that git could not make says so in
   the section and keeps no reason, so a reason can never exempt a file the
   comparison didn't list.
3. **The verified tree.** First, the checkout's base must still be a branch
   on GitLab (`ls-remote`): a tag base from an older thread or a branch
   deleted since the clone refuses before the manifest, the copy, the commit
   and the push. Then, under the mirror's lock, every check the run
   recorded with `verify` must have passed at exactly the mirror's digest
   (any edit needs a fresh `verify`), or failed there and been declared
   pre-existing (below) while another check passed there, and every check
   that failed in `exec` must have a later `verify` of it or one that replaced it; the tree is then copied into the
   workspace's candidate store (`verified-snapshots/project-<id>`) and its
   hashes are checked again when the commit's blobs are written.
   Still under the lock, a checkout of the thread's acceptance case needs
   its candidate run passed on the current trees of every checkout of the
   case: no candidate, a failed one, a blocked case, a later edit in any
   of the case's checkouts (also a backend-only one in another repository)
   or a browser case with a base comparison but no After recording refuse
   before any GitLab call. Another checkout publishes and says it is not
   part of the case. A legacy confirmation without a case opens a draft with a missing-case item.
4. **Media.** Each file is fetched from the sandbox's media directory
   through the daemon (this resumes a suspended sandbox; a lost sandbox's
   media are gone) and must be a PNG or MP4 by its first bytes and at most
   32 MiB, under a name whose extension matches.
5. **The task branch.** The commit is built in a protected staging
   repository (`publication/staging/<slug>/run-<seq>`) on the clone's base
   commit for the first publication and on the branch's confirmed head
   afterwards, authored as the GitLab token's own user (`GET /user`). It is
   pushed to `support-agent/<first 16 characters of the workspace>` with
   `ls-remote` and `--force-with-lease`. A branch that moved to anything
   else than this tree on the expected parent stops publication; a head that
   already is this tree (a push whose answer was lost) is reused.
6. **The task merge request.** One per (workspace, project), targeting the
   branch the checkout was cloned from, found by the source branch and the
   `[task:<workspace>]` marker before one is created. A merge request that
   appears on the task branch meanwhile (GitLab answers the creation with a
   conflict) is updated like a found one, so the tool runtime confirms its
   section is the task's before anything is confirmed. A creation GitLab
   refuses or leaves uncertain names the task branch and the commit last
   confirmed on GitLab, so the answer never says nothing was published. Its source and target
   are the checkout's project, never a fork. The bot section of its
   description (between `<!-- support-agent:start -->` and
   `<!-- support-agent:end -->`) holds the description, the media's Markdown
   (uploaded to that project only), the task, run, commit and tree, a
   `## How I verified` table (selected CI jobs, then each
   `verify` command, its result and its tree, then the failures declared
   pre-existing with their reasons, and on a draft "Pipeline: running; this
   merge request stays a draft until it passes."; each command, directory
   and reason redacted like the description before it is cut; at most
   8,000 characters, failures and the newest checks first, then "… and N
   more checks"), and the task marker as its last line. The title and that
   description, with room for the media, are checked against GitLab's
   limits before the branch is pushed. Follow-ups replace only
   that section, keep the title a person changed and keep the merge
   request's draft state. The tool runtime replaces the section in the description
   it reads right before the write, guarded by GitLab's `lock_version`
   (GitLab 19.7 and later; an earlier GitLab has no such check); a
   person's save in between makes GitLab refuse the write, and the step
   reads and writes once more ([GitLab](gitlab.md)). The model's text and
   the verification commands can't open or close the section; the
   acceptance case, its baseline and candidate with their revisions, and
   its exceptions (no base comparison and why, no baseline, a baseline that
   passed, ran on changed revisions or ran another command, no Before
   recording) follow the description. The Before label identifies either
   **Before (base revisions)** or **Before (modified checkout)**. The candidate
   recording is labelled **After (this change)**. A description that holds the section
   markers more than once stops the update, and a person fixes it on
   GitLab. A merged, closed or retargeted task merge request stops
   publication; a person decides how to go on.

**Durability.** GitLab and the agent share no transaction. The intent
(`publication/<slug>.json`, fsynced) is written before any remote write. The
run's receipt in `native_agents.publications` is inserted `uncertain` before
the first remote effect (the push) and confirmed with the record afterwards;
a definite failure resolves it as `failed`. A push, upload or merge request
write without a definite answer, an upload GitLab accepted but placed
outside the task merge request's project, and a merge request write GitLab
acknowledged followed by any failure (an answer that doesn't match, a failed
final check of the task branch, a journal write that fails) leave it
`uncertain`. The intent keeps the task merge request
as soon as GitLab acknowledged it. Media
uploaded before a failed merge request write stay on GitLab unattached.
With an uncertain receipt, the answer says "Publication outcome
unconfirmed", every later `publish` in the thread is refused (`publication_uncertain_do_not_replay`), and an operator settles it
on GitLab. A confirmed receipt adds a "Verified publication" line with the
merge request to the answer. The run's inspection lists the receipts.

If execution ends before it retains an answer, the thread notice describes
each project the run tried to publish. The workspace keeps
`publication/runs/<runId>/<publicationId>.json` for each attempt, starting
before preparation. The agent records draft transitions, ready restorations, pushes,
named uploads and MR creations or updates before dispatch, then records each confirmed or refused
outcome. An interrupted write without an acknowledgement directs the requester
to check GitLab. An acknowledged MR includes its number and link. A fully
confirmed publication reports that the answer was not delivered. The notice
uses the existing one-shot delivery receipt. When the run has no readable phase
journal it receives the ordinary interruption notice. An unreadable journal
adds “Some publication evidence could not be read.” Other readable attempts
keep their outcomes. A journal write failure stops the publication before
dispatch. If an acknowledgement cannot be persisted after a remote effect,
the publication remains unconfirmed.

**Pre-existing failures.** `verify` takes `preexisting: { reason }` (20 to
240 characters) for a check that fails without the change too, for
example the same job with the same diagnostics on the target branch's
latest pipeline. The result
stays `failed` and keeps the reason; publication accepts it at the tree it
ran on when another check passed there, and the merge request lists it.
A check that passes, is killed or times out is not recorded as
pre-existing. `exec` records each check-like command that exits non-zero,
is killed or times out (a program or script
named like `test`, `lint`, `check`, `typecheck`, `knip`, `tsc`, `eslint`,
`jest`, `vitest`, `phpunit`, `phpstan`, `pytest`, `mypy`, or `go test` and
`go vet`; for a runner such as `npm`, `pnpm`, `yarn`, `make` or `composer`,
any of its words but options and paths, so `npm --prefix web run test`
counts), with its working directory, in `failedChecks`; publication
refuses until a `verify` of the same command in the same directory ran
(fixed, or declared pre-existing) or a passing `verify` replaced it (below). Neither verifications nor failed checks
have a limit (a run has its step budget) and none is forgotten; of the
verifications `replaces` retired, the checkout keeps the 50 most recent.
Verification records are kept per command, matched exactly after trimming
its ends (whitespace inside it, also in quotes, counts), and working
directory. Version 3 of `checkouts.json` also keys a CI run on job name and script digest. Version 2 verifications remain usable as manual checks. Version 1 checkouts require fresh verification. `verify`'s
`replaces` names the
replaced check's `cwd` when its command is a verification or a failed check
in more than one directory, or the replacement is refused; the retired record
keeps the replacing command and its directory. `replaces` also retires a
check that failed in `exec`, under the same rule: the replacing check passes
on a tree other than the one the failure ran on, and the failure stays as a
retired record.

**Closing and reopening.** On a request in the thread, `close_merge_request`
closes the thread's task merge requests (all, or the one of a named
project) and `reopen_merge_request` reopens one it closed. They need no
sandbox and no confirmed plan: the targets are the workspace's publication
intents only, and the tool runtime checks each one is still the task's merge
request right before the write; a reopen also needs the token's own user as
the one who closed it ([GitLab](gitlab.md#closing-and-reopening-a-task-merge-request)).
A closed task merge request stops `publish` until it is reopened, ends its
pipeline watch at the watch's next check and counts as done for the task
completion below. Neither tool writes the intent, so a reopen after the
sweep closed the sandbox leaves the mirror for the next run, which starts a
new sandbox from it.

The model's title and description are redacted before they reach GitLab.
The GitLab credential stays in the tool runtime, which pushes for the
agent's Git through its [Git broker](kubernetes-runtime.md#git-broker); it
never reaches the agent, the sandbox, a tool result or a log line.

**Task completion.** A sandbox is closed (pod, then claim) once **all** of
its workspace's task merge requests are merged or closed, no run of the
thread is active and no [pipeline watch](#the-pipeline-watch) is left. The
sandbox lifecycle's pass (every minute) runs this sweep after its own (and
after the pipeline watch's pass), and only while the lifecycle is ready:

- It checks the workspaces whose sandbox is hot or suspended and that have
  a publication intent (`publication/<slug>.json`, one task merge request
  per project). The intent is the publication record: it is written before
  any remote write and keeps the merge request's IID; the receipts are per
  run.
- It reads each task merge request with `get_merge_request` through the CLI
  runtime, for the GitLab assignment the publication recorded (team,
  channel, instance), while the channel still has that assignment. It
  never writes to GitLab and fetches no credential.
- Only `merged` or `closed` counts as done. An open or locked merge
  request, a read error, a 404, an intent without a merge request and a
  missing or changed assignment keep the sandbox, with one log line
  `task completion keeps workspace=<16 characters>: <reason>` for that
  check.
- A workspace is read at most once every 10 minutes and at most 3
  workspaces per pass. A done verdict is kept until then (or until a
  publication changes), so a busy workspace is closed by a later pass
  without another read. When a pipeline watch ends, its workspace's verdict
  is dropped, so the same pass reads it first.
- The close only try-locks the workspace and checks again under the lock
  that no run is registered and that the publication intents are the ones
  it read (a run that published again, or published another project, while
  GitLab was read keeps the sandbox); it logs `sandbox close workspace=<16
characters> reason=task-complete`. The sweep never acquires a sandbox.

### The pipeline watch

With `CODING_PUBLISH=on` the agent watches each task merge request's
pipeline after it publishes to it and reports the result in the thread.
`CI_FIX_MAX_ATTEMPTS` (0–10, default 0; above 0 needs `CODING_PUBLISH=on`)
is the repair budget: the fix runs the watch may start for failed
pipelines. With 0 the watch still runs and reports, and a failed pipeline
is a blocker it reports without a fix run. The publish tool's result says
whether a fix run may follow, and the answer tells the thread.

An authorized person can reply `stop`, with or without a mention, even
while a fix run holds the task lock or a question is open. The agent records
the actor, sequence, time, run, pending publications, watch generations and
whether the stop cancelled the run in `workspaces/<id>/stop.json` and cancels
the run. The next idle pass reads
GitLab for the observed branch and MR state and reports the stop in the thread.
A later request can start a fresh watch on the same checkout.

`close the MR` and `close it` select the thread's sole task MR. With several
projects, use `close the MR for <project>` to select one or `close the MRs` to
select all of them. These controls also stop the run and its watches. The
agent checks the control sender's authority again before closing through
the project's assigned GitLab instance.

Reply `accept` to list up to ten commands for the thread’s current publications. Each command names a missing case or a failure proven on the target branch.
Copy the command for one item, for example `accept !42 <publicationId> case`.
The same authority as close applies. The agent checks the current MR head and
records the Slack actor and time on the item. A stale reference changes nothing.
Accepting a failed job requires a fresh comparison that matches its recorded source and target pipelines, jobs, stage, target branch and base commit.
With outstanding items or pending CI the MR stays a draft. After the watch ends,
acceptance can mark the MR ready when its selected pipeline succeeded. A failed pipeline qualifies only after a person accepted every blocking job, the comparison still proves each one and all other items are clear. The MR description records the failed pipeline ID and the decision.

**The record.** Before its push, inside the publication gate and after the
mirror sync and the plan comparison, a publication writes a pending record
`workspaces/<id>/watch/<slug>.pending` (who publishes, the receipt, the
time, pre-push branch head and publication ID). Within the workspace,
`requests/<runId>.json` records the request, clarification answers and plan feedback, including
requester text on lines after a confirming reply.
`plans/<sha>.json` archives the confirmed plan with its requester inputs.
The attempt's requirements live in
`workspaces/<id>/publications/<slug>/<publicationId>.json`. A confirmed
receipt and a completed intent start the watch. A definite refusal clears
the pending record. After an uncertain write the poller reads the task MR
and branch. A new candidate commit on the task branch and matching MR
confirms the push. When the commit equals the pre-push head, the MR's bot
section must also carry the attempt's ID. Recovery checks the footer even
when the full description exceeds the GitLab read result's text limit. Until then the checkout waits,
and after 24 hours the thread receives an unconfirmed-update notice while
reads continue. A version 2 pending record without a recorded pre-push head
requires the marker. Version 1 uses the original MR and branch checks. Recovery
leaves settlement of the uncertain database receipt to the operator. A pending record still there (also
one of the same run) is never overwritten: a publication of the same
checkout is refused until an idle pass has resolved it. So is one whose
watch saved its end but hasn't reported it yet. A record or journal that can't be read (an I/O
error) is kept for the next pass; only a record whose content is damaged
goes. The watch holds the task
merge request, the published commit and the earlier ones of this watch, the
GitLab assignment of the publication, the thread with the requester of the
run that published, and the fix runs so far. A person's publication (any
run but a fix run) starts the watch again with no fix runs used. The file
survives a restart. While a watch or pending record younger than 24 hours
exists, workspace retention keeps the workspace without closing its
sandbox, the task-completion sweep keeps the sandbox, and the park TTL and
parked limit don't close it. With the poller on, workspace retention
keeps the workspace while a watch or pending record exists: only the
poller removes a record, once it reported the watch's end or gave up (48
hours after the last publication). A watch that expired before a
retention pass, also during a long stop of the agent, still gets its
chance to send the `expired` report. A backstop bounds this: a record
last written more than 7 days ago keeps nothing, whatever its state, so a
stop or a stuck poller longer than that loses the report (a record
retention can't read still keeps the workspace). An outstanding stop keeps an idle
workspace for up to 7 days after the stop was recorded, or 24 hours with the poller off.
The poller also runs while the
sandbox lifecycle can't start (it needs no sandbox to report; a fix
admission then waits as busy), and a pending record whose run ID isn't a
UUID, or whose project path holds a control character, counts as damaged
and is removed before anything reads or logs it. A
file in `watch/` that isn't a checkout's record (the poller neither reads
nor removes it; an interrupted write's, say) keeps the workspace for 24
hours only. Retention ages an entry in `watch/` by its own last write,
not a symbolic link's target. Without the poller (after `CODING_PUBLISH` went back
to `off`, when no pass removes the record), one older than 24 hours has
expired and keeps nothing. A pass changes
or removes the record only while no run of the workspace is active and the
file still holds the generation the pass read, so a publication during the
pass's reads stays.

**The pass.** Every minute, before the task-completion sweep, the agent
reads each watched task merge request through the publication's GitLab
assignment (`get_merge_request`, `get_merge_request_pipelines`,
`get_commit`, `list_pipelines`, `get_pipeline_jobs`, `get_failed_pipeline_triggers`, `get_job`, `get_job_trace`; GitLab 19.6
and later). Its only GitLab write is `mark_merge_request_ready`, once its pipeline passes and all open items clear ([below](#draft-merge-requests)).
A workspace with an active run is skipped, also when a run starts during
the pass's reads. A read that fails, also while
the channel no longer has the recorded GitLab assignment, keeps the watch
for the next pass (logged `ci watch kept … reason=…`) until it expires.
So does a record that can't be read or written. Each checkout is handled
on its own, with its records read right before they are acted on: one
checkout's failure leaves the other checkouts, the other workspaces and
the task-completion sweep running, and a checkout whose pending record
can't be resolved isn't judged. In order:

1. 24 hours after the last publication the watch ends.
2. A merged or closed merge request ends it. A head commit the agent didn't
   publish (a person pushed) ends it; one the agent published waits for
   GitLab to catch up.
3. The pipeline is the merge request's pipeline for the published commit,
   or a merged-results or merge-train pipeline created since the
   publication began (before its push) whose merge commit has the published
   commit among its parents (`get_commit`). None after 30 minutes ends the
   watch. A running or pending pipeline waits; the sandbox stays hot
   meanwhile (see below).
4. `success` ends the watch; with draft merge requests it first marks the
   merge request ready ([below](#draft-merge-requests)). `canceled`,
   `skipped` and `manual` (a manual job waits) end it.
5. `failed`: compare the failed jobs against the recorded target commit (below), including with `CI_FIX_MAX_ATTEMPTS=0`. With automatic repair off the watch reports the comparison and ends. Otherwise, once the watch has spent `CI_FIX_MAX_ATTEMPTS` repair attempts,
   it ends unless the same pipeline qualifies for a settings retry on its
   existing attempt. A failure outside jobs (a downstream pipeline or a configuration
   error), more than 10 failed jobs, or a failed job whose reason is not
   `script_failure` or that deploys or releases (by name or stage) ends it:
   a code change in the sandbox can't fix them. For a job that failed for
   another reason than its script, the report names GitLab's reason and asks
   a person to retry the job (a retry runs with that person's access).
   Jobs allowed to fail don't count. The jobs are read in pages of 50; a pipeline with more than 500
   ends the watch, and a page with rows left out keeps it for the next
   pass. A job log longer than the CLI runtime keeps gives its last part.
6. Otherwise a fix run starts: the record is written first, then the
   failed jobs' logs are read (at most 3 jobs, the last 6000 characters of
   each, redacted like every GitLab answer).

**The fix run.** An agent-started run in the thread, admitted like a
follow-up of the requester of the publishing run and checked against their
current authority. The first run uses event ID `ci-fix:<slug>:<pipeline>`.
A run that records a transient settings refusal can retry twice, with suffixes
`:r1` and `:r2`. A retry belongs to the original failed pipeline. A different failed pipeline
for the same commit ends the watch (`pipeline-changed`). Cancellation, any
publication receipt for that fix, or any uncertain publication in the thread
blocks retry. Even a failed receipt can mean the branch push succeeded before
the merge request update failed. One repair attempt can therefore span up to three runs across restarts.
The watch reconciles pending publication before admitting a retry. Its prompt names the
merge request, the pipeline and the jobs, and gives the logs fenced as
untrusted data. A separate fenced block gives the confirmed plan, acceptance
case, the request for this publication and requester answers. A follow-up
that publishes at the same commit gets its own snapshot. A repair keeps the
snapshot it repairs and adds later human input. If new input arrives before
the repair takes the task lock, the next poll rebuilds its prompt. When a fix conflicts with
the request or plan, the agent asks with `ask_user` before publishing. For a
legacy watch with unknown requirements it must also ask before changing a
file the publication touched. The run fixes the cause, verifies again (every check of the
checkout, at the new tree) and publishes to the same merge request, which
starts the next round. A fix run can only access and publish the watched
checkout. It refuses a workspace with other checkouts or provided Git dependencies,
which shell commands could otherwise read. It cannot acquire repositories, use
assigned service reads, or hand off to another coding run, and starts with its
own model conversation. If another repository is needed, the requester can start
a separate request. A run is a fix run by its event ID, so it stays one after it
waited on a question or the agent restarted. A busy thread (an active run,
a question waiting, also one whose notice isn't posted yet, an answer not
yet presented, a full agent) is tried again on the next pass, after the
pipelines are judged again (a pipeline that passed meanwhile ends the
watch, and a new one gives the attempt back). A transient settings error at
admission counts as busy. Other settings errors keep the watch for a later
pass. A permanent admission refusal ends the watch. An answer left `uncertain` (the agent stopped while sending it)
may or may not have reached Slack and is never sent again, so no fix run
may follow it: when the admission finds the thread owner's answer
`uncertain` and no send of it is under way in the agent (a send marks it
`uncertain` when it takes the retained answer, before it calls Slack, and
the admission then waits as busy; a presentation that finds it taken
already, after a `status` mention, sends nothing and doesn't count),
the watch ends at once (`delivery_unknown`) and reports
`The delivery of the answer for task merge request !<iid> (<MR URL>) is unknown, so CI fixes have stopped. A person must act: check its pipeline. The CI watch ends.`
An answer still `retained` can be
presented later and keeps the admission waiting as busy. Under
the thread's task lock, the admission checks that the watch is still the
one the pass read and that the channel still has the GitLab
assignment the watch read the logs through. The run checks that
assignment again before anything runs and with every authority check,
also the one before each model request, in the settings that authority
check read; without it the run stops (`ci_fix_assignment_revoked`), so
job logs never reach a run of a channel that lost them. While the fix run
waits on a question (also before its notice is posted), the watch waits
too; a question that was cancelled or withdrawn with the failure notice
(changed settings) no longer counts. A fix run that ended without
publishing a new commit ends the watch unless it qualifies for a settings
retry; its publication without one says so. If the second retry also records
a transient settings refusal and publishes nothing, the watch ends with
`config-unavailable` and asks a person to take over. A fix run that stops
without an answer leaves no outstanding stop: a person's `retry` can't run
it again. When the watch ends while its fix run still
holds a question (for example at its expiry), the question is withdrawn:
it could not be answered without the watch. The report says so, and the
next message in the thread starts a new request. Only that watch's fix run
is affected; another checkout's fix run in the thread keeps its question.
A watch whose end is saved no longer serves its fix run, and a fix run's
question that its watch or assignment can no longer serve, or that was
withdrawn, is never posted; the failure notice goes instead. Posting a fix
run's question and withdrawing it take the same lock of the run, so the
question goes out before the report that withdraws it, or not at all. Its answer goes to the thread
as any run's; a Slack follow-up meanwhile is busy, as with any active
run.

**The end.** The thread gets one report (for example `CI passed: pipeline
… of !7 succeeded on <commit> after 1 fix run. The CI watch ends.`). Every
end that isn't green is a blocker: its report names the task merge request
(`!<iid>` and its URL) and the blocker, and says that a person must act,
for example `Pipeline <url> of task merge request !7 (<MR URL>) waits for
a manual job. A person must act: start the job or decide how to go on.
The CI watch ends.` The blockers are a manual job, no pipeline within 30
minutes, a canceled or skipped pipeline, an unfixable failure, a failure
with automatic repair off, a different failed pipeline during a settings
retry (`pipeline-changed`), exhausted settings retries (`config-unavailable`),
repairs exhausted, a fix run that published
nothing, a fix run that could not start, an unknown answer delivery and
the expiry. A merged or closed merge request and a person's push end the
watch too. Every report holds `The CI watch ends`. The report is stored
once per watch (its start and commit) and reason as an action of the
thread's current request (never twice in a thread; a later watch of the
same commit reports its own end); the end is saved in the record before the
report, so a restart sends that report, not a new one. A failure before
the report was admitted (a database error) keeps the saved end for the
next pass, for up to 48 hours after the last publication, also when a
follow-up took the thread meanwhile; a refusal of the recipient's
authority drops it. Once admitted, the report is sent at most once and
never retried: a stop of the agent between its admission and the send,
or a send that fails, leaves the thread without it (one end, at most one
send). Then the record goes, and the
task-completion check runs for the workspace.

**Comparison with the target branch.** Publication records the checkout's target branch and cloned base commit. The watch selects the newest finished failed or successful target pipeline at that exact commit. It compares blocking MR jobs with jobs of the same name and stage. Every MR diagnostic must have a unique match in the target job, including the test or file location and message. Warning-only output, differing recorded exit codes and a file diagnostic at a different source position are inconclusive. Extra target failures are allowed. A new diagnostic identifies a regression; a target job that passed is reported as passed on the target branch. Missing, cut, ambiguous or unrecognized evidence leaves the comparison inconclusive. A failed downstream trigger, or an unreadable trigger list, also makes the comparison inconclusive. An older watch with no recorded target reports that limitation.

When every blocking job is proven pre-existing, the watch ends with `blocked-by-target` before spending a repair attempt. It stores the target commit, both pipeline IDs and both job IDs on the confirmed publication items and reports the comparison in the thread. The MR keeps its observed draft or ready state. Check the jobs in GitLab. After the target is fixed, a new publication starts the watch again. Otherwise the fix prompt names the proven jobs and directs the repair at the remaining failures. The report explains the comparison even with automatic repair off.

**The sandbox meanwhile.** A watch never suspends the sandbox. The
Kubernetes provider's idle sweep (`SANDBOX_IDLE_TTL_SECONDS`) skips a
workspace that has a pending record or a watch that hasn't finished
reporting: a pending or running pipeline, a saved fix not yet admitted, an
active fix run or one waiting on a question, and a saved end not yet
reported. The check reads the records in the coding store (a record
unchanged for 24 hours no longer counts), so it holds across an agent
restart, also in the start's reconcile. While such a sandbox is hot, every
sweep records it as used. So the pod stays hot while any task merge request
of the workspace is pending or repairable, also while another one's
blocker was already reported; once the workspace's last watch record is
gone (every head green or its blocker reported), it gets the full idle TTL
from that end and is then suspended like any idle sandbox, workspace and
claim kept. A new publication starts a new watch for its head, which keeps
the pod hot again; a green end of an earlier head doesn't count for it. A
user's cancel still suspends the sandbox; the watch goes on, and a fix run
resumes it like any step. The park TTL and the parked limit never close a
watched sandbox. The static sandbox (Compose) has no idle sweep: only a
cancel suspends it.

### Draft merge requests

Every publication with open verification items uses a draft. The items cover a selected CI job that the sandbox could run but did not prove, that failed pre-existing or that the change removes, and a legacy confirmation without an acceptance case. A job that failed locally still blocks publication if the change removes its definition. A ready MR with new open items is marked draft and read back at its previous head before a follow-up push. If the runtime finds the MR already draft at the guarded write, it refuses the transition. Publish again to continue on the draft. A definite push refusal triggers a guarded attempt to restore ready at that head. If GitLab does not confirm the restoration, the report asks the requester to check the MR. When GitLab reports another head, the report names that head and the observed draft or ready state. An uncertain push leaves the MR draft and reports the candidate commit.

The publisher freezes the items under the publication ID before the push. Only a confirmed publication replaces the current list, including when two attempts use the same commit. The tool result lists up to ten open items by job and reason, and the number omitted. The watch's end lists them only when the pipeline passed with items still open; `accept` lists the decisions with their IDs. The full list survives the watch ending in the workspace at `publications/<slug>/items/current`. When the pipeline passes with items still open, check them in GitLab and mark the draft ready yourself when satisfied. A successful job of the same name in the selected pipeline clears its item. A skipped or absent job leaves the item open, including when a previous pipeline for the same head ran it successfully. A missing case clears on a later confirmed case and passing candidate or an authorized decision on that publication.

With `CODING_MR_DRAFT=on`, a new MR with no open items also starts in draft. A follow-up without open items preserves the existing state. The watch marks a draft ready when its pipeline succeeds and all items have cleared. It requests review from the users in `CODING_MR_REVIEWERS` when configured with draft mode.

When the watched pipeline passed, the watch sends
`mark_merge_request_ready` through the publication's GitLab assignment (its
only write; [GitLab](gitlab.md#marking-a-draft-ready)) and then reports
"CI passed: … Marked ready; review requested from @x. The CI watch ends."
A merged results or merge train pipeline counts only when it has a valid
creation time after the publication and its commit is a merge whose parents
include the watched commit (`get_commit`); a commit
GitLab answers with its own "404 Commit Not Found", in a body read whole,
skips that pipeline, and
any other failed or incomplete answer keeps the watch for the next pass. The watch
sends the write holding the thread's task lock, and only while no run of
the thread is active, the watch is still the current one and the agent is
neither fenced for a deploy drain nor shutting down; otherwise it tries
again on the next pass. The tool runtime refuses the write unless the
merge request is still the task's, open, and at the commit whose pipeline
passed, and redacts its refusals like its answers. The watch checks the answer: the same merge request, open, at the
watched commit, with its title and no draft flag, or the outcome is
unconfirmed; a reviewer GitLab left out (no access to the project) is named
in the report for a person to ask, and one it cannot see because GitLab's
reviewer list is cut, missing or malformed is reported as unconfirmed. A refusal before anything was sent that no
retry changes ends the watch with the reason: GitLab's well-formed user
records (each with a positive ID, a username and a state) hold no active
user for a reviewer, the merge request is closed or merged, positively not
the task's (another non-empty branch, another positive project ID, or no
task section) or at another valid head commit, or
GitLab refused the token (401 or 403). Any other refusal (a failed or
incomplete read, a missing or malformed field, the CLI runtime not ready)
is tried again on the
next pass, until the watch expires. GitLab's refusal of the write ends the
watch with the reason, except a 409 or 429, which the next pass tries
again, also when the refusal's body was cut. The reviewer lookups, the read
and the write share the call's one deadline; a write its deadline reached
before it was sent is not sent and is tried again, one interrupted during
its answer is unconfirmed. An
unconfirmed outcome (also a failed check after the write was sent, unless
GitLab refused the write with a 3xx or 4xx) ends it saying so, without
claiming the draft state. The watch saves the end of a ready write before
it releases the task lock, so a run that starts next cannot make it send
the write again; an end whose save fails stays decided in memory and is
saved on the next pass. A failure before the call (the
task lock, the admin settings read, the channel's assignment, the CLI
runtime's readiness) keeps the watch for the next pass, as for a read, and so
does a head commit the watch's own read of the merge request answers missing
or malformed. A pipeline that passes while a settings retry of its fix run is
pending is marked ready like any other pass. Every end but a pass, a merge, a
close, an unconfirmed ready write and an expiry adds "!N stays a draft." when
the watch's read of that pass saw the merge request as a draft, among them `repair-off`,
`config-unavailable` and `pipeline-changed`; the report itself says what a
person must do. A failed ready write names the merge request with its link
like the watch's other blocker reports.

### The status message

With `CODING_MR_STATUS=on` (off by default; needs `CODING_PUBLISH=on`) the
agent remembers the task merge requests it opened and keeps one status
message per task merge request in the request's thread, edited in place.

- **The record.** A confirmed publication that created its merge request
  (the receipt's `created`), and the watch's recovery of one (also one whose
  creation answer was lost: the recovery records the merge request it found
  on GitLab when the publication journal holds the creation), records it in
  `native_agents.merge_requests` before its pending publication goes, also
  when a stop removes it (no watch starts then); a failed insert leaves the
  publication to the recovery. A publication that only updated the merge
  request adds no record; it only opens a tracked one again, as does
  `reopen_merge_request` once it confirmed the merge request open. The record holds
  the host, project ID and IID, the thread's task key, the GitLab instance of the
  publication's assignment, the path, link and branches, and the run that
  opened it (once; a publication to a closed one opens it again). Merge
  requests opened before the switch have no record and keep today's reports.
  With the switch off nothing is recorded and nothing changes.
- **The text.** One text per merge request: its link, draft or ready for
  review, the pipeline's status, the number of comments
  (`user_notes_count`), merged or closed, and the watch's last line (its
  end, for example "CI passed: … Marked ready; review requested from @x.
  The CI watch ends."). The agent posts it once, saves its Slack timestamp
  and the text's SHA-256 on the record, and then edits that message; an edit
  with the same text is skipped. After a restart the saved timestamp keeps
  the same message. A changed edit clears the saved hash first and saves the
  new one once Slack took it, so a restart in between edits again. The saved
  timestamp is only a hint: the adapter edits a
  message only when it is in the thread, the app's own and names this merge
  request in its metadata. Otherwise (or without one: a post whose answer
  was lost) it finds the thread's status message of the merge request by its
  metadata, and posts a new one only when there is none.
- **Who reads.** While a watch runs, its own reads (`get_merge_request` and
  the pipeline it selected) feed the message each pass. After the watch, a
  status pass after the watch's pass (skipped like it while the agent is
  fenced or closing, and stopped between merge requests once it is) reads
  each open merge request without a watch at most once every 10 minutes with
  one `get_merge_request` (its head pipeline, which only these trusted reads
  carry; the model's `get_merge_request` answer is unchanged), at most 5
  reads per pass, through the publication's GitLab assignment. Merge
  requests a watch or a run reads, or whose project has a pending
  publication, are passed over and take no read. A running watch clears an
  earlier watch's last line, and the pipeline until the new commit has one;
  a merge or close shows the merge request's head pipeline (read again for
  an end a restart left unreported).
- **New messages.** The status message replaces the watch's reports that
  need nobody: a passed pipeline and another person's push edit it and post
  nothing. An end where a person must act (every other end, and a pass that
  names open items or a reviewer a person must ask) still posts its report,
  and the status message keeps only its first line. An end while a fix run's
  question is open also posts its report, which withdraws the question
  (without an open question, none). A merge or a close posts one
  message of its own, once, also when the end names open items. When that message surely did not reach the
  adapter (no connection, a connect timeout, or a refusal before any
  handling), its claim (`notice:mr-status:`, the only kind the runtime can
  free) is freed and the record stays open, so a
  later pass sends it; any other failure counts as sent and is never sent
  again. The record ends only once its status message shows the merge or
  close: a failed edit keeps it open for the next read.
- **Slack.** The adapter's `/native-mr-status` posts or edits the message
  with the same installation, private channel, membership, thread and
  request message checks as a run's status line, as the thread's current
  requester, whose authority the agent checks first. Right before each edit
  or post it checks again that the installation it resolved is still the
  current one. A new message replaces the saved one only when Slack answers
  the edit with `message_not_found`; any other refusal (`cant_update_message`
  too) fails the edit, so no second message stays beside it. The agent waits up to
  30 seconds for it (10 for a run's status line).

### GitLab mentions

With `CODING_MR_MENTIONS=on` (off by default; needs `CODING_MR_STATUS=on`,
and the tool runtime's `CODING_PUBLISH=on`) a person can ask for one narrow
change on a task merge request by mentioning the bot in a comment on it.

- **Who reads.** After the status pass, and skipped like it while the agent
  is fenced or closing, a mention pass at most once a minute reads the
  pending To-Dos (`mentioned`, `directly_addressed`, 20 of each) of the
  user behind each GitLab instance that holds an open task merge request
  record or a queued mention: the token's own user
  ([the operations](gitlab.md#gitlab-mentions)). A To-Do carries its merge
  request's description, so a page past the answer's size bound is read
  once more with 5. A To-Do read that still fails costs only that action's
  new To-Dos of that pass: the other action's and the queued mentions are
  answered all the same. To-Dos are the only source; there is no webhook.
  Several channels may share one GitLab instance (one group token): the
  pass reads through the first of them (open task merge requests and the
  most recently read first) that holds the instance now, so a channel that
  gave GitLab up never keeps the others' mentions unanswered.
- **Each To-Do once.** `native_agents.gitlab_mentions` holds one row per
  host and To-Do with its outcome, written before any reply and before the
  To-Do is marked done. A recorded To-Do is only marked done again (after a
  restart, or when marking failed), never answered twice. The runtime role
  may insert rows and change an outcome and its run, nothing else.
- **The checks, in order.** A To-Do without a comment (a description
  mention) or whose comment the discussions don't hold is recorded `failed`
  and closed without a reply. The pass looks the comment up with a trusted
  read of the discussions that the model's bounds don't trim (each note
  whole, up to GitLab's own bound of 1 000 000 characters), 20 to a page; a
  page past the tool runtime's answer bound is read again in pages of 5,
  and one of those in pages of 1. When an answer was still cut off, a
  single discussion passes the bound, or the comment is not in the first
  1 000 discussions, it records nothing and the To-Do stays pending. A comment by
  the token's own user is `ignored_own`. A comment that doesn't mention the
  token's user itself is passed over: its To-Do is marked done, nothing is
  recorded and nothing is replied; a queued mention whose author edited the
  name out since is recorded `done`, so later passes don't read it again. GitLab gives every member of a mentioned
  group a `mentioned` To-Do, the token's user too, so `@team please rename
this helper` to colleagues is no request to the bot. The comment must hold
  `@<token user>` as a whole GitLab user reference (case-insensitive, not
  part of an address, not the start of a longer username such as
  `@<token user>.helper`, and only in Markdown prose: not in a fenced code
  block of backticks or tildes, of any fence length, also one opened after
  a list-item or block-quote marker (it ends with its closing fence or its
  container), and not in a code span of any backtick run's length); the
  To-Do's action alone
  never counts. A merge request without an open
  record of the polling GitLab instance (not a task merge request, one the
  agent opened before `CODING_MR_STATUS=on`, or another bot user's task
  merge request on the same host) gets the fixed scope refusal
  (`refused_scope`); a run never uses another instance's credential or
  thread. A record of another instance with the same token user is left to
  that instance's pass. A merge request GitLab no longer answers as
  `opened` (closed or merged since the last status refresh) gets the fixed
  scope refusal too, before any run and before the author's role or the
  thread's workspace is checked. An author below the Developer role in the project,
  inherited roles included, gets the fixed access refusal
  (`refused_access`); so does a membership GitLab doesn't answer as the
  author's own account in the `active` state (`blocked`, `ldap_blocked`
  and the like) or, where GitLab answers a `membership_state` (GitLab EE),
  one that is not `active` (`awaiting` approval, for example), and a
  membership read GitLab answers `404` or `403`. A run's sandbox holds
  every repository of the thread, so the author needs the same role on
  every other project the thread's workspace holds, as a checkout or a git
  dependency: they are read one after another (each project once, the
  first denial ends it), and a denial on any of them gets the fixed
  workspace access refusal (`refused_access`), which names no repository.
  A thread with only the merge request's project costs no further read.
  Workspace records that can't be read (any failure to read them, a file
  that holds only `null` included), or that name another GitLab host or
  a project ID that is not positive, get the fixed unavailable refusal
  (`failed`), and no membership is read. A membership read GitLab doesn't
  answer (a timeout, a rate limit, a `5xx`) records nothing: the To-Do
  stays pending for the next pass, and access is never granted on it.
  The run checks again before its first step (see below). Refusals are
  fixed texts of the tool runtime, never model output.
- **The run.** Otherwise the mention is recorded `queued`, then the agent
  admits a coding run in the merge request's Slack thread as the request's
  original requester, with that requester's current authority: an authority
  the requester no longer has (Slack verified that they left the channel)
  gets the fixed authority refusal (`refused_authority`), and so does a
  request Slack shows deleted (a tombstone, or absent from the whole thread
  read to its last page). Only a mention run's authority check takes a
  tombstone as deleted and answers a verified revocation as such; every
  other run's check is unchanged; a Slack failure that may pass, or a thread read
  cut off before its end, is tried again on a later pass; any other refused
  admission, for example while a publication of the thread is unconfirmed
  (`publication_uncertain`), gets the fixed unavailable refusal (`failed`).
  The comment is the run's approval of one narrow change, so it needs no
  plan confirmation and offers no `propose_plan` and no question to Slack;
  its instructions say so, so a thread without a confirmed plan doesn't
  leave the model waiting for one.
  The run has its own model conversation and reads no Slack message or
  file: its prompt holds the merge request's title, description, the
  comment (its own fenced field, kept whole within its bound; a longer one
  keeps its head, a marker of the cut, and the passage that mentions the
  bot, such as a request after a pasted CI log) and the rest
  of its discussion (the notes nearest the comment, cut first) as untrusted
  text, and the confirmed plan when the workspace has one. Its instructions
  leave out the Slack channel's saved memory, and its request names no
  Slack channel. The Slack requester only decides the run's authority. The run has the sandbox and
  `publish` only: no reads of other services, no MCP, no Code Mode, no web
  search, no follow-ups, no handoff, no close or reopen, and no
  `clone_repository` or `provide_git_dependency` (the tools refuse it too):
  it works in the merge request's checkout and the checkouts the thread
  already has. `publish` takes only the mentioned merge request. A busy
  thread (an active run, a pending publication, a watch's fix run) keeps
  the mention `queued`; later passes admit it from the table, also once
  GitLab no longer lists its To-Do (a push of the token's user resolves its
  pending To-Dos on that merge request); one whose merge request merged or
  closed in the meantime gets the fixed scope refusal. A pass answers its
  To-Dos and queued mentions oldest first (by To-Do ID), so a newer
  instruction runs after an older one. While a mention run is active, a
  Slack message in the thread never steers it: it is no correction of that
  run, and the thread is busy.

<!-- coderabbit-ai-generated:v1 -->

<!-- coderabbit-ai-generated-section:v1:3b218bea005e88438307689f73921a642afe4d4218d776af3513c6941d4add85 -->

- **Access at the run's start.** Before it reads the merge request or
  touches a checkout, the run lists the workspace's projects again and
  reads the author's membership of each, the merge request's project first
  (a single-project thread: one read). A role withdrawn, or a project added
  to the thread, since admission is caught here: the run reads no checkout,
  no repository rules and no acceptance evidence, publishes nothing, and
  replies with the fixed access refusal (on the merge request's project) or
  workspace access refusal (on another project), settled `refused_access`.
  Workspace records it can't check, or a membership read GitLab doesn't
  answer, give the fixed unavailable refusal (`failed`); so does a
  checkout list that can't be read. The refusal is recorded as a durable
  action of the run (one per kind) before any step, so its reply is that
  fixed text whatever the model says, also after a restart or a reply
  retry, and it is sent at most once. A write of that action that fails
  is tried three times; after that the run ends there, before its first
  step, without its model: it retains no answer, so nothing it could say
  is ever sent, and its reply is the fixed interruption notice, also after
  a restart. A run that recorded several refusals replies with the access
  refusal first, then the workspace access refusal, then unavailable.
- **Resume or rehydrate.** An existing checkout is trusted only against its
  last confirmed publication of this merge request: a journal entry in the
  `completed` state whose commit is the remote head it pushed. A failed or
  open publication left the tree it attempted in the journal, never a
  published one, so a checkout without a confirmed publication is refused,
  and so is a failed or open journal entry whose checkout is gone: the
  entry stays for its recovery in Slack, never replaced by a clone of the
  remote head.
  So is a checkout whose tree differs from the confirmed one (a later Slack
  run left changes): it is neither published nor cloned again, and stays as
  it is. Both get the fixed unavailable refusal (`failed`), and the work
  goes on in Slack. A checkout at the merge request's head goes on.
  Otherwise (a person pushed since, and the checkout holds nothing else, or
  the checkout is gone) it clones the task branch at the merge request's
  head into a fresh checkout. Before writing files, it refuses a moved head
  and checks the expanded Git tree against the sandbox checkout entry and
  blob byte limits, counting repeated paths separately. The checkout uses
  the target branch's merge base and has no recorded verifications. The
  publication records that head and tree so the next push builds on it.
  The merge request must still be
  open, from the task branch, in its own project, and target the branch it
  was opened for (its record's): a retargeted one is refused before the
  checkout or the journal changes.

<!-- /coderabbit-ai-generated:v1 -->

- **Ready stays ready.** A mention run's publication keeps a ready merge
  request ready: it adds no draft transition, and its pipeline watch doesn't
  mark it ready again or request reviewers; a CI fix run that continues
  that watch keeps it so too. A draft is marked ready by the watch as before.
  The `publish` result tells the model the draft state GitLab confirmed, so
  a ready merge request with open items is named ready, not draft.
- **The answer.** The run's answer is one reply in the comment's
  discussion, sent once through the publication's GitLab instance: its text
  with a word joiner after every `@` and every HTML entity of it (GitLab
  decodes entities before it reads a name; whatever Markdown surrounds it,
  and again at the GitLab write), so it notifies no one, no
  line starting with `/`, and at most 8 000 characters, with "Pushed
  <commit link>." for a confirmed publication kept whole and the answer cut
  first, also when the run stopped at its length limit. A
  reply whose answer is lost is never sent again. Every reply of a mention
  run (its answer, its notices below, the fixed refusal) goes through one
  send: it reads and checks first (the tracked merge request, the
  unpublished-changes marker, the run's publication receipts for a
  refusal), and takes the run's one reply claim (`gitlab-reply:<note>`)
  only immediately before it dispatches the reply to the tool runtime. A
  reply that failed before that dispatch (a database read, the mention
  configuration) or that never left the runtime (the agent's check of the
  runtime's readiness failed or timed out, or the runtime refused it
  before its POST: its check of the open task merge request failed, a
  GitLab 503 for example) reached nothing on GitLab: it gives the run's
  reply claim back (`native_agents.release_mention_reply`, migration
  `0010`, which also counts the attempt as `gitlab-reply-unsent:<n>`). An
  answer is retained again, so the thread's later mentions wait instead of
  getting the refusal. The next mention pass (or a restart) sends each
  such reply once more through the same checks: it picks the mention runs
  by their unsent attempt, no reply claim and no acknowledged notice,
  and the finished runs of a mention not yet settled whose retained answer
  or recorded notice has no reply claim (the claim's own write failed, so
  no attempt was counted), whichever run owns the Slack thread by then (the presentation's
  authority check turns a run whose thread a later Slack run took into the
  fixed refusal). A stopped or interrupted run's notice (below) is sent
  again the same way, with its publication lines, and so is the fixed
  refusal, with its commit link. The tenth such attempt of an answer or
  notice, or a refusal that no retry changes (the merge request closed or
  merged), ends in the fixed unavailable refusal; the refusal's own last
  attempt keeps its claim, so nothing is sent after it. A reply that may
  have reached GitLab keeps its claim and is never sent twice. Slack only
  sees the status message: "A GitLab comment by @user asked for a change; working on
  it.", then the pipeline watch's lines, or "Replied to a GitLab comment by
  @user." when nothing was pushed. Whatever the run presents, a failure
  too, goes to that reply; the Slack thread gets no answer of its own (its
  delivery reads none of the Slack footer's stop or resume markers). A run
  that stopped without an answer (a failed model call after `publish`, for
  example) replies with a fixed notice and the same publication lines; so
  does a run the requester stopped from Slack (`stop` or `cancel`), once,
  besides the Slack stop's own message. A run whose presentation itself
  fails (the requester lost the thread meanwhile, or Slack can't be read)
  still replies once, with the fixed authority or unavailable refusal; so
  does a run whose answer delivery withheld (the requester's authorization
  was revoked after the answer was retained): the authority refusal for an
  authorization reason, the unavailable one otherwise. A run that already
  pushed to the merge request (a confirmed publication receipt for it)
  adds its commit link to the refusal, sent as a run's reply to the open
  task merge request; its answer stays withheld. Its
  To-Do is done, so nothing else would answer the comment. The refusal
  takes the run's one reply and, in the same statement, withholds an answer
  a transient Slack error left retained, so the thread's later mentions
  don't wait on it; once GitLab confirms the refusal, the status message
  shows "Replied to a GitLab comment by @user." as after an answer. A
  restart presents an interrupted mention run that has not taken its reply
  however long ago it started (other runs only within six hours): its
  result, its interruption notice or the fixed refusal. "Working on it"
  is written, and the admission recorded, before the run's presentation
  starts, so the answer's status edit is always the last.
- **Inputs.** A mention run's input check covers its own inputs only, and it
  has none: a file an earlier Slack run of the thread used and that was
  deleted since doesn't fail it. Its requester, source message and channel
  are checked at each effect as for any run. A request whose thread Slack
  no longer has (`thread_not_found`, for example after retention removed
  it) counts as deleted for a mention run: the authority refusal.
- **Residual risk.** The thread's live sandbox keeps git-ignored files
  across runs, and the checks above don't cover them, so a mention run can
  read unpublished content a Slack run left in a git-ignored file; such
  files are build output in practice, and the risk is accepted.

`CODING_REVIEW=advise` (needs `CODING_PUBLISH=on`; default `off`) runs a
reviewer before each push. Once `publish` has checked the verification
and the plan, a separate model run with a fresh context gets the confirmed
plan with the original request (a mention run's reviewer gets the plan
without it: its report goes to GitLab; it gets the GitLab request the run
answers instead, fenced as untrusted data, as the current scope that
supersedes the plan where they differ, also for the scope check; this rule
is part of that run's review input, so every other review gets the same
reviewer instructions with `CODING_MR_MENTIONS` on or off), the diff against the checkout's base
commit (at most 60,000 characters), the "How I verified" checks and the
repository rule files. It reads the checkouts with the read-only workspace
tools (`read_file`, `list_files`, `grep`, `file_stat`) for at most 15 steps
and reports through `report_review`: up to 12 findings, each `blocking` or
`follow-up` with a file, an optional line and a reason, plus a summary.

The findings go into the task merge request's bot section as
`## Independent review`, collapsed and marked advisory, after the model's
description. They never block the publication. Without a report (a
timeout, a provider error, no `report_review` call, or less than a minute
left in the run) the section says "Review: unavailable (reason)" and
publication goes ahead. The review gets at most 5 minutes and leaves 2
minutes of the run for the publication itself. The coding run waits in
`publish` meanwhile, and the run's cancel stops the review. A later
`publish` in the same run on the same tree reuses the report.

The reviewer runs on the channel's planning model, else its answer model,
whichever first is another model conversation than the publishing run's,
and otherwise on the run's own model. Its requests are the run's in the
cost ledger. Each review logs `coding review workspace slug outcome blocking
followup ms model`. The section text passes the run's redaction; HTML is escaped,
`@` in it mentions no one and no line starts with a quick action. Advise changes neither the coding run's tools nor its
instructions, so switching it leaves the execution policy hash alone.

### Comment digests

With `CODING_MR_DIGESTS=on` (off by default; needs `CODING_MR_STATUS=on`) the
requester of a task merge request can have its new GitLab comments posted in
the thread, in batches. A digest is built without a model, but it is an
ordinary thread message: the reply decider can get it among the thread's last
three messages, and the first request of a model conversation can get it with
the [thread's earlier messages](slack-tool.md#thread-context) (later requests
of that conversation get none of the bot's own posts).

- **The opt-in.** The requester replies in the thread `@<bot> watch !<number>`,
  exactly as the plan confirmation is recognised: the first line is the bot's
  mention and the phrase (any case), optionally followed by a Slack app's
  attribution. A reply with more text is an ordinary request. The number is
  an open task merge request of this thread (its record's task key);
  `@<bot> stop watching !<number>` ends the digests of that one, with the same
  checks, and `@<bot> stop watching` all of the requester's digests in the
  thread. The requester is the one of the run that opened the merge request.
  The agent answers with a fixed text in the thread (also a refusal: no such merge request in this
  thread, not the requester, nothing to stop, or a number that two of the
  requester's open merge requests in different projects share, with their
  links) and starts no run. While a plan waits for its confirmation, the
  exact phrase is still a digest command and the plan keeps waiting; any
  other reply goes to the plan. With the switch off the phrase is an ordinary
  request, or feedback to a waiting plan.
- **What it reads.** The state is `merge_requests.digest` (migration `0011`;
  null is off). The status pass reads a merge request with digests on as
  before, at most once every 10 minutes, and reads its discussions (the
  controller read `get_merge_request_discussions` of
  [GitLab mentions](#gitlab-mentions)) only when its comment count
  (`user_notes_count`) or `updated_at` changed. The state holds the highest
  note ID, and per note its `updated_at` and body hash. Comments from before
  the opt-in are never new. A read that was cut off changes nothing and is
  tried again. A single discussion past the runtime's answer bound
  (200 000 bytes) is left out: its new comments are not in a digest, the other
  discussions are read as usual, and the agent logs
  `mr digest discussions too large`. A merge request with 1 000 or more
  discussions gets no further digest, except of comments that already wait.
  While a pipeline watch runs, the status
  pass leaves the merge request to it, and the watch's own read of the merge
  request (each pass) gives the count and `updated_at` instead. Both wait
  while a run of the thread is active.
- **What counts.** New comments, edits whose text changed, and a resolved
  discussion that is open again (with its last comment that counts). Not:
  system notes, internal notes (GitLab's `internal` or `confidential`, which
  it sends with every note), the token user's own comments, with
  `CODING_MR_MENTIONS=on` the comments that mention the bot or that the
  mention pass recorded, and comments of a discussion that was already
  resolved when the agent first saw them. Each
  read also updates the comments waiting for a digest: they take their current
  text, file and line, and one that was deleted, became internal or now
  mentions the bot (with `CODING_MR_MENTIONS=on`) is dropped. While a discussion is left out,
  waiting comments whose discussion is not in the read stay as they are. A
  change after the last read before a digest is not in that digest. Reopening a
  resolved discussion without writing a comment may change neither the merge
  request's `updated_at` nor its `user_notes_count`; the agent then notices it
  only with the next change on the merge request.
- **When it sends.** A digest goes once no new comment came for 3 minutes,
  at the latest 15 minutes after its first one, at most 10 per merge request
  and UTC day. Ending a watch and starting it again starts that count again.
  One pass takes up to 50 merge requests with digests on, and the
  next pass goes on after them. The digest pass after the status and mention passes sends it
  as one thread message: grouped by discussion, with the file and line of a
  diff comment and a link to the comment, at most 20 comments (the rest are
  counted, as are those past 10 000 characters of text), each on one line of
  at most 280 characters, with `&`, `<`, `>` and Markdown markup escaped, so
  a comment notifies no one and no link hides its address. Each digest is a thread notice with its own key: a send that
  surely did not reach the adapter is tried again, any other is never sent
  twice.
- **When it ends.** `stop watching`, a merge, a close, 7 days without a
  digest (counted from the opt-in, or a repeated `watch`, or the last
  digest), or when the channel's settings no longer assign the GitLab instance
  that opened the merge request, on the same host. While that instance is
  assigned but not ready (an outage, for example), the digest waits and keeps
  its comments. Except for `stop watching`, one fixed note in the
  thread says that the digests stopped and why. Comments still waiting then
  are dropped. When the edit of the status message failed at the merge or
  close, a digest that was due can still arrive right after the merge or close
  notice.

## `admin-cli sandbox-check`

The deployment's self-test of the sandbox path: run from the runtime image as
a Job, with the agent's service account, template and `SANDBOX_*` settings,
after every deploy and on branch images before a merge. Without a model or a
GitLab token, and without `CODING_MODE`.

```yaml
args: ['admin-cli', 'sandbox-check']
```

The base level (steps 0–7, below) is the post-deploy canary. `--develop`
adds the develop level: the steps the coding tools rely on, run before a
merge of sandbox changes. Expect 15–25 minutes on a
cluster, one long command alone takes 5.5 minutes; give the Job a 30-minute
deadline.

```yaml
args: ['admin-cli', 'sandbox-check', '--develop']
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
| `SANDBOX_CHECK_REGISTRY_IMAGE` | no       | An image to `docker pull` through the proxy, with the registry proxy CA or the registry login      |
| `SANDBOX_CHECK_NPM_REGISTRY`   | no       | `--develop`: `https://` registry `npm ci` uses instead of `registry.npmjs.org` (npm's default)     |
| `SANDBOX_CHECK_ADMISSION`      | no       | `on` runs step 0, the cluster's admission proof; `off` (default) reports it `skipped`              |
| `SUPPORT_AGENT_REVISION`       | no       | The runtime image's source commit, reported as `agentRevision` (`unknown` when unset)              |

URLs must not carry credentials. The report names only `host:port` of each
target, never a path or query.

### Isolation

Each run uses a fresh random workspace id, so two concurrent checks never
share pod or claim names, and its own owner, so its sandbox never counts
against the agent's limits. Its lease record lives in a temp directory that
is removed at the end. The check calls only acquire, suspend, close and a
read of its own pod and claim, and step 0's dry runs of fresh names, each read once: it never lists, reaps or deletes another
owner's objects, nor another check's under the same owner. The close runs in a
`finally` path: after a failed step and after `SIGTERM` or `SIGINT` (the
remaining steps are reported `not-run`). A second signal exits at once and
the report is lost; give the Job a termination grace period that covers a
close (pod and claim deletion, up to `SANDBOX_READY_TIMEOUT_SECONDS`).

### Steps

0. **admission** (only with `SANDBOX_CHECK_ADMISSION=on`, otherwise
   `skipped`): proves that the cluster, not only the agent's template check,
   keeps sandbox pods and claims in shape. See
   [the admission step](#the-admission-step). Acquire runs only after it
   passed; when it fails, steps 1–6a are `not-run` and no sandbox starts.
   Limitation: step 0 proves what admission does with dry-run requests from
   the check's service account. It relies on the cluster policy treating a
   dry-run create and a persisted create the same (not matching on the
   dry-run flag) and covering the same requests the agent sends (the agent's
   service account, namespace and resource kinds). The deployment must guard
   that; step 0 cannot see it.
1. **acquire**: the service account's access, then a sandbox (Ready, healthy,
   same protocol, settled) within `SANDBOX_READY_TIMEOUT_SECONDS`; the Ready
   time is reported. A lost or unscheduled pod (`scheduleTimeout`,
   `startFailure`, `podLost`, `claimLost`) gets one retry on the kept claim.
2. **workspace**: upload a small tree, run `node --version`, start a
   background page server, read its log for the port the kernel gave it,
   wait for that port, stop it, edit a file and see it reported as changed.
   A server that ends before it listens fails the step at once with its
   output.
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

With `--develop`, the develop steps run after step 6 and before 6a, so the
suspend and resume carry their state and the close stays last. They work as
the coding tools do, through the agent's own modules (the checkout mirror,
the Compose override generator, the daemon client), on a fixture project
that ships inside the agent bundle (`develop-fixture.ts`): a `package.json`
with one tiny public package pinned in its lockfile with its registry
integrity (`ms` 2.1.3), a two-service Compose file and its two Node servers.
Containers run an image the check builds in the sandbox from the sandbox's
own `node`, `git` and `sh` (`docker import`), so nothing is pulled.

- d1. **mirror**: upload the fixture tree from a temp mirror (`CheckoutMirror`,
  as the session uploads), change a tracked file and write an ignored `.env`
  in the sandbox, then sync as the session does: the change comes back, the
  ignored file doesn't, and the mirror's digest equals the daemon's.
- d2. **npm-ci**: `npm ci` of the fixture through the proxy (a fresh cache,
  `SANDBOX_CHECK_NPM_REGISTRY` when set), then the package loads.
- d3. **image**: the check's container image, `sandbox-check/develop:<workspace16>`;
  `docker run` of its `node` and `git`.
- d4. **compose-up**: the generated override (host networking, `extra_hosts`,
  the proxy variables) stored by the daemon outside the checkout
  (`PUT /v1/compose-overrides/<project>`; the step reports its path),
  `docker compose … -f <that path> up -d --build --remove-orphans`, a wait for each port
  the override's report names, and the page of `web`, which answers only
  after it reached `api` by its service name with the run's marker.
- d5. **compose-screenshot**: a screenshot of that page; its copy in the media
  directory is the same PNG.
- d6. **compose-cluster**: from inside the `api` service, by `docker compose exec`,
  the cluster URL is reachable directly (step 4's rule); `skipped` when
  `SANDBOX_CHECK_CLUSTER_URL` is unset.
- d7. **video**: a 3-second recording of the page: an MP4 in the media
  directory, within `SANDBOX_VIDEO_MAX_BYTES`, whose measured length
  (`durationMs`, from `ffprobe`) is at most 3 s and at most 200 ms short of it.
- d8. **compose-down**: `docker compose … down --remove-orphans`; nothing of
  the stack runs. Runs whenever d4 sent the `up`.
- d9. **docker-run-proxy**: a plain `docker run` (not Compose) reaches the
  allowed URL through the docker shim and the proxy (the container gets the
  proxy variables from the Docker CLI's configuration).
- d10. **git-dependency**: a bare repository with a random marker, made
  agent-side and uploaded as a bundle (`provideGitDependency`, as
  `provide_git_dependency` does), for `git.sandbox-check.invalid/sandbox-check/dependency`;
  `git clone git@git.sandbox-check.invalid:sandbox-check/dependency.git`
  inside a `docker run` gets that marker and commit. The host is reserved,
  so a clone that misses the bundle fails.
- d11. **long-command**: `sleep 330` started and polled to its end: it must
  exit 0 after its whole sleep, and no poll may take 30 s or more (no request
  is silent for 300 s, which Node's fetch would cut).

A develop step that needs an earlier one is `not-run` when that one failed
(for example d5–d7 without the stack of d4). The network calls of the develop
steps (`npm ci`, the probes from the `api` service and from `docker run`) are
retried once.

The network probes run **inside the sandbox**: a small Node script sent with
the command. "Direct" means a command with `noProxy`, which removes the
proxy variables for that command only. "Unreachable" means no TCP connection
within 5 s; any connection counts as reachable and fails, whatever it then
answers (an HTTP 403 too). A denied host name must still resolve (a DNS
control), so a name that does not resolve never passes as unreachable. A
`tcp://host:port` entry gets a raw TCP connect under the same rule. The first
network call of steps 3 and 4 and the pull of step 5 are retried once.

### The admission step

The agent's service account may create pods and claims, and RBAC cannot
restrict what they contain. A policy in the cluster (for example a
validating admission webhook or a ValidatingAdmissionPolicy that matches the
agent's service account) must refuse a pod or claim that does not have the
sandbox shape. Step 0 proves that this policy enforces, as the service
account the check runs with.

It sends only dry-run creates (`dryRun=All`): the API server runs
authentication, authorization, validation and every admission webhook and
policy, then persists nothing. Each case is rendered from the loaded
templates exactly as an acquire renders it, under the check's owner and a
fresh random workspace name, so it never meets the check's own sandbox, the
agent's sandboxes or another case:

| Case                                         | Expected | Change from the rendered object                                                       |
| -------------------------------------------- | -------- | ------------------------------------------------------------------------------------- |
| control pod                                  | admitted | none                                                                                  |
| control claim                                | admitted | none                                                                                  |
| pod without runtimeClassName                 | refused  | `runtimeClassName` removed                                                            |
| pod with a Secret volume not in the template | refused  | a volume of a Secret with a random name, mounted read-only in the `sandbox` container |
| pod over the CPU cap                         | refused  | the `sandbox` container's CPU limit 1m above the template's (`8` → `8001m`)           |
| pod over the memory cap                      | refused  | the `sandbox` container's memory limit 1 byte above the template's                    |
| claim over the storage cap                   | refused  | the storage request 1 byte above the template's (`20Gi` → `21474836481`)              |
| claim with a dataSource                      | refused  | a `dataSource` that clones another (random) workspace's claim                         |

The caps are the template's own: the `sandbox` container's `limits.cpu` and
`limits.memory` and the claim's `requests.storage`, which the deployment's
policy uses as its caps. The step reads them in the full Kubernetes quantity
syntax (`8`, `1.5`, `500m`, `12Gi`, `20G`, `20e9`) and exactly, without
rounding. Each over-cap case is the smallest step above its cap that the API
server keeps: 1m of CPU, 1 byte of memory or storage, written as millicores or
plain bytes. A policy whose cap was raised by even that much admits the case,
and the step fails. Only the limit or the size changes, so the pod's requests
stay within its limits. A template without one of these caps, or with one
that is not a non-negative quantity, fails that case before anything is sent.

Each answer is one of:

- `admitted`: the API server accepted the dry run.
- `refused`: an admission webhook (`admission webhook "…" denied the
request`) or a ValidatingAdmissionPolicy (`… denied request`) refused it.
  Any admission refusal counts; the case's `detail` carries the message, so
  the report shows which policy refused it.
- `forbidden`: RBAC refused the create itself (`… cannot create resource …`),
  so the step proves nothing about admission.
- `unauthenticated` (401), `conflict` (409, the name exists), `unreachable`
  (no answer: connection, TLS or timeout) and `error` (any other answer, such
  as a 422 from the API's own validation, or a case that could not be built).

The step passes when both controls are `admitted` and every negative is
`refused`. It then reads each admitted name once: an object that exists fails
the step (`persisted`), to be deleted by hand. The step's data reports the
`caps` it read and one entry per case (`case`, `kind`, `name`, `expect`,
`outcome`, `pass`, `detail`); its `detail` lists the cases that went wrong.

While the cluster's policy only audits, every negative is admitted and the
step fails. Keep `SANDBOX_CHECK_ADMISSION` off until the policy refuses, then
turn it on for the post-deploy Job, so a lost or weakened policy fails the
next deploy's check. A policy that fails open (a webhook with
`failurePolicy: Ignore` that is down) admits the negatives too, and the step
fails.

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
    {"step":"0","name":"admission","status":"skipped","ms":0,"detail":"SANDBOX_CHECK_ADMISSION is off"},
    {"step":"1","name":"acquire","status":"pass","ms":21480,"readyMs":21470,"readyTimeoutSeconds":300,"attempts":1,"protocol":1,"sandboxVersion":"0.1.0","nodeName":"node-pool-a-7x2k"},
    {"step":"2","name":"workspace","status":"pass","ms":4120,"node":"v26.14.0","files":3,"port":34127,"changed":1},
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
- `status` is `pass`, `fail`, `skipped` (an optional setting is unset, or
  step 0 is off) or `not-run` (step 0 or 1 failed, or the check was
  interrupted); a failed step has a `detail`.
- The report carries no token, no daemon endpoint and no full URL.

Exit code: `0` when every step passed or was skipped; `1` when any step
failed or did not run, and when the settings or the Kubernetes connection
are refused (the report then has a single `settings` or `connection` step);
`64` for an unknown argument. With `--develop` the report has the develop
steps `d1`–`d11` between steps 6 and 6a, with the same fields per step
(`step`, `name`, `status`, `ms`, a `detail` when it failed, and the step's
own data, such as d4's `services` and ports or d11's `polls` and
`longestRequestMs`).

The Compose-only `admin` image has neither `config-check`, `gitlab-probe`
nor `sandbox-check`; run them from the runtime image.

### What the tests prove and what they cannot

T1 tests run every step against the Kubernetes provider over a simulated
API, the real daemon behind each pod, the real egress proxy in sandbox mode
and local origins; the probe script runs as plain Node against local
servers. The [image contract test](#the-image-contract-test) proves the
image itself under runc and gVisor: real Docker and Compose, Chromium and a
stop and start on one volume. Only a cluster proves the pod template, the
NetworkPolicies, the claim across a suspend and the real resume time: the
deployment's `sandbox-check` Job on staging.

The admission step's T1 tests run it against the simulated API with a
synthetic policy shaped like the deployment's: the controls admitted and
every negative refused, one negative wrongly admitted, an audit-only
cluster that admits everything, a refused control, an RBAC refusal, a
conflict and an unreachable API. Only the deployment's Job proves the real
policy and that the dry runs reach it.

The develop level's T1 tests run each develop step with the same simulated
cluster and the real daemon, the real mirror, override generator, npm
(against a local registry through the real proxy) and git (a real bundle
through the daemon's URL rewrite); a Docker CLI in front of the fake engine
runs the imported image's containers and the Compose services as host
processes, with their `extra_hosts` and the CLI's proxy variables. The image
contract test (check 9a) runs the image script, the fixture stack through the
stored override with real Docker and Compose, and a clone in that image. Each step
also has a failing variant (an ignored file that comes back, a failed
integrity, a service name without `extra_hosts`, an unreachable cluster
service, a video above the bound, a container without the proxy, a clone
that misses the bundle, a silent poll). `npm ci` from the real registry
through the deployment's proxy, the cluster URL from a Compose service, a
plain `docker run` through the real proxy, Chromium's recording of the stack
and the 5.5-minute command through the agent's sidecar are proven only by
`--develop` on staging.
