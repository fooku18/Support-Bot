# Cutover

How to move a deployment of the TypeScript version to this one: what is different, in
which order the work goes, what to check, and how to go back. How this version runs
stands in [operations](operations.md); read that first.

It has been tried with synthetic services only: [`deploy/compose.yaml`](../deploy/compose.yaml)
as a whole, the sandbox under gVisor in Docker, and the templates for Kubernetes in a
cluster of one machine without gVisor. Nobody has yet moved a real deployment. Do it on
a test installation, with a Slack app of its own, before the real one.

## In short

Eight to eleven processes become one, with one more for sandboxes. Two databases become
one new, empty PostgreSQL database. `lumi import` takes the settings and the usage records
over; everything else starts empty. The Slack app, the public address and the addresses of
webhooks stay as they are. The old version is only stopped. Its databases are read and
never changed, so the way back is to start it again.

## Images

| Before | Now |
| --- | --- |
| `ghcr.io/fooku18/support-bot` with a role as argument | The same name, other content: one program, `lumi`. Without an argument it is the server |
| `ghcr.io/fooku18/support-bot-sandbox` | The same name, built from the same commit as the server. The two versions do not fit each other's sandbox |
| `support-agent/native-answer`, `adapter`, `cli-runtime`, `admin`, `egress`, `code-mode`, `model-stub`, tagged by `NATIVE_IMAGE_TAG` | Gone. Compose uses the published image too |
| `postgres` 17 by digest, with a `pg_hba.conf` that trusts everybody | `postgres:17-bookworm` with a password, or your own server |
| The record `main-pair` with the digests of the current pair | Gone. Both images of a commit have the tag `sha-<commit>`; the label `org.opencontainers.image.revision` of `main` says which commit is the newest. The workflow lists both digests |

