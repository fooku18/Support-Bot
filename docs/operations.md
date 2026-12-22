# Operations

What an operator or administrator has to do outside the bot. What each capability
does stands in its [spec](../specs/README.md).

## Settings pages

Set `ADMIN_PUBLIC_URL` to the public address of the server, such as
`https://lumi.example.com`, without a path. Without it the pages and the API are
off. The server speaks HTTP on `LISTEN` (`:8080`), so put a proxy with a
certificate in front of it. The proxy must set `X-Forwarded-Proto: https` itself
and never pass on the one of the browser: requests without it are refused. Only
the health checks work without HTTPS:

| Address | Answers 200 | For |
| --- | --- | --- |
| `/livez` | always | restarting a process that hangs |
| `/healthz` | while the process can use its database | the proxy |
| `/readyz` | the same, and says whether this process works and is connected to Slack | people and monitors |

Create the first administrator with `lumi admin <name>` where the server runs, with
its environment. It prints a password once; sign in and change it under your name.
The same command lets an administrator in again whose password is lost, unless
passwords are turned off.

**Single sign-on.** Register a confidential OpenID Connect client with your
provider, with the redirect address `<ADMIN_PUBLIC_URL>/login/oidc/callback` and the
scopes `openid email`. Then set all four:

| Variable | Value |
| --- | --- |
| `ADMIN_OIDC_ISSUER` | the address of the provider, such as `https://accounts.example.com` |
| `ADMIN_OIDC_CLIENT_ID`, `ADMIN_OIDC_CLIENT_SECRET` | the client |
| `ADMIN_OIDC_EMAIL_DOMAINS` | the domains that may sign in, separated by commas; a subdomain needs its own entry |

- The provider must send `email` and `email_verified: true`. Microsoft Entra ID
  sends no `email_verified` and does not work.
- With Google (`https://accounts.google.com`) the account must also belong to a
  Workspace with one of the domains, which keeps out personal accounts that use an
  address of the company.
- The server needs HTTPS to the provider. For Google that is `accounts.google.com`
  and `oauth2.googleapis.com`.
- Everybody of these domains becomes a member with the first sign-in. Make one of
  them an administrator under **Accounts**, then `ADMIN_PASSWORD_LOGIN=false` turns
  passwords off. To get in without single sign-on, set it to `true` again.

**API.** `lumi token <name>` or **API tokens** creates a token; send it as
`Authorization: Bearer <token>`. It can do whatever an administrator can and does not
expire, so give each script its own and delete it when the script goes.

## Slack app

1. Put the host of `ADMIN_PUBLIC_URL` into `redirect_urls` of the
   [manifest](../deploy/slack-app-settings.json), choose a name, and create the app
   with **Create New App → From a manifest**. It asks for the scopes and events the
   bot uses.
2. Create an app-level token with the scope `connections:write` and set it as
   `SLACK_APP_TOKEN`. One app belongs to one database: Slack gives each event to
   only one of the connections of an app.
3. Set `SLACK_CLIENT_ID` and `SLACK_CLIENT_SECRET`, open **Workspaces** and choose
   **Add to Slack**. The link works for ten minutes and once, so somebody else who
   may install apps can use it. Send it to nobody else: it can add any workspace, and
   everybody there can then use the bot at your cost.
4. Invite the bot to a channel, which turns the channel on.

Install the app again the same way after its scopes changed; that stores the new
token. `chat:write.public` is optional: without it the bot posts in another channel
only where it was invited.

## Messages without a mention

The Slack app needs the events `message.channels` and `message.groups` beside
`app_mention`. Everything else is in the settings of a channel; the
[spec](../specs/replies.md) says when the bot answers.

- **The model that decides.** `THREAD_REPLY_MODEL` holds a key of `MODEL_CATALOG`.
  It has 5 seconds. Take a model of middle size, such as Claude Sonnet: the
  smallest ones answer more of what people say to each other.
- **Trusting another app.** Turn on new messages in its channel and let the app
  post something. The log line `bot message skipped` with
  `reason=sender_not_trusted` holds the bot ID to enter in the settings.
