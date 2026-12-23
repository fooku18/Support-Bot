# Testing

The tests form a ladder of six tiers. Each tier makes more of the system real
and costs more to run. Run them from the bottom: a failure low on the ladder
is cheaper to find.

## The test ladder

| Tier                      | Command                                                                                                | Where it runs                                                    | What is real                                                                                                                                                                                                                                        | Duration               | Cost                                   | When to run                                                                                                                    |
| ------------------------- | ------------------------------------------------------------------------------------------------------ | ---------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------- | -------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------ |
| **T0** Static checks      | `npm run typecheck:all`, `npm run lint`, `npm run knip`, `npm run format:check`                        | Any machine                                                      | Source, types, generated protocol clients and dead code                                                                                                                                                                                             | about 1 min on CI      | Free                                   | Before every commit                                                                                                            |
| **T1** Package tests      | `npm run test:packages`                                                                                | A Linux host                                                     | Units of every workspace; Slack, model providers and services are synthetic                                                                                                                                                                         | about 2.5 min on CI    | Free                                   | Before every commit                                                                                                            |
| **T2** Root tests         | `npm test`                                                                                             | A Linux host                                                     | Compose files, env checks, the agent hook, stack and driver logic with a fake `docker`                                                                                                                                                              | about 1 min on CI      | Free                                   | Before every commit                                                                                                            |
| **T3** Native integration | `npm run test:native:integration -- --suite <suite>` (see [the suites](#native-integration-suites-t3)) | A Linux Docker host                                              | PostgreSQL, the Mastra agent and durable runs; for some suites the `native-answer` image; for `tools` the `cli-runtime` and `egress` images; for `sandbox` the `runtime` and `sandbox` images. Slack, providers and the tool services are synthetic | 10 s to 40 s per suite | Free                                   | Before a commit that changes the agent, storage, policy, Slack intake or delivery, a tool, the egress proxy or the CLI runtime |
| **T4** Stub stack         | `npm run test:native:live -- --instance-dir D --suite stub --run --switch-mode`                        | A test instance; the driver switches it to stub mode             | The whole Compose stack from the built images, the Slack test app and the settings service; no tool instances; the model is scripted                                                                                                                | a few minutes          | No model cost; real Slack calls        | After a change to Slack, delivery, settings or images, before you ask for review                                               |
| **T5** Gateway live       | `npm run test:native:live -- --instance-dir D --suite gateway --run --gateway-ready`                   | A test instance in gateway mode with direct test provider access | Everything, including the model                                                                                                                                                                                                                     | minutes per scenario   | Model tokens; bounded by each `budget` | Before release of a change to intake, delivery, orchestration, context, inference or tools                                     |

The [runtime image workflow](../.github/workflows/publish-runtime-image.yml) builds, smoke-tests and publishes the unified image and the sandbox image as a pair. Run the required tiers locally before each commit. The pre-commit hook only runs ESLint and Prettier on staged files.

### Which tiers a change needs

- Every commit: T0, T1 and T2 must pass on your machine.
- A change to the agent, storage, authorization, Slack intake or delivery: T3
  as well, at least the `application` suite. Add `backup` for the store
  schema or the image, `telemetry` for observability and `settings` for a
  settings migration ([database migrations](database-migrations.md)).
- A change to a tool, the egress proxy or the CLI runtime: T3 `tools`.
- A change to the stack, images or settings service: T4 on a test instance
  before review.
- A change to Slack intake or delivery, task orchestration, context,
  inference or a tool: T5 before release (see [AGENTS.md](../AGENTS.md)).

T4 results are deterministic qualification, not live acceptance. Only T5
gives live acceptance. Keep live acceptance BLOCKED until a T5 run passes.

## What each tier needs

### T0 to T2

- Node 26 and npm.
- `npm ci` in the checkout.
- For T1 and T2, a Linux host with `sh` and `bash`. Some tests need POSIX
  symlinks, and the deployment script tests run the Linux host scripts.
  Elsewhere, run them in a Linux container.

### T3

- Everything for T0 to T2.
- Docker.
- A Linux host for the driver: it runs containers as your user and
  bind-mounts run folders at their own path. The driver may run in a
  container on the host's Docker socket if its checkout sits at the same path
  for the daemon, for example in a volume mounted at its own
  `/var/lib/docker/volumes/<name>/_data`. Then set
  `NATIVE_TEST_DOCKER_LOOPBACK` to the address where the driver reaches ports
  the daemon publishes on loopback (`host.docker.internal` on Docker Desktop).
- The pinned PostgreSQL image in the local cache:
  `docker pull postgres@sha256:f3bd19c606e442c3d7bdfa8002e03fe260a1023351e0ea4598032022b68dd6e3`.
- 2 GiB of free disk space.
- For `backup` and `telemetry`: a local `native-answer` image built from your
  checkout, and `openssl`; `backup` also needs the `code-mode` image with the
  same tag. Use your own tag, not the tag of a running instance:
  `docker build -f deploy/Dockerfile --target native-answer -t support-agent/native-answer:<tag> .`
  and `--target code-mode -t support-agent/code-mode:<tag>`.
- For `tools`: local `native-answer`, `cli-runtime` and `egress` images built
  with one tag, and `openssl`. The suite uses synthetic services and credentials.
- For `sandbox`: local `runtime` and `sandbox` images with one tag
  (`--target runtime`, `--target sandbox`; `--sandbox-image-tag` names
  another sandbox tag), `openssl`, and Docker Engine 26 or later with runc
  and cgroup v2 that can run the sandbox with its 17 capabilities (the image
  contract test under `--runtime runc` proves it). No network access.

### T4

Follow the [live test setup runbook](live-test-setup.md):

- a test instance directory outside the checkout
  ([step 2](live-test-setup.md#2-create-the-instance-directory));
- your own Slack test app and the sender app
  ([step 3](live-test-setup.md#3-create-the-slack-apps));
- the built images, including `model-stub`
  ([step 4](live-test-setup.md#4-build-the-images));
- the secrets, the settings store, `.env.testing` and HTTPS for the settings
  UI ([steps 5 to 7](live-test-setup.md#5-secrets-and-the-settings-store));
- the stack started ([step 8](live-test-setup.md#8-provision-and-start)). It
  rests in gateway mode; `--switch-mode` switches it to stub mode for the
  suite and back (see [the test instance](#the-test-instance-t4-and-t5));
- the settings service paired, the test channel enabled and
  the sender registered ([step 9](live-test-setup.md#9-configure-the-settings-service));
- `.env.e2e` with the sender values and `E2E_ADMIN_TOKEN`
  ([step 10](live-test-setup.md#10-run-the-scenarios)).

T4 needs only Docker and the Slack test app: no stub scenario uses a tool
instance, a tool credential or a GitLab project, so it runs fully on any
device. Tool reads through the CLI runtime and the egress proxy are T3
`tools`; with real services they are T5.

`E2E_ADMIN_TOKEN` is still needed: `channel-settings.json` and `budget.json`
change the test channel's settings through the settings service's API and are BLOCKED
(`missing_E2E_ADMIN_TOKEN`) without it. With the token the driver also
unassigns any tool from the test channel for each stub scenario and restores
the assignment afterwards. The scenario also needs two `MODEL_CATALOG` keys
with different model IDs in `.env.testing`.

### T5

- Everything for T4, with the stack started in gateway mode.
- One operator-approved direct test connection used by `MODEL_CATALOG`
  ([steps 5 and 6](live-test-setup.md#6-fill-envtesting)).
- For the tool scenarios: test tool instances with their test
  credentials, the GitLab test project and the service fixtures; see
  [scenario prerequisites](#scenario-prerequisites).

Without tool instances only `answer-continuity.json`, `steer.json`,
`scheduled-followup.json` and `recurring-followup.json` run (`--tools none`).

For route qualification, run the baseline gateway suite first. An operator
can preselect another catalog key in the designated channel and run the
applicable scenario with `--model-key <key>`. The driver checks its route,
model and nonsecret connection identity, and requires the same identity on
every run's inference observations. Prior passes are reused only when that
identity, scenario hash and image IDs match.

### Scenario prerequisites

Beyond the tier's base setup, scenarios need up to three more things. A
missing one makes the scenario BLOCKED (exit code 2), never skipped or
passed; the report names the missing item. Only the first applies to the
stub suite.

**1. The settings-service API token, `E2E_ADMIN_TOKEN` in `.env.e2e`.** The
driver uses it to call the test settings service's API as an automation
client: to give the test channel exactly the tools each scenario needs (see
[tools per scenario](#tools-per-scenario)), to change the channel's settings
in a stub step, and to restore both. `channel-settings.json` and `budget.json`
(stub) need it.
Without it, the driver checks the channel as it is.

- To create it, sign in to the **test** settings service (`ADMIN_PUBLIC_URL`
  of `.env.testing`), open **API tokens**, create a token named for example
  `e2e-<device>`, and copy the value shown once into `.env.e2e` as
  `E2E_ADMIN_TOKEN=<value>`. The operator does this; an agent never handles
  the value.
- It is a token of the test settings service only, never of production, and
  it must appear in no other env file. Revoke it on the same page when a
  device stops running tests.

**2. Tool instances (gateway suite only).** Once, the operator creates one
test instance per tool kind the gateway suite should cover, with its test
credentials, on the
workspace's **Connections** page of the test settings service (see
[gitlab.md](gitlab.md), [atlassian.md](atlassian.md),
[datadog.md](datadog.md), [cloudflare.md](cloudflare.md),
[slack-tool.md](slack-tool.md), [opsgenie.md](opsgenie.md)), and waits for `ready`.
Opsgenie has no test account: its instance holds the operator's own API key,
which the tool uses read-only by code. With
`E2E_ADMIN_TOKEN` the driver assigns them; the operator does not. Keep one
ready instance per kind (GitLab: one per host), or assign the one to use to
the test channel.

**3. Fixtures (gateway suite only).** GitLab project and trace values live in
`.env.e2e`. Use the designated test group or project token with Reporter
access and `read_api`. Verify the project ID, default branch and finished
trace job. [GitLab setup](live-test-setup.md#11-the-gitlab-test-project)
For `opsgenie.json`, `E2E_OPSGENIE_TARGET` is a team name or an
`@opsgenie-…` handle that the operator's account can read, and
`E2E_OPSGENIE_SCHEDULE` is one schedule name that the routing answer for it
contains. Both stay in `.env.e2e`; a missing one is BLOCKED
(`missing_E2E_OPSGENIE_TARGET`, `missing_E2E_OPSGENIE_SCHEDULE`).

#### Service-tools prerequisites

One scenario requests all four tool kinds and Code Mode up front and runs six
turns in order. A failed turn stops the later turns. `.env.e2e` holds the Confluence
page ID (`E2E_CONFLUENCE_PAGE_ID`) and the Slack fixture user
(`E2E_SLACK_USER_ID`, `E2E_SLACK_USER_NAME`); a missing one is BLOCKED
(`missing_E2E_CONFLUENCE_PAGE_ID`, `missing_E2E_SLACK_USER_*`). The checked-in
scenario owns the other expected facts. [Scenario](../tests/live/scenarios/service-tools.json)

| Turn         | What the operator prepares                                                                                                                                                                                                                       | What the turn checks                                                                                                                                    |
| ------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Jira         | Approved test site in `ATLASSIAN_SITES`, matching cloud ID and email, Jira-scoped token with `read:jira-work` and `read:jira-user`. The token account can find the issue by summary.                                                             | `KAN-1` and `lunar lighthouse handoff`.                                                                                                                 |
| Confluence   | Same site and account, separate Confluence-scoped token. Enable the v2 spaces probe, CQL search and v2 page reads. Publish a searchable page visible to that account. [Scope list and rotation](atlassian.md#2-create-the-confluence-read-token) | The page ID from `.env.e2e` and title `lunar lighthouse handoff`.                                                                                       |
| Datadog      | Approved bare site in `DATADOG_SITES`, read-only PAT or SAT with `mcp_read`, `logs_read_data` and `logs_read_index_data`. The assigned catalog must expose `search_datadog_logs`. [Token setup](datadog.md#1-create-the-token)                   | Search `env:prod status:error` over the last five minutes, at most 100 entries. Zero results are valid. Report query, window, count and tool name only. |
| Cloudflare   | `CLOUDFLARE_HOSTS=api.cloudflare.com`, Read-only API token, Zone Read and at least one visible zone. A configured account ID also needs account visibility. [Token setup and verify endpoints](cloudflare.md#verification)                       | Token status `active`. No traffic, DNS records or analytics fixture is needed.                                                                          |
| Slack lookup | Slack instance for the paired test workspace. Its installed app needs `users:read` and access to the approved fixture user. [Slack setup](slack-tool.md)                                                                                         | Look up the one user ID from `.env.e2e` and return its real name. No directory or message search.                                                       |
| Code Mode    | A ready Code Mode instance in the test workspace and the stack's `code-mode` worker running. The Jira and Confluence turns' fixtures.                                                                                                            | The model writes one `execute_typescript` script over the Jira and Confluence reads; a Code Mode receipt, `KAN-1` and the Confluence page ID.           |

For a different approved Atlassian fixture, the operator confirms its actual
key or numeric page ID and visibility. Put the page ID into `.env.e2e` and the
issue key into the scenario before running the test. Keep the IDs out of the discovery prompts.

#### Tools per scenario

Answer scenarios need a channel without tools, so that a real model must
answer from the conversation alone; tool scenarios need theirs.
A scenario needs the kinds in its `requires`, and `webSearch` or `webFetch`
when a step uses it. Within the default suites, only gateway scenarios
need tools: the driver refuses a stub scenario that needs one
(`stub_scenario_needs_no_tools`), so in the stub suite it only clears the
channel's tools and restores them.

**With `E2E_ADMIN_TOKEN`**, the driver does this for every scenario it runs:

1. It reads the test channel's exact current assignment and the workspace's
   existing tool instances through the settings service's API.
2. It picks one ready instance of each needed kind. For GitLab it takes the
   instance whose host is the scenario's (`E2E_GITLAB_HOST`). No ready
   instance is BLOCKED (`ready_<kind>_instance_required`). More than one is
   BLOCKED (`ambiguous_<kind>_instance`), unless the channel already has one
   of them assigned; then it uses that one. It never guesses.
3. It sets the channel's assignment to exactly that: nothing for an answer
   scenario, the picked instances for a tool scenario.
4. At the end of the scenario, also after a failure or an interrupt, it
   restores the original assignment, including `codeMode` when present. The report's `toolAssignment` keeps
   `original`, `target`, `applied` and `restoredState`. If the restore
   cannot be confirmed, the scenario fails with
   `channel_tool_restore_unconfirmed`, and `toolAssignment.restoreByHand`
   lists the instances to assign and the kinds to unassign in the settings
   service.

It only assigns and unassigns existing instances. It never creates, edits or
deletes an instance and never reads or sends a credential.

Every ordinary stub scenario checks the stored MCP assignments with `E2E_ADMIN_TOKEN`, including before reusing a cached pass. A missing token, an unreadable assignment or an assigned MCP server blocks the scenario.

#### Tool scopes

`--tools` chooses which scenarios of a suite run. It matters for the gateway
suite; every stub scenario needs no tool.

| `--tools`         | Runs                                                                      |
| ----------------- | ------------------------------------------------------------------------- |
| `all` (default)   | Every scenario                                                            |
| `none`            | Only scenarios that need no tool                                          |
| `<kind>[,<kind>]` | Scenarios whose needed kinds are all in the list, and those without tools |

The kinds are `gitlab`, `atlassian`, `datadog`, `cloudflare`, `slack`,
`webSearch`, `webFetch`, `opsgenie` and `codeMode`. The summary records the scope and lists each
other scenario as `not_selected` with reason `tools_outside_scope` and its
`needs`; it never counts as passed or blocked. A scope without any scenario
is BLOCKED (`no_scenario_in_tool_scope`).

```sh
# Without tools: no tool instances, and the lowest model cost.
npm run test:native:live -- --instance-dir D --suite gateway --run --gateway-ready --tools none
# A device with only a GitLab test instance.
npm run test:native:live -- --instance-dir D --suite gateway --run --gateway-ready --tools gitlab
# GitLab and web search.
npm run test:native:live -- --instance-dir D --suite gateway --run --gateway-ready --tools gitlab,webSearch
```

#### Scenario tables

The tools column names the kinds the driver assigns (the `--tools` kinds).

Stub suite (T4), `tests/live/scenarios/stub/`:

| Scenario                  | Tools | Also needs                                  | What it shows                                                                                                                  |
| ------------------------- | ----- | ------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------ |
| `answer-continuity.json`  | None  |                                             | Slack renders a native table. The model recalls the correction only in its thread.                                             |
| `thread-followup.json`    | None  |                                             | Working indication, an unmentioned follow-up and a mention in a thread                                                         |
| `thread-commands.json`    | None  |                                             | `!mute` silences an unmentioned follow-up, a mention unmutes, `!restart` is confirmed without a run                            |
| `fork.json`               | None  |                                             | `!fork` continues a thread in a new one: its answer recalls a fact only in the source thread; a follow-up there works          |
| `ask-resume.json`         | None  |                                             | `ask_user` suspends the run; `continue <answer>` resumes it                                                                    |
| `cancel.json`             | None  |                                             | `cancel` stops a running request; no answer arrives; the next request works                                                    |
| `files.json`              | None  |                                             | A CSV and a JSON file reach the model beside an unreadable PDF; a bot-style message with attachment fields and blocks does too |
| `long-reply.json`         | None  |                                             | A 16000-character answer arrives as a preview and `answer.md`; a follow-up recalls a line past the limit                       |
| `no-answer.json`          | None  |                                             | A resumed run that ends without text delivers the no-answer notice under `⚠️ Stopped`, without narration                       |
| `output-cap.json`         | None  |                                             | A partial response stops, an unmentioned follow-up is silent, a status turn is read-only and the original requester retries.   |
| `progress-checklist.json` | None  |                                             | A status line upgrades in place on the same Slack timestamp into a multi-step checklist card and deletes after the answer      |
| `steer.json`              | None  |                                             | A mention during a held one-step run is acknowledged with 👀; its answer names the late correction; no second answer arrives   |
| `message-lifecycle.json`  | None  |                                             | An edited mention starts nothing; a deleted held request and a deleted root get no answer                                      |
| `channel-settings.json`   | None  | `E2E_ADMIN_TOKEN`, two `MODEL_CATALOG` keys | A disabled channel is refused; a model and prompt change take effect                                                           |
| `budget.json`             | None  | `E2E_ADMIN_TOKEN`                           | A used-up channel budget (`0`) refuses a mention with one public notice and no run; the restored budget answers again          |

Tool reads through the CLI runtime and the egress proxy have no stub
scenario: T3 `tools` proves them with the real images against synthetic
services, and the gateway suite with the real services. That an unassigned
tool is gone at the next run and back once assigned again is T3
(`channel-assignment-applies-at-the-next-run-unassigned-then-restored`).

Gateway suite (T5), `tests/live/scenarios/`:

| Scenario                   | Tools                                                     | Also needs                                                                                                                                                                                              | What it shows, besides the stub suite                                                                                                                                         |
| -------------------------- | --------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `answer-continuity.json`   | None                                                      | The Gemini page reader configured in setup step 6, for the video step                                                                                                                                   | The model applies a correction, reads a fact only present in an attached PDF or only shown in an attached video, and keeps another thread out                                 |
| `gitlab-discovery.json`    | `gitlab`                                                  | `E2E_GITLAB_*` including the trace job, the [fixture tag](../tests/live/fixtures/gitlab-project/README.md)                                                                                              | Typed GitLab reads, the head and tail of a long job trace, and the project's tags                                                                                             |
| `coding-rules.json`        | `gitlab`                                                  | `E2E_GITLAB_*`, a token that can clone (`read_repository`), [the coding sandbox](live-test-setup.md#the-coding-sandbox) and the [rule fixture files](../tests/live/fixtures/gitlab-project/README.md)   | A plan, a confirming thread reply, then a change and a command in the sandbox; nested rule files reach the model before a write under them, and the written file follows them |
| `coding-plan-callers.json` | `gitlab`                                                  | `E2E_GITLAB_*`, a token that can clone (`read_repository`), [the coding sandbox](live-test-setup.md#the-coding-sandbox) and the [caller fixture files](../tests/live/fixtures/gitlab-project/README.md) | The plan of a renamed function lists its caller in another file, checked by the harness                                                                                       |
| `coding-handoff.json`      | `gitlab`                                                  | `E2E_GITLAB_*`, a token that can clone (`read_repository`), [the coding sandbox](live-test-setup.md#the-coding-sandbox) and two `MODEL_CATALOG` keys                                                    | The request goes to the alternate coding model before the plan, and that model plans and carries it out                                                                       |
| `coding-planning.json`     | `gitlab`                                                  | `E2E_GITLAB_*`, a token that can clone (`read_repository`), [the coding sandbox](live-test-setup.md#the-coding-sandbox) and two `MODEL_CATALOG` keys                                                    | The request goes to a run on the alternate planning model, and the confirmed plan goes back to the coding model                                                               |
| `coding-publish.json`      | `gitlab`                                                  | `E2E_GITLAB_*`, a token that can clone (`read_repository`), [the coding sandbox](live-test-setup.md#the-coding-sandbox) and [publication](live-test-setup.md#coding-publish)                            | A verified change with a screenshot and its recorded browser case published to a task MR                                                                                      |
| `coding-babysit.json`      | `gitlab`                                                  | As `coding-publish.json`, plus [a runner for `lint`](live-test-setup.md#coding-babysit)                                                                                                                 | The task MR opens as a draft, its pipeline fails, a fix run publishes to the same MR, the watch marks it ready, and its one status message, edited in place, reports the pass |
| `coding-review.json`       | `gitlab`                                                  | As `coding-publish.json`                                                                                                                                                                                | With `CODING_REVIEW=advise`, the answer model reviews the alternate coding model's change and the task MR shows its findings                                                  |
| `steer.json`               | None                                                      |                                                                                                                                                                                                         | The model follows a correction sent while it works through dependent tool steps                                                                                               |
| `service-tools.json`       | `atlassian`, `datadog`, `cloudflare`, `slack`, `codeMode` | [Service-tools prerequisites](#service-tools-prerequisites)                                                                                                                                             | The model picks each read-only service tool                                                                                                                                   |
| `opsgenie.json`            | `opsgenie`                                                | `E2E_OPSGENIE_TARGET`, `E2E_OPSGENIE_SCHEDULE`; an instance with the operator's key ([prerequisites](#scenario-prerequisites))                                                                          | The model picks the Opsgenie routing read and names the on-call schedule                                                                                                      |
| `web-search.json`          | `gitlab`, `webSearch`                                     | Selected model route supports hosted search and its catalog entry sets `webSearch: true`; `E2E_GITLAB_PROJECT` and `E2E_GITLAB_PROJECT_ID`                                                              | Hosted search within the selected provider; after a GitLab read latches the conversation, a request to search completes without a search                                      |
| `web-fetch.json`           | `gitlab`, `webFetch`                                      | The Gemini page reader configured in setup step 6; `E2E_GITLAB_PROJECT` and `E2E_GITLAB_PROJECT_ID`                                                                                                     | Direct page fetch; after a GitLab read latches the conversation, a page without a posted link is not fetched and the answer completes, and the posted link is fetched again   |
| `scheduled-followup.json`  | None                                                      | `FOLLOWUPS=on` in `.env.testing`                                                                                                                                                                        | The model schedules a follow-up that runs minutes later in the same thread                                                                                                    |
| `recurring-followup.json`  | None                                                      | `FOLLOWUPS=on` in `.env.testing`                                                                                                                                                                        | The model schedules a recurring follow-up with a cron, a time zone and an end; its one run comes minutes later in the same thread                                             |

The [troubleshooting table](live-test-setup.md#troubleshooting) maps every
BLOCKED code to its fix.

## Local checks (T0 to T3)

```sh
npm run typecheck:all
npm run lint
npm run knip
npm run format:check
SUPPORT_AGENT_TEST_RETAIN_EVIDENCE=1 npm run test:packages
SUPPORT_AGENT_TEST_RETAIN_EVIDENCE=1 npm test
npm run test:native:integration -- --suite application
npm run test:native:integration -- --suite backup --image-tag <tag>
npm run test:native:integration -- --suite telemetry --image-tag <tag>
npm run test:native:integration -- --suite tools --image-tag <tag>
npm run test:native:integration -- --suite sandbox --image-tag <tag>
```

[Knip](https://knip.dev) reports unused files, exports, types and dependencies
across the workspaces. Delete what it reports. Code that only a build script,
hook, subprocess or generated mirror reaches is declared in `knip.json`:
add new entry points there rather than keeping dead code.

For changes to the unified Kubernetes image or dispatcher, run
`sh tests/integration/runtime-image.sh support-agent/runtime:qualification`.
The script builds the `runtime` target, verifies UID 1000 and `isolated-vm`,
exercises all entrypoints, refuses a `code-mode` worker with a credential
variable, runs the Code Mode probe against its `code-mode` role and checks
admin and CLI runtime health with a read-only root filesystem and dropped
capabilities. The Compose gateway suite
uses its own role images. [Runtime deployment guide](kubernetes-runtime.md)

For changes to the sandbox image, the sandbox daemon or the docker shim, run
`bash tests/integration/sandbox-image.sh --runtime runc` (after `npm ci`; it
needs Docker and git). It builds the `sandbox` target and runs the image
contract test: the image with the pod's 17 capabilities, not privileged, and
the daemon driven over HTTP through uploads, commands, Docker, Compose, a
proxied `docker run`, a screenshot, a video, stop and start on one volume, a
damaged Docker store and a failed reset. `--runtime runsc` runs it under
gVisor where `runsc` is registered with Docker. The publish workflow runs
both runtimes before it publishes the runtime and sandbox images together.
[The image contract test](sandbox.md#the-image-contract-test)

For changes to the image promotion (`scripts/publish-images.mjs`, the
publish workflow's promote job), run
`bash tests/integration/publish-promote.sh` (needs Docker with buildx, git
and Node). It runs the real `promote` against a throwaway local registry and
a local Git history standing in for `main`, with a Docker-typed pair as the
workflow publishes it: the record and both `main` tags are created, move
forward with the next commit and stay put for a late older run. CI runs it
with T3, so a promotion is exercised before it reaches `main`.

Package tests cover the agent, Slack adapter, settings service, egress proxy
and model stub. Settings-store preservation tests reopen a populated database
from the previous implementation and compare its schema and every table,
including encrypted credential records. Root tests cover deployment refusal
and drain, the agent hook, the model-mode flag, native runtime dependency
ownership, the scenario driver and shared policy.

### Native integration suites (T3)

`npm run test:native:integration -- --suite <suite>` runs one suite against
fresh PostgreSQL 17 containers. `application` is the default. For suites that use
Unix sockets, use a checkout with a short absolute path if the driver reports
that the PostgreSQL socket path is too long.

| Suite         | What runs                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       | Needs                                               | Duration | Records |
| ------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------- | -------- | ------: |
| `application` | Discovery and a cold restart, admission, cancellation, policy, shutdown, file inputs, memory, a process killed during a model call and a question resumed in a new process                                                                                                                                                                                                                                                                                                                                                                                                                      | PostgreSQL image                                    | 53 s     |     196 |
| `backup`      | The real provision, application and adapter entrypoints in the `native-answer` image: an answer without the CLI runtime, no `isolated-vm` in the image and a second start refused by the execution lock; the `code-mode` image refusing a credential variable and the Code Mode probe between it and the image's own install; answers, questions and an uncertain delivery; dump, restore into a fresh cluster, then inspection and continuation                                                                                                                                                | `--image-tag`, `openssl`                            | 23 s     |      20 |
| `telemetry`   | The image's telemetry maintenance entrypoint, then the restricted telemetry role, private rows, Studio reads and repeat provisioning                                                                                                                                                                                                                                                                                                                                                                                                                                                            | `--image-tag`                                       | 9 s      |       8 |
| `tools`       | The `cli-runtime` and `egress` images against a fake HTTPS upstream: one read per tool kind (for GitLab a text and a binary repository file), seven GitLab writes refused before any upstream call by a runtime with `CODING_PUBLISH` off and sent by a second one with it on, a review comment on a code line and its refusals, the egress refusal, credential routing and redaction, foreign, revoked and unassigned instances, read-only refusals; an OAuth and MCP test server whose tokens live 32 seconds, behind the MCP proxy                                                           | `--image-tag` (three test image targets), `openssl` | 107 s    |      34 |
| `sandbox`     | The agent service in sandbox mode with the `static` provider (the runtime image) against a sandbox container under runc, its egress proxy in sandbox mode and a fake GitLab over HTTPS Git: the plan gate, the work after a confirming reply, a cancel's suspend and a resume; then, with `CODING_PUBLISH=on`, publication through the proxy: the task MR, a follow-up commit, a screenshot upload, the receipts and every stop; then the pipeline watch with `CI_FIX_MAX_ATTEMPTS` and draft MRs: no suspend while it runs, one fix run, the draft marked ready with a reviewer and its report | `--image-tag` (`runtime`, `sandbox`), `openssl`     | 85 s     |      31 |
| `settings`    | The admin's PostgreSQL settings store as owner and runtime roles: provisioning, migrations, a store from before migrations upgraded while an admin waits, atomic settings and receipts, encrypted state                                                                                                                                                                                                                                                                                                                                                                                         | PostgreSQL image                                    | 25 s     |       2 |

The `tools` suite also checks the Compose MCP networks. It verifies the switch-off refusal from cli-runtime and tests the dedicated listener and management interfaces from admin and native-answer. The listener polls only the internal MCP server list.

`application` provisions a store with the real `provision` and `upgrade`
entrypoints, bundles
[`durable-answer-vertical.ts`](../tests/integration/mastra/durable-answer-vertical.ts)
and runs each phase in a new Node process as the runtime role `native_answer`,
with the grants production gives it. A phase that reads what an earlier one
left (a cold restart, a resume) runs after it as one chain; each chain gets its
own copy of the upgraded store and its own folder, and up to four chains run at
once. It covers discovery and a cold restart,
plus:

- admission checks, cancellation, delivery under current authorization and
  shutdown;
- a disabled channel, a changed channel model and
  prompt, a settings change between admission and execution (the admitted
  request ends with a failure notice that names the change, and Try again runs
  under the new settings), a settings change while a question waits (the
  question is withdrawn, also when the answer comes first; a new channel note
  keeps it), a settings change during execution
  (the answer is delivered with the run's model in the footer), a disabled
  channel during execution or before delivery (refused or
  withheld, logged, nothing posted), and the global capacity limit;
- file inputs, their cold resume and corrections;
- a follow-up in a new process that still carries the earlier turns;
- the review card and its comments on a merge request, with a cold restart before
  the click and a process killed after the first comment;
- a process killed during a model call (never restarted) and a question
  suspended before a kill and resumed in a new process;
- an unusable coding store: the run answers without coding tools.

`backup` bundles the current entrypoints and
[`native-image-vertical.ts`](../tests/integration/mastra/native-image-vertical.ts).
Each phase runs in a new container of the image, with network `none` and the
same user, capabilities and security options as the Compose service. The
bundles replace the image's own application files, so the image supplies the
OS and the locked dependencies. PostgreSQL is reached through a Unix socket in
the run folder. A `code-mode` worker container and a probe container of the
`native-answer` image share an internal network: the probe runs Code Mode
scripts through the image's own install and checks the worker's cap.

For rollback qualification, add `--previous-image-tag <tag>` to the backup command. Build that local `support-agent/native-answer` image from the pre-migration revision on main. Its packaged agent reads a pinned request on the migrated store and creates an old-format request whose pins default to an empty list.

`backup` follows the
[restore recipe](native-answer.md#quiesced-logical-backup-and-fresh-restore):

1. Provision the source and run the `answer-only` phase. Then fill the
   source: answers, two questions and an uncertain delivery.
2. Compare rows and catalog before and after `pg_dump`.
3. Stop the source. Create a fresh cluster with a new `native_answer` login
   and a fresh secret, then `pg_restore --create`.
4. Compare rows and catalog with the source. Check that the archive holds no
   roles, passwords or credentials.
5. Start the application on the restored store: no inference or send on
   start, current revocation applies, uncertain outcomes stay uncertain, and
   only the owner's explicit action continues a question, once.

`telemetry` bundles
[`telemetry-postgres.ts`](../apps/agent/test/telemetry-postgres.ts) and runs it
on the host. PostgreSQL uses the deployed HBA file.

`tools` bundles
[`native-tools-vertical.ts`](../tests/integration/mastra/native-tools-vertical.ts)
and runs four containers on two internal Docker networks, with the Compose
service's user, capabilities and security options where they are product
services:

- **`cli-runtime`** (the image as built) on the tools network. Its host lists
  admit one GitLab host the proxy does not (`gitlab-unapproved.example.com`).
- **`egress`** (the image as built) on the tools network as `egress-tools`
  and on the outbound network, with the tools policy for the tools subnet.
- **Upstream**: one fake HTTPS server on the outbound network, with the
  network aliases `gitlab.example.com`, `gitlab-unapproved.example.com`,
  `api.atlassian.com`, `mcp.datadoghq.eu`, `api.cloudflare.com`, `slack.com`,
  `api.optimizely.com` and `api.opsgenie.com`. Its fixtures
  ([`native-tools-upstream.ts`](../tests/integration/mastra/native-tools-upstream.ts))
  hold only the fields the runtime reads. It records each request's method,
  path and query, and which credential the headers carried (names only).
- **Client**: the agent side and a synthetic settings service (`admin`). The
  CLI runtime syncs its instances and synthetic credentials from it and
  reports readiness back; the channel's assignment is compiled with the
  settings service's own compiler. The client calls the agent's real
  read-service binding and Mastra tools.

The run generates a CA and a certificate for those host names with
`openssl`. The CLI runtime trusts the CA through `NODE_EXTRA_CA_CERTS`. Nothing
test-specific is in product code: every test value is configuration.
The checks:

1. Every instance syncs and probes through the proxy: five are ready, the
   unapproved GitLab instance fails (the proxy refused its probe) and one
   outside `GITLAB_HOSTS` is blocked without a credential read.
2. The tool list follows the channel's assignment; an unassigned kind has no
   tool and its handler refuses.
3. One read per kind: Atlassian REST, Datadog MCP, Cloudflare, Optimizely,
   Opsgenie (every request a `GET` on a read template, none on `/v2/users`)
   and the Slack tool. GitLab reads a text and a binary file with
   `get_repository_file`: a nested path with a space at a branch with a
   slash. It checks the encoded path and query the fake GitLab received, and
   that the request carried only the GitLab credential. The other GitLab
   endpoints are pinned in the agent's `gitlab-operations` tests. GitLab and
   Slack echo the credential, and the result shows `[redacted]`. A search for
   public channels carries a synthetic action token and returns channel IDs
   only.
4. Each credential reaches only its own host (and Jira and Confluence tokens
   only their product's paths).
5. The proxy answers `CONNECT` with 403 for the unapproved GitLab host and
   `example.org` from the tools network, and its log records each denial.
6. A foreign workspace, an unknown and a blocked instance are refused before
   any request.
7. A Datadog write tool (left out of the pinned catalog), an Atlassian write
   operation and a Cloudflare `post` are refused without a request.
8. A revoked (disabled) instance is refused at the next call of a running
   binding, and the next run no longer offers it.
9. No retained file holds any form of a credential (raw, base64, Basic).
   Then the synthetic credentials and keys are deleted.

The suite also runs remote MCP servers with
[client credentials](mcp.md#client-credentials) against a real token lifetime.
[`native-mcp-vertical.ts`](../tests/integration/mastra/native-mcp-vertical.ts)
serves the real admin application and calls the agent's MCP tools; its own
`cli-runtime` reaches the test server only through `mcp-egress` (both images as
built). It checks one renewal for parallel calls, a call that outlives its
token, a revoked token, a failed refresh during a call, a rotated secret,
redaction, the reserved argument, the [daily call limits](mcp.md#daily-call-limits),
an [approved expensive call](mcp.md#approve-an-expensive-call) of 25 seconds and that no URL but the two configured ones is requested.

The test server ([`tests/fixtures/oauth-mcp`](../tests/fixtures/oauth-mcp/server.ts))
is an OAuth 2.0 client-credentials token endpoint and a stateless MCP server on
one origin. T2 runs it in process. `main.ts` runs it on its own over HTTPS; its
header lists the environment and the control socket. In T3 it answers as
`mcp-dummy.test` on an internal network with the fixed subnet
`192.31.196.0/24`: the MCP destination policy takes no test exception, and this
range is public by registry but unused. If another network on the host has it,
Docker refuses to create this one and the suite fails. So two `tools` runs
cannot overlap on one host.

The suite removes its networks at the end (the stopped containers keep
their configuration in `*.container.json`), because each network takes an
address pool.

No designated credentials, real services or paid calls are used. Each run
writes logs, reports, a compressed logical dump per cluster and a
`summary.json` (pass, duration, record count, image ID) to
`artifacts/native/<suite>/<id>`. Containers and volumes are named
`native-test-<suite>-<id>-*`. They stay stopped; no cleanup runs. Files the
root-run containers create are given back to your user at the end.

`sandbox` bundles
[`native-sandbox-vertical.ts`](../tests/integration/mastra/native-sandbox-vertical.ts)
and runs five containers on three internal networks: the agent (`client`,
the vertical in the runtime image) with PostgreSQL and the fake GitLab on
`agent`; the agent, the sandbox and its proxy on `sandbox`; the proxy and the
fake GitLab on `outbound`. The sandbox has no route but its proxy.

- **`sandbox`**: the sandbox image as the image contract test runs it under
  runc: the 17 capabilities, not privileged, `SANDBOX_RUNC_COMPAT=1`, a
  named volume at `/workspace` and its `.tmp` at `/tmp`.
- **`egress-sandbox`**: the runtime image's `egress` role with
  `EGRESS_MODE=sandbox` and the build host `gitlab.example.com`. With
  publication on, the agent's own Git and API traffic goes through it too.
- **Fake GitLab** ([`native-sandbox-gitlab.ts`](../tests/integration/mastra/native-sandbox-gitlab.ts),
  adapted from `79f4c4a`'s fixture): two projects over HTTPS Git
  (`git http-backend`, clone and push), the first seeded from
  `tests/fixtures/repository` plus two apps on one default port, a tiny
  Compose stack, an image script, a probe and the run's CA. Its REST API
  answers the reads the agent uses, `get_current_user`, the merge request
  list, read, create and update, and uploads (`markdown`, `url`,
  `full_path`). A control endpoint, guarded by a per-run token, makes the
  next write hang or fail with 403, and marks a merge request merged,
  closed or retargeted. It logs every request with its remote address and
  whether it carried the credential, and whether in a header or the URL.
- **Client**: the real agent service, its sandbox tools and the `static`
  provider from `SANDBOX_*` settings, with a scripted Messages API stub as
  the model, so every tool runs through the real binding. The GitLab API
  calls go through the CLI runtime's own handler (`handleGitlab`, in
  process, with its own `CODING_PUBLISH`) and the real REST adapter; the
  clone and the push are real HTTPS Git.

One thread with `CODING_PUBLISH=off`, then publication runs in
the same thread with it on. The checks:

1. Before the plan is confirmed the clone goes into the mirror only, a
   command is refused, a read reads the mirror, and the provider sees no
   acquire, lease, suspend or close; the sandbox holds no checkout.
2. A thread reply `Confirm plan` resumes the run and records the
   confirmation (`via: reply`); then every tool works:
3. the first step uploads the clone, and `exec` runs in it;
4. an edit and a write, and `verify` (`npm test`) recorded against the tree;
5. the mirror holds the edits and a file a command wrote;
6. two apps that default to one port: the backend moved by `PORT`, the
   caller pointed at it by `BACKEND_URL`, and a request through the caller
   reaches the backend; `process_logs` of the background backend;
7. a screenshot of the caller's page, kept in `.media`;
8. a Compose stack on an image built in the sandbox: up, reached through a
   service name, down;
9. a plain `docker run` through the shim gets the proxy settings and reaches
   the fake GitLab through the proxy, which refuses `example.org`;
10. the run records its sandbox calls as receipts;
11. a cancel suspends the static sandbox: the running backend stops, the
    checkout stays;
12. after cancel or requester stop, a follow-up shows the plan again. Confirmation
    resumes the sandbox without an upload and the file is still there. A length
    stop and its three resume controls preserve the prior confirmation;
13. with publication off, no write reaches the fake GitLab: no push and no
    API write, and a direct create through the tool runtime is refused
    (`CODING_PUBLISH is not on`) before any request.

With `CODING_PUBLISH=on` (the agent's traffic through the proxy):

14. a publication pushes `support-agent/<ws16>` (author and committer from
    `get_current_user`, parent the cloned commit, the task marker in the
    message), then GitLab refuses the MR create with 403: the receipt in
    PostgreSQL is `failed`;
15. the retry reuses the pushed commit without a second push and creates the
    task MR into the cloned branch with the marker and a bot section whose
    `Commit:` is the head; the screenshot's upload Markdown is in it and its
    `full_path` is in the project; the receipt is `confirmed` with the
    publication record, and the reply ends with the verified-publication line;
16. a follow-up publishes a new commit on top of the first to the same MR,
    with an update only; as GitLab 19.6 (no `lock_version`), a refused
    update and its retry reach the same MR;
17. a merged, a closed and a retargeted MR each stop publication with no push
    and no write;
18. `close_merge_request` closes the thread's task MR after the runtime read
    it, a publish is then refused as closed, `reopen_merge_request` reopens
    it after reading it and the token's user, and the next publish adds a
    commit to the same MR;
19. an MR create that times out (in a second project of the same thread)
    leaves an `uncertain` receipt and the unconfirmed line; the push stays;
20. after that every publish of the thread is refused
    (`publication_uncertain_do_not_replay`) before any push, write or
    receipt;
21. every Git and API request carried the credential in a header, never in
    the URL, and no model request contains it; the agent's Git went through
    the CLI runtime's Git broker (its log allows each push for the task
    branch only) and carried no GitLab credential.

Then the pipeline watch (`CI_FIX_MAX_ATTEMPTS` 2 and `CODING_MR_DRAFT=on`
with one reviewer, as GitLab 19.6), in a second thread on the second
project:

22. a publication opens a draft MR (`Draft: <title>`), writes the watch
    record, and the tool result says so;
23. while the pipeline runs, passes post nothing and nothing suspends the
    sandbox (the watch keeps it; the static sandbox has no idle sweep);
24. the failed pipeline's `lint` log starts one fix run in the thread
    (`ci-fix:<slug>:<pipeline>`, for the requester of the publication); it
    gets the log as untrusted data, verifies again and publishes a new
    commit to the same MR through a read and an update without
    `lock_version`; the watch reads only with GETs;
25. the next pipeline passes: one `mark_merge_request_ready` PUT (the
    title without its prefix, the reviewer and the description's pipeline
    line, no `lock_version`), then one
    `CI passed: … after 1 fix run. Marked ready; review requested from
@t3-reviewer.` report in the thread, the record is gone and the
    task-completion check runs for the workspace; later passes report
    nothing and start no run.

Later threads cover GitLab mentions, the coding and planning models, the
early route and [Create MR](feature-map.md#start-a-merge-request-from-an-answer).

Post-checks read the containers' own logs: the daemon uploaded the checkout
exactly once, the proxy admitted the build host and refused `example.org`,
the fake GitLab served only authenticated reads while publication was off,
and every push and write after it came from the proxy's address with the
credential in a header; the proxy admitted the build host for the agent. A
search of the sandbox's whole filesystem and the daemon's log finds no
GitLab credential. No retained file holds the synthetic Git credential or
the daemon's token.

Image builds, image scans and the lockfile audit are not automated yet.
Live qualification of the image against Slack and direct model providers is T4 and T5.

## The test instance (T4 and T5)

To set up a test instance from an empty host, follow the
[live test setup runbook](live-test-setup.md). `deploy/compose.yaml` runs the
whole instance: agent, Slack adapter, CLI runtime, PostgreSQL, settings
service and egress proxy, plus the model stub in stub mode.

```sh
npm run test:stack:up -- --instance-dir /absolute/test-instance
npm run test:stack:ps -- --instance-dir /absolute/test-instance
npm run test:stack:down -- --instance-dir /absolute/test-instance
```

`--model-mode` belongs to `up` and is `gateway` by default:

- **`gateway`** uses the direct provider catalog and its active connection files from `.env.testing`.
  The env file names the direct model connections. Stub mode uses a fixed synthetic credential and mounts none of their secret files.
- **`stub`** starts `model-stub` and points the agent at
  `http://model-stub:9877` for this start. The fixed synthetic credential
  is built into the stub and execution service for this mode.

`up` records the mode in `<instance-dir>/model-mode`; `down` keeps it, and
the scenario driver reads it. To switch modes, run `down`, then `up` with the
other flag. A running stub is always stopped by `down`.

An instance runs in one mode at a time. Stub and gateway mode share the
instance's Slack test app, and a second Socket Mode adapter for the same app
is not allowed, so the two cannot run side by side. Production never starts
the stub: only `test-stack.mjs` turns on its Compose profile.

**The instance rests in gateway mode,** so that anyone can test end to end in
the test app at any time. Run the stub suite with the driver's
`--switch-mode` (see [the mode switch](#the-mode-switch)): it switches to stub
mode for the run and back afterwards. If you switch by hand, run `down` and
`up` without `--model-mode` before you finish.

For a prepared **fresh** project only, add `--provision` to the first `up`.
It starts PostgreSQL, runs the maintenance provisioner, then starts the other
services. An existing or partially provisioned project is refused; inspect it
instead of resetting it.

These commands need an explicit external `--instance-dir` and use its
`.env.testing`. They refuse projects with old or unrelated services. They never
build, pull, purge, remove containers or volumes, or rewrite env files. `down`
stops intake, waits for native execution and delivery to become idle, then
stops the other services. If draining fails, intake stays stopped and the
error stays explicit.

The tooling does not compare the test instance with production. Keeping them
apart is the operator's job: use the test Slack app, test tool instances and
test hosts only (see [live-test-rules.md](live-test-rules.md)).

## Scenarios and suites

One driver, [`tests/live/run.mjs`](../tests/live/run.mjs), runs scenarios
against a running test instance. Gateway scenarios live in
`tests/live/scenarios/`, stub scenarios in `tests/live/scenarios/stub/`.

```sh
# Validate gateway configuration in resting gateway mode without contacting services.
npm run test:native:live -- --instance-dir D --suite gateway
# Run the stub suite (T4); switch to stub mode and back.
npm run test:native:live -- --instance-dir D --suite stub --run --switch-mode
# Run the gateway suite (T5) once the designated provider is confirmed available.
npm run test:native:live -- --instance-dir D --suite gateway --run --gateway-ready
# Run the gateway suite without tools only.
npm run test:native:live -- --instance-dir D --suite gateway --run --gateway-ready --tools none
# Run one scenario.
npm run test:native:live -- --instance-dir D --scenario tests/live/scenarios/stub/cancel.json --run --switch-mode
```

- A **suite** runs every scenario of its folder in name order, those of one
  coding mode together, the ones without a coding mode first, and writes one
  summary, `artifacts/native-live/suite-<id>/summary.json`, that links each
  scenario report.
- A suite **skips** a scenario that already passed with the same scenario
  hash (after fixture values are filled in) and the same image IDs of the
  running services and the same selected model identity. `--rerun` runs it anyway. A changed scenario, fixture or
  image runs it again. A single `--scenario` run never skips.
- `--tools` limits a suite to scenarios whose tools are in scope; the others
  are `not_selected` (see [tool scopes](#tool-scopes)).
- With `E2E_ADMIN_TOKEN`, the driver gives the test channel exactly the tools
  each scenario needs (none in the stub suite) and restores the original
  afterwards (see
  [tools per scenario](#tools-per-scenario)).
- Each run reads the number of model requests of its runs from the settings
  service's cost ledger and records it as `modelRequests`.
- Exit code 0 means passed, skipped or configuration valid; 1 failed,
  including an interrupt and a model mode that could not be restored; 2
  blocked.
- Ctrl-C (or SIGTERM) ends the current wait. The driver then restores the
  channel's tools and settings and the model mode, and reports `interrupted`.
  A second Ctrl-C exits at once without restoring.

A scenario's `"model"` (`stub` or `gateway`, default `gateway`) must match the
recorded mode. A stub instance blocks a gateway scenario
(`gateway_mode_required`); a gateway instance refuses a stub scenario
(`stub_mode_required`). The report's and the summary's `hint` names
`--switch-mode`. Without a recorded mode the driver is blocked
(`model_mode_unknown_start_with_test_stack_up`). A stub report says
`deterministic, not live acceptance`. Stub scenarios steer the
[model stub](../apps/model-stub/README.md) with directives.

### The mode switch

`--switch-mode` (with `--run`) puts the instance into the mode the suite or
scenario needs and back:

1. The driver first takes the instance's environment lock (BLOCKED with
   `designated_environment_locked` if another run holds it, before it reads
   a mode or runs a stack command) and holds it until the restore below; the
   scenarios it runs join that hold. It reads the recorded model and coding
   modes only under the lock and restores that snapshot. The lock is
   released on every path, also when a report or summary cannot be written.
   If the recorded mode already matches, nothing changes.
2. Otherwise it runs `test:stack:down`, then
   `test:stack:up --model-mode <needed>`: the same script as
   `npm run test:stack:down|up`, never raw `docker compose` and never
   `--provision`. A switch to gateway mode also needs `--gateway-ready`. A
   failed switch is BLOCKED (`model_mode_switch_failed`).
3. It runs the suite or scenario.
4. It always runs `down` and `up` into the previously recorded mode, also
   after a failure, a block or an interrupt.

A scenario with `"coding": "sandbox"`,
`"coding": "publish"`, `"coding": "babysit"` or `"coding": "review"` runs only with the agent in
that coding mode, and every other scenario only with coding off. `publish` is
sandbox mode with `CODING_PUBLISH=on` (`--coding-mode publish`); `babysit` is
publish mode with a repair budget, `CI_FIX_MAX_ATTEMPTS` above 0
(`--coding-mode babysit` sets 1), draft task MRs (`CODING_MR_DRAFT=on`, no
reviewers: the test project's only other member is the maintainer) and one
status message per task MR (`CODING_MR_STATUS=on`);
`review` is publish mode with `CODING_REVIEW=advise` (`--coding-mode review`).
Publication always watches its pipelines: the last step of a `publish`
scenario may wait for the watch's report with `fixRuns: 0`, and a `babysit`
scenario's must. Before each scenario the
driver reads the agent's effective `CODING_MODE` in its container and is
BLOCKED on a mismatch (`coding_mode_required`, `coding_mode_off_required`).
With `--switch-mode` it runs `test:stack:down` and
`test:stack:up --coding-mode <mode>` (keeping the model mode) for that
scenario, in a suite once for all scenarios of that mode, and always returns
to coding `off` afterwards, holding the
environment lock from the first `down` through that return; it keeps the
coding mode when it switches the model mode. The report and the suite
summary record `codingModeSwitch`; a failed return fails the suite
(`coding_mode_not_restored`) and runs no further scenario. A `"sandbox": true` step passes only when its
run recorded an `exec` or a `verify`: the answer's wording never counts.
Before a sandbox, publish or babysit scenario (not when it resumes a report) the driver empties
the static sandbox with `sandbox-reset.mjs` in the agent's container and
records the counts as `sandboxReset`; a failed reset is BLOCKED
(`sandbox_reset_failed`). A sandbox scenario confirms its plan the way the
deployment's acceptance tests do: a plain thread reply `Confirm plan` (a
`resume` step with `"mention": false`).

A `publication` step (publish scenarios only) passes only when its run has
exactly one receipt, its own and `confirmed`, for the fixture's project and
target branch, on a `support-agent/<ws16>` branch, and GitLab holds what the
receipt says. The driver reads that back through the channel's GitLab
instance with `get_project`, `get_merge_request` and `get_repository_file`
only, inside the agent container: the MR is open, from the task branch into
the target branch, at the receipt's commit, with the task marker and a bot
section naming the commit and showing the uploads, and each declared file
has its declared content at that commit. A `followUp` publication must be the
earlier one's MR with a new commit. The fixture must name `.env.e2e`'s
project, ID, host and target branch (`invalid_publication_fixture`). A step
without a `publication` whose run publishes anything fails
(`step_produced_unexpected_publication`).

A babysit scenario's last step has a `publication` with a `watch`. After
that step's own checks the driver posts nothing and polls the thread every
15 s, for at most `timeoutSeconds`: each new run of the thread must be a fix
run admitted for the step's message (`ci_fix_run_identity_mismatch`), at
most `fixRuns` of them (`ci_fix_runs_exceeded`), each delivered
(`ci_fix_run_not_successful`); a fix run's publication is checked as a
follow-up with the watch's `files`. The watch's one report (an app message
after the step's answer that says `The CI watch ends`) must contain every
`report` string (`ci_watch_report_mismatch`, `ci_watch_reported_twice`),
and by then exactly `fixRuns` fix runs must have passed, the last one with
a publication (`ci_fix_run_count_mismatch`, `ci_fix_run_published_nothing`).
The fix runs' model requests count toward the budget. A resumed report
continues an unfinished watch.

With `"statusMessage": true` (babysit only) the watch's report is the task
MR's [status message](sandbox.md#the-status-message): the app's one message
whose metadata names the MR. It must be posted once and keep its `ts`
(`mr_status_posted_twice`), no other app message may say `The CI watch ends`
(`ci_watch_reported_twice`), and the driver must have seen at least two of
its texts by the pass (`mr_status_not_edited`). The report records the
message's `ts` and the hash of each text seen as `watch.statusMessage`. The
driver reads `CODING_MR_STATUS` in the agent's container with the coding
mode and is BLOCKED (`mr_status_required`) unless it is `on`.

The summary (or the single scenario's report) records `modelModeSwitch`:
`from`, `to`, `switched`, `restored` and `restoredMode`. If the restore
fails, for example because `down` cannot drain a running request, the driver
prints `MODEL MODE NOT RESTORED` with the state it left the instance in
(`leftIn`, for example `stub mode, intake stopped`) and the two commands
that restore it (`restoreByHand`), and exits 1 even if every scenario passed.
Then check `npm run test:stack:ps`, wait until native execution is idle and
run the two commands. If they keep failing, tell the operator; never leave
the instance in stub mode.

Scenario fields beyond prompts and expected text:

| Field                 | Meaning                                                                                                                                                                                                                                                                                                                                                       |
| --------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `requires`            | Gateway only: tool kinds the scenario needs besides those its steps imply (`webSearch`, `webFetch`); see [tools per scenario](#tools-per-scenario)                                                                                                                                                                                                            |
| `covers`, `budget`    | The gate fields of a gateway scenario (see below)                                                                                                                                                                                                                                                                                                             |
| `question` / `resume` | The run asks with `ask_user`; the next step answers with `continue <answer>` and the same run resumes. Both on one step: the resumed run must ask again, in a new message                                                                                                                                                                                     |
| `wait: false`         | The step's run is not awaited; the next step must be `cancel`, or a `delete` of it once the run's status line shows                                                                                                                                                                                                                                           |
| `cancel`              | Posts the `cancel` control; the held run must stop, post the Stopped notice and never deliver                                                                                                                                                                                                                                                                 |
| `channelSettings`     | Stub only: `enabled: false`, `blocked: true`, `model: "alternate"`, a `prompt` text, or `"restore"` each                                                                                                                                                                                                                                                      |
| `refused`             | Stub only: the request must start no run and get no answer within `settleSeconds` (default 20)                                                                                                                                                                                                                                                                |
| `edit`, `delete`      | Stub only: edits or deletes an earlier step's message in its own thread; later steps stay in the current thread. A run or app message within `settleSeconds` fails it, also in a changed `!fork`'s new thread                                                                                                                                                 |
| `command`             | A mentioned `!mute`, `!unmute` or `!restart` in the thread of an earlier step: exactly one new app message holds every `contains`, and no run starts, also for 6 s after it                                                                                                                                                                                   |
| `fork`                | `true`: a mentioned `!fork <prompt>` in the thread of an earlier step. Exactly one app link-back follows it there; its permalink names the new root, which must be the app's top-level message with fork metadata for the sender. The answer is observed in the new thread, and later steps go there                                                          |
| `longAnswer`          | The answer arrives as a preview and `answer.md`; `previewContains` and `previewExcludes` check the preview                                                                                                                                                                                                                                                    |
| `table`               | Stub only: Slack must return a native table whose cells reconstruct the retained answer.                                                                                                                                                                                                                                                                      |
| `statusChecklist`     | Stub only: observes the initial single-line status message (`ts`), verifies the in-place checklist card upgrade on that exact `ts` with no duplicate status message, and confirms deletion after delivery                                                                                                                                                     |
| `followup`            | `contains` and `timeoutSeconds` (60 to 900): the step's answer scheduled a follow-up; the agent starts one more run for the step's request in time and its answer contains every text; the scenario is BLOCKED (`followups_required`) unless `FOLLOWUPS=on`                                                                                                   |
| `stopped`             | The answer's footer must be `⚠️ Stopped` (the run ended without a final answer); any other answer step fails with that footer                                                                                                                                                                                                                                 |
| `messageAttachments`  | Slack message attachments (fields, blocks) posted with the mention                                                                                                                                                                                                                                                                                            |
| `attachments`         | Files uploaded with the mention                                                                                                                                                                                                                                                                                                                               |
| `codeMode`            | `{ "reads": ["jira", "confluence"] }`, with `discovery`, in a scenario that `requires` `codeMode`: the run's inspection must list a successful `execute_typescript` script that itself completed a read of each named product (its receipt: a hash and the reads' tool IDs, never the program, arguments or results); `contains` asserts what the script read |
| `discovery`           | A gateway step of a scenario with tools (`"mode": "tools"`) that only reads                                                                                                                                                                                                                                                                                   |
| `webLatch`            | A `discovery` step whose private read must latch the conversation's web lookups ([web lookup policy](native-answer.md#web-lookups-after-private-reads)): its run records a `web-taint:` action                                                                                                                                                                |
| `webLatched`          | A step after a `webLatch` step of the same thread: its run uses no hosted search and fetches no URL but a `webFetch.url` of this or an earlier step. Whether the model asked for no other lookup or the policy refused one is not told apart. Not with `webSearch`                                                                                            |
| `publication`         | Publish scenarios: the task MR the step's run must publish (`host`, `project`, `projectId`, `targetBranch`, `files`, `media`, `followUp`, `watch`)                                                                                                                                                                                                            |

`channelSettings` uses the settings service API with `E2E_ADMIN_TOKEN`. It reads the exact prior settings first and
restores them at the end, also after a failure; an unconfirmed restore fails
the run. `{{channel.modelId}}` in `contains` stands for the model ID of the
channel's current model. With `longAnswer`, `contains` and `excludes` apply to
the downloaded `answer.md`, whose hash must equal the retained answer.

The driver checks that the stack is running and idle, and that the settings
service authorizes the exact sender and channel. If an earlier run's work is
still settling (for example the last request of a failed scenario), it waits
up to 120 s, checking every 5 s, before it blocks with
`native_test_work_not_idle`; a suite and a single `--scenario` run wait
alike, and the report records `idleWaitMs`. A step accepts only the run the
agent admitted for the step's own posted message (inspection's `messageTs`),
or for a `resume` the suspended run of the question step; never another run
of the thread. A refused inspection, for example while a step has disabled
the channel or blocked the sender, is recorded on the attempt as
`inspectionRefused` and never read as an absent or earlier run. It posts only as the harness
sender in its channel. It never retries an uncertain write or replays
execution. It edits or deletes only the sender's own messages of the same
run, in stub `edit` and `delete` steps, and records their hash first. When
such a step or a `refused` step sees a new app message, the report's
`unexpectedAppMessage` names it by timestamp, hash and length, and says
whether it is a run's status line; never its text. Reports and message timestamps stay under
`artifacts/native-live/<id>`; failed and interrupted attempts stay visible.
`--resume-report` rechecks a retained single-scenario report and continues
it; it never reposts an uncertain request.

## The live-scenario gate (T5)

A gateway scenario costs model tokens and minutes on every run. It is admitted
only when all of these hold:

1. **It needs a real model.** The behaviour depends on real model output or
   tool choice. If T0 to T4 can prove it, it belongs there.
2. **It is not covered elsewhere.** No other gateway scenario asserts the
   same behaviour. Extend an existing scenario's thread with a step before
   adding a new scenario.
3. **It is cheap by design.** Use the fewest turns, short prompts and the
   deployment default or an operator-preselected route for acceptance. Use
   web tools only when the scenario tests them.
4. **It has strong assertions.** Assert facts that depend on the model
   reading a real service or source. A reply-format check alone is not
   enough.
5. **It declares its purpose.** `covers` lists what it uniquely covers.
   `budget` gives its posted turns and an upper bound of model requests.

The driver enforces rule 5: it refuses a gateway scenario without `covers`
or `budget`, or with more turns than its budget. It fails a run whose model
requests exceed the budget, and it blocks a suite in which two gateway
scenarios claim the same `covers` entry. A suite does not rerun a scenario
that passed unchanged.

## Boundaries

Synthetic tests do not establish actual Slack or provider quality or
production cutover. Live tests use only the designated test instance, app and
channel and approved test tool instances. The sender credential stays in
`.env.e2e`. Keep all Slack messages, reports and stores. Never start a second Socket Mode adapter for
the same app. Never substitute missing operator fixtures or print
credentials. See [live-test-rules.md](live-test-rules.md) for the complete authorization
boundaries.

Cross-posting ([`slack_cross_post`](cross-post.md)) posts outside the
registered test channel, so neither the stub nor the gateway suite covers it.
The live test rules allow a manual check instead: a person's **Post** click
in the test channel, to the operator-designated
`E2E_SLACK_CROSS_POST_CHANNEL_ID` and `E2E_SLACK_CROSS_POST_CHANNEL_ID_2`
only. The model stub's `STUB_CROSS_POST <#C…>… <text>` directive calls the tool, but no scenario uses
it. For the check, the test workspace's **Cross-posting** switch is on;
turn it off again afterwards. Live acceptance stays BLOCKED until that manual
check passes with the workspace switch.

### Remote MCP instance checks

L1 runs the standalone client once against the reference n8n server. On the dedicated instance run
`npm run mcp:probe -- --instance-dir ~/support-agent-mcp-test --server n8n-org-chart`.
It compares discovery with the recorded contract and reads the org chart at depth one.

L2 uses the stub model and the real n8n server. After owner approval, the operator enables MCP,
selects only `get_org_chart` in Custom mode and assigns only n8n to the designated test channel.
Set `E2E_MCP_REFERENCE_ENDPOINT` in the instance’s private `.env.e2e` to the independently agreed reference URL.
Run `npm run test:native:live -- --instance-dir ~/support-agent-mcp-test --scenario tests/live/scenarios/l2/mcp-org-chart.json --run --switch-mode`.
The driver verifies the switch and assignment before posting. The model calls once and posts the
validated tree depth and node count. If interrupted after posting, pass the saved report to
`--resume-report` to continue the same Slack request. For `channel_tool_restore_unconfirmed`,
the report identifies the channel and lists its original built-in tool kinds and instance IDs
under `toolAssignment.original`. Ordinary T4 and CI exclude this scenario. Restore the exact prior
assignment and selection and switch MCP off after the check, including on failure.

L3 uses gateway mode with the same single assignment and requires separate owner approval.
Ask the natural question from the plan once, verify the model chose the assigned server and
`get_org_chart`, and retain structural evidence only. With owner approval and the server already configured, use
`npm run test:native:live -- --instance-dir ~/support-agent-mcp-test --mcp-reference-assignment assign`.
It verifies the reference endpoint, inventory and selection, requires the switch already on,
and uses the assignment fingerprint to assign only that server to the designated test channel.
Use the same command with `remove` during cleanup. Removal also works after switch-off.
Neither command posts to Slack or changes the deployment switch.