A deployment repository that reads `main-pair` or compares pins has to look at the
label and the tags instead. The old images have the same names, so their last digests must
be written down before the [new workflows](#the-workflows-of-this-repository) publish.

## Processes and ports

| Before: argument, port | Now |
| --- | --- |
| `agent`, 9879 | The server, `serve`, port 8080 |
| `adapter`, 9881 | The server |
| `admin`, 9883, behind the HTTPS proxy | The server. The proxy now sends `ADMIN_PUBLIC_URL` to port 8080 |
| `cli-runtime`, 9877, with the Git broker | The server |
| `code-mode`, 9885 | The server |
| `telemetry`, Mastra Studio on 4111 | Gone. [`lumi ask`](operations.md#watching-it) shows one request, the log and the usage records all of them |
| `egress` with `EGRESS_MODE=sandbox`, 3128 and 3129 | `egress`, port 3128, with `/livez` on the same port |
| `registry-proxy`, 8443 | Part of `egress` |
| `egress` with `EGRESS_MODE=allowlist` (`egress-agent`, `egress-tools`), 3128 | Gone. The server connects itself, or through a [proxy of yours](operations.md#connections-of-the-server) |
| `mcp-egress`, 3128 | Gone. The server makes the same checks itself |
| Job `provision` | `migrate` |
| Job `upgrade`, `admin-cli provision-postgres` | `migrate`, before every start: an init container, or the service `migrate` in Compose |
| `admin-cli config-check --role …` | `check` with the environment of the server. `egress` checks itself when it starts |
| `admin-cli create-admin`, `set-password` | `admin <name>` |
| `admin-cli create-api-token` | `token <name>` |
| `/metrics` of `egress` on port 3129 | Gone. Its log names each refused host |
| `admin-cli sandbox-check` | [`sandbox-check`](operations.md#prove-that-they-are-shut-in), run in the server. The hosts are arguments instead of `SANDBOX_CHECK_…` |
| `admin-cli gitlab-probe`, `code-mode-probe` | Gone. The check of a connection, a refused clone and a refused plan say what is wrong |
| The daemon in a sandbox, 17080 | The same port |

- **Probes.** `/livez` and `/healthz` need no token. The bearer token of the agent's
  `/healthz` and `/readyz` is gone. A readiness probe of `/readyz` moves to `/healthz`:
  [the other is for a monitor](operations.md#watching-it).
- **Rollout.** `Recreate` and the ten minutes to end become `RollingUpdate` with one
  pod more and 150 seconds. The fence before a deploy (`/native/fence`, `/native/status`)
  is gone, so take it out of the pipeline.
- **Rights in the cluster.** The service account of the server needs `create`, `get`,
  `list`, `delete` on `pods` and `create`, `delete` on `persistentvolumeclaims`, only in
  the namespace of the sandboxes. Nothing else needs an account.
- **Network policies.** Those between the old processes go. The new ones are in
  [`lumi.yaml`](../deploy/kubernetes/lumi.yaml) and
  [`sandboxes.yaml`](../deploy/kubernetes/sandboxes.yaml).
- **Subnets and networks of Compose.** `nativedb`, `frontend`, `tools`, `mcp`,
  `mcp-admin`, `code-mode`, `outbound`, `ingress` and their five fixed subnets go. The
  new stack has `database`, and `lumi-sandboxes` for work on code.
- **The HTTPS proxy** must set `X-Forwarded-Proto: https` as before. Pages need no
  WebSocket any more. `/hooks/` must be reachable for the senders of webhooks as before.

## Settings

Unchanged in name and meaning: `MODEL_CATALOG`, `MODEL_DEFAULT_KEY`,
`NATIVE_ANTHROPIC_…`, `NATIVE_OPENAI_…`, `NATIVE_VERTEX_…`, `SLACK_APP_TOKEN`,
`SLACK_CLIENT_ID`, `SLACK_CLIENT_SECRET`, `ADMIN_PUBLIC_URL`, `ADMIN_OIDC_…`,
`ADMIN_PASSWORD_LOGIN`, `THREAD_REPLY_MODEL`, `REANSWER_LADDER`, `SANDBOX_MAX`. They all belong
to the one server now, and each may end in `_FILE`. Keep the keys of `MODEL_CATALOG`: the
channels name them.

One wrong setting stops the whole bot from starting, not the settings pages alone, for
example a malformed `ADMIN_OIDC_EMAIL_DOMAINS`. `lumi check` finds it beforehand.

| Before | Now |
| --- | --- |
| `ADMIN_STORE_KEY` | `ENCRYPTION_KEY`, a new one. Only the [import](operations.md#import-from-the-typescript-version) needs the old key, and `ADMIN_DATABASE_URL` or `ADMIN_DB` with it |
| `NATIVE_PG_HOST`, `NATIVE_PG_PORT`, `NATIVE_PG_PASSWORD`, `NATIVE_PG_SSLMODE`, `PGSSLMODE`, `NATIVE_PG_SSLROOTCERT`, `NATIVE_RUNTIME_PASSWORD_FILE`, `ADMIN_DATABASE_URL`, `ADMIN_DB` | `DATABASE_URL`. `require` checked the certificate before; now only `sslmode=verify-full` does |
| `NATIVE_PG_ADMIN_PASSWORD`, `NATIVE_PG_SOCKET` | `DATABASE_URL` of `lumi migrate`, if the server has a [role of its own](operations.md#postgresql) |
| `NATIVE_WEB_FETCH_MODEL`, `NATIVE_WEB_FETCH_API_KEY`, `NATIVE_WEB_FETCH_BASE_URL` | `PAGE_READER_MODEL`, `PAGE_READER_API_KEY`, `PAGE_READER_BASE_URL` |
| `ADMIN_HOST_PORT` | `LUMI_PORT` in Compose |
| `ADMIN_PORT`, `ADMIN_HOST_BIND`, `NATIVE_BIND_HOST`, `NATIVE_APPLICATION_PORT`, `NATIVE_ADAPTER_PORT`, `CLI_RUNTIME_PORT`, `EGRESS_PROXY_PORT` | `LISTEN` |
| `NODE_EXTRA_CA_CERTS` | `SSL_CERT_FILE`, a file with [the CAs of the system and yours](operations.md#connections-of-the-server) |
| `CODING_MODE` | `SANDBOX_IMAGE` turns work on code on |
| `CODING_PUBLISH` | The [token of GitLab](operations.md#gitlab): what it may do decides |
| `CODING_MR_REVIEWERS` | **Reviewers** of each [GitLab connection](operations.md#gitlab). The import does not fill it in |
| `SANDBOX_PROVIDER` | Follows from `SANDBOX_POD_TEMPLATE` or `SANDBOX_NETWORK` |
| `SANDBOX_TEMPLATE_FILE`, `SANDBOX_CLAIM_TEMPLATE_FILE` | `SANDBOX_POD_TEMPLATE` or `SANDBOX_POD_TEMPLATE_FILE`. The workspace is an `ephemeral` volume in the pod, a claim is only for the cache, and the proxy belongs into `SANDBOX_PROXY` instead of the template |
| `SANDBOX_NAMESPACE` | `metadata.namespace` in the template |
| `EXECUTOR_EGRESS_HOSTS`, `EXECUTOR_EGRESS_RUNTIME_HOSTS`, `NATIVE_SANDBOX_EGRESS_HOSTS`, `NATIVE_SANDBOX_EGRESS_RUNTIME_HOSTS` | `EGRESS_HOSTS`. A host with a private address belongs to `EGRESS_INTERNAL_HOSTS` and is refused otherwise |
| `REGISTRY_PROXY_…` | The same settings on `lumi egress`, without `REGISTRY_PROXY_TOKEN_SERVICE` and `REGISTRY_PROXY_PORT` |
| `MCP_DENY_CIDRS`, `MCP_MESH_ROUTED_HOSTS` | `REFUSED_DESTINATIONS` on the server, both in one list |

Gone, with nothing to do for it:

| Setting | Why |
| --- | --- |
| `SUPPORT_AGENT_SERVICE_TOKEN`, `SERVICE_TOKEN`, `ADMIN_INTERNAL_TOKEN`, `ADMIN_ADAPTER_TOKEN`, `ADMIN_SECRET_TOKEN`, `ADMIN_CODING_SECRET_TOKEN`, `CLI_RUNTIME_TOKEN`, `CLI_RUNTIME_URL`, `ADMIN_URL`, `NATIVE_ADAPTER_URL`, `NATIVE_APPLICATION_URL`, `CODE_MODE_URL`, `CODE_MODE_PORT`, `CODE_MODE_MAX_CONCURRENT` | Processes that talked to each other are one |
| `ADMIN_SESSION_KEY` | Sessions are in the database. Everybody signs in once more |
| `ADMIN_STUDIO_URL`, `NATIVE_OBSERVABILITY_…`, everything with `STUDIO` | No Studio |
| `ADMIN_UI_LOGIN_REQUIRED` | Everybody signs in. A colleague without single sign-on gets a password account |
| `ADMIN_STORE_DIR` | No SQLite. The import reads the file in it, named by `ADMIN_DB` |
| `SUPPORT_AGENT_INSTANCE`, `COMPOSE_PROJECT_NAME`, `NATIVE_IMAGE_TAG`, `NATIVE_FRONTEND_SUBNET`, `NATIVE_TOOLS_SUBNET`, `NATIVE_DB_SUBNET`, `NATIVE_MCP_SUBNET`, `NATIVE_MCP_ADMIN_SUBNET`, `SUPPORT_AGENT_…_SUBNET` | The database has an ID; the networks need no numbers |
| `GITLAB_HOSTS`, `ATLASSIAN_SITES`, `DATADOG_SITES`, `CLOUDFLARE_HOSTS` | The connection names the host |
| `EGRESS_PROXY_URL`, `MCP_EGRESS_PROXY_URL`, `MCP_EGRESS_MODE`, `EGRESS_MODE`, `EGRESS_ALLOWED_HOSTS`, `EGRESS_CONNECT_PASSTHROUGH`, `SUPPORT_AGENT_EGRESS_EXTRA_HOSTS` | One proxy, for the sandboxes. `HTTPS_PROXY` counts for the server |
| `EGRESS_MAX_TUNNELS`, `EGRESS_MAX_TUNNELS_PER_CLIENT`, `EGRESS_STATUS_PORT`, `EGRESS_IDLE_TIMEOUT_MS` | Fixed limits |
| `WEB_LOOKUP_TAINT_MODE` | Always as with `enforce`. Where it was `log` or `off`, people notice that a thread cannot search the web any more once the bot has read private data there |
| `FOLLOWUPS`, `WEBHOOKS`, `GITLAB_REVIEW_COMMENTS`, `CODING_REVIEW`, `CODING_MR_DRAFT`, `CODING_MR_STATUS`, `CODING_MR_MENTIONS`, `CI_FIX_MAX_ATTEMPTS` | No switches of a rollout. The [specs](../specs/README.md) say how each works |
| `CODING_MR_DIGESTS` | `watch !7` is gone. Where it was on, new comments of a merge request no longer come into its thread; the status message counts them |
| The switch for remote MCP servers in **Application settings** | A server is used in the channels that were given it. **Turn off** on its page stops it. When the switch was off, the servers come over turned off |
| `THREAD_REPLY_DECIDER_URL`, `THREAD_REPLY_DECIDER_MODEL`, `THREAD_REPLY_DECIDER_CLIENT_ID` | A model of the catalog decides, `THREAD_REPLY_MODEL` |
| `NATIVE_OUTPUT_TOKENS_…` | `maxOutputTokens` of a model in the catalog |
| `NATIVE_LENGTH_RETRIES`, `NATIVE_DEFAULT_CODING_EFFORT`, `TOOL_INSTANCE_PROBE_MS`, `COST_RETENTION_DAYS` | Fixed values |
| `SLACK_SOCKET_MODE` | Without `SLACK_APP_TOKEN` the bot does not connect |
| `NATIVE_CODING_STORE`, `CODING_WORKSPACE_TTL_DAYS`, `SANDBOX_MAX_PARKED`, `SANDBOX_IDLE_TTL_SECONDS`, `SANDBOX_PARK_TTL_DAYS`, `SANDBOX_READY_TIMEOUT_SECONDS`, `SANDBOX_COMMAND_TIMEOUT_MS`, `SANDBOX_RUNC_COMPAT` | The work is in the database; the limits are in the spec |
| `SANDBOX_CHECK_…` | Arguments of [`sandbox-check`](operations.md#prove-that-they-are-shut-in) |
| `SANDBOX_STATIC_URL`, `SANDBOX_STATIC_TOKEN`, `NATIVE_SANDBOX_TOKEN`, `NATIVE_TEST_…`, `NATIVE_MODEL_STUB`, `MODEL_STUB_PORT`, `SLACK_API_URL` | Belonged to test stacks |
| `SUPPORT_AGENT_REVISION` | The label `org.opencontainers.image.revision` of the image |

## Secrets

| Secret | What happens |
| --- | --- |
| Slack app-level token, client ID, client secret | Taken over |
| Bot token of each workspace, credentials of the connections and the MCP servers | Imported, encrypted with the new key. The import needs `ADMIN_STORE_KEY` once |
| Keys of the models, the page reader, single sign-on | Taken over |
| `ENCRYPTION_KEY`, the password of the new database | New. Keep the key apart from the backups |
| Login, certificate and key of the registry proxy | Taken over, now mounted into `lumi egress` |
| The tokens between the old processes, `ADMIN_SESSION_KEY`, `NATIVE_PG_ADMIN_PASSWORD` | Deleted when the way back is no longer needed |

## Volumes and data

| Before | Now |
| --- | --- |
| Compose volume `native-pg-data`, database `native_answer`: conversations, runs, traces | Not taken over. The new volume is `database` |
| Settings: the directory `ADMIN_STORE_DIR` with `admin.sqlite`, or the settings database | Imported into the new database |
| Compose volume or claim `native-coding`: checkouts and watches | Not taken over |
| Compose volume `native-pg-socket` | Gone |
| Claims and pods of sandboxes, `sandbox-ws-…` | Not taken over; delete them |
| Nothing | `work`, an `emptyDir` in Kubernetes, for projects being cloned. It holds nothing worth keeping |

### Steps in the database

1. Create an empty PostgreSQL 17 database for this version. Use neither of the old two.
2. `lumi migrate` creates everything in it.
3. `lumi import` copies the settings and the usage records, see [how to run
   it](operations.md#import-from-the-typescript-version) and [what it takes
   over](../specs/import.md). `lumi import --dry-run` shows the same report and changes
   nothing.

### What people notice

- Requests that work or wait for an answer when the old version stops are not
  continued. Neither are follow-ups, plans that nobody confirmed, and the status of open
  merge requests.
- The buttons under old answers do nothing any more.
- In an old thread the bot remembers nothing. It reads the thread again when somebody
  mentions it there. Until then it leaves replies without a mention alone, and it does not
  know that a thread was muted.
- The usage pages go on where they were, and a monthly budget counts what the old version
  spent this month too. The list of answers somebody voted on starts empty.
- The bot is silent in a channel shared with another organization until an administrator
  confirms the channel once.
- Merge requests that the old version opened are neither updated nor watched.
- Everybody signs in to the settings again.
- Scripts that use the API of the settings: `host` of a connection is now in `settings`,
  and `credential` is an object. The tokens stay valid.

## Before the day

1. Run this version as a test installation next to the old one: a Slack app of its own, a
   database of its own, its own namespace for sandboxes. Import the settings there, and
   before the first start take away what would post as the real bot: `update workspaces set
   bot_token = ''; update triggers set enabled = false;`. Then choose **Add to Slack**
   with the app of the test installation.
2. Compare answers on real questions: `lumi ask -channel … -json` on the test installation
   against the same question in Slack with the old version.
3. Try one change of code to a merge request in a test project, under the real runtime
   class, and look into the log of `lumi egress` for refused hosts.
4. Set up the new deployment completely, with zero replicas, and run `lumi check` with its
   environment.
5. Write down the digests of the two images that run now, and keep their manifests.
6. Finish or close the merge requests of the old version. Ask people to finish open plans.
7. Choose an hour with little traffic and tell people that the bot is away for some minutes
   and forgets what it was working on.

## On the day

1. Back up both old databases and `ADMIN_STORE_DIR`.
2. List the follow-ups that are open, so that somebody can ask for them again:

   ```sql
   select task_key, due_at, cron, timezone, instruction from native_agents.followups where state = 'pending' order by due_at;
   ```

3. Fence the old agent. In its container, send `POST http://127.0.0.1:9879/native/fence`
   with `{"owner":"cutover"}` and the header `Authorization: Bearer <SERVICE_TOKEN>`. Then
   ask `GET /native/status` until every count in `blocking` is zero. The fence falls after
   15 minutes; to wait longer, send `/native/fence/renew` with `owner` and the `epoch` of
   the first answer.
4. Stop the adapter first, then the agent and all other processes of the old version, and
   pause the jobs of your pipeline that could start it again. **Two versions must never use
   the same Slack app at the same time:** Slack gives each message to only one of them.
5. Run `lumi migrate`, then [import](#steps-in-the-database) the settings.
6. Start `serve`, and `egress` for work on code.
7. Point the HTTPS proxy at port 8080 of the new server.

Slack sends messages again for some minutes when nobody takes them, so a mention during
a short break is answered afterwards. After a longer one people have to ask again.

## What to check

1. The log has `working`, and `/readyz` says `true` three times.
2. The settings pages: sign in; every workspace and channel is there; every connection
   says that it works.
3. In a test channel: a mention with a question that needs a tool; a question in the
   same thread; a file; `!help`; `!config`.
4. A webhook, with the address it had before.
5. The next schedule posts once, at its time.
6. Work on code: a small change in a test project up to the merge request. A pull of a
   private image in the sandbox, if you use them.
7. After an hour: no `run failed`, `crashed` or `connection refused by its service` in the
   log. After a day: the costs on the usage pages against those of your provider.
8. A [backup](operations.md#backup-and-restore), and its restore into another database.

## The way back

At any time before the old databases are deleted:

1. Stop the new server, set to zero replicas in Kubernetes, and see that it has gone.
2. Start the old version with the digests and settings written down before. A new start
   has no fence.
3. Point the HTTPS proxy back at port 9883.
4. Delete the sandboxes that the new server left: pods with the label
   `support-agent/sandbox` in its namespace, or containers with the label `lumi.sandbox`.

The old version goes on where it stopped and does not know what happened since:

- Changed settings, new webhooks, schedules and connections of the new version are not in
  it. Do changes that must stay in both, or wait with them.
- When a credential was renewed in between, enter it in the old settings too. For a new
  token of Slack, add the bot to Slack again there.
- Its schedules and follow-ups that came due within the last hour run at once, also if the
  new version ran them already. What came due earlier is skipped, and what is due later
  comes at its time. When one must not run twice, wait until its hour is over.
- Within six hours after it was stopped, it continues changes of code that the stop cut
  off. If somebody has asked the new version for the same change, there will be two merge
  requests.
- It reads the answers of the new version in Slack like any message. Buttons under them do
  nothing.
- Follow-ups and plans of the new version are lost, and nobody watches the merge requests
  it opened.

Before the next attempt give the new version another empty database. With the old one it
would continue what was open there.

## Afterwards

After two weeks without going back, delete:

- the old deployments, services, network policies, service accounts and secrets, or the
  containers and networks of the old Compose stack;
- the volumes `native-pg-data`, `native-pg-socket`, `native-coding`, the old databases with
  their roles, and `ADMIN_STORE_DIR`, after a last backup that you delete later;
- pods and claims with the label `support-agent/sandbox` in the old namespace;
- the tag `main-pair` and old packages in the registry, and `ADMIN_STORE_KEY`.

## The workflows of this repository

`deploy/ci/` has the new workflows. GitHub runs only what is in `.github/workflows/`, and
there the workflows of the TypeScript version remain until somebody whose access may change
workflows replaces them:

1. Write down the digests of the two images that `main-pair` names. A deployment that
   follows the tag `main` has to name them instead, because the new images take that tag.
2. Copy `deploy/ci/ci.yml` over `.github/workflows/ci.yml`, and `deploy/ci/images.yml` to
   `.github/workflows/images.yml`.
3. Delete `.github/workflows/publish-runtime-image.yml`.
4. If a rule of `main` requires the check `checks`, let it require `Gate`.

Do the second and third step in the pull request that removes the TypeScript version, so
that the gate runs on it. Without them both old workflows fail at `npm ci`; nothing is
published then, and nothing is tested either. After the merge the new `images.yml`
publishes the first pair by itself.

## The TypeScript version in this repository

Its files are gone; the history has them. This version was compared with 0.3.0 at commit
`baecc6dc1fa0f3df649c8e858b75984bbda85e58`, and later states are on `main` up to the
commit that removed them. A checkout beside this one is enough to read or to build it:

```sh
git worktree add --detach ../typescript <commit>
docker build -f ../typescript/deploy/Dockerfile --target admin -t support-agent/admin:go-baseline ../typescript
```

This is the image that makes the old stores for the tests of the import
(`internal/settings/legacy/testdata/make.sh`). The import needs a store that `baecc6dc` or a
later commit has worked with, also when your deployment runs an older one. For the way back
take the commit your deployment runs.

Once no deployment has to come over any more, `lumi import`, `internal/settings/legacy`,
the module `modernc.org/sqlite`, `specs/import.md`, the lines of `.gitignore` about that
version and this page go too.