- **Why it answered or kept quiet.** The lines `automatic reply accepted` and
  `automatic reply skipped` name the reason, channel, message and thread. The reason
  `decider` is the judgement of the model, and `decider_unavailable` means that it gave
  none. The others name a rule or a limit.

## Models for another try

`REANSWER_LADDER` lists the models that the buttons after a **Not helpful** vote
offer: at most two families of keys of `MODEL_CATALOG`, each from the weakest to
the strongest, such as `{"claude":["sonnet","opus"],"gemini":["flash","pro"]}`.
Without it the buttons offer the same model again and more effort.

## Cost and budgets

- **Where the figures come from.** Each request to a model is a row in the database
  with its tokens and the list price of that moment ([spec](../specs/analytics.md)).
  They are estimates: discounts of a contract and taxes are not in them, so compare
  them with the invoice before you set tight budgets. A model without a known price
  costs nothing here, and the pages say how many requests are priced.
- **Reports.** `GET /api/costs?from=2026-11-01&to=2026-11-30&group=channel` and
  `/costs.csv` with the same parameters take an API token. `group` is `day`,
  `channel`, `purpose`, `model` or `route`. Rows older than 400 days are deleted, so
  export what you need longer.
- **A budget** ([spec](../specs/budgets.md)) stops new work, not work that runs, so a
  month can end above it. The log line `request refused` with the reason
  `channel_budget_used_up` or `workspace_budget_used_up` says that one was. An
  administrator raises it on the page the overview links to, and the next message is
  answered; a refused one has to be sent again.
- **Coming from the TypeScript version.** `COST_RETENTION_DAYS` is gone. The month
  starts with nothing spent, because the old ledger is not taken over.

## Sandboxes

Work on code needs a place to run it ([spec](../specs/sandbox.md)). The server
makes one sandbox for each thread and removes it again. Without `SANDBOX_IMAGE`
there is no work on code.

| Setting | Meaning |
| --- | --- |
| `SANDBOX_IMAGE` | Image of the sandbox, built from the same commit as the server: `docker build -f deploy/sandbox/Dockerfile .` |
| `SANDBOX_POD_TEMPLATE_FILE` | Path of the template below. The sandboxes are then pods |
| `SANDBOX_NETWORK` | Name of a Docker network. The sandboxes are then containers in it |
| `SANDBOX_PROXY` | Address of the proxy that is their only way out, such as `http://egress:3128` |
| `SANDBOX_MAX` | How many may exist at a time, default 5. Plan 8 GiB of memory for each |
| `DOCKER_HOST` | With Docker: `unix://` or `tcp://` address of the engine, default `unix:///var/run/docker.sock` |

The server needs a writable temporary directory with room for the projects it
clones, 10 GiB is ample. It reaches every sandbox on port 17080.

### Kubernetes

The runtime class must hold back hostile code, as gVisor does. Give the sandboxes a
namespace of their own: whoever may create pods in a namespace can read its secrets.

```yaml
apiVersion: v1
kind: Pod
metadata:
  namespace: sandboxes
spec:
  runtimeClassName: gvisor
  terminationGracePeriodSeconds: 20
  containers:
    - name: sandbox
      securityContext:
        seccompProfile: { type: RuntimeDefault }
        capabilities:
          drop: [ALL]
          add: [AUDIT_WRITE, CHOWN, DAC_OVERRIDE, FOWNER, FSETID, KILL, MKNOD, NET_ADMIN, NET_BIND_SERVICE,
            NET_RAW, SETFCAP, SETGID, SETPCAP, SETUID, SYS_ADMIN, SYS_CHROOT, SYS_PTRACE]
      resources:
        requests: { cpu: "1", memory: 4Gi }
        limits: { memory: 8Gi }
      volumeMounts:
        - { name: workspace, mountPath: /workspace }
        - { name: workspace, mountPath: /tmp, subPath: .tmp }
  volumes:
    - name: workspace
      ephemeral:
        volumeClaimTemplate:
          spec:
            accessModes: [ReadWriteOnce]
            storageClassName: fast
            resources: { requests: { storage: 50Gi } }
---
apiVersion: v1
kind: PersistentVolumeClaim
spec:
  accessModes: [ReadWriteOnce]
  storageClassName: fast
  resources: { requests: { storage: 20Gi } }
```

