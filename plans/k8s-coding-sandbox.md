# Kubernetes coding sandbox

Status: In progress (PR A merged as `26031c9`; PR B1 merged as `1dc3bfd`; PR B2 merged as `08fc18a`; PR B3 merged as `231096a` (deployment pending); PR C merged as `a8efa9a` and accepted on staging (D6); the PR C follow-up for C-R4-03 merged as `06fdb68` (#136); the C-R8-02 follow-up (option B) in progress)

## Summary

The agent is answer-only. #51 (`37d36b7`) removed the Compose-only coding
path: clone, edit, bubblewrap verification, publication, file exports, the
`native-coding` image, the `files` and `localExec` tool kinds and the GitLab
write operations. #57 (`198c5fd`) removed the coding sentences from the
instructions and the live runner's coding mode. See
`plans/remove-coding-path.md`.

This plan brings coding back for one purpose only: work in disposable sandbox
pods that run under gVisor, in three phases.

- **Phase A: explore.** Clone and read repositories to answer questions,
  with no sandbox.
- **Phase B: develop.** A sandbox pod is the task's development
  environment: files, commands, background processes, Docker Compose, a
  headless browser and in-cluster services. It can hold one repository or
  several. Publication opens or updates one task merge request.
- **Phase C: babysit.** After publishing, the agent watches the merge
  request's pipeline and fixes failures until it passes or a retry limit
  is reached.

Sandbox creation comes in two versions:

- **v1:** plain Pods in the app namespace.
- **v2:** SandboxClaims through the agent-sandbox controller
  (`kubernetes-sigs/agent-sandbox`).

The design follows the Claude Managed Agents rebuild described by Katelyn
Lesse (Pragmatic Engineer, 2026). A durable harness holds the loop, the
session and the credentials. Sandboxes execute work, hold no application
credentials and can be lost and recreated.

This file is generic. Cluster names, hosts, namespaces and labels belong to
the downstream deployment repository and its own plan.

**Constraints:**

- **Model access:** models are reached only through the configured gateway,
  so Claude Managed Agents can't be used. The agent loop stays in Mastra.
- **Credentials:** the sandbox never receives the GitLab write token, model
  keys or any application secret. It may hold read-only package and
  container registry credentials. The operator accepted this on 2026-11-27.
- **Restored code (operator, 2026-11-28):**
  - Removed code comes back only in the PR that uses it, and only for the
    sandbox. `knip` (T0) rejects anything unused.
  - The source is `79f4c4a`, the parent of #51's squash commit. Every
    restored module keeps its pre-#51 path and name, names the source
    commit, and lists what changed.
  - The bubblewrap path, the `native-coding` image, the `files` and
    `localExec` tool kinds and file exports stay removed for good.

## Decisions and approach

### Findings from staging spikes (2026-11-27 and 2026-11-28)

Generic results that the design depends on. The raw outputs stay with the
deployment's operator.

- **gVisor pods:**
  - They run with a hardened pod spec: non-root, all capabilities dropped,
    seccomp `RuntimeDefault`, no ServiceAccount token, no Istio sidecar.
  - Agent to sandbox through the agent's sidecar works by pod IP over plain
    HTTP: a 200 MB streamed upload in 2.4 s, and an 11-minute streamed
    response.
  - A cold start takes 80–100 s: about 50–70 s for a new node, then the
    image pull. With a per-pod volume it took 96 s. On a warm node with the
    image cached, a pod is Ready in about 8 s.
  - A node is removed about 12 minutes after its last pod.
- **Speed:** gVisor matched or beat runc for clone, `npm install`, tests and
  file churn.
- **Storage:**
  - `/workspace` (emptyDir) and the container's own filesystem are on node
    disk. The kubelet evicts the pod when the emptyDir passes its
    `sizeLimit`.
  - Without a volume there, `/tmp` is an in-memory tmpfs under gVisor and
    counts against the memory limit, so it must be redirected (`TMPDIR`) or
    backed by a volume (the claim's `.tmp`, or a disk-backed `emptyDir`).
  - A **generic ephemeral volume** (a per-pod PVC on a balanced persistent
    disk, deleted with the pod) works under gVisor. It appears as a gVisor
    file-proxy mount, not as ext4.
    - A 50 GiB volume took a 20 GiB write without eviction, well beyond the
      node's own ephemeral storage, and was deleted with the pod.
    - It adds about 30 s to a cold start. On a fresh node, the first
      provisioning attempt can fail with a missing topology key and then
      retries by itself.
  - `kubectl top` and the `ps` RSS figures are wrong for gVisor pods. Use
    the cgroup's `memory.current` inside the pod.
- **Network:**
  - Under a deny-all NetworkPolicy (DNS allowed), the sandbox can't reach
    the internet, the app's services, the metadata server or the kube API.
  - One egress rule that allows "all namespaces except a list" reaches
    in-cluster services by `svc.cluster.local`. The metadata server, the
    kube API and the excluded namespaces stay blocked.
  - The agent reaches a sandbox by pod IP.
- **Istio:**
  - Without a sidecar, the sandbox reaches mesh services in PERMISSIVE mode
    that have no AuthorizationPolicy.
  - A sidecar works under gVisor (iptables `istio-init`, mTLS confirmed). It
    gives the pod the mesh identity of its ServiceAccount, and with the
    metadata server blocked it adds about 20 s to the start.
  - Envoy doesn't cut silent requests, but Node's `fetch` (undici) fails a
    request with no bytes for 300 s. Envoy keeps idle upstream connections
    for 300 s.
- **Docker in gVisor:** works without privileged mode, with three caveats:
  - start `dockerd --iptables=false --ip6tables=false` and add
    capabilities;
  - bridge networks have no outbound access (no NAT), so builds and
    services that need it use host networking;
  - `kubectl port-forward` doesn't work.

  `docker compose up --build` of an app with Postgres and Redis worked in
  76–106 s cold and about 10 s warm, with a host-network override.

  - Docker's data root on the per-pod volume works with overlay2, but
    without native diff, so image builds are somewhat slower.
  - `extra_hosts` entries such as `redis:127.0.0.1` work with
    `network_mode: host`, so the repo's original service URLs keep working.
    `/etc/hosts` then has only `localhost` and those entries, with no pod
    hostname.
  - A container's first outbound request can time out once (a cold DNS or
    TLS lookup), so a network check right after start should retry.

- **Browser:**
  - Headless Chromium through Playwright works. Launch takes 0.1–0.35 s, and
    two tabs use about 360 MiB.
  - Chromium's own sandbox can't run under gVisor (`--no-sandbox`, which is
    Playwright's default). gVisor is the isolation layer.

### Architecture

The agent stays the harness. It keeps:

- the loop and the session;
- the GitLab token, clone and publication;
- the **mirror**: its own checkout of every repository in
  `NATIVE_CODING_STORE`.

The sandbox holds the **working copy** and runs everything else.

- **Clone:** the agent clones with its token over a trusted git transport
  (the token travels in a header, never in a URL or on disk). It then
  uploads the tree, without `.git`, to the sandbox with the tree-v2 stream.
- **Work:** file tools and commands act on the sandbox's working copy, so
  running dev servers see edits immediately.
- **Mirror:** after every mutating step (a file write, a command, a
  background process stop), the daemon reports the changed files that
  git doesn't ignore.
  - The daemon keeps a local, remote-less git index of each uploaded
    checkout, so the repo's own `.gitignore` decides what's ignored.
  - The agent validates the changes with the transfer policy, applies them
    to the mirror and computes the tree digest.
  - The change set is relative to the last upload, so the mirror keeps the
    base of every path it touched since then and applies base plus
    changes. A batch is staged and journaled, and accepted only when the
    mirror's digest equals the daemon's; a refused, failed or interrupted
    batch leaves the last accepted mirror (`domain/sandbox/mirror.ts`).
  - `node_modules`, build output and Docker data never leave the sandbox.
- **Resume:** before a run's first sandbox step the session compares each
  mirror checkout's digest with the sandbox's: equal is used as is, a
  difference or a missing checkout is uploaded from the mirror (extra
  transferable files go, git-ignored ones stay). A re-adopted hot pod gets
  the same compare (`infrastructure/sandbox/session.ts`).
- **Publication:** commits the mirror to the task branch and opens or
  updates one task merge request (B3).
- **Loss:** if the sandbox is evicted, OOM-killed or deleted, the next step
  creates a new one from the mirror. Installed dependencies and running
  processes are lost, and the tool result says so: a lost claim (the
  provider's `loss`, or a claim other than the one the mirror was last
  uploaded to) loses git-ignored setup files, the Docker state and the
  provided git dependencies.

### Configuration (contract with deployments)

The operator accepted the names on 2026-11-28. They changed after #51:
`native` is gone, and `SANDBOX_READY_TIMEOUT_SECONDS` was added.

Deployments pin `main` several times a day, so merged code reaches users
without a separate deployment step. Each user-visible step therefore has
its own deployment-controlled switch, off by default:

| Switch                | Values                      | Default | Enables                                                                       |
| --------------------- | --------------------------- | ------- | ----------------------------------------------------------------------------- |
| `CODING_MODE`         | `off`, `explore`, `sandbox` | `off`   | Phase A (`explore`), phase B (`sandbox`)                                      |
| `CODING_PUBLISH`      | `off`, `on`                 | `off`   | The `publish` tool and publication (B3). With `off`, `sandbox` works as in B2 |
| `CI_FIX_MAX_ATTEMPTS` | integer 0–10                | `0`     | Phase C. `0` means babysit is off                                             |

- **Off means today's behaviour:** with `CODING_MODE` unset or `off`,
  nothing changes for users:
  - no coding tools;
  - the answer-only limits;
  - the same execution policy hash and tool lists as today.
- **Validation (decision, 2026-11-28): refuse enabling values, ignore
  settings.**
  - A switch value that enables something without its prerequisite is a
    startup configuration error, as `CLI_RUNTIME_URL` without
    `CLI_RUNTIME_TOKEN` is today. That covers:
    - `CODING_PUBLISH=on` without `CODING_MODE=sandbox`;
    - `CI_FIX_MAX_ATTEMPTS` above 0 without `CODING_PUBLISH=on`;
    - `explore` or `sandbox` without `NATIVE_CODING_STORE` or the CLI
      runtime;
    - `sandbox` without `SANDBOX_PROVIDER`, `SANDBOX_TEMPLATE_FILE`,
      `SANDBOX_IMAGE`, or with a template the agent rejects;
    - an unknown value.
  - Plain settings (`NATIVE_CODING_STORE`, `SANDBOX_*`,
    `CODING_WORKSPACE_TTL_DAYS`) are ignored while their mode is off, so a
    deployment can stage them early.
  - Runtime readiness (the kube API, the `SelfSubjectAccessReview`, the
    sandbox image) isn't a startup error. If it fails, the coding tools are
    unavailable with a logged reason, and answers keep working.
  - The startup configuration tests pin every default and every refusal.
- **Channel gate (decision, 2026-11-28):** coding tools appear only in
  channels with a ready GitLab assignment, as before #51. There's no new
  tool kind.
- **`NATIVE_CODING_STORE`:** the absolute path of a writable directory on a
  persistent volume. It's required for `explore` and `sandbox`, and current
  `main` ignores it, so a deployment may mount and set it early.
- **Sandbox settings:** `sandbox` also needs:
  - `SANDBOX_PROVIDER`: `kubernetes-pods` or `static`, later
    `kubernetes-claims`;
  - `SANDBOX_NAMESPACE`, defaulting to the agent's own namespace (the
    service account's `namespace` file);
  - `SANDBOX_TEMPLATE_FILE` (`pod.yaml`) and `SANDBOX_CLAIM_TEMPLATE_FILE`
    (`pvc.yaml`);
  - `SANDBOX_IMAGE`, pinned by digest to a build of the agent's commit;
  - `SANDBOX_MAX` (default 5, running pods) and `SANDBOX_MAX_PARKED`
    (default 5, suspended claims, at least 1);
  - `SANDBOX_READY_TIMEOUT_SECONDS` (default 300);
  - `SANDBOX_IDLE_TTL_SECONDS` (default 1800);
  - `SANDBOX_PARK_TTL_DAYS` (default 2, at most
    `CODING_WORKSPACE_TTL_DAYS`);
  - `SANDBOX_COMMAND_TIMEOUT_MS` (default 600000);
  - `CODING_WORKSPACE_TTL_DAYS` (default 7).

  The `static` provider (the Compose test instance, T3) instead needs
  `SANDBOX_STATIC_URL` (the daemon's http(s) origin) and
  `SANDBOX_STATIC_TOKEN` (or `SANDBOX_STATIC_TOKEN_FILE`, the daemon's
  `SANDBOX_TOKEN`). The in-process fake is test code, not a setting value.

- **Owner label:** its value comes from `SUPPORT_AGENT_INSTANCE`.
- **Pod labels the agent sets:** `support-agent/sandbox: "true"`,
  `support-agent/sandbox-owner` and `support-agent/workspace`. The agent
  also sets the image and the `SANDBOX_TOKEN` env of the container named
  `sandbox`.
- **Rejected templates:** the agent refuses a template with
  `hostNetwork`, `hostPID`, `hostIPC`, a privileged container, no
  `runtimeClassName`, no container named `sandbox`,
  `automountServiceAccountToken` set to anything but `false`, or a
  projected `serviceAccountToken` source in any volume (PR B1 review
  B1-R1-02). It renders `automountServiceAccountToken: false` on every
  pod, because Kubernetes mounts a token when the template omits it.
- **Proxy:** the template carries `HTTPS_PROXY`, `HTTP_PROXY` and
  `NO_PROXY`. The daemon passes them unchanged to commands, to dockerd, to
  builds, and to Compose services through the generated override.
  `NO_PROXY` must cover in-cluster names (`.svc`, `.cluster.local`) and
  loopback.
- **Registry config:** mounted at `/etc/sandbox/docker`. The daemon sets
  `DOCKER_CONFIG` to it.
- **Egress proxy:** runs from the unified runtime image with container args
  `["egress"]`, so no third image.
- **Self-test:** `admin-cli sandbox-check`.
- **GitLab credential for coding (decision, 2026-11-30; new contract item):**
  `ADMIN_SECRET_TOKEN` (#69) stays with the settings service and the CLI
  runtime. A deployment that sets it and enables coding also sets
  `ADMIN_CODING_SECRET_TOKEN` on the settings service and the agent. The
  settings service accepts that token only from the agent (caller
  `runner`), whose readable kinds are GitLab alone, and records such reads
  as `via: coding-token`. The agent refuses to start with coding on while it
  holds `ADMIN_SECRET_TOKEN`. Without `ADMIN_SECRET_TOKEN`, the internal
  token suffices as before.

### Run budgets (decision, 2026-11-28; fixed in code)

| Mode        | Steps | Time                                                                                             |
| ----------- | ----- | ------------------------------------------------------------------------------------------------ |
| Answer-only | 25    | 300 s (#50)                                                                                      |
| `explore`   | 40    | 600 s (the pre-#51 coding budget)                                                                |
| `sandbox`   | 80    | 3600 s (decision 66: an ideal run in the end-to-end spike needed about 1600 s before model time) |

### Phase A: explore

- **Explore mode:** clone plus the read tools (`read_file`, `list_files`,
  `grep`, `file_stat`) on the agent's checkout. There is no `verify`,
  `exec` or `publish`, and no sandbox. Code Mode stays available as in
  answers.
- **Readiness:** needs `NATIVE_CODING_STORE` and the CLI runtime. Coding is
  offered only in channels with a ready GitLab assignment.
- **Planning:** for development tasks, the model first explores and posts a
  plan in the thread: which repositories, how they connect, what it will
  change. It waits for confirmation before it starts a sandbox.
- **Repository discovery:** the model finds repositories itself, through
  GitLab project and code search and by following references in compose
  files, `.env.example` and config. It clones more at any point. Users
  don't have to list them.

### Phase B: develop

The tools, all bound to the task's sandbox:

| Tool                                                             | Purpose                                                                                                                                                                       |
| ---------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `propose_plan`                                                   | Post the plan as a thread question and wait for its confirmation (below)                                                                                                      |
| `clone_repository`                                               | Clone in the agent and upload to the sandbox (phase A's tool, extended); before the confirmation into the mirror only                                                         |
| File tools                                                       | `read_file`, `write_file`, `edit_file`, `list_files`, `grep`, `file_stat`, `mkdir`, `delete` on the working copy, through a Mastra `WorkspaceFilesystem` backed by the daemon |
| `exec`                                                           | Run a command and return its output. Not recorded. Used for setup, exploration and one-off checks                                                                             |
| `verify`                                                         | Run a check and record it against the mirror's tree digest. Publication requires every recorded check to pass at the published tree                                           |
| `start_process`, `process_logs`, `stop_process`, `wait_for_port` | Background processes such as dev servers and `docker compose up`                                                                                                              |
| `compose_up` / `compose_down`                                    | Run a repo's compose file with a generated override (below)                                                                                                                   |
| `screenshot`                                                     | Open a URL in headless Chromium in the sandbox, return a PNG to the model, plus the console errors                                                                            |
| `record_video`                                                   | Record a page as an MP4 of 1–30 s; it stays in the sandbox's `.media` until B3 attaches it                                                                                    |
| `provide_git_dependency`                                         | Clone a further repository the tooling needs with the agent's access and provide it as a `git bundle` (decision 68)                                                           |
| `publish`                                                        | Commit the mirror to the task branch and open or update the task merge request (B3)                                                                                           |

- **Timeouts:** `exec` is capped by `SANDBOX_COMMAND_TIMEOUT_MS`. `verify`
  runs start-then-poll, bounded by the remaining run budget instead: a
  repository's full check can take longer (decision 67).
- **Compose override:** `compose_up` generates an override and has the
  sandbox daemon store it outside the checkout
  (`/workspace/.sandbox/compose-overrides/<project>.yml`, B2-R4-01), then
  passes it with `-f` after the repo's compose files. It never enters the
  checkout, so nothing is ignored, mirrored or ever written over a file
  there. It:
  - sets `network_mode: host` and `build.network: host`;
  - maps the other services' names to `127.0.0.1` with `extra_hosts`, so
    URLs like `redis:6379` keep working;
  - reports port conflicts between services so the model can remap them;
  - passes the proxy settings as build arguments and as the services'
    environment.

  The model sees the generated YAML, its path and the command in the tool
  result. It can't edit the stored file, which is stored again on every
  `compose_up` and `compose_down`. A change belongs in the repository's own
  compose files or environment, or in a file of the model's own that it adds
  with another `-f` after the override and runs the shown command with
  `exec`. Decisions (B2-2):
  - `!reset` of `networks`, `ports`, `links`, `external_links` and
    `mac_address`; `NO_PROXY` gets the service names appended (and
    `localhost`, `127.0.0.1`); `NODE_USE_ENV_PROXY=1`,
    `NX_NATIVE_COMMAND_RUNNER=false` and `NX_TUI=false` in every service and
    as build args.
  - Up is `up -d --build --remove-orphans`, down `down --remove-orphans`
    without `-v`, so named volumes survive. Both are bounded by the run's
    remaining budget (a build may take longer than `exec`'s limit).
  - Port conflicts come from `ports`, `expose`, `PORT`/`APP_PORT`/
    `HTTP_PORT`/`SERVER_PORT`, well-known images' default ports, replicas
    and reserved ports: the listening ports of other checkouts' stacks and
    of dev servers the run waited for with `wait_for_port`, both within the
    run. What the generator can't analyse (`include`, `extends` it can't
    resolve, ranges) is reported as `unanalysed`.
  - The daemon stores the override (`PUT /v1/compose-overrides/<id>`,
    additive in protocol 2): atomically, in a directory it owns (root, 0755,
    files 0644, no link followed), readable but not writable by uid 1000;
    it keeps the 32 stored last. Its parents are the daemon's too (B2-R5-01,
    Jakob, 2026-12-02): before it listens the daemon makes the claim's root
    root:root 0755 whatever the volume brought, refuses a `.sandbox` or
    `.media` of another uid, and verifies `/workspace` → `.sandbox` →
    `compose-overrides` (real directories of root's without group or other
    write); a claim it can't make safe fails the start with
    `workspace-unsafe: …` in the termination message, and each store checks
    the parents again (500 `workspace-unsafe`). Nothing uid 1000 runs
    writes at the claim's top level. The id is the Compose project name, one per
    checkout: `compose_down` stores it again from the same files and runs
    with the same path as `compose_up`. Compose's project directory stays
    the first compose file's directory, and the override has no relative
    path (decision of 2026-12-02, B2-R4-01: it replaces the checkout file,
    its `.git/info/exclude` entry and the guarded placement of R2-05/R3-03,
    which a process in the sandbox could still race).
  - `-f` turns Compose's automatic override file off, so the repo's own
    `compose.override.y(a)ml` is passed explicitly; the project name is per
    checkout (`<slug>-<hash8>`).

- **Plan confirmation (Jakob, 2026-12-01):** `propose_plan` posts the plan
  through `ask_user`'s suspend and resume with the buttons "Confirm plan"
  and "Change it". A press of "Confirm plan", or a reply whose first
  non-empty line without leading user mentions is `Confirm plan`
  (case-insensitive), followed by nothing or by one app attribution
  (`*Sent using* <@U…>`, amendment of 2026-12-02, see
  [plan-confirmation-app-attribution](plan-confirmation-app-attribution.md)),
  from the requester the resume admits, confirms;
  anything else is feedback. `workspaces/<id>/plan.json` records who, when,
  the run, the plan's hash and `button` or `reply`. The confirmation holds
  for the thread (follow-ups, after a cancel). The sandbox tools are always
  registered and refuse before any acquire or mutation until then. The Slack
  adapter hands the agent a reply as typed (raw `<@U…>`), so the rule strips
  those and the adapter's `@assistant`. The requester's explicit mention
  on a pending plan answers it instead of starting a request, confirming
  or not: anything but a confirmation is feedback, so the model revises the
  plan (review B2-R2-06). For a plan question the adapter forwards the
  reply as typed, a plain reply and an explicit mention alike, and only
  the agent decides: the control-command
  normalization (the bot's mention removed anywhere, the app attribution
  removed) applies to everything else only, so `Confirm plan <@bot>` does
  not confirm (review B2-R1-01). The agent's matcher test and the adapter's
  routing test share one case table
  (`tests/fixtures/plan-confirmation-cases.json`); the adapter no longer
  needs a mirror of the rule. Only a plan
  question routes so: the thread state names `propose_plan` as the pending
  question's tool, and with an `ask_user` question pending the same mention
  starts a request as before (review B2-R1-08). "As typed" means Slack's
  `event.text` exactly as delivered on every route (plain reply, explicit
  mention, `continue`), never the display flattening: that decodes `&lt;`
  (a typed `<@U…>` would become a mention), falls back to the blocks, and
  caps at 16 KiB with `[truncated]` on a new line, which cut a condition off
  a first line padded with wide spaces (review B2-R3-01). `text` is
  authoritative because the composer derives the blocks from it and an API
  sender can make them differ; the blocks never decide. A plan reply goes
  whole or not at all: one without text or over the resume's 10,000
  characters (`MAX_RESUME_ANSWER_CHARS`, shared from the protocol) is
  refused with a notice. A mention-only reply on a pending plan is feedback
  too. A `continue` control on a
  pending plan resumes it with the reply as typed, not the text after
  `continue`, so `continue Confirm plan` is feedback; it resumes as the
  replier the control admitted, never as the requester in a participant's
  place, and the agent's resume authorization decides. For an `ask_user`
  question `continue` is unchanged (review B2-R2-01). The adapter reads the
  suspended tool before it requires text after `continue`, so a bare
  `continue` on a pending plan is feedback too, resumed once; an `ask_user`
  question still refuses it (review B2-R3-05).
- **Broken Docker store (decision 89):** only a check that fails with
  `store-suspect` or `image:<id>` resets; `ENOSPC` and `mount` are
  reported, as the daemon itself doesn't reset for them either.

- **Several repositories:** one sandbox per task holds several checkouts
  (`/workspace/<project-slug>`).
- **In-cluster services:** reached directly by `svc.cluster.local`.
  Services that need credentials fail until per-sandbox secret access
  exists. That's accepted for now; Vault access for sandboxes is planned
  outside this project.
- **Progress:** the existing run status line shows sandbox steps, for
  example "Starting the sandbox (up to 2 min)…" (shown at once, past the
  line's 3 s interval).

### Publication (B3)

Enabled only with `CODING_PUBLISH=on` (and `CODING_MODE=sandbox`). With
`off`, there's no `publish` tool and sandbox mode is B2 byte for byte (the
policy pin is unchanged); with `on`, `publish` is always registered and the
instructions gain a publication section (pinned as `sandbox-publish-1`).
Restored from `79f4c4a` and adapted:

- **What is published:** the checkout's mirror, which is authoritative. A
  hot sandbox's changes are synced into it first; otherwise the tree is
  published without acquiring a sandbox. Every active verification must have
  passed at the mirror's current tree digest. The candidate is captured
  from the mirror under its lock (`SANDBOX_TREE_POLICY`, keyed
  `project-<id>`) and re-checked against the verified digest.
- **First commit:** built on the clone's base commit, fetched from the
  clone's own `.git`, so a target branch that moved since the clone doesn't
  block it.
- **Media:** names from `screenshot`/`record_video`, fetched through the
  daemon before any remote effect (this resumes a suspended sandbox: the
  files live in its `.media`), checked like `upload_project_file` and
  uploaded to the task merge request's project only. An upload GitLab places
  elsewhere is uncertain. Media uploaded before a failed merge request write
  stay on GitLab unattached.
- **Task completion (decision 73):** with `CODING_PUBLISH=on`, the
  sandbox's periodic pass checks hot and suspended sandboxes whose workspace
  has publication intents. Each intent records the channel's GitLab
  assignment. The sweep reads each task merge request with
  `get_merge_request` through the CLI runtime, for the recorded instance
  only, and fetches no secret. It reads each workspace at most once per 10
  minutes, and at most 3 workspaces per pass. Only `merged` or `closed`
  counts as done; anything else, a read error or a changed assignment keeps
  the sandbox. When all are done, the provider's `closeUnlessBusy`
  (try-lock, no registered run, reason `task-complete`) closes it, as
  retention does. A done result is cached for the interval. A merge request
  reopened within it can therefore still lead to a close: the next step
  then starts again from the mirror. Phase C adds "no CI watch is active" at
  the marked hook.
- **Description:** the model's text (redacted, at most 8,000 characters) in
  the bot section; follow-ups replace only that section and keep a title a
  person changed. The agent sends only the section; the tool runtime reads
  the description whole and unredacted and replaces the section in it, so
  a person's text is never cut or rewritten (B3-R1-01, B3-R1-02). The read
  follows no redirect and must still be the open task merge request (project,
  IID, branches, marker, one pair of section markers), and the title is
  set only while it is still the agent's (B3-R2-02 to B3-R2-04). The write
  carries the read's `lock_version`, so GitLab refuses it (409) when a
  person saved in between; the publisher has the runtime read and write
  once more (B3-R2-03, B3-R3-01). GitLab before 19.7 (the deployment's
  19.6.2) has no `lock_version` field and ignores one; there the update is
  sent without it, right after the runtime's read, and a description saved
  after GitLab read it for the runtime and before it applies the update is
  replaced (Premium keeps it in the description history). A present field
  that isn't a number refuses the update (B3-R5-01). B3's chosen support
  floor is GitLab 19.6, the behaviour the T3 fake emulates (B3-R5-02). The read must also show the checkout's
  project as source and target (no fork, B3-R3-03), and the task marker on
  the section's last line (B3-R3-04). A merge request that appears during
  creation goes through the same checked update before anything is
  confirmed (B3-R3-02). Every update carries the section, so the runtime
  always reads and checks first; a title goes only with the title it
  replaces (B3-R4-01). Only an update's 409 (`stale`) is retried
  (B3-R4-02). The live read-back checks the section's footer marker and both
  project IDs (B3-R4-03); a CRLF footer counts (B3-R4-04).

- **Task branch:** `support-agent/<workspace16>`, pushed with
  `--force-with-lease` over the trusted transport.
- **Merge request:** one task merge request per workspace and project. It
  carries the `[task:<workspaceId>]` marker, is found before it's created,
  and is updated on follow-ups. A merged, closed or retargeted task merge
  request stops publication with an explicit state.
- **Durability:**
  - The intent (`publication/<slug>.json`) is written before any remote
    write.
  - A retry after a lost push reuses the same commit.
  - An uncertain outcome is reported and never replayed.
  - Receipts go to `native_agents.publications`: `uncertain` before the
    first remote effect, then `confirmed` (an answer line) or, after a
    definite failure, `failed` (no answer line). A run upserts its receipt
    per project. Any uncertain receipt of the thread refuses later
    publication (`publication_uncertain_do_not_replay`).
- **GitLab writes (contract v7):** `create_merge_request`,
  `update_merge_request` (the title and the agent's section of the
  description, which the tool runtime puts into the description it reads
  whole and unredacted) and `upload_project_file`
  (a PNG or MP4 by its magic bytes, at most 32 MiB), sent over the current
  REST transport on the agent's trusted path only. The CLI runtime refuses
  them unless its own `CODING_PUBLISH` is `on`. A write follows no redirect
  and is never resent; a failed write is `uncertain` unless GitLab answered
  300–499. Notes, issues, pipelines and job retries stay removed. The read
  catalog never offers the writes.
- **Store (migration `0003-publications`):**
  - The seal stays `coding-application@2`.
  - `native_agents.publications` comes back as native migration
    `0003-publications`, with the shape it had before #51. A store
    provisioned before #51 still has the empty table: the migration adopts it
    when its shape matches, recreates it when it is empty and differs, and
    refuses otherwise. There is no `IF NOT EXISTS` and no new output line.
  - The application grants are applied after each migration run, and the
    runtime check requires them unconditionally, like every other table's.
    An image waits until every migration it knows has run.
  - `native_agents.exports` isn't restored.

### Phase C: babysit

Enabled only with `CI_FIX_MAX_ATTEMPTS` above 0 (default 0), which needs
`CODING_PUBLISH=on`. With `0`, nothing below exists: no watch file, no
poller reads, no fix runs, and runs behave as in B3.

- **Watch:** after `publish` confirms, the agent polls the merge request's
  pipeline with the existing GitLab read operations (merge request
  pipelines, jobs, job trace).
- **Fix:** on failure it reads the failing job's log, fixes the code in the
  sandbox (resumed if suspended, recreated from the mirror if closed), runs local
  checks and publishes again to the same task merge request.
- **Stop:** at success, after `CI_FIX_MAX_ATTEMPTS`, when the pipeline needs
  something the sandbox can't do (secrets, deploy jobs), or when a human
  pushes to the branch. It reports in the thread.
- **Durable (decision, 2026-11-28):** the watch state lives in the
  workspace directory (`watch/<slug>.json`), with no schema change. It
  survives agent restarts, and retention skips watched workspaces.
- **Not in scope:** matching the CI jobs before the merge request. The
  pipeline is the gate; local checks are best effort.

**Design (PR C):**

- **The watch file** `workspaces/<id>/watch/<slug>.json`, one per published
  checkout, written atomically. It holds the commit the agent last published
  (`sha`), the task MR (project, IID, host, GitLab assignment), the thread's
  identity (team, installation, channel, root, the requester and the
  requester's message of the run that published; never a token), the fix
  attempts so far, the pipeline a fix was started for, and timestamps. A
  confirmed `publish` writes it, right after the receipt's confirmation: a
  run a person started begins a new watch (attempts 0), a fix run's
  publication keeps the count. An unconfirmed publication writes none.
  Before the push, a pending record (`watch/<slug>.pending`: run, receipt
  key, requester, fix run, push time) is written; the confirmation turns it
  into the watch. After a restart, a pending record becomes the watch only
  when its receipt is confirmed for the commit the journal completed
  (C-R1-04, C-R2-05). The pending record is written inside the
  publication gate; if it can't be, the publication is refused before any
  GitLab write. Only a sure failure removes it; an uncertain outcome (also
  a confirmation whose database answer was lost, which the gate now marks
  uncertain) keeps it for the recovery (C-R3-01). A pending record still
  there, also one of the same run, is never overwritten; such a
  publication is refused until an idle pass resolved it (C-R4-01,
  C-R5-01). The pass handles each checkout on its own, reading its records
  right before acting on them: a failure (a record that can't be read or
  written, say) is kept and logged, the other checkouts, workspaces and the
  task-completion sweep still run, and a checkout whose pending record
  can't be resolved isn't judged (C-R5-02, C-R6-01, C-R6-02). A report
  that fails before its notice was admitted keeps the saved end for the
  next pass, up to 48 hours after the last publication; a refusal drops it
  (C-R6-03), a follow-up that took the thread meanwhile doesn't (C-R7-03).
  A saved end is reported before anything else of its checkout, and a
  publication waits for it (C-R7-02). Lookups read only their checkout's
  records (C-R7-01). A fix run suspended on a question waits also
  before its notice is posted (C-R8-01), and no fix run is admitted while
  the current owner's answer awaits presentation (C-R8-02). An answer stuck
  half-sent (`uncertain` after a crash mid-send) kept fix runs out of that
  thread until the watch expired after 24 hours; since the C-R8-02
  follow-up it ends the watch at once (`delivery_unknown`, see "C-R8-02
  follow-up: an unknown answer delivery ends the watch"). Fix admission also
  refuses while the owner holds a suspended question, posted or not
  (C-R9-03); a question withdrawn with the failure notice no longer holds
  the watch (C-R9-02). A fix run needs the channel's current GitLab
  assignment to be the watch's, at admission under the task lock, before
  it runs and with every authority check of the run, in the settings that
  check read, so job logs never reach a run under settings that lost them
  (C-R9-01, C-R10-01). A watch that ends while its fix run holds a
  question withdraws the question (`notice:failure`, said in the report),
  and a withdrawn question no longer holds the thread: the next message
  starts a new request, also after a settings change withdrew a posted
  question. A fix-run question its watch can't serve is never posted
  (C-R10-02). Only the ending watch's own fix run is withdrawn (C-R11-01).
  A saved end makes the watch serve no fix run, the presentation honours a
  recorded withdrawal, and the withdrawal claims the question's notice
  before it records itself, so a presentation racing it either posted the
  question first or posts nothing (C-R11-02). The presentation of a fix
  run's question, from its notice to the send, and the withdrawal hold the
  run's notice lock (a Postgres advisory lock), so the question goes before
  the report that withdraws it or not at all (C-R12-01); the withdrawal's
  claim and `notice:failure` are one statement, so no reader sees the claim
  alone (C-R12-02). A read error of a watch, pending record or
  the journal keeps them for the next pass; only content that fails
  validation is damage (C-R4-02). The end is saved in the
  file before its report (C-R2-06); its key names the watch by its start
  and commit, so a later watch of the same commit reports its own end
  (C-R3-02). Checkout names up to 224 characters (C-R2-04).
  A watch or pending record protects the workspace for 24 hours from its
  last write: retention keeps the workspace without closing its sandbox,
  and the Kubernetes provider's park TTL and parked limit skip it, checked
  again under the workspace's lock (C-R3-03, C-R3-04). An older one has
  expired, also one a rollback to `CI_FIX_MAX_ATTEMPTS=0` left behind
  (C-R3-05).
  A pass changes or removes the file only while no run of the workspace
  is active and the file still holds the generation (commit, publication
  time, attempts, fix) the pass read (review C-R1-01).
- **The poller** runs in the sandbox lifecycle's minute pass, before the
  task-completion sweep. It skips a workspace with an active run. Per
  watch it reads, through the GitLab assignment the publication recorded,
  checked as the task-completion sweep checks it:
  1. `get_merge_request`: merged or closed ends the watch. A head other
     than `sha` that the agent published in this watch waits (GitLab is
     catching up); any other is a person's push and ends it.
  2. `get_merge_request_pipelines`: the newest pipeline for `sha`, or a
     merged-results or merge-train pipeline (ref `/merge` or `/train`)
     created since the publication began, before its push (C-R1-05). None
     yet waits; none 30 minutes after the publication ends the watch.
     `created`, `waiting_for_resource`, `preparing`, `pending`, `running`
     and `scheduled` wait; `success` ends it; `canceled`, `skipped` and
     `manual` end it (a person's or a manual job's turn); `failed` goes on.
  3. `get_pipeline_jobs` (pages of 50, at most 500 jobs, a page with rows
     left out waits; C-R1-06, C-R2-03) and `get_job` for each failed job
     that may not fail: a `failure_reason` other than `script_failure`, or a job in a
     stage or with a name that deploys or releases, is unfixable and ends
     the watch. Otherwise, with attempts left, `get_job_trace` (tail) of at
     most three failed jobs feeds the fix run.
     All of these exist in GitLab 19.6 and need nothing newer.
- **A fix run** is a run in the thread that the agent starts: admitted like
  a follow-up of the requester of the run that published, under that
  requester's current authority (installation, channel membership, the
  request message still exists), with the event ID
  `ci-fix:<slug>:<pipeline>`. The admission is idempotent: one pipeline
  gets at most one fix run, also across a restart, because the attempt and
  the pipeline are saved before the admission. A thread that is busy (a run
  holds the task, a question is posted, the agent is full or closing) waits
  for the next pass, which judges the pipelines again (C-R1-08); any other
  refusal ends the watch. The admission checks the watch's generation
  again under the task lock (C-R2-02). A run is a fix run by its event ID (durable,
  also after a question or a restart), and its `publish` takes only the
  watched checkout (C-R1-02, C-R1-03). The
  prompt names the merge request, the pipeline and the failed jobs, with
  the log tails as untrusted data. The run uses the thread's confirmed plan
  and the normal sandbox tools; `publish` updates the same task MR through
  B3's checked update. The agent presents the run's answer in the thread
  itself. While the fix run waits on a question, the watch waits; a fix run
  that ended without a new publication ends the watch ("nothing was
  published").
- **Suspended while the pipeline runs (section 8b):** when a run of a
  watched workspace ends and the watch is waiting, the sandbox is suspended
  at once (try-lock; a busy workspace or a full parked limit leaves it to
  the idle sweep). The shared static sandbox is suspended only while no
  other workspace used it since its last suspend; acquisitions wait for a
  suspend in progress (C-R1-07). The next fix run resumes it, or recreates it from the
  mirror after a close.
- **The end of a watch:** the file is removed and the thread gets one
  report (passed, max attempts, unfixable job, a person's push, merged or
  closed, no pipeline, expired, nothing published), sent once as a notice of
  the last run and never retried. Every report says "The CI watch ends"
  (C-R1-09). Then the task-completion check of section
  8b runs for that workspace at once.
- **Restart and expiry:** watch files survive a restart, and the first pass
  continues them. A watch whose last publication is older than 24 hours
  ends ("expired"), and so does one whose MR is merged or closed.
- **The sweeps:** retention already skips a workspace with a watch file
  (A4). The task-completion sweep treats a workspace with a watch as busy,
  also under the close lock.

### PR C follow-up: the watch's open items

Status: Done (merged as `06fdb68`,
[#136](https://github.com/fooku18/Support-Bot/pull/136)). Scope: C-R4-03
only (Jakob's decision after review round 5); the C-R8-02 side effect
moved to its own follow-up.

- **C-R4-03, the expiry report and retention.** While the poller is on
  (`CI_FIX_MAX_ATTEMPTS` above 0), retention keeps a workspace with a watch
  or pending record (`watchPolled`): only the poller
  removes a record, once it reported the watch's end or gave up (a report
  that failed before admission is retried until 48 hours after the last
  publication; an unreadable record is removed; a pending one is resolved).
  So a watch that expired before a retention pass, also during a stop
  longer than 48 hours, keeps its chance to send its one `expired` report
  (the poller's 48-hour retry policy for a failing report is unchanged).
  For that, the poller runs on every pass, also while the sandbox
  lifecycle can't start (a fix admission then answers busy,
  `sandbox_unavailable`); a pending record whose run ID isn't a UUID, or
  whose project path holds a control character, is damaged (parsing
  rejects it) and removed before the receipt, the publication journal or a
  log line sees it; only a valid checkout's record is kept past 24 hours,
  and any other file in `watch/` (the poller never removes it; an
  interrupted write's, say) keeps the workspace for 24 hours. Retention
  ages each entry by its own last write (`lstat`), not a symbolic link's
  target.
  - **Who writes `watch/`.** Only the agent service. It lives in the
    agent's store (`workspaces/<id>/watch/`, next to `checkouts/`); a
    coding run's sandbox gets only its own volume (`/workspace`, Compose
    `native-sandbox`, Kubernetes the workspace's claim) and receives
    checkouts through the daemon, so it can't write there. An operator
    whose pod template mounts the agent store into the sandbox would
    change that; the reference templates don't (round 5's answer).
  - **Backstop (Jakob's decision after reduced round 2).** Retention
    removes a watched workspace once its watch or pending record was last
    written more than `WATCH_RETENTION_BACKSTOP_MS` (7 days) ago, whatever
    its state. Accepted gap: no `expired` report after a stop of the agent
    or a stuck poller longer than 7 days. It bounds workspaces a record
    the poller can't remove would keep (a case no review found), as long
    as retention itself can read the record's last-write time: when
    retention can't list `watch/` or stat a record, it keeps the workspace
    (`unreadable`), as before. A record exactly 7 days old still keeps
    it.
  - With the poller off (a rollback), 24 hours as before. The park TTL
    and the parked limit are unchanged.
- **The C-R8-02 side effect: out of #136.** #136 first also let a fix run
  follow an `uncertain` answer once no post of it could still show (an
  authority check before every answer post, a Slack app report of
  deliveries under way, row locks in fix admission). Five review rounds
  each found a further way a post could still show after admission; all
  were fixed, the last one (`e77392b`) unreviewed. Jakob decided to split:
  - #136 keeps C-R4-03 only. The C-R8-02 work was removed with new
    commits (the review history stays in the branch); it is kept for
    reference on `wip/c-r8-02-design` (`e77392b`, no PR).
  - Until its follow-up, a crash mid-send keeps the behaviour accepted
    under PR C: the `uncertain` answer keeps fix runs out of the thread
    for as long as the watch lasts; the watch still ends as usual, else
    it expires after 24 hours and reports `expired`.
  - The follow-up (option B, Jakob's choice): on an `uncertain` answer
    the watch ends at once and reports that the answer's delivery is
    unknown and CI fixes have stopped. No Slack app change. See "C-R8-02
    follow-up: an unknown answer delivery ends the watch".
- **Reviews.** Rounds 1 to 5 on the two-item PR: C-R4-03 was found
  correct in round 1; all findings concerned C-R8-02 (F-R1-01 to
  F-R5-01, all fixed on `wip/c-r8-02-design`). The reduced diff gets its
  own rounds (at most 2):
  - Round 1 (`1c10192`, changes requested): G-R1-01 (major): the 48-hour
    bound let retention remove an unreported watch after a stop longer
    than 48 hours, when retention ran before the poller. Retention now
    keeps any record while the poller is on. G-R1-02 (minor, fixed): the
    docs' `uncertain` sentence now says the watch still ends as usual.
  - Round 2 (`37b9950`, changes requested; G-R1-01 and G-R1-02 confirmed
    fixed), three majors on records kept forever, all fixed:
    - G-R2-01: with the sandbox lifecycle unable to start (RBAC denied),
      the poller never ran. Its pass now runs then too (watch only); fix
      admission answers busy.
    - G-R2-02: a stray `watch/.backup.json` kept its workspace forever.
      Only a valid checkout's record is kept past 24 hours.
    - G-R2-03: a damaged pending record with a non-UUID run ID failed the
      receipt query on every pass. The receipt hook answers none, so the
      record goes.
  - Then Jakob decided the 7-day backstop above, and one more round
    (reduced round 3) on that head.
  - Round 3 (`255d8da`, changes requested; G-R2-01, G-R2-02 and the
    backstop confirmed), all fixed:
    - G-R3-01 (major): the receipt guard's `/^[a-f0-9-]{36}$/` accepted
      `a…a`, which Postgres rejects as a UUID. It checks the canonical
      8-4-4-4-12 form now.
    - G-R3-02 (major): at exactly 7 days retention could take a record
      before the poller's pass. The backstop takes a record only once it
      is more than 7 days old.
    - G-R3-03 (minor, fixed): the backstop's wording above, for records
      retention can't read.
  - Round 4 (`88098ad`, the one more round the orchestrator approved;
    changes requested; G-R3-02, G-R3-03 and the inclusive 7-day bound
    confirmed), three narrow majors, all fixed:
    - G-R4-01: after the receipt guard, `recover()` still read the
      publication journal for a malformed run ID; an unreadable journal
      kept the record and blocked the checkout's older watch. Parsing now
      rejects a non-UUID run ID, so the damaged-record branch removes it
      first. The test fixtures use UUID run IDs.
    - G-R4-02: the same path logged the malformed run ID verbatim (a
      newline could forge a log line). It never reaches a log now.
    - G-R4-03: a file in `watch/` with another suffix (`app.json.writing`)
      counted for nothing. Every file there keeps the workspace 24 hours.
  - Round 5 (`6f04fdd`, the last round Jakob allowed, whatever it found;
    changes requested; G-R4-01 to G-R4-03 confirmed fixed; no path in
    normal operation or after a restart where retention removes a
    workspace with an agent-written watch within the 7-day bound). Two
    majors, both reachable only with a damaged or crafted entry in
    `watch/` (which only the agent service writes), both small and fixed
    after round 5, **unreviewed**:
    - G-R5-01: retention aged an entry with `stat`, which follows a
      symbolic link: a new link to an old valid watch, or a new dangling
      link, kept nothing. It uses `lstat` now.
    - G-R5-02: a pending record with a UUID run ID and a NUL in its
      project passed parsing; Postgres rejected the receipt query on every
      pass, so the checkout's older watch never reported. Parsing rejects
      a project path with a control character now.
  - No further review round (Jakob's decision); no known gap is left
    open from round 5.
- **Verification.**
  - T0–T2 pass at every head. T3 passed at `d265299` and on every later
    head through `e77392b`: `sandbox` 31 (the watch run as GitLab 19.6),
    `application` 83, `tools` 19, `backup` 18, `settings` 2, `telemetry` 8.
  - The reduced head `1c10192`: T0–T2 pass. Every later head: T0–T2 and
    T3 pass (`tools` 21 since the merge of `main`'s #134).
  - The final head `c65f38e` (`4046bd3`, the round 5 fixes, merged with
    `main` `a9536bf`): T0–T2 pass; T3 passes on images `c-c65f38e`:
    `sandbox` 31 (the watch run as GitLab 19.6), `application` 83,
    `tools` 21, `backup` 18, `settings` 2, `telemetry` 8.
  - T5 `coding-babysit` passes on the head (images `c-c65f38e`, 274 s,
    evidence `native-live/4402a7c9-f48c-4806-bd93-e8bfe4f95ddd`) and on
    the `main` baseline (`main-2cffe78ffaac`, `main` `2cffe78`, which
    differs from `a9536bf` only in a plan; 276 s, evidence
    `native-live/68c7f237-71b2-4f2f-b317-251c05035ed3`): the same
    attempts, fix run and watch report. The only other difference is
    timing: the baseline's driver once saw an inspection refused
    (`stale_owner`) while a run took the thread. No Slack 429.
  - Before that, T5 was blocked: since `main`'s #134 (`038cee3`) the
    stack needs `NATIVE_MCP_SUBNET` and `NATIVE_MCP_ADMIN_SUBNET`. With
    Jakob's one-off OK they were added to the test instance's settings as
    `172.30.13.0/24` and `172.30.14.0/24` (checked against the Docker
    networks and host routes). The instance rests stopped on
    `main-cfb0e7da6c97`, coding off, gateway mode.

### C-R8-02 follow-up: an unknown answer delivery ends the watch

Status: In progress (branch `fix/ci-watch-delivery-unknown`, draft PR
[#141](https://github.com/fooku18/Support-Bot/pull/141)).
Scope: the C-R8-02 side effect only, as option B (Jakob's decision).

- **Departure from the original goal (Jakob's decision).** The PR C
  follow-up first meant to admit fix runs again after a crash mid-send.
  Option B instead stops CI fixes for that watch: an `uncertain` answer
  may or may not have reached Slack and is never sent again, so no fix run
  may follow it, and the requester learns at once instead of after a
  24-hour `expired`.
- **Change.** Under the thread's task lock, fix admission reads the
  current owner's delivery (one per run: its answer).
  - `retained`: busy (`answer_presentation_pending`), as before; the next
    pass tries again.
  - `uncertain` while a send of the answer is under way in the agent:
    busy as well. A send marks the delivery `uncertain` before it calls
    Slack; the delivery tracks this process's sends per run from the
    moment one takes the `retained` answer, and the admission watches the
    owner's run while it reads the row: a send of it under way then, or a
    claim of the answer in flight then or issued meanwhile that takes it
    (awaited), keeps it busy (H-R1-01). Another run's send (H-R2-01), or a
    presentation that finds the answer taken already (a `status` mention,
    H-R3-01), does not. One agent process holds the store (the
    bootstrap lease), so after a restart no send is under way.
  - `uncertain` otherwise (the send ended unconfirmed, or the agent
    stopped mid-send): refused as `answer_delivery_unknown`; `startFix` answers
    `delivery_unknown`, and the watch ends at once with the reason
    `delivery_unknown`: one end report, "The delivery of the answer for
    task merge request !<iid> is unknown, so CI fixes have stopped. The CI
    watch ends.", no fix run, the record removed. Like every end, the
    report is one logical end with at most one send: once admitted it is
    never sent again, so a stop between its admission and the send loses
    it (C-R6-03; accepted by Jakob as a known gap, open item below).
  - No Slack app change, no schema change, no new route. The reference
    design on `wip/c-r8-02-design` is not restored.
- **Files.** `apps/agent/src/application/agent-service.ts` (the
  admission's delivery check and `startFix`),
  `apps/agent/src/application/agent-delivery.ts` (the sends under way),
  `apps/agent/src/application/bindings/ci-watch.ts` (`FixAdmission`
  `delivery_unknown`, the end), `docs/sandbox.md` (fix admission).
- **Tests.** `ci-watch.test.ts`: an unknown delivery ends the watch with
  exactly one `delivery_unknown` report, no fix run, the record removed,
  nothing on a later pass; a `retained` answer keeps it waiting (a guard:
  unchanged behaviour). `sandbox-service.test.ts`: the admission reads the
  current owner's delivery; `retained` is busy, `uncertain` answers
  `delivery_unknown`, and neither admits a request; real sends through
  `deliver`: a send under way, one under way at the start that ends
  during the read, a claim in flight at the start, and a claim issued
  during the read that is still in flight keep it busy, while a
  presentation of an answer already `uncertain` (no send) and another
  run's send do not (each check fails the test without it); an end report admitted before a
  stop is not sent again (a guard of the at-most-once contract). The
  behaviour tests fail on `main` (`06fdb68`), the send-window test on
  `d377a56`, `d088cf5` and `7a50f54`.
- **Reviews** (at most 3 rounds):
  - Round 1 (`d377a56`, changes requested), two majors:
    - H-R1-01 (normal operation): a send marks the answer `uncertain`
      before it calls Slack, so admission during a healthy send ended the
      watch. Fixed: a send under way keeps the admission busy.
    - H-R1-02 (crash or restart): an end report admitted but not sent
      before a stop is lost, also for this end. The existing contract of
      every end (C-R6-03), fixed as the reviewer offered: documented (one
      end, at most one send) and tested; a durable resend is an open item.
  - Round 2 (`d088cf5`, changes requested; H-R1-01 resolved, H-R1-02's
    resolution accepted), one major:
    - H-R2-01 (normal operation): the count of started sends was the
      process's, so another thread's send during the read kept an unknown
      answer's watch alive. Fixed: the admission watches only the owner's
      run.
  - Round 3 (`7a50f54`, changes requested; H-R2-01 resolved), one major:
    - H-R3-01 (normal operation): a `status` mention's presentation of an
      answer already `uncertain` counted as a send, though it takes
      nothing and sends nothing, so it kept an unknown answer's watch
      alive. Fixed: a send counts only once it takes the `retained`
      answer; a claim in flight is awaited.
  - Round 4 (`77a7117`, the one more round the orchestrator approved):
    approve, no findings; H-R3-01 resolved, H-R1-02 the agreed open item.
- **Verification** (final head `77a7117`; later commits change only this
  plan):
  - T0–T2 pass; CI passes.
  - T3 on images `c-77a7117`: `sandbox` 31 (the watch run as GitLab 19.6),
    `application` 90.
  - T5 `coding-babysit` passes on the head (`c-77a7117`, 209 s, evidence
    `native-live/a5dc0b50-396b-4ec0-86a3-25efe2f1000b`) and on the `main`
    baseline (`main-06fdb68d1973`, 275 s, evidence
    `native-live/e9515623-d651-400e-8419-616e9cbd0355`): the same
    attempts, one fix run and the watch passed on both; no Slack 429. The
    live scenario's watch passes, so it doesn't reach `delivery_unknown`
    (a crash mid-send); only the unit tests prove that end.
  - The test instance rests stopped on `main-cfb0e7da6c97`, coding off,
    gateway mode.

### Sandbox provider and lifecycle

One sandbox per task (one Slack thread's workspace), kept until the task is
complete. Between runs it is suspended, so checkouts, git-ignored setup files,
`node_modules`, build output and the Docker data root survive. This is the
agent-sandbox `Sandbox` model (`operatingMode: Suspended`, the volume kept
until deletion), implemented on raw pods with namespace RBAC, so v2 stays a
provider swap.

```ts
interface SandboxProvider {
  acquire(workspaceId: string, signal: AbortSignal): Promise<SandboxHandle>; // resume or create
  suspend(workspaceId: string): Promise<void>; // pod deleted, claim kept
  close(workspaceId: string): Promise<void>; // pod, then claim deleted
  reconcile(): Promise<void>; // adopt, finish transitions, reap own orphans
}
```

The implementations are `kubernetes-pods` (v1), `kubernetes-claims` (v2),
`static` (one fixed endpoint, for the Compose test instance and T3) and `fake`
(in-process, for T0–T2).

**Objects.** Per workspace, a claim `sandbox-ws-<workspace16>` from the
deployment's `pvc.yaml` (20Gi in the reference deployment) and a pod
`sandbox-<workspace16>` from its `pod.yaml` that mounts it as the volume
`workspace`. `<workspace16>` is the first 16 hex characters of the workspace
id. The agent sets both names (dropping `generateName`), the labels
`support-agent/sandbox: "true"`, `support-agent/sandbox-owner` and
`support-agent/workspace` on both objects, the claim name, the image and
`SANDBOX_TOKEN`.

**Record.** `workspaces/<id>/sandbox.json` on the persistent agent store holds
the pod and claim names and UIDs, the owner, the daemon token, the state, an
`intent` (`acquiring`, `suspending`, `closing`), `lastStepAt`, `suspendedAt`,
`scheduleTimeouts`, `dockerResetFailures` and the UID of the pod it last
counted. An intent is persisted before its first mutation and cleared after
its last, so a restarted agent can finish it. The daemon token is generated at
the first create and kept until close.

| State         | Objects             | Leaves by                                                                                                            |
| ------------- | ------------------- | -------------------------------------------------------------------------------------------------------------------- |
| none          | –                   | the first sandbox step of a confirmed plan → hot                                                                     |
| **hot**       | pod running + claim | `SANDBOX_IDLE_TTL_SECONDS` without a step, a phase C pipeline wait or a cancel → suspended; task completion → closed |
| **suspended** | claim only          | the next sandbox step in the thread → hot (resume); task completion → closed                                         |
| **closed**    | –                   | a new sandbox step starts again from the mirror                                                                      |

- **Task completion:** all of the workspace's task merge requests are merged
  or closed (B3's sweep and the end of a phase C watch),
  `SANDBOX_PARK_TTL_DAYS` after `suspendedAt`, workspace retention (which
  closes before it deletes), or the parked limit (`SANDBOX_MAX_PARKED`, least
  recently used first).
- **Limits:** `SANDBOX_MAX` counts running pods; beyond it the task answers
  that all sandboxes are busy. Both limits also count the slots other
  workspaces reserved in the process: an acquire reserves a running slot
  before it creates its claim and pod (until it ends; running admissions,
  each a pod list, a count and the reservation, run one at a time across
  workspaces, and a pod this process created counts by name until a pod
  list sent after its create's answer takes over, so a list that missed it
  never meets its acquire's released reservation: review B1-R2-02), a suspend a parked
  slot before it deletes the pod (until it ends; with only suspends in
  flight over the limit, it waits for them and then closes the least
  recently used), so concurrent workspaces can't both take the last slot.
- **Parked admission** (review B1-R2-03): a parked slot is reserved only
  once the parked claims (suspended records, also while being closed, and
  interrupted suspends; a resume in flight keeps its parked slot until it
  succeeds or its claim is gone, as a failed resume leaves the claim parked:
  review B1-R3-01) plus the suspends in flight leave room after the closes
  actually done. A busy
  parked sandbox is never closed, and nothing more is closed while another
  close of a parked sandbox runs. If no parked sandbox can be closed, a
  suspend waits up to `SANDBOX_READY_TIMEOUT_SECONDS` (a busy parked
  sandbox is usually being resumed or closed) and then **stays hot**: it
  fails with `busy`, the record unchanged, and the idle sweep suspends it
  later. Decision, from section 8b: the parked limit closes the _least_
  recently used parked sandbox, and the suspending one is the most recently
  used, so closing it instead would invert the rule; a cancel suspends so
  that a "try again" resumes warm (decision 85), which closing would lose;
  and a hot sandbox keeps the claims within `SANDBOX_MAX +
SANDBOX_MAX_PARKED` (its claim counts under `SANDBOX_MAX`, and the pod's
  4 h deadline bounds the hot period). The idle sweep doesn't wait: it
  takes the longest idle first, locks it and checks it is still idle before
  it closes anything for it, and without room leaves it hot until its next
  pass; not even a suspend in flight is waited for (review B1-R3-05). An
  explicit suspend's waits, for suspends in flight too, end by its
  admission deadline. A hot pod past its idle TTL found on start is parked
  the same way.
  A loss that leaves a kept claim (a failed acquire, a dead pod) is marked
  suspended without this admission, as section 8b requires; the periodic
  parked-limit pass closes any excess.
- **Serialization:** one lifecycle lock per workspace covers acquire, suspend
  and close; a run holds it for its whole duration. Sweepers only try-lock and
  skip a busy workspace.
- **Identity:** an existing pod or claim is used only if its owner and
  workspace labels equal the record's; a record of another owner is refused
  before any mutation. Deletes carry the recorded UID as a
  precondition.
- **Reconcile** (on start, before each acquire, and for stale intents): the
  record and the objects found by their names decide the action. An intent
  takes precedence over the stable state; a terminating claim is handled pod
  first; own-owner objects without a record are reaped. A deploy never loses
  a sandbox.
- **Inventory** (review B1-R2-01): reaping needs proof that the store holds
  every record, because an unmounted volume leaves an empty mountpoint that
  looks like a new store. The start pass writes `workspaces/.inventory` only
  while the cluster holds no object of the owner (a new deployment); without
  the marker and with own objects it deletes nothing without a record and
  logs `sandbox reap stopped`, and an acquire refuses to reap its
  workspace's record-less objects. An unlisted store, an unreadable record
  or a record changed since the listing (re-read under the lock, and the
  inventory checked again right before each orphan delete) never leads to a
  delete. Residual: a container whose unmounted mountpoint keeps its
  writable layer across restarts could carry a marker written there while
  the cluster was empty.
- **Resume:** a new pod on the existing claim. The daemon resets dockerd's
  network state on every start and reports its tree digests; the agent waits
  for them and compares them with the mirror before the first step.
- **Loss** (never mixed up): `scheduleTimeout` (scheduling or the workspace
  volume; the second consecutive one closes and rebuilds from the mirror),
  `startFailure` (image or runtime; the claim is kept; a pod with a node
  assigned is classified by its current state, so an earlier
  `FailedScheduling` doesn't count), `podLost` (the
  container started, then failed; the claim is kept; a second consecutive
  `docker-reset-failed` closes) and `claimLost` (close, start from the
  mirror, say what was lost).
- **Last use:** every acquire sets the claim annotation
  `support-agent/last-used` before it creates the pod, and every suspend sets
  it after the pod is gone, for the deployment's backstop. Both merge patches
  carry the recorded claim UID as `metadata.uid`, so a claim that replaced
  ours under the same name is never touched (the acquire treats it as
  `claimLost`). They carry no resource version: the backstop's delete has
  UID and resource-version preconditions, so the agreed outcomes (404,
  a terminating claim, 403) stay as they are, and an unrelated status update
  of the claim can't fail an acquire.
- **Leaving sandbox mode:** without a provider, retention skips workspaces
  whose sandbox record is hot, suspended or has an intent, until a later start
  in sandbox mode reconciles them.

**Implementation (B1).** `apps/agent/src/infrastructure/sandbox/`:
`templates.ts` (validation and rendering), `kube-client.ts` (the API calls
over `node:https`, no client library), `daemon-client.ts` (`/v1/health`,
`/v1/workspace`), `records.ts` (the record store under a root directory, so
`sandbox-check` can use a temp dir, and the per-workspace lock),
`decisions.ts` (the pure rules: reconcile row, Ready-timeout loss case,
Docker reset count), `kubernetes-pods.ts` and `static-provider.ts`. The
settings and the provider factory are `bootstrap/sandbox-configuration.ts`.
Decisions taken while implementing:

- The `support-agent/workspace` label holds `<workspace16>`: a workspace id
  has 64 characters and a label value at most 63.
- The record also keeps `intentAt` (for the stale-intent pass), `claimUsed`
  (whether a lost claim held data) and `loss` (what a closing loss cost; the
  next acquire reports it once).
- A foreign object (other owner or workspace) under a deterministic name
  counts as absent and is never deleted; a create that runs into it fails
  naming it.
- A loss that closes during an acquire (the second `scheduleTimeout`, the
  second Docker reset failure, a lost claim that held data) rebuilds once in
  the same acquire: a new claim and a new pod. A new claim that never bound
  closes without a rebuild.
- A Failed pod before its container started with a kubelet admission reason
  (`OutOfcpu`, `NodeAffinity`, …) or a 5xx/429 on the pod create is the
  transient case that gets the one recreate.
- A suspended record without intent whose pod runs (nothing creates one)
  has the pod deleted.
- The `SelfSubjectAccessReview` check asks for `create`, `get`, `list`,
  `delete` on pods, the same plus `patch` on persistentvolumeclaims, and
  `list` on events.

### Agent storage (`NATIVE_CODING_STORE`)

Each Slack thread has one workspace (`workspaces/<id>/`, the id derived
from the task key). It holds:

- the mirror checkouts and `checkouts.json`, the checkout and verification
  records;
- the mirror's state under `mirror/`: per checkout the last accepted
  digest, the touched paths' base (`mirror/<slug>/base/`) and a batch in
  flight with its journal, and `mirror/claim.json`, the claim the mirror
  was last uploaded to (a different claim means the sandbox was lost);
- explore's own clones under `explore/`, which last for one run and never
  touch or show the mirror (PR A);
- the publication intents (`publication/<slug>.json`), which must survive
  restarts: an uncertain publication is reconciled from its intent and
  never replayed.

The plan adds:

- **Persistence:** the store must outlive agent restarts. Every deploy
  restarts the agent, and follow-ups in the same thread and phase C fixes
  reuse the workspace. It's a persistent volume, not a pod-scoped one.
- **Retention:** a workspace directory is deleted after
  `CODING_WORKSPACE_TTL_DAYS` without a run in its thread. Never while a
  sandbox, an unresolved publication intent or a phase C watch
  (`watch/<slug>.json`) is active. Publication receipts in Postgres stay.
- **Size:** the mirror holds only files git tracks. `node_modules`, build
  output and Docker data stay in the sandbox's own volume, so a workspace
  is typically tens of MB per repository.

### Sandbox daemon (`apps/sandbox`)

A Node HTTP server, PID 1 of the sandbox image:

- **Auth:** each request carries the per-sandbox bearer token, which the
  agent generates and passes as pod env.
- **Endpoints:**
  - `GET /v1/health` returns `{ protocol, version, revision }`. The agent
    refuses a protocol mismatch and logs a revision mismatch.
  - `PUT /v1/checkouts/<slug>/tree` uploads a tree-v2 stream.
  - Files: read, write, edit, list, grep and stat on the working copy.
  - Exec, processes and `wait_for_port`, all start-then-poll.
  - `GET /v1/checkouts/<slug>/changes`, plus the bytes of the changed files,
    for the mirror.
  - `POST /v1/screenshot`, through Playwright.
- **Process environment:**
  - The environment is fixed: `PATH`, `HOME=/workspace/.home`,
    `TMPDIR=/workspace/.tmp`, `LANG`, and the proxy settings.
  - Each command gets its own process group, and the whole group is killed
    on timeout or abort.
- **Docker:**
  - The daemon starts `dockerd --iptables=false --ip6tables=false`, with
    its data root on the workspace volume.
  - Registry credentials come from the mounted Docker config.
  - A sentinel image and its running container keep a healthy store from
    ever listing no image; a `docker events` watch restores them.
  - After an unclean stop a positive-evidence integrity check runs; an
    empty store only marks the store suspect. A failed dockerd start or a
    failed check resets the data root through a persisted record, keeping
    named volumes; a failed reset exits with `docker-reset-failed` in the
    termination message.
  - Commands get a `docker` shim first in `PATH` (`--network host`, the
    git dependencies, `GIT_SSH_COMMAND`) and run with `bash -c`, so no
    profile resets `PATH`.
  - Details and the image contract test's list: `apps/sandbox/README.md`.
- **Bounds:** output, file counts and sizes are bounded with the same
  `TransferPolicy` as the agent.
- **Long requests:** no request may be silent for 5 minutes or more.
  - Long operations are start-then-poll: `POST` returns an operation id at
    once, and `GET` returns the status and the output so far.
  - Streams such as uploads or logs send headers immediately and at least
    one byte every 30 s.
- **Keep-alive:** the daemon's server `keepAliveTimeout` is 310 s, above
  Envoy's 300 s idle time for upstream connections. That avoids a 503 race
  when Envoy reuses a connection the daemon just closed.
- **Headers:** the daemon ignores sidecar-added headers such as
  `x-envoy-peer-metadata`.

### Shared tree transfer (`apps/tree-transfer`)

- **Source:** `79f4c4a:apps/agent/src/domain/publication/transfer.ts`,
  restored into a library workspace under `apps/*`. The root workspace
  pattern already covers it.
- **Users:** the daemon and `sandbox-check` (B1), and the agent (B2).
- **Golden test:** pins `manifestDigest`, `canonicalManifestJson` and the
  encoded stream bytes for a fixture tree. The expected values are
  generated from `79f4c4a`, so the test proves the restore is faithful and
  the wire format is stable.

### Image and pinning

- **Build target:** a `sandbox` target in `deploy/Dockerfile` on Ubuntu
  24.04 LTS, pinned by digest (Node and npm copied from the runtime's pinned
  Node base, with `libatomic1`). It adds:
  - Docker Engine, containerd, Compose v2 and buildx from Docker's apt
    repository at pinned versions; go-task 3.54 (checksum-verified);
  - git, jq, iproute2, util-linux, procps, ffmpeg with libx264 and
    ca-certificates; no ssh client;
  - Playwright Chromium only (the headless shell and Playwright's ffmpeg)
    with its system packages, at the version `playwright-core` pins;
  - the daemon bundle, the sentinel tar (built without Docker) and tini as
    PID 1;
  - `TMPDIR=/workspace/.tmp` on the claim for commands; `/tmp` stays a
    plain directory (the first gVisor qualification refused a `/tmp`
    link): a template may mount the claim's `.tmp` or a disk-backed volume
    there, otherwise runsc mounts its own memory-backed tmpfs. The daemon
    empties `.tmp` in place, so such a mount stays valid; `SANDBOX_RUNC_COMPAT=1` lets it run nested
    containers under runc (contract test, Compose test host).
    Details: [the sandbox docs](../docs/sandbox.md#the-sandbox-image).
- **Publishing:** `publish-runtime-image.yml` builds and qualifies **both**
  images on every run. It publishes neither unless both pass, then pushes
  both with the same tags (`sha-<full commit>`, plus `main` on the default
  branch) and the label `org.opencontainers.image.revision=<commit>`.
  - It runs on the same pushes, tags and `workflow_dispatch` as today. A
    branch dispatch publishes `sha-` tags only.
  - It reuses an existing `sha-` build for each image independently.
  - The sandbox package is public.
  - **Both or neither:** every run that publishes publishes both images. A
    failed qualification of either image publishes neither, so `main` never
    has one image without the other.
  - **Same commit:** both images carry the same
    `org.opencontainers.image.revision` label and the same
    `sha-<full commit>` tag.
  - **`main` tags** (reviews B1-R1-11, B1-R2-10): a separate promote job,
    serialized across commits by one concurrency group. It first writes
    the promotion record, the runtime repository's tag `main-pair`: a
    one-file image built with OCI media types whose manifest is annotated
    with the commit and both digests (not an index over the Docker-typed
    runtime manifest, which can't carry annotations; first `main` run).
    One tag write, so readers see the old or the new pair; it is the
    single source of "the current main pair" and moves forward only
    (`git merge-base --is-ancestor`). A failed record write moves nothing.
    The last arrival takes GitHub's one pending slot, so each promotion
    reconciles to the newest qualified pair (review B1-R2-11): it fetches
    `main` and promotes the newest first-parent commit, down to its own,
    whose `sha-` pair is published in both repositories.
    Both `main` tags then follow it with bounded retries and a check. If
    the second cannot move, the first moves back to its previous digest,
    so the tags stay an older pair; the job fails and names the record and
    both tags. Consumers pin by digest.
- **Deployment pin:** a deployment script pins both images by digest to
  builds of the same commit. The deployment's pins check compares the two
  revision labels.
- **Release tags:** not used. Nothing depends on them. A rollback pins the
  previous digest pair.
- **Size:** about 600 MB to pull, 1.6 GB unpacked (Docker, Chromium with
  Mesa's LLVM for `libgbm`, ffmpeg and Node are most of it). The second
  spike pulled a comparable 793 MB image in 25 s on a cold node.

### Pod template (owned by the deployment)

The deployment repo owns the template. Its shape:

- **Runtime:** the gVisor RuntimeClass, `restartPolicy: Never`, no Istio
  sidecar.
- **ServiceAccount:** a dedicated one, with no cloud identity and no token
  automounted.
- **Security context:**
  - `seccompProfile: RuntimeDefault`. The container runs as root inside
    gVisor, so `dockerd` can use the capabilities below.
  - The capabilities `dockerd` needs, from the Compose spike: `AUDIT_WRITE`,
    `CHOWN`, `DAC_OVERRIDE`, `FOWNER`, `FSETID`, `KILL`, `MKNOD`,
    `NET_BIND_SERVICE`, `NET_ADMIN`, `NET_RAW`, `SETFCAP`, `SETGID`,
    `SETPCAP`, `SETUID`, `SYS_ADMIN`, `SYS_CHROOT`, `SYS_PTRACE`.
  - Not privileged. The daemon runs the model's commands as a non-root user
    in the `docker` group. Through the Docker socket, model code
    effectively has root inside the sandbox; gVisor is the boundary.
- **Resources:**
  - requests: CPU 2, memory 4Gi;
  - limits: CPU 8, memory 12Gi (the second spike: CPU 8 cut a test suite
    from about 1000 s to 740 s; memory peaked at 3.5 GiB).
- **Storage:**
  - The per-workspace claim (`pvc.yaml`, 20Gi in the reference deployment)
    is mounted as the volume `workspace` at `/workspace`. It holds the
    working copy, the Docker data root and the commands' `TMPDIR`
    (`/workspace/.tmp`; for tools that hard-code `/tmp`, dockerd and
    containerd among them, a template may mount the claim's `.tmp` there,
    which the daemon empties in place, or a small disk-backed `emptyDir`),
    and
    survives suspend and resume.
  - The template must not use an `ephemeral` volume; the agent refuses it.
  - Ephemeral-storage requests stay small (about 1Gi), for logs and the
    image's writable layer.
- **Credentials:** a Docker config Secret mounted read-only. It's
  deployment-provided and contains a read-only registry token.
- **Network:** a NetworkPolicy with these rules:
  - ingress only from the agent;
  - egress to DNS;
  - egress to every namespace except an exclusion list (app, system and
    platform namespaces);
  - egress to the egress proxy.

### Egress

- **Proxy mode:** `apps/egress` gets `EGRESS_MODE=sandbox`. Every client gets
  the same allowlist, `EXECUTOR_EGRESS_HOSTS` (build hosts) ∪
  `EXECUTOR_EGRESS_RUNTIME_HOSTS` (hosts running apps need, per target
  project), on port 443 only, and a NetworkPolicy decides which pods may
  reach the proxy. Each decision's log line names the list that admitted the
  host. Plain HTTP is refused. With `EGRESS_MODE` unset, the existing
  subnet-based policy is unchanged.
- **Allowlist:** the npm registry, the GitLab host (package registry), the
  Docker Hub hosts and the internal container registry. Denied hosts are
  logged, and the refusal names them (status line and body) so the tool
  output and the model can report them.
- **Decision (operator, 2026-11-28): allowlist.**
  - It limits code exfiltration to the internet.
  - The cost: builds that fetch from other hosts fail until the hosts are
    added. The tool output names the blocked host.
  - The proxy's `web` policy (any public host) is not used.

### Testing (this repository)

- **T0:** typecheck, lint, `knip` and format. `knip` proves nothing restored
  is unused.
- **T1–T2:** the daemon, the change detection, the compose override
  generator, the providers against a simulated Kubernetes API, the mirror
  path with the `fake` provider, and the restored unit tests.
- **T3:**
  - `application` gains an explore phase: clone over the loopback test
    transport and read.
  - The new `sandbox` image suite (B2) runs the runtime and sandbox images
    with the `static` provider and a fake GitLab over HTTPS Git: the plan
    gate, clone, upload, edit, exec, verify, mirror, background processes,
    two apps on one default port, a screenshot, a Compose stack, a plain
    `docker run`, a cancel's suspend and a resume without an upload. In B3
    it adds publication to the same merge request.
  - `backup` covers the restored `publications` table and the upgrade.
  - `tools` covers the egress sandbox mode and the restored GitLab writes.
- **Image contract test (GitHub Actions, no cluster):**
  `tests/integration/sandbox-image.sh` starts the sandbox image with the 17
  capabilities, not privileged, under runc and under gVisor (`runsc
--platform=systrap`), then checks the daemon contract (health, upload,
  exec, a background process, changes, Docker, a Compose stack, a proxied
  `docker run`, a git dependency, a screenshot, a video) and the lifecycle
  (stop and start on one volume, a truncated containerd store after a clean
  and an unclean stop, a reset with busy mounts, the termination message).
  A failure under either runtime publishes neither image.
- **T4/T5 (Compose test instance):**
  - A `sandbox` service and the `static` provider are added to the test
    stack in B2 (opt-in, `--coding-mode sandbox`); the driver empties the
    static sandbox before each sandbox scenario.
  - The live runner gets back a `"mode": "coding"` with publication
    fixtures and read-back in B3, adapted from `2e37359`, the parent of
    #57.
  - New scenarios: `coding-explore` (A), `coding-sandbox` (B2) and
    `coding-publish` (B3). `coding-babysit` comes in C.
- **Startup configuration tests:** pin every switch default and every
  refusal.
- **Self-test command:** `admin-cli sandbox-check`, for deployments. B2 adds
  a `--develop` level: a fixture tree upload, `npm ci` through the proxy, a
  fixture compose stack with `wait_for_port`, an in-cluster service call,
  and the mirror round trip. It needs no model, no GitLab token and no
  `CODING_MODE`, only the `SANDBOX_*` settings. It runs under its own owner
  (`SANDBOX_CHECK_OWNER`, default `<SUPPORT_AGENT_INSTANCE>-check-<random>`)
  with a fresh random workspace id per run, never lists, reaps or deletes
  another owner's objects, and closes in a `finally` path. Through the real
  provider, the base check (handover section 8a):
  1. acquires a sandbox (Ready, health and protocol within
     `SANDBOX_READY_TIMEOUT_SECONDS`) and reports the Ready time;
  2. uploads a small tree, runs `node --version`, starts a background
     process, waits for its port, reads its log, stops it, and sees an
     edited file reported as changed;
  3. through the proxy reaches `SANDBOX_CHECK_ALLOWED_URL` and gets the
     proxy's own refusal for `SANDBOX_CHECK_BLOCKED_URL`; direct, the
     allowed URL is unreachable; through the proxy `SANDBOX_CHECK_RUNTIME_URL`
     (optional) gets an origin answer within 30 s (any HTTP status through a
     verified TLS tunnel; a proxy refusal or a timeout fails);
  4. direct, every `SANDBOX_CHECK_DENIED_URLS` entry (`http(s)://` or
     `tcp://host:port`) is unreachable and `SANDBOX_CHECK_CLUSTER_URL`
     (optional) is reachable;
  5. pulls `SANDBOX_CHECK_REGISTRY_IMAGE` if set;
  6. brings a two-service Compose stack up and down (host networking) and
     takes a screenshot of a local page;
     6a. writes a marker outside the checkout, keeps an image (step 5's or a
     locally built one), suspends (pod gone, claim `Bound`), resumes (same
     claim, new pod), checks marker, image and tree digest, runs the
     sentinel with `--exit`, and reports the resume time and the daemon's
     `networkStateReset` and `dockerStateReset`;
  7. closes the sandbox and waits until pod and claim are gone.

  "Direct" is a command with `noProxy`. "Unreachable" is no TCP connection
  within 5 s (any answer, even 403, is reachable), with a DNS control per
  denied host. The first network call of each step retries once. The JSON
  report on stdout starts with `owner`, `podName`, `claimName`, `nodeName`
  and both revisions, then one line per step; it exits 0 only if every step
  passed. See [the sandbox docs](../docs/sandbox.md#admin-cli-sandbox-check).

### Branch hygiene (operator, 2026-11-28)

- **When to sync:** `git fetch origin` at the start of every session, before
  every commit series and push, before every review round, before the
  branch-image build and before the ready report.
- **How:** `git merge --no-edit origin/main`, with no rebase and no
  force-push. PRs are squash-merged.
- **After every sync:** T0–T2 plus the tiers of any touched package.
- **Upstream changes:** if an incoming commit removes or changes something
  this plan relies on, stop and report before resolving it. Mechanical
  conflicts are fixed and listed in the report.
- **"Relies on" is narrow:** the upstream dependencies of the restored
  modules, the store schema, the GitLab contract, the runtime image roles,
  the publish workflow and the deployment contract. Instruction text and
  unrelated tools don't count.
- **Ready report:** states "synced with `origin/main` at <sha>".
- **While waiting for the operator's merge:** don't sync. There is no
  merge-time sync: `main` has no branch protection, and once `checks`
  becomes required after PR A, "Require branches to be up to date" stays
  off.

### v2

- **Sandbox creation:** the `kubernetes-claims` provider. The agent's role
  covers SandboxClaims only, which removes v1's pod-creation risk.
- **Dedicated cluster:** if one comes, the whole app moves there with its
  sandboxes. The agent never reaches into another cluster.

### Accepted risks (operator, 2026-11-27)

- **Pod creation in the app namespace (v1):** the agent can create Pods
  there, so a compromised agent process could start one that mounts the
  namespace's Secrets. There is no admission guard in v1.
- **Credentials in the sandbox:** read-only package and registry tokens.
- **Browser:** Chromium runs without its own sandbox; gVisor is the
  isolation layer.
- **In-cluster access:** the sandbox can call in-cluster services that
  accept unauthenticated calls.

### Out of scope

- PHP, Go and Python toolchains in the image. Docker Compose covers many of
  these repos already.
- A warm pool and queueing.
- File exports to Slack, the `files` and `localExec` tool kinds, the
  bubblewrap path, Studio coding, and GitLab notes, issues, pipelines and
  job retries.

## Work

PR **A: explore** (#66)

- [x] CI: T0–T2 and T3 `application` and `tools` on every pull request and
      push to `main`, with one required `checks` job.
- [x] `CODING_MODE` (`off`, `explore`; `sandbox` refused until B2),
      `NATIVE_CODING_STORE` readiness, and the switch validation. With
      `off`, the policy hash and tool lists are unchanged.
- [x] `admin-cli config-check`: every startup setting of the agent role
      (shared with startup), and the CLI runtime role's rules.
- [x] Restore from `79f4c4a`, only what explore uses:
  - workspace paths;
  - the clone parts of the checkout manager, publisher and GitLab policy;
  - the binding's credential pinning and redaction.

  The guard (template refusals) moves to B1, where the first sandbox
  template exists. Adaptations: slug collisions get the project ID,
  clones are serialized per workspace and staged in `tmp/`, and a clone
  without a record is removed; explore clones last for one run (every run
  starts with no checkouts in its own `explore/` subtree, so no run reads
  a clone its current access might not allow, and a sandbox's mirror stays
  untouched); an unusable coding store costs a run its coding tools, not
  its answer; the read tools load at most 2 MiB per file; checkout names
  stay below 255 bytes (a slug above 200 characters is cut and gets the
  project ID, and the staging folder is named by the project ID). B2, whose
  checkouts carry edits across runs, needs its own access re-check.

- [x] `git` in the images and `admin-cli gitlab-probe`.
- [x] `ADMIN_CODING_SECRET_TOKEN`: the agent reads GitLab credentials, and
      only those, while `ADMIN_SECRET_TOKEN` stays with the CLI runtime.
- [x] The explore tools, the instructions (discovery, plan-first) and the
      explore run budget (per deployment, as in `79f4c4a`).
- [x] Workspace retention.
- [x] T3 `application` explore phase; T5 `coding-explore`.

PR **B1: sandbox infrastructure** (the agent's behaviour is unchanged)

- [x] The live runner's environment lock (PR A review D-01 and E-01, also
      on `main`): taken before the modes are read, released on every path.
- [x] `apps/tree-transfer`, restored, with the golden test.
- [x] `apps/sandbox` daemon, with the Docker store handling and the
      `docker` shim.
- [x] The `sandbox` image target, the two-image publish and the contract
      test. Local: the contract test passes under runc (20 of 20 checks);
      gVisor runs only in the publish workflow, pending its first branch
      dispatch. The first staging check under gVisor found that a start
      deleted and re-created `.tmp`, which left the template's `/tmp`
      mount of it on a deleted directory, so dockerd could not create
      containers; the daemon now empties `.tmp` in place, and the contract
      test mounts the volume's `.tmp` at `/tmp` as the template does.
- [x] Providers: `static` and `kubernetes-pods`; the fake provider is test
      code.
- [x] `apps/egress` sandbox mode and the `egress` runtime role.
- [x] `admin-cli sandbox-check`.
- [x] The sandbox template refusals, deferred from A (new code: the guard
      in `79f4c4a` had none; its path containment, `resolveWithin`, returns
      with B2's remote file tools).

PR **B2: develop** (`CODING_MODE=sandbox`, without `publish`)

- [x] B2-1: the remote `WorkspaceFilesystem` (`SandboxFilesystem`), the
      mirror, the sandbox session (acquire, resume compare, loss notices,
      serialized uploads, file calls and syncs) and the restored `exec` and
      `verify` with a remote executor. Proven at T1 against the daemon in
      process; T3 `sandbox` proves it on a real sandbox.
- [x] B2-2: the sandbox tools on that session (`exec`, `verify`, the
      process and port tools, Compose with the override generator,
      `screenshot`, `record_video`, `provide_git_dependency`), the plan
      confirmation gate (`propose_plan`), the broken-store rule, the sandbox
      instructions, the run budget (80 / 3600 s) and the status line;
      `CODING_MODE=sandbox` accepted with its prerequisites checked at
      startup and by `config-check`; the lifecycle wiring (reconcile before
      coding runs, the sweep every minute, a run's lease, the suspend after a
      cancel, retention's close). Proven at T1 against the daemon in process
      and the fake provider; T3 `sandbox` and T5 `coding-sandbox` (B2-4)
      prove it on a real sandbox. Adaptations: a run holds the lifecycle lock
      from its start when its thread's plan is confirmed, else from its first
      sandbox step; each run re-checks that the thread's earlier checkouts
      are still readable with the channel's current access (PR A's open
      point); Compose commands are bounded by the run's budget, not by
      `exec`'s limit. Since the sync with `main` at `0fc1e84`, the sandbox
      instructions build on the built-in instructions v2 (#105): its shared
      sections, a role and a reply that cover the work in the sandbox, then
      `## Repositories`, `## Plan first` and `## Work in the sandbox`; the
      sandbox execution-policy hash changed once with them.
- [x] B2-4: the T3 `sandbox` suite (green, 16 records, about 55 s), the
      Compose test stack's opt-in sandbox (`--coding-mode sandbox`,
      `deploy/compose.sandbox.yaml`), the `static` provider's suspend (every
      process stops, the volume stays) and close/reset (also containers,
      volumes, networks, checkouts, provided git dependencies with their URL
      rewrites, media, and the stored Compose overrides, which a suspend
      keeps (B2-R5-02, `DELETE /v1/compose-overrides`, additive in protocol
      2); `sandbox-reset.mjs` and the live runner report and check each
      count), and
      `coding-sandbox.json` with its `sandbox` step check. Adaptations: the
      fake GitLab serves reads only; the sandbox service is an overlay, so
      the default stack renders as before; the token travels through the env
      file like the other service tokens (a secret file would be readable by
      uid 1000 in the sandbox). An `up` outside sandbox mode removes the
      sandbox's stopped containers, so a stack without the overlay (an older
      checkout's) adopts the project again.
- [x] T4 stub suite and T5 `coding-sandbox` on the test instance: a first
      run on the images of `f905e9c` passed `coding-sandbox`; the final head
      `23cfd9c` ran them too (see Verification).
- [x] Web tools in coding runs (operator, 2026-11-30): web search in every
      coding run; web fetch only with a ready `webFetch` assignment in the
      channel, as in answer mode; web tools stay in the agent, and the
      sandbox keeps only its egress allowlist. Whether runs that may publish
      get web fetch is decided in B3.

PR **B3: publish** (behind `CODING_PUBLISH=on`)

- [x] Restore publication from `79f4c4a`: the publisher, the publish
      project, the candidate store, the publication record and the intents
      (the intent journal is the publication record); the `publish` tool.
- [x] The task-completion sweep: close a workspace's sandbox once all its
      task merge requests are merged or closed and no run is active.
- [x] `create_merge_request`, `update_merge_request` and
      `upload_project_file` over REST, in the agent and the tool runtime,
      behind the CLI runtime's own `CODING_PUBLISH`; GitLab contract v7.
- [x] The `publications` table as native migration `0003-publications`,
      its grants and the runtime check; T3 store suites cover it.
- [x] The live runner's `publish` coding mode with publication fixtures
      and a read-only GitLab read-back (from `2e37359`, without exports);
      `tests/live/scenarios/coding-publish.json`; the test stack's
      `--coding-mode publish`.
- [x] T3 `sandbox` publication cases against the fake GitLab (push, the
      same MR twice, a retry reusing the commit, uncertain never replayed,
      merged, closed and retargeted MRs stop, an upload, the credential in
      headers only).
- [x] Fixture files for the live-test project
      (`tests/live/fixtures/gitlab-project/`): a Compose file on the
      sandbox's offline sentinel image and a lint job for merge request
      pipelines (reused by C).
- [x] Push the fixture files to the live-test project (commit `474e485a`
      on its default branch: `compose.yaml`, `ci/lint.yml` and the
      `.gitlab-ci.yml` changes the fixture README describes, with
      `[skip ci]`; checked by read-back); T3 `sandbox` run; T5
      `coding-publish`.
- [x] Each `coding-publish` run leaves its task branch, merge request and
      screenshot in the live-test project as evidence; tests never close
      them, so they accumulate until the operator cleans up
      (`docs/live-test-setup.md`).
- [x] The live runner's question step waits for the question: a status
      line can come before it while the run is already suspended, and the
      step failed on that line (`expected_question_fact_missing` in the
      first `coding-publish` run). It now fails after four such polls.

PR **C: babysit** (behind `CI_FIX_MAX_ATTEMPTS` above 0)

- [x] C1: the pipeline watch (`domain/publication/ci-watch.ts`,
      `application/bindings/ci-watch.ts`), the fix run in the agent service,
      the pipeline-wait suspend (`suspendUnlessBusy` for the Kubernetes,
      static and fake providers), retention and the task-completion sweep
      keeping watched workspaces, `CI_FIX_MAX_ATTEMPTS` released (policy
      `sandbox-publish-ci-1`); T1 `ci-watch.test.ts` (27 cases) and service,
      sweep, retention and provider tests; T3 `sandbox` four babysit checks
      as GitLab 19.6 (`41491af`, `591368a`).
- [x] C2: the test stack's `--coding-mode babysit` (`CI_FIX_MAX_ATTEMPTS=1`),
      the live driver's `publication.watch` (the watch's one report, each
      fix run checked and its publication read back as a follow-up; fix
      runs count toward the budget), `tests/live/scenarios/coding-babysit.json`
      on the live-test project with B3's `lint` fixture (`e760314`).
- [x] The T3 `two-apps` flake (open item from B3): the scripted step waits
      until the daemon holds the backend's log line (`e760314`).
- [ ] T5 `coding-babysit` passes.

Docs are updated in each PR: `docs/kubernetes-runtime.md`,
`docs/gitlab.md`, `docs/testing.md`, and a new `docs/sandbox.md`.

## Verification

- **PR A, deterministic:** T0–T2, T3 (`discovery`, `application` with the
  explore phase, `backup`, `telemetry`, `tools`) and the image test pass;
  the PR records the head they ran on.
- **PR A, live (Compose test instance):**
  - T4 stub suite: all scenarios pass except `cancel`, which fails the same
    way on `main` (a message after a cancel starts no run).
  - T5: `coding-explore`, `answer-continuity`, `gitlab-discovery` and
    `web-search` pass. `service-tools` fails the same way on `main` (a
    follow-up in the thread starts no run). `web-fetch` is blocked: the
    test instance has no web runtime.
  - Both failures shared with `main` are tracked separately from this
    plan.
- **PR B1, deterministic (head `8dacb22`):** T0–T2 (local and CI); T3
  `application` and `tools` in CI; the sandbox image contract test (with
  the template's `/tmp` mount) 20/20 under runc locally and 20/20 under
  runc and gVisor in the publish workflow (run 46605239469), which
  published both images with the same revision label. At `9158782`, the
  previous head (`8dacb22` changes only the daemon's `.tmp` emptying), also
  T3 `discovery`, `settings`, `backup`, `telemetry` and `runtime-image.sh`.
- **PR B1, pre-merge staging check (`8dacb22`):** pass. Egress sandbox mode
  admits every allowlist category with verified TLS and refuses the rest;
  `admin-cli sandbox-check` passes steps 1–7 with matching agent and
  sandbox revisions (Ready 135.1 s, about 86 s of it a new gVisor node;
  resume 18.5 s); pod and claim gone afterwards.
  The first check at `41e701b` failed steps 6 and 6a because the daemon
  re-created the claim's `.tmp`, which the template mounts at `/tmp`;
  fixed by emptying it in place (`9158782` passed the re-check: Ready
  110.9 s, resume 20.6 s). Review round 6 then found that emptying in
  place kept a mode a command had set and skipped names that aren't valid
  UTF-8; both fixed in `8dacb22`.
- **PR B1, live (Compose test instance, images of `41e701b`):**
  - T4 stub suite: all scenarios pass except `cancel` (shared with `main`).
  - T5: `answer-continuity`, `coding-explore`, `gitlab-discovery` and
    `web-search` pass; `service-tools` fails as on `main`. `web-fetch`
    fails: the page reader reaches the Gemini API, but the answer carries
    no successful URL retrieval. The reader is not B1 code; the operator
    accepted the failure for B1, and the reader is investigated separately
    on `main`.
  - The `/tmp` fixes after T4/T5 (`3855f84`, `9158782`, `8dacb22`) touch
    only the sandbox daemon, its tests and its image test; no stack image
    changed, so T4/T5 were not repeated.
- **PR B1, review:** seven rounds (Astra); round 7 approved `8dacb22`.
- **PR B1, first `main` publish (`1dc3bfd`):** `publish` passed; `promote`
  failed writing the record ("annotations are not supported for Docker
  manifest lists"): the pair is pushed with Docker media types, and the
  record was an `imagetools create` index over the runtime manifest. No
  `main` tag moved. The follow-up fix builds the record as a one-file image
  with OCI media types and manifest annotations; the readers and the
  annotations stay. `tests/integration/publish-promote.sh` runs the real
  `promote` against a local registry with a Docker-typed pair (in CI with
  T3); the old script fails it, and the unit fakes now refuse annotations
  on a Docker manifest list like the runner's buildx. Acceptance: a green
  `promote` on `main` after the merge.
- **PR B2, deterministic (head `23cfd9c`):** T0–T2 (local and CI); T3
  `application` 82, `settings` 2, `backup` 18, `telemetry` 8, `tools` 16
  and the new `sandbox` 16 records (images built from `23cfd9c`);
  `runtime-image.sh`; the sandbox image contract test 26/26 under runc
  locally and 26/26 under runc and gVisor in the publish workflow (run
  46856760591, attempt 2; attempt 1 failed the delayed-page video check
  once under runc, a slow-runner timing issue carried into B3), which
  published both images with the same revision label.
- **PR B2, pre-merge staging check (`23cfd9c`):** pass. Both images carry
  the revision; egress sandbox mode admits every allowlist category and
  refuses the rest (one allowlist probe timed out once about 9 s after the
  spike proxy became Ready and passed on repeat, attributed to the fresh
  pod's network rules); `admin-cli sandbox-check --develop` passes base
  steps 1–7 (incl. 6a: resume 22.7 s, `networkStateReset` true,
  `dockerStateReset` false) and develop steps d1–d11 (d7 a 3 s video, d11
  a 330 s command), Ready 143 s (mostly a new node), no
  `workspace-unsafe`; the whole run took 9 min 42 s; pod and claim gone
  afterwards. The daemon reports protocol 2, so both images move together.
- **PR B2, live (Compose test instance, images of `23cfd9c`):**
  - T4 stub suite: all scenarios pass except `cancel` (shared with
    `main`). `message-lifecycle` was an intermittent race on `main` as
    well (a run's first status line posted after its request was
    deleted); the runner now waits for the status line before deleting.
  - T5: `answer-continuity`, `coding-explore`, `coding-sandbox` (plan,
    `Confirm plan` thread reply, a sandbox change and command),
    `gitlab-discovery` and `web-search` pass; `service-tools` and
    `web-fetch` fail as on `main`.
- **PR B2, review:** seven rounds (Astra; rounds 5–7 deltas approved by
  Jakob and the orchestrator); round 7 approved `23cfd9c`.
- **PR B3, deterministic (head `f52b3c8`, synced with `main` at `87a4827`):**
  T0–T2 pass. T3 with images built from the merge `3fa6983` (tag
  `b3-3fa6983`; `f52b3c8` changes only an agent test, and the images copy
  no tests): `sandbox` 27 records (8 publication cases against the fake
  GitLab, one as GitLab 19.6), `tools` 18, `application` 83, `backup` 18
  (migrations `0001` to `0003-publications`), `settings` 2, `telemetry` 8.
  Earlier, at `969ba03`, the first `sandbox` run
  failed `two-apps-on-one-default-port-moved-by-their-env-reach-the-intended-backend`
  once: `process_logs` did not yet show the backend's `listening` line
  although its port was open and it had served a request. The rerun
  passed. The check is B2 code; the log line can lag behind the port
  (open item). T3 `tools` first failed `datadog-read-through-egress`: an
  oversized upload refused by the publish-off CLI runtime reset the
  keep-alive connection the next request reused. Fixed in `512464e` (the
  runtime stops reading and closes the connection after its answer) with a
  test that fails on the old code.
- **PR B3, live (Compose test instance, images `b3-3fa6983`):**
  - T4 stub suite: all scenarios pass except `cancel`
    (`expected_answer_fact_missing`, report `e20007d7`), which fails the
    same way on `main` (`87a4827`, report `b4543920`).
  - T5 `coding-sandbox` passes (report `878caadc`).
  - T5 `coding-publish` passes (report `cd1b4fcf`), with the final update
    contract: the plan question, a `Confirm plan` reply, a change, a
    screenshot and `publish` open one task merge request in the live-test
    project; the follow-up run updates the same merge request through the
    runtime's checked read; the read-back confirms branch, commit, files,
    media, the section's footer marker and both project IDs.
  - T5 `web-fetch` fails (`confirmed_direct_fetch_evidence_missing`, report
    `9aaacde6`) and fails the same way on `main` (`87a4827`, report
    `bd437958`).
  - Afterwards the test instance rests on the `main-87a4827b6402` images,
    gateway mode, coding off. Its native store keeps `0003-publications`.
  - The earlier B3 head (`969ba03`) passed the same scenarios with the same
    two shared failures (`main` `e2b7aef`).
- **PR B3, branch images (publish workflow, `workflow_dispatch`, run
  46969555122 at `f52b3c8`):** `ghcr.io/fooku18/support-bot@sha256:b6aca388ce800b02c59d41aec1f12c15ca1773bd9ae88a4b629bd7047c8a4721`
  and `ghcr.io/fooku18/support-bot-sandbox@sha256:c3f56b7ee865a18943ba4eb6e12af12e73f97487fc26977b88d3e5ae4ae93a90`;
  the sandbox image contract passes 26/26 under runc and 26/26 under runsc
  (gVisor). No pre-merge staging check (Rollout).
- **PR B3, review:** six rounds (Astra; rounds 5 and 6 approved by the
  orchestrator). Findings: round 1 five major and two minor, round 2 four
  major and one minor, round 3 three major and one minor, round 4 one
  major and three minor, round 5 two minor, all fixed. Round 6 approved
  `da9e4fd` with one nit (docs, fixed in `34fe892`). The deployment's
  GitLab 19.6.2 has no `lock_version`; B3 supports it from `f4ed0f1`.
- **PR C, deterministic (synced with `main` at `c69a044`):** T0–T2 pass before each commit. T3 with images built from
  `e760314` (tag `c-e760314`): `sandbox` 31 records (four babysit checks
  against the fake GitLab as 19.6: a passed pipeline, a failed one with a
  fix run that publishes to the same merge request, a person's push, an
  unfixable job), `tools` 18, `application` 83, `backup` 18, `settings` 2,
  `telemetry` 8. The `two-apps…` check passed in every run since its fix.
  After review round 1, at `0e671c3` (images `c-0e671c3`): `sandbox` 31,
  `application` 83, `tools` 18, `backup` 18, `settings` 2, `telemetry` 8. After round 2, at `f48d7da` (images `c-f48d7da`): the same six suites
  pass with the same counts. After round 3, at `fa4310f` (images `c-fa4310f`): the same six suites pass with the same counts. After round 4, at `303fac8` (images `c-303fac8`): the same. After round 5, at `99479f2` (images `c-99479f2`): the same. After round 6, at `4bc7201` (images `c-4bc7201`): the same. After round 7, at `2f19e4e` (images `c-2f19e4e`): the same. At `60717f3` the T3 `sandbox` babysit fix-run check timed out: the
  check read the publishing run's result but never presented its answer,
  as the Slack adapter does, so C-R8-02 rightly kept the fix run out. The
  check now presents the answer first. At `8d1353f` (images `c-8d1353f`):
  the same six suites pass with the same counts. After round 9, at `9acb796` (images `c-9acb796`): the same six suites pass with the same counts. After round 10, at `89517a8` (images `c-89517a8`): the same six suites pass with the same counts. After round 11, at `82462b6` (images `c-82462b6`): the same six suites pass with the same counts. After round 12's fixes and the merge of `main` `cfb0e7d` (#126), at `13a9ded` (images `c-13a9ded`): `sandbox` 31, `application` 83, `tools` 19 (one record more from `main`), `backup` 18, `settings` 2, `telemetry` 8. T0–T2 pass at `13a9ded` (T1 1768 agent tests, T2 199).
- **PR C, live (Compose test instance, images `c-e760314`):**
  - T5 `coding-babysit` passes (report `689c5754`, resumed from
    `4edebefa`): the plan question, `Confirm plan` and `publish` open a
    task merge request whose `lint` pipeline fails; the watch suspends the
    sandbox, starts one fix run for the publishing run's request, the fix
    run publishes a new commit to the same merge request, and the watch
    reports `CI passed: … after 1 fix run` once. 12 model requests (budget
    70).
  - Three earlier attempts failed on the driver or the prompt, not on the
    watch: `4b1bb6c7` (`delivery_bytes_mismatch`: the model quoted the
    file's line in a code span, and Slack trimmed its trailing space; the
    prompt now forbids the quote), `53ce3e7e`
    (`ci_fix_run_identity_mismatch`: the driver compared the fix run with
    the `Confirm plan` reply instead of the publishing run's request,
    `5a04f3e`), `4edebefa` (`ci_watch_report_timeout`: the report carries
    the delivery metadata of an answer, and the driver skipped answers;
    it now skips only known answer operations, `98a321c`). Each fix has
    tests that fail on the old code.
  - The two watches those attempts left (merge requests whose fix runs the
    driver stopped by removing the channel's tools) were kept while the
    channel had no GitLab assignment, resumed after a restart of the
    agent, and ended `unpublished` once their admitted fix had not
    published: live evidence of the watch's restart recovery.
- **PR C, final live run (Compose test instance, images `c-13a9ded`, the
  merge of `main` `cfb0e7d`):**
  - T4 stub suite: 7 of 8 pass (suite `7973596d`).
    `stub-cancel-control-stops-a-held-run` fails with
    `expected_answer_fact_missing` (report `b557e40f`), and fails the same
    way on `main` `cfb0e7d` (images `main-cfb0e7da6c97`, report
    `02ba6254`), the known failure on `main`.
  - T5 `coding-babysit` passes (report `f72a70de`): the plan question,
    `Confirm plan` and `publish` open a task merge request whose `lint`
    pipeline fails; one fix run publishes to the same merge request and
    the watch reports the pass once.
  - T5 `coding-publish` passes (report `554ec8a8`); T5 `coding-sandbox`
    passes (report `9fba125a`).
  - T5 `web-fetch` fails (`confirmed_direct_fetch_evidence_missing`, report
    `eb3e69cd`) and fails the same way on `main` `cfb0e7d` (report
    `4c8ade98`), as in B3.
  - Afterwards the test instance rests on the `main-cfb0e7da6c97` images,
    gateway mode, coding off.
- **PR C, branch images (publish workflow, `workflow_dispatch`, run
  47079557156 at `13a9ded`):** `ghcr.io/fooku18/support-bot:sha-13a9ded5b6eabcf4abaae76158bd380b3e6adeae@sha256:4971beca38b08b221d209322d210c50a42067a54e7bdb82664c745c1d470a803`
  and `ghcr.io/fooku18/support-bot-sandbox@sha256:40f2934289ad805c89d57bbabbbbca4f6b90357a729c3a3392ce47d221402b13`;
  the sandbox image contract passes 26/26 under runc and 26/26 under runsc
  (gVisor). No pre-merge staging check (Rollout).
- **PR C, review:** round 1 (Astra, `2efd469`): seven major and two minor
  findings. Fixed in `0e671c3`: generation checks for the watch record
  (C-R1-01), the fix run's publish scope (C-R1-02), durable fix identity
  and a fix run waiting on a question (C-R1-03), reconciliation of a lost
  fix publication from the journal and the watch write right after the
  confirmation (C-R1-04, the rest closed in round 2), merged results pipelines
  from the push (C-R1-05), paged jobs (C-R1-06), the static sandbox's
  serialized suspend (C-R1-07), a deferred fix judged again (C-R1-08), one
  report sentence (C-R1-09). Round 2 (`211f06f`): five major and one
  minor finding, and the C-R1-04 objection maintained. Fixed in the next
  commit: job logs longer than the runtime keeps (C-R2-01), the
  admission's check under the task lock (C-R2-02), incomplete job pages
  and the 500 boundary (C-R2-03), checkout names up to 224 characters
  (C-R2-04), the pending record promoted only against a confirmed receipt,
  which replaces the journal reconciliation and closes C-R1-04 (C-R2-05),
  the end saved before its report and one report per thread (C-R2-06).
  Round 3 (`427da81`): four major and one minor finding. Fixed in the next
  commit: the pending record kept for an uncertain outcome, a lost
  confirmation answer marked uncertain, and a pending record that can't be
  written refusing the publication (C-R3-01); the report key per watch
  (C-R3-02); watched sandboxes skipped by the park TTL and the parked limit
  (C-R3-03); retention protecting a pending record (C-R3-04); watch and
  pending records expiring after 24 hours for retention and the provider
  (C-R3-05). Round 4 (`fa4310f`, the last under the cap): changes, two
  major and two minor findings. Fixed in the next commit: a publication
  refused while another run's pending record awaits recovery (C-R4-01),
  read errors kept apart from damaged records (C-R4-02), the live driver's
  fix-run ceiling taken from the babysit stack (C-R4-04). C-R4-03 deferred
  with the reviewer's agreement (Open items). The orchestrator raised the
  cap to 6 rounds. Round 5 (`303fac8`): changes, two major findings, fixed
  in the next commit: a pending record of the same run is not replaced
  either (C-R5-01), and a watch's failure is isolated from the other
  watches and the task-completion sweep (C-R5-02). Round 6 (`99479f2`, the
  last under the raised cap): changes, three major findings, fixed in the
  next commit: per-checkout recovery and error handling (C-R6-01), damaged
  records judged as they are read (C-R6-02), a report kept after a
  transient failure before its admission (C-R6-03). The orchestrator
  raised the cap to 8 rounds (majors always fixed; a minor deferred only
  with the reviewer's agreement). Round 7 (`4bc7201`): changes, three
  major findings, fixed in the next commit: lookups by checkout only
  (C-R7-01), a saved end reported before a new publication of its
  checkout (C-R7-02), a report retried after a change of the thread's
  owner (C-R7-03). Round 8 (`2f19e4e`, the last): changes, two major
  and one minor finding, all fixed in the next commit: a question awaiting
  presentation counts as waiting (C-R8-01), fix admission waits for the
  owner's answer to be presented (C-R8-02), a watch directory that can't
  be listed is logged (C-R8-03, the reviewer agreed to defer it; fixed
  instead). Jakob then set a release gate and one last round. Round 9
  (`8d1353f`): changes, three major findings, all classed must-fix with
  the reviewer, fixed in the next commit with tests that fail on
  `8d1353f`: the watch's GitLab assignment required at fix admission and
  through the fix run (C-R9-01, authority), a question withdrawn with the
  failure notice ends a fix run's wait (C-R9-02, normal flow), and fix
  admission refuses while the owner's question awaits its notice (C-R9-03,
  takes a person's thread). No deferred-class findings; C-R4-03 stays
  deferred (Open items). Per the release gate: early stop with the fixes.
  Jakob then set a delta round 10 on the round-9 fixes (`8d1353f..9600430`):
  changes; C-R9-02 and C-R9-03 accepted, C-R9-01 maintained, and two major
  must-fix findings, fixed in the next commit with tests that fail on
  `9600430`: the fix run's assignment judged in the configuration of the
  authority check it accompanies (C-R10-01, authority), and a fix run's
  question withdrawn when its watch ends, with thread control honouring
  the withdrawal (C-R10-02, normal flow). Early stop. Jakob then set a
  delta round 11 on the round-10 fixes (`9600430..d1f4ac5`): changes;
  C-R10-01 accepted, C-R10-02 maintained, and two major must-fix findings,
  fixed in the next commit with tests that fail on `d1f4ac5`: a watch's
  end withdrew the question of another checkout's fix run (C-R11-01), and
  a presentation overlapping the withdrawal could post a question the
  thread then ignored (C-R11-02). Early stop. Jakob then set round 12 as
  the last review, a delta round on the round-11 fixes (`d1f4ac5..30e6bfb`):
  changes; C-R11-01 accepted, C-R11-02 maintained, and two major must-fix
  findings, neither about security, authority or data loss (the reviewer's
  class, which I share), so per Jakob fixed without another round and
  listed in the ready report under "Fixed after the last review": a
  presentation paused after its notice claim could post the question after
  the withdrawal's report (C-R12-01), and the withdrawal's two inserts let
  a reader see the claim alone, as a posted question (C-R12-02). Tests that
  fail on `30e6bfb`.
- **Later PRs:** not run yet. Kubernetes acceptance happens downstream,
  through `sandbox-check` after each deploy and a coding task in a test
  channel against a test project.

## Rollout

Each PR merges to `main`, and `main` publishes both images from the same
commit. The deployment pins both by digest, checks that the revisions
match, and adds the template, the policies, the proxy and the settings.
Every step is enabled by its switch: `CODING_MODE` (`explore`, then
`sandbox`), then `CODING_PUBLISH=on`, then `CI_FIX_MAX_ATTEMPTS` above 0.
Turning a switch back off, or pinning the previous digest pair, rolls it
back; answers keep working. Stores keep any rows the upgrade added.

If the post-deploy `sandbox-check` fails, the deployment pipeline goes red
and the stream stops. The deployment side prepares a rollback MR for the
operator to merge. No switch changes automatically.

Pre-merge staging checks of branch images (temporary objects, the running
bot untouched) are required for B1 and B2. A, B3 and C are accepted
through T5 and after merge, by switching them on in a test channel.

## Open items (accepted by Jakob, release gate)

PR C's review release gate: a major finding that needs a rare I/O failure,
a crash or restart, or a narrow race, and whose only effect is a delayed,
missed or duplicate watch, report or fix run (no security or data impact),
is deferred to a follow-up PR. Round 9 left none of this class.

- [x] **C-R4-03 (minor, deferred with the reviewer's agreement).** Fixed
      in the PR C follow-up (see "PR C follow-up: the watch's open items").
      Trigger: a one-day workspace TTL, and retention running right after
      a watch's 24-hour expiry and before the poller's next pass. Effect:
      retention removes the workspace and the expiry report is not sent.
      Fix: while the poller is on, retention keeps the record until the
      poller processed its end, keeping the age-based expiry only for a
      rollback.
- [ ] **C-R8-02 side effect (accepted by Jakob).** Fixed by option B in
      the C-R8-02 follow-up (see "C-R8-02 follow-up: an unknown answer
      delivery ends the watch"); checked once that PR merges. A `retained`
      answer is the open item below. Trigger: a crash while
      an answer is being sent leaves its delivery `uncertain` (or it stays
      `retained`). Effect: fix admission refuses as busy
      (`answer_presentation_pending`), so no fix run starts in that thread;
      the watch expires after 24 hours and reports `expired`.

## Open items

- [ ] **Later (from the C-R8-02 follow-up, H-R1-02; accepted by Jakob as
      a known gap; reachable after a crash or restart):** a watch's end
      report is sent at most once. A stop of the agent between the report's
      admission and its send, or a send that fails, leaves the thread
      without it, and the record goes. A durable resend needs a notice
      identity the Slack app can deduplicate.
- [ ] **Later (C follow-up, out of its scope):** an answer that stays
      `retained` (never presented: the Slack app stopped before presenting
      it, or a transient error before its send) still keeps fix runs out of
      the thread until it is presented (a `status` mention presents it) or
      the watch expires and reports `expired`. It can still be presented,
      so a fix run must not overtake it; the watch could present it itself
      first.
- [x] **B3 (from B2):** `record_video` cuts the WebM at the wall-clock page
      load (`-ss <loadMs>`); on a slow machine the recording's own
      timeline can be shorter and the cut empty (`video-failed`). Take the
      last `seconds` of the recording (`-sseof`) instead.
- [x] **B3 (from B2, B2-R7-01):** the sandbox-mode instructions qualify the
      shared "another team owns the topic: routing is the reply" sentence,
      so a confirmed plan for another team's repository isn't contradicted.
- [x] **`main`, after B2 merges (separate PR #116):** the Slack adapter
      posted a run's first status line even after its request message was
      deleted (`/native-status` checked the root, not the request's
      message). The agent now sends the request's message and author with
      each status line, and the adapter checks them before every post of a
      run's line, inside the run's serialized status step, so the cleanup at
      the run's end waits for a check still in flight.
- [ ] **Deployment:** run `upgrade` before the B3 images serve, and check
      that `schema_migrations` lists `0003-publications`.
- [x] **T5:** the test instance needs the sandbox container. Docker inside
      it needs the capabilities above on the test host (in place since B2;
      `coding-sandbox` and `coding-publish` pass).
- [x] **T3 `sandbox` flake (seen in B3, fixed in C):** the `two-apps…` check reads
      `process_logs` once after `wait_for_port`; the backend's `listening`
      line can lag. Poll the logs for a few seconds, or move the check to a
      later step.
- [ ] **Later (C):** a watch whose channel lost its GitLab assignment is
      kept and logs `ci watch kept` every minute until it expires 24 hours
      after its last publication. Log the reason once per watch, or end
      the watch after a few hours without a ready assignment, if operators
      find it noisy.
- [ ] **Later (C):** the watch's report reaches Slack with the delivery
      metadata of an answer (`answer: true`), like every `/native-delivery`
      notice. A notice flag would let tools tell the two apart.
- [ ] **`apps/sandbox` (seen by the round-2 reviewer, not in this PR's
      diff):** the T1 shutdown test (`apps/sandbox/test/server.test.ts`)
      once found the child process still present right after the shutdown
      callback; the file passed on rerun.
- [ ] **Later:** check which Node versions the target repos require.
- [x] **Before B3 (handover revision):** upstream #80 (`c86fbca`) replaced
      the native store's upgrade path with versioned migrations
      (`native-migrations.ts`, umzug). B3-3 (`publications` through the
      `upgrade` role with `CREATE TABLE IF NOT EXISTS`, the unchanged seal,
      the exact `publications: ensured` line), the handover's section 8
      "Publication store (B3)" row and the deployment's evidence before D5
      assumed the old path and must be re-planned as a migration. B1 does
      not touch the database. Re-planned in handover revision 32: B3-3 is
      the migration `0003-publications`.
- [x] **B2 (minor follow-ups from the B1 review):** the upload rollback
      also checks `.git`'s device and inode; the Docker CLI runner flushes
      its UTF-8 decoders at the end; the `.tmp` mode test restores the
      directory's write permission in a `finally`.
