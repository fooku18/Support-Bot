# Operations

What an operator or administrator has to do outside the bot. What each capability
does stands in its [spec](../specs/README.md).

## Connections

An administrator adds a connection in the settings and assigns it to the
channels that may use it. Everybody in such a channel can ask for everything the
credential can read. So use an account whose access matches what these people
may see. The bot checks every connection when it starts and every five minutes,
and shows what is wrong with it.

To renew a credential, create the new one, enter it, wait for the check, then
revoke the old one. A field that stays empty keeps its credential.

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
- A token lasts at most one year. Note the date.
- The cloud ID is the `cloudId` that `https://<site>/_edge/tenant_info` shows.
- The server needs HTTPS to `api.atlassian.com`.

### Optimizely

Enter a [personal access token](https://docs.developers.optimizely.com/feature-experimentation/docs/personal-access-tokens).
It has no scopes and can do what its user can; the bot only reads. The user's
access decides which projects the bot sees, so a user with a read-only role in
only those projects is the safest. The names and descriptions of the projects in
Optimizely are what the model chooses by.

The server needs HTTPS to `api.optimizely.com`.

### Opsgenie

Enter the API key of a user, or better of an API integration that may only read.
A key sees the routing, the schedules and the alerts of the whole account.
Accounts in the EU region do not work.

The server needs HTTPS to `api.opsgenie.com`.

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
`registry-1.docker.io`, `auth.docker.io` and `production.cloudflare.docker.com`.

The server gives the proxy to its sandboxes: set `SANDBOX_PROXY` there, such as
`http://egress:3128`. They get it as `HTTPS_PROXY` and `HTTP_PROXY`.

**When a tool in a sandbox fails** with `403 Forbidden (egress denied example.org:443)`,
the proxy refused the host. Its log says what to add to which setting:

```json
{"level":"WARN","msg":"egress denied","host":"example.org","port":443,"sandbox":"10.0.4.17","reason":"the host is not on the sandbox egress allowlist","advice":"add example.org:443 to EGRESS_HOSTS"}
```

`unrecognized name` in a TLS error means that a tool opened a tunnel to an allowed host
and asked for another one in it; the log names both. `egress failed` means that the
host is allowed and did not answer. A change of the
settings needs a restart of the proxy, which cuts off running downloads.

### Compose

The sandboxes stand in a network without a way out. The proxy is in that one and in
one that has it. Put nothing else into either: whoever reaches the proxy can use it,
the private images included.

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
`SANDBOX_NETWORK=lumi-sandboxes`. Use Docker 26 or later: before, the DNS of an
`internal` network also asked outside, and a query can carry data out.

### Kubernetes

A Deployment with the argument `egress`, a Service on port 3128 and the probe
`GET /livez` on the same port. It needs no service account token. Give it a memory limit
of 1 GiB: at rest it uses about 10 MiB, but a hostile sandbox can make it use several
hundred. In a service mesh name the port `tcp-proxy`, so that the mesh leaves it alone.

NetworkPolicies make the proxy the only way out. Without them it is an offer. This
example has the sandboxes in the namespace `sandboxes`, the server and the proxy in
`lumi`:

```yaml
apiVersion: networking.k8s.io/v1
kind: NetworkPolicy
metadata: { name: sandbox, namespace: sandboxes }
spec:
  podSelector: { matchLabels: { support-agent/sandbox: "true" } }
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
    - to: [{ namespaceSelector: {}, podSelector: { matchLabels: { k8s-app: kube-dns } } }]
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

The server gives each sandbox the label. If a listed host has another port, add it to
the last rule. A sandbox needs DNS only to find the proxy, but a DNS query can carry
data out. To close that, leave the rule for DNS out and put the cluster IP of the
proxy's Service into `SANDBOX_PROXY`.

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
`/etc/sandbox/certs.d/registry.example.com/ca.crt`. Keep `ca.key` offline. Files that
are replaced count at once. The proxy warns in its log from 30 days before the
certificate ends. If the registry itself has a certificate of a private CA, mount that
CA into the proxy and add its directory to `SSL_CERT_DIR`.

## Connections of the server

The server connects directly to Slack, the models and the services of its
connections. In Kubernetes its NetworkPolicy has to allow DNS, PostgreSQL, port 443,
the sandboxes on port 17080 and your own services.

With `HTTPS_PROXY` set, these requests go through that proxy instead, and `NO_PROXY`
names the exceptions. So to limit the server to a list of hosts, as `egress-agent` and
`egress-tools` did, run a second `lumi egress` with those hosts and point the server
at it.

Where somebody else chooses the address, such as a web page or a remote MCP server,
the server ignores `HTTPS_PROXY` and connects itself, on port 443 or 80. It needs that
way out. It reaches public addresses only. If your
network uses public addresses inside, or a service mesh sends certain names to inside
services, list them in `REFUSED_DESTINATIONS`: address ranges, host names and
`*.example.com`, separated by commas.

## Coming from the TypeScript version

| Before | Now |
| --- | --- |
| `EXECUTOR_EGRESS_HOSTS`, `EXECUTOR_EGRESS_RUNTIME_HOSTS` | `EGRESS_HOSTS`. A host with a private address now belongs to `EGRESS_INTERNAL_HOSTS` and is refused otherwise |
| `EGRESS_PROXY_PORT` | `LISTEN` |
| A Deployment `registry-proxy` with `REGISTRY_PROXY_*` | The same settings on `lumi egress`, without `REGISTRY_PROXY_TOKEN_SERVICE` and `REGISTRY_PROXY_PORT` |
| `MCP_DENY_CIDRS`, `MCP_MESH_ROUTED_HOSTS` | `REFUSED_DESTINATIONS` on the server |
| The proxies `egress`, `egress-agent`, `egress-tools`, `mcp-egress`, and `EGRESS_PROXY_URL`, `MCP_EGRESS_PROXY_URL`, `MCP_EGRESS_MODE`, `EGRESS_ALLOWED_HOSTS`, `SUPPORT_AGENT_EGRESS_EXTRA_HOSTS`, the `SUPPORT_AGENT_*_SUBNET` settings | Gone. The server connects itself, or through a proxy of yours, see [above](#connections-of-the-server) |
| `EGRESS_MODE`, `EGRESS_CONNECT_PASSTHROUGH`, `EGRESS_MAX_TUNNELS`, `EGRESS_MAX_TUNNELS_PER_CLIENT`, `EGRESS_STATUS_PORT`, `EGRESS_IDLE_TIMEOUT_MS` | Gone; the limits are fixed |
