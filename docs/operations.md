# Operations

What an operator or administrator has to do outside the bot. What each capability
does stands in its [spec](../specs/README.md).

## Settings pages

Set `ADMIN_PUBLIC_URL` to the public address of the server, such as
`https://lumi.example.com`, without a path. Without it the pages, the API and
[webhooks](#webhooks) are off, and the bot links to no settings in Slack. The server
speaks HTTP on `LISTEN` (`:8080`), so put a proxy with a certificate in front of it.
The proxy must set `X-Forwarded-Proto: https` itself and never pass on the one of the
sender: requests without it are refused. Only the health checks work without HTTPS:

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

## Sandboxes

Work on code needs a place to run it ([spec](../specs/sandbox.md)). The server
makes one sandbox for each thread and removes it again. Without `SANDBOX_IMAGE`
there is no work on code.

| Setting | Meaning |
| --- | --- |
| `SANDBOX_IMAGE` | Image of the sandbox, built from the same commit as the server: `docker build -f deploy/sandbox/Dockerfile .` |
| `SANDBOX_POD_TEMPLATE_FILE` | Path of the template below. The sandboxes are then pods |
| `SANDBOX_NETWORK` | Name of a Docker network. The sandboxes are then containers in it |
| `SANDBOX_PROXY` | Address of [their proxy](#the-proxy-of-the-sandboxes), such as `http://egress:3128`. They get it as `HTTPS_PROXY` and `HTTP_PROXY` |
| `SANDBOX_MAX` | How many may exist at a time, default 5. Plan 8 GiB of memory for each |
| `DOCKER_HOST` | With Docker: `unix://` or `tcp://` address of the engine, default `unix:///var/run/docker.sock` |

The server needs a writable temporary directory with room for the projects it
clones, 10 GiB is ample. It reaches every sandbox on port 17080.

### Sandboxes in Kubernetes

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

Nothing in a pod keeps its code away from the cluster network, the metadata service of
the cloud or the other sandboxes. The [network policies](#the-proxy-in-kubernetes) do.

### Sandboxes with Docker

For development, on a machine that holds nothing else of value. It is no wall: a command
in a sandbox can take over the machine ([D22](decisions.md)), and the server needs the
Docker socket, which makes it root there too. The sandboxes share the
[network](#the-proxy-with-docker) and reach each other's ports; the daemon in each
accepts only the server.

### When a sandbox fails

The model tells the user the reason that Docker or Kubernetes gives, and the log has
it in `sandbox ended`. Sandboxes carry the label `lumi.sandbox` in Docker and
`support-agent/sandbox-owner` in Kubernetes, each with an ID that belongs to the
database. After a crash the server removes those it does not know, so never let two
databases with the same content use one cluster.

## The proxy of the sandboxes

`lumi egress` is the only way out of a sandbox ([spec](../specs/egress.md)). It
runs from the same image as the server, needs no volume and no database, and one
instance is enough. More than one also works.

| Setting | Meaning |
| --- | --- |
| `EGRESS_HOSTS` | Hosts sandboxes may reach, `host` or `host:port`, separated by commas or line breaks. Without a port that is 443 |
| `EGRESS_INTERNAL_HOSTS` | The same for hosts of your own network, whose addresses are private |
| `LISTEN` | Default `:3128` |

At least one host or a private registry is needed. The list is what keeps the code in
a sandbox from leaving. Everything a listed host accepts can be sent there, so list
hosts that serve packages, not general storage, and no port 80 where 443 will do: on
other ports than 443 the proxy does not check which site of a CDN a tunnel is used
for. A start for most projects: `registry.npmjs.org`, `pypi.org`, `files.pythonhosted.org`,
`proxy.golang.org`, `sum.golang.org`, `repo.packagist.org`. Images of Docker Hub need
`registry-1.docker.io`, `auth.docker.io` and, because it sends downloads to either,
`production.cloudfront.docker.com` and `production.cloudflare.docker.com`.

**When a tool in a sandbox fails** with `403 Forbidden (egress denied example.org:443)`,
the proxy refused the host. Its log says what to add to which setting:

```json
{"level":"WARN","msg":"egress denied","host":"example.org","port":443,"sandbox":"10.0.4.17","reason":"the host is not on the sandbox egress allowlist","advice":"add example.org:443 to EGRESS_HOSTS"}
```

`unrecognized name` in a TLS error means that a tool opened a tunnel to an allowed host
and asked for another one in it; the log names both. `egress failed` means that the
host is allowed and did not answer. A change of the
settings needs a restart of the proxy, which cuts off running downloads.

### The proxy with Docker

The sandboxes stand in a network without a way out. The proxy is in that one and in
one that has it. Put nothing else but the server into either: whoever reaches the proxy
can use it, the private images included.

```yaml
services:
  egress:
    image: <image of the server>
    command: [egress]
    read_only: true
    cap_drop: [ALL]
    security_opt: [no-new-privileges:true]
    mem_limit: 1g
    networks: [sandbox, outbound]
    environment:
      EGRESS_HOSTS: registry.npmjs.org, pypi.org, files.pythonhosted.org
networks:
  sandbox: { internal: true, name: lumi-sandboxes }
  outbound: {}
```

The server joins `sandbox` as well, because it talks to the sandboxes, and gets
`SANDBOX_NETWORK=lumi-sandboxes` and `SANDBOX_PROXY=http://egress:3128`. Use Docker 26
or later: before, the DNS of an `internal` network also asked outside, and a query can
carry data out.

### The proxy in Kubernetes

A Deployment with the argument `egress`, a Service on port 3128 and the probe
`GET /livez` on the same port. It needs no service account token. Give it a memory limit
of 1 GiB: at rest it uses about 10 MiB, but a hostile sandbox can make it use several
hundred. In a service mesh name the port `tcp-proxy`, so that the mesh leaves it alone.

NetworkPolicies make the proxy the only way out, if the network plugin of the cluster
enforces them. Without them it is an offer. This example has the sandboxes in the
namespace `sandboxes`, the server and the proxy in `lumi`:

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
          podSelector: { matchLabels: { app: lumi-egress } }
      ports: [{ port: 3128 }]
    - to:
        - namespaceSelector: { matchLabels: { kubernetes.io/metadata.name: kube-system } }
          podSelector: { matchLabels: { k8s-app: kube-dns } }
      ports: [{ port: 53, protocol: UDP }, { port: 53 }]
---
apiVersion: networking.k8s.io/v1
kind: NetworkPolicy
metadata: { name: lumi-egress, namespace: lumi }
spec:
  podSelector: { matchLabels: { app: lumi-egress } }
  policyTypes: [Ingress, Egress]
  ingress:
    - from:
        - namespaceSelector: { matchLabels: { kubernetes.io/metadata.name: sandboxes } }
          podSelector: { matchLabels: { support-agent/sandbox: "true" } }
      ports: [{ port: 3128 }]
  egress:
    - ports: [{ port: 53, protocol: UDP }, { port: 53 }, { port: 443 }, { port: 80 }]
```

The server gives each sandbox the label `support-agent/sandbox`. If a listed host has
another port, add it to the last rule. The sandboxes are in another namespace than the
proxy, so with a Service named `lumi-egress` they need
`SANDBOX_PROXY=http://lumi-egress.lumi:3128`. DNS is only there to find it, but a query
can carry data out. To close that, leave the rule for DNS out and put the cluster IP of
the Service into `SANDBOX_PROXY`.

### Images of a private registry

The proxy pulls with its own login and answers under the registry's name, so image
references stay as they are and no sandbox holds a login. All settings are needed:

| Setting | Meaning |
| --- | --- |
| `REGISTRY_PROXY_HOST` | The registry as image references name it, such as `registry.example.com`. It need not be in `EGRESS_HOSTS` |
| `REGISTRY_PROXY_ALLOWED_PREFIXES` | Repositories sandboxes may pull, such as `group/images, group/tools/base` |
| `REGISTRY_PROXY_TOKEN_REALM` | Address of the registry's token service. `curl -i https://registry.example.com/v2/` shows it as `realm` |
| `REGISTRY_PROXY_REDIRECT_HOSTS` | Hosts the registry sends downloads to, usually its object storage |
| `REGISTRY_PROXY_CREDENTIALS_FILE` | A Docker `config.json` with the login under `auths`. Use an account that can only pull |
| `REGISTRY_PROXY_TLS_CERT_FILE`, `REGISTRY_PROXY_TLS_KEY_FILE` | Certificate for the registry's name and its key, in PEM |

The certificate comes from a CA of your own that only the sandboxes trust:

```sh
openssl req -x509 -newkey rsa:3072 -nodes -days 3650 -subj "/CN=Sandbox images" -keyout ca.key -out ca.crt
openssl req -newkey rsa:3072 -nodes -subj "/CN=registry.example.com" -keyout tls.key -out tls.csr
openssl x509 -req -in tls.csr -CA ca.crt -CAkey ca.key -CAcreateserial -days 365 -out tls.crt \
  -extfile <(echo "subjectAltName=DNS:registry.example.com")
```

The proxy gets `tls.crt` and `tls.key`, the sandboxes get `ca.crt` as
`/etc/sandbox/certs.d/registry.example.com/ca.crt`: in Kubernetes mount it in the
template, with Docker build an image from the sandbox's that contains it. Keep `ca.key`
offline. Files of the proxy that are replaced count at once. It warns in its log from
30 days before the certificate ends. If the registry itself has a certificate of a
private CA, mount that CA into the proxy and add its directory to `SSL_CERT_DIR`.

## Messages without a mention

The settings of a channel say whether the bot answers replies in its threads and new
messages there; the [spec](../specs/replies.md) says which. An app that was not made
from the [manifest](../deploy/slack-app-settings.json) needs the events
`message.channels` and `message.groups` beside `app_mention`.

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
  costs nothing here, and the pages say how many requests are priced. The first page
  and **Analytics** need the right `TEMP` for the database user, which PostgreSQL gives
  to everybody unless somebody revoked it.
- **Reports.** `GET /api/costs?from=2026-11-01&to=2026-11-30&group=channel` and
  `/costs.csv` with the same parameters take an API token. `group` is `day`,
  `channel`, `purpose`, `model` or `route`. Rows older than 400 days are deleted, so
  export what you need longer.
- **A budget** ([spec](../specs/budgets.md)) stops new work, not work that runs, so a
  month can end above it. The log line `request refused` with the reason
  `channel_budget_used_up` or `workspace_budget_used_up` says that one was;
  `automatic reply skipped` with the same reason is a new message in a busy channel
  that nobody was told about. Follow-ups, schedules and webhook deliveries that are
  due meanwhile are skipped, and only the log says so. An administrator raises the
  budget on the page the overview links to, and the next message is answered; a
  refused one has to be sent again. A plan that waited can then be confirmed.
- **Coming from the TypeScript version.** The month starts with nothing spent,
  because the old ledger is not taken over.

## Connections

An administrator adds a connection in the settings and assigns it to the
channels that may use it. Everybody in such a channel can ask for everything the
credential can read. So use an account whose access matches what these people
may see. The bot checks every connection when it starts and every five minutes,
and shows what is wrong with it.

To renew a credential, create the new one, enter it, wait for the check, then
revoke the old one. A field that stays empty keeps its credential. Note the date
on which a credential expires: the bot cannot see it coming.

### Slack

The connection has no credential of its own: it uses the token of the installed app.
With it the bot follows links to messages, lists earlier threads of its channel,
searches public channels and looks up people. The
[manifest](../deploy/slack-app-settings.json) has everything it needs:

| What | Scopes |
| --- | --- |
| Links and threads | `channels:history`, `groups:history`, `channels:read`, `groups:read` |
| People | `users:read`, and `users:read.email` for addresses |
| Search | `search:read.public` and the feature **Agents & AI Apps** |

Install the app again through the settings after a change of its scopes. A link is
read only when the bot is a member of that channel, so invite it where people link to.
Slack allows a search only after somebody has mentioned the bot, and the bot forgets
that at a restart: a new mention brings the search back.

### GitLab

Enter the host and an access token with the scope `read_api`. The bot reads every
project the token reaches. A personal token dies with the account of its owner; the
token of a group or a project does not.

To open merge requests ([spec](../specs/publish.md)) the token needs the scope `api`,
which includes pushing, and the role Developer in each project that may be changed. The
bot pushes only branches that begin with `support-agent/` and never merges, but only the
token and the protection of your branches make sure of that. Commits carry the name and
the commit address of its user. Without these rights the bot still answers from GitLab,
and says what is missing before it plans a change. Whether somebody edited a merge
request in the moment the bot updates it can be seen from GitLab 19.7 on.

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

### Web pages and web search

Both are connections without a credential. An administrator adds **Web fetch** and
**Web search** once and gives them to the channels that may use them.

Web fetch needs a model at Google that opens the page:

| Setting | Meaning |
| --- | --- |
| `PAGE_READER_MODEL` | A Gemini model that can read a URL, such as `gemini-flash-latest`. It also describes videos. What it costs is in no figure and no budget of the bot |
| `PAGE_READER_API_KEY` | A key of the Gemini API |
| `PAGE_READER_BASE_URL` | Only for a gateway. It must pass on the tool `urlContext` |

Google opens the page, not the server, so a page inside your network cannot be read. The
address and the question go to Google, without the company's data around them: the bot
reads only a link that a person sent, and after a tool has brought private data into a
thread the model can no longer search there. Use a paid key, because Google may use what
is sent with a free one.

Web search belongs to the model. Set `"webSearch": true` in `MODEL_CATALOG` on each
model whose provider has it and whose gateway passes it on. In a channel whose model has
no search, the connection does nothing. Where the bot can change code, a request may
search without the connection too, as long as no tool has read private data; leave
`webSearch` out of the models that must not search at all.

### Remote MCP servers

The bot can use the read tools of any server that speaks MCP over HTTPS on port 443
([spec](../specs/mcp.md)). Add it under **Connections**, then choose its tools on its
page: a new server offers none.

- Give it an account that can only read. The bot trusts what a server says about its
  tools, and only the account makes sure.
- **Bearer token**: 16 or more characters. For access tokens that expire, give the token
  URL, a client ID and a client secret. The token URL has the host of the server, takes
  the secret by HTTP Basic (`client_secret_basic`) and answers `token_type` `Bearer` and
  `expires_in`. A token that lives less than half a minute leaves gaps.
- A tool such as `execute_query` is blocked by its name. Select it in **Custom** only if
  the server itself refuses writes.
- A server that asks before an expensive call answers
  `{"error": "confirmation_required"}` and runs the call when it comes again with
  `confirmed: true`. The requester then decides with a button. Look for `mcp approval` in
  the log to see what became of a call; it names no arguments.
- Limits for each day count calls, not cost.
- The server must be reachable as [described below](#connections-of-the-server).

## Webhooks

A webhook lets another system wake the bot in a channel. It needs the same
`ADMIN_PUBLIC_URL` and the same proxy as the [settings pages](#settings-pages).

- The systems that send deliveries must reach `/hooks/` through the proxy, also when
  the pages are open to your own network only.
- The address of a webhook holds its secret. Keep the path out of the access log of
  the proxy. Whoever has the address can wake the bot; a new webhook replaces one
  that has leaked.
- 202 means that the delivery is stored and will run. A sender should repeat it after
  a 429 or 503, with the same `Idempotency-Key`, `Webhook-Id` or
  `X-GitHub-Delivery`, so that it never runs twice.
- When a run fails, the channel reads nothing. Look for `nothing is posted` in the log;
  the line has the ID of the webhook.

## Cross-posts

Cross-posting is off until an administrator turns it on for a whole workspace. It
then holds for every public channel in which the bot is on. When it is turned off, a
card that is open already posts nothing.

The Slack app may post in public channels that it has not joined only with the scope
`chat:write.public`. The [manifest](../deploy/slack-app-settings.json) has it. Without
it, invite the bot to the destination. A new scope counts after the app was installed
again through the settings, which store the new token.

## Connections of the server

The server connects directly to Slack, the models and the services of its
connections. In Kubernetes its NetworkPolicy has to allow DNS, PostgreSQL, port 443,
the sandboxes on port 17080, the API of the cluster, often on port 6443, and your own
services.

With `HTTPS_PROXY` set, the requests to Slack, the models and the services go through
that proxy instead, and `NO_PROXY` names the exceptions. So to limit the server to a
list of hosts, as `egress-agent` and `egress-tools` did, run a second `lumi egress`
with those hosts and point the server at it.

Where somebody else chooses the address, such as that of a remote MCP server,
the server ignores `HTTPS_PROXY` and connects itself, on port 443 or 80. It needs that
way out. It reaches public addresses only. If your
network uses public addresses inside, or a service mesh sends certain names to inside
services, list them in `REFUSED_DESTINATIONS`: address ranges, host names and
`*.example.com`, separated by commas.

## Coming from the TypeScript version

| Before | Now |
| --- | --- |
| `COST_RETENTION_DAYS` | Gone; the ledger keeps 400 days |
| `CODING_MODE` | `SANDBOX_IMAGE` turns work on code on |
| `CODING_PUBLISH` | Gone; with the scope `api` the bot publishes what a confirmed plan says |
| `SANDBOX_PROVIDER` | Follows from `SANDBOX_POD_TEMPLATE_FILE` or `SANDBOX_NETWORK` |
| `SANDBOX_TEMPLATE_FILE`, `SANDBOX_CLAIM_TEMPLATE_FILE` | `SANDBOX_POD_TEMPLATE_FILE`. The workspace is an `ephemeral` volume in the pod, a claim is only for the cache |
| `SANDBOX_NAMESPACE` | `metadata.namespace` in the template |
| `SUPPORT_AGENT_INSTANCE` | An ID in the database |
| `SANDBOX_MAX_PARKED`, `SANDBOX_IDLE_TTL_SECONDS`, `SANDBOX_PARK_TTL_DAYS`, `SANDBOX_READY_TIMEOUT_SECONDS`, `SANDBOX_COMMAND_TIMEOUT_MS`, `CODING_WORKSPACE_TTL_DAYS` | Gone; the limits are in the spec |
| `SANDBOX_STATIC_URL`, `SANDBOX_STATIC_TOKEN`, `SANDBOX_RUNC_COMPAT` | Gone; `SANDBOX_NETWORK` makes a sandbox for each thread |
| `NATIVE_CODING_STORE` and its volume | Gone; the work is in the database |
| `EXECUTOR_EGRESS_HOSTS`, `EXECUTOR_EGRESS_RUNTIME_HOSTS` | `EGRESS_HOSTS`. A host with a private address now belongs to `EGRESS_INTERNAL_HOSTS` and is refused otherwise |
| `EGRESS_PROXY_PORT` | `LISTEN` |
| A Deployment `registry-proxy` with `REGISTRY_PROXY_*` | The same settings on `lumi egress`, without `REGISTRY_PROXY_TOKEN_SERVICE` and `REGISTRY_PROXY_PORT` |
| `MCP_DENY_CIDRS`, `MCP_MESH_ROUTED_HOSTS` | `REFUSED_DESTINATIONS` on the server |
| The switch for remote MCP servers in **Application settings** | Gone. A server is used where an administrator gives it to a channel; **Turn off** on its page stops it |
| `NATIVE_WEB_FETCH_MODEL`, `NATIVE_WEB_FETCH_API_KEY`, `NATIVE_WEB_FETCH_BASE_URL` | `PAGE_READER_MODEL`, `PAGE_READER_API_KEY`, `PAGE_READER_BASE_URL` |
| `WEB_LOOKUP_TAINT_MODE` | Gone. Web lookups always end where private data begins |
| The proxies `egress`, `egress-agent`, `egress-tools`, `mcp-egress`, and `EGRESS_PROXY_URL`, `MCP_EGRESS_PROXY_URL`, `MCP_EGRESS_MODE`, `EGRESS_ALLOWED_HOSTS`, `SUPPORT_AGENT_EGRESS_EXTRA_HOSTS`, the `SUPPORT_AGENT_*_SUBNET` settings | Gone. The server connects itself, or through a proxy of yours, see [above](#connections-of-the-server) |
| `WEBHOOKS`, `FOLLOWUPS` | Gone. [Webhooks](#webhooks) are there once `ADMIN_PUBLIC_URL` is set, follow-ups always |
| `ADMIN_UI_LOGIN_REQUIRED` | Gone. Everybody signs in; a colleague without single sign-on gets a password account |
| `ADMIN_SESSION_KEY`, `ADMIN_STUDIO_URL`, `ADMIN_URL`, `ADMIN_ADAPTER_TOKEN`, `ADMIN_SECRET_TOKEN`, `ADMIN_CODING_SECRET_TOKEN`, `ADMIN_INTERNAL_TOKEN` | Gone; the settings are part of the server |
| `EGRESS_MODE`, `EGRESS_CONNECT_PASSTHROUGH`, `EGRESS_MAX_TUNNELS`, `EGRESS_MAX_TUNNELS_PER_CLIENT`, `EGRESS_STATUS_PORT`, `EGRESS_IDLE_TIMEOUT_MS` | Gone; the limits are fixed |

The pods and claims of old sandboxes are not taken over. Delete them once the old
version is off.