The capabilities are for Docker inside the sandbox and count only within gVisor. The
second document is optional: with it, downloaded packages are kept for the next
sandbox of the same project. The server fills in name, labels, image and key, and
adds `SANDBOX_PROXY`. Its service account needs, in that namespace, `create`, `get`,
`list` and `delete` on `pods` and `create` and `delete` on `persistentvolumeclaims`.

Nothing in a pod keeps its code away from the cluster network, the metadata service of the
cloud or the other sandboxes. A network policy does, and the cluster's network plugin has
to enforce it. The names of the proxy and the server are examples:

```yaml
apiVersion: networking.k8s.io/v1
kind: NetworkPolicy
metadata: { name: sandboxes, namespace: sandboxes }
spec:
  podSelector: {}
  policyTypes: [Ingress, Egress]
  ingress:
    - from:
        - namespaceSelector: { matchLabels: { kubernetes.io/metadata.name: lumi } }
          podSelector: { matchLabels: { app: lumi } }
      ports: [{ port: 17080 }]
  egress:
    - to:
        - namespaceSelector: { matchLabels: { kubernetes.io/metadata.name: lumi } }
          podSelector: { matchLabels: { app: egress } }
      ports: [{ port: 3128 }]
    - to:
        - namespaceSelector: { matchLabels: { kubernetes.io/metadata.name: kube-system } }
          podSelector: { matchLabels: { k8s-app: kube-dns } }
      ports: [{ port: 53, protocol: UDP }, { port: 53, protocol: TCP }]
```

The rule for DNS lets a sandbox send data out in the names it asks for. Leave it out when
`SANDBOX_PROXY` is an IP address.

### Docker

For development, on a machine that holds nothing else of value. It is no wall: a command
in a sandbox can take over the machine ([D22](decisions.md)), and the server needs the
Docker socket, which makes it root there too. The sandboxes share the network and reach
each other's ports; the daemon in each accepts only the server. Make the network internal,
so that the proxy is the only way out. The server has to be in it too.

### When something fails

The model tells the user the reason that Docker or Kubernetes gives, and the log has
it in `sandbox ended`. Sandboxes carry the label `lumi.sandbox` in Docker and
`support-agent/sandbox-owner` in Kubernetes, each with an ID that belongs to the
database. After a crash the server removes those it does not know, so never let two
databases with the same content use one cluster.

### A private registry

Its images come through the proxy. The sandbox trusts a certificate it finds at
`/etc/sandbox/certs.d/<host>/ca.crt`. In Kubernetes mount it in the template; with
Docker build an image from the sandbox's that contains it.

### Coming from the TypeScript version

| Before | Now |
| --- | --- |
| `SANDBOX_PROVIDER` | Follows from `SANDBOX_POD_TEMPLATE_FILE` or `SANDBOX_NETWORK` |
| `SANDBOX_TEMPLATE_FILE`, `SANDBOX_CLAIM_TEMPLATE_FILE` | `SANDBOX_POD_TEMPLATE_FILE`. The workspace is an `ephemeral` volume in the pod, a claim is only for the cache |
| `SANDBOX_NAMESPACE` | `metadata.namespace` in the template |
| `SUPPORT_AGENT_INSTANCE` | An ID in the database |
| `SANDBOX_MAX_PARKED`, `SANDBOX_IDLE_TTL_SECONDS`, `SANDBOX_PARK_TTL_DAYS`, `SANDBOX_READY_TIMEOUT_SECONDS`, `SANDBOX_COMMAND_TIMEOUT_MS`, `CODING_WORKSPACE_TTL_DAYS` | Gone; the limits are in the spec |
| `SANDBOX_STATIC_URL`, `SANDBOX_STATIC_TOKEN`, `SANDBOX_RUNC_COMPAT` | Gone; `SANDBOX_NETWORK` makes a sandbox for each thread |
| `CODING_MODE` | `SANDBOX_IMAGE` turns work on code on |
| `NATIVE_CODING_STORE` and its volume | Gone; the work is in the database |

The old pods and claims are not taken over. Delete them once the old version is off.

## Connections

An administrator adds a connection in the settings and assigns it to the
channels that may use it. Everybody in such a channel can ask for everything the
credential can read. So use an account whose access matches what these people
may see. The bot checks every connection when it starts and every five minutes,
and shows what is wrong with it.

To renew a credential, create the new one, enter it, wait for the check, then
revoke the old one. A field that stays empty keeps its credential. Note the date
on which a credential expires: the bot cannot see it coming.

### GitLab

Enter the host and an access token with the scope `read_api`. The bot reads every
project the token reaches. A personal token dies with the account of its owner; the
token of a group or a project does not.

The server needs HTTPS to the host, on port 443.

### Jira and Confluence

Create the tokens as the account the bot should read with, at
<https://id.atlassian.com/manage-profile/security/api-tokens>, with **Create API
token with scopes**. A token belongs to one product. One is enough if the bot
needs only that product.

| Product | App | Scopes |
| --- | --- | --- |
| Jira | Jira | `read:jira-work`, `read:jira-user` |
| Confluence | Confluence | `read:space:confluence`, `search:confluence`, `read:page:confluence` |

- Select no scope that writes, deletes or manages. A token without scopes, or
  one for the app "Atlassian MCP", does not work.
- A token lasts at most one year.
- The cloud ID is the `cloudId` that `https://<site>/_edge/tenant_info` shows.
- The server needs HTTPS to `api.atlassian.com`.

### Datadog

A connection needs the site, such as `datadoghq.eu`, and an access token. The bot
speaks with `https://mcp.<site>/v1/mcp` only, and the server needs HTTPS to that
host. Government sites have no such server.

Create the token under **Organization Settings → Access Tokens**. A personal token
dies with the account of its owner; a **service access token** of a service account
does not. Its expiry cannot be changed later. Give it the scope `mcp_read` and the
read scopes of what the bot should see. With `mcp_read` alone every tool fails for a
missing permission.

| Data | Scopes |
| --- | --- |
| Search logs | `logs_read_data`, `logs_read_index_data` |
| Count and group logs | the above and `timeseries_query` |
| Say that logs have expired | `logs_read_config` |
| Monitors | `monitors_read` |
| Metrics | `metrics_read`, `timeseries_query` |
| Traces | `apm_read` |
| Error tracking | `error_tracking_read` |
| Dashboards | `dashboards_read` |
| Incidents | `incident_read` |
| Events | `events_read`, `timeseries_query` |
| Hosts | `hosts_read`, `timeseries_query` |
| Real user monitoring | `rum_apps_read` |

Never give it `mcp_write` or another scope that ends in `_write`. The bot leaves out
the tools that change something, but only the token makes sure: some of Datadog's
tools read or change depending on their inputs. When an answer names a missing
permission, create a new token with that read scope too. The bot sees all that the
owner of the token sees.

Datadog allows 50 calls in 10 seconds and 100,000 a month.

### Cloudflare

A connection needs an API token. Prefer one of the account (**Manage Account →
Account API Tokens**), because one of a user dies with the user. Its permissions are
all `Read`:

| Scope | Permission | Needed for |
| --- | --- | --- |
| Zone | Zone | the list of zones; no connection works without it |
| Zone | Analytics | requests, traffic, cache |
| Zone | Logs | firewall events |
| Account | Account Settings | a connection with an account ID |
| Account | Account Analytics | datasets of the whole account |

Limit its zone resources to what the bot may see, and set no filter for client
addresses. Never use a token with an `Edit` permission or the global API key. Names
of zones in the connection narrow this further, but not for data of the whole
account: leave the account ID empty when the bot must not see other zones.

Cloudflare allows 1,200 requests and 300 queries in 5 minutes. The server needs
HTTPS to `api.cloudflare.com`.

### Opsgenie

Enter the API key of a user, or better of an API integration that may only read.
A key sees the routing, the schedules and the alerts of the whole account.
Accounts in the EU region do not work.

The server needs HTTPS to `api.opsgenie.com`.

### Optimizely

Enter a [personal access token](https://docs.developers.optimizely.com/feature-experimentation/docs/personal-access-tokens).
It has no scopes and can do what its user can; the bot only reads. The user's
access decides which projects the bot sees, so a user with a read-only role in
only those projects is the safest. The names and descriptions of the projects in
Optimizely are what the model chooses by.

The server needs HTTPS to `api.optimizely.com`.
