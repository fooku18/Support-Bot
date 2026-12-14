# Egress proxy workspace

The proxy connects the private application networks to the outbound bridge.
Admin also joins a non-internal ingress bridge for its host-published UI.
Services on the
internal networks send their external HTTPS through it as `CONNECT host:443`
tunnels; it admits, per source network (the instance's fixed subnets), the
host names the env file pins, resolves them itself and pipes bytes. TLS stays
end to end; the proxy never parses the tunnel and never holds a credential.

- `src/policy.ts`: host sets per source network, derived from the instance's
  env variables (Slack, Gateway, webhook, extra hosts; GitLab, Atlassian,
  Datadog, Cloudflare, package registries; the web network may reach any
  public host on 80/443), and the sandbox allowlist.
- `src/config.ts`: the startup configuration (`EGRESS_MODE`, the policy, the
  listen port) and the startup refusals.
- `src/proxy.ts`: the CONNECT server (decision, resolution, private-address
  check for the web policy, connect/idle timeouts, per-source limits, an
  `open` and an end log line per tunnel, denial counters).
- `src/index.ts`: entry point; `/healthz` and `/metrics` on the loopback
  status port for the Compose healthcheck.
- `src/mcp-egress.ts`, `src/mcp-connect.ts`, `src/mcp-hosts.ts` and
  `src/mcp-destination.ts`: the `mcp-egress` role, the dedicated listener for
  remote MCP servers (see [MCP egress](#mcp-egress)).
- `src/registry-proxy.ts` and `src/registry/`: the `registry-proxy` role, a
  pull-only TLS proxy for one private registry (see
  [registry proxy](#registry-proxy)).

## Sandbox mode

`EGRESS_MODE=sandbox` turns the proxy into the coding sandboxes' proxy on
Kubernetes. It runs from the unified runtime image with container args
`["egress"]`. Every client gets the same allowlist; a NetworkPolicy, not the
client's address, decides who may reach the proxy. With `EGRESS_MODE` unset
the subnet policy above applies unchanged; `allowlist` selects the
[allowlist mode](#allowlist-mode); any other value refuses startup.

| Setting                         | Meaning                                                                                        |
| ------------------------------- | ---------------------------------------------------------------------------------------------- |
| `EGRESS_MODE`                   | `sandbox`, or unset for the subnet policy                                                      |
| `EXECUTOR_EGRESS_HOSTS`         | Comma-separated host names builds fetch from (registries); the `build` list                    |
| `EXECUTOR_EGRESS_RUNTIME_HOSTS` | Comma-separated host names the target project's running apps need; the `runtime` list          |
| `EGRESS_PROXY_PORT`             | Listen port, default 3128 (both modes; in sandbox mode an invalid value refuses startup)       |
| `EGRESS_CONNECT_PASSTHROUGH`    | `<host>=<upstream>:<port>` entries: tunnels of an allowed host go to a fixed upstream          |
| `EGRESS_STATUS_PORT`            | Loopback status port for `/healthz` and `/metrics`, default 3129 (probe the proxy port by TCP) |

- The allowlist is the union of both lists, matched by exact host name (no
  wildcards, no subdomains), on port 443 only. A host on both lists counts
  as `build`. Startup refuses an entry that is not a host name (an IP
  literal, a single label, a URL) and an empty union.
  The subnet settings and the subnet policy's host lists are ignored.
- An admitted host may resolve to a cluster-private address (a runtime host
  can be an in-cluster ingress). Loopback, link-local and cloud metadata
  addresses are refused.
- Plain HTTP is not forwarded: a request such as `GET http://host/` gets 405.
  Forwarding it would mean reading the requests, and only port 443 is
  admitted anyway.
- Refusals name the target in the status line and in a plain-text body, so a
  sandbox tool's output can name the blocked host:
  `HTTP/1.1 403 Forbidden (egress denied example.org:443)` with the body
  `egress denied: example.org:443: the host is not on the sandbox egress allowlist`.
  An admitted host that does not resolve or answer gets 502 or 504, named the
  same way as `egress failed`, so upstream failures stay apart from policy
  refusals (403).
- Each policy decision logs one JSON line. An admitted CONNECT logs `allowed`
  with the list that matched, before the tunnel limits, DNS, the address check
  and the dial; its later `open` and `tunnel` lines carry the list too, and so
  does a `denied` line (403 `private-address`, 502, 503 or 504) when one of
  those later checks fails, so such a CONNECT logs both `allowed` and
  `denied`. A policy refusal logs `denied` with the reason (`host`, `port`,
  `malformed`, `plain-http`) and no list. A plain-HTTP line holds the host and
  port of the request, never its path or query.

```json
{"ts":"…","event":"allowed","source":"sandbox","host":"registry.npmjs.org","port":443,"list":"build","client":"10.0.4.17"}
{"ts":"…","event":"denied","status":403,"source":"sandbox","reason":"host","host":"example.org","port":443,"client":"10.0.4.17"}
```

- `EGRESS_CONNECT_PASSTHROUGH` (sandbox mode only) maps an allowed host to
  an upstream, comma-separated: `registry.example.com=registry-proxy:8443`.
  A CONNECT to that host, still on port 443 only, is spliced to the upstream
  (a host name, a single-label Service name too, or an IPv4 address) without
  terminating TLS. An upstream that does not resolve or answer fails the
  CONNECT with 502; the proxy never dials the host itself instead. Startup
  refuses an entry that is malformed, a host that is not on either list or
  is mapped twice, an invalid upstream or port, and the setting outside the
  sandbox mode. The tunnel's lines carry `"via":"<upstream>:<port>"`.

## Allowlist mode

`EGRESS_MODE=allowlist` turns the proxy into a per-role proxy for one
non-sandbox caller on Kubernetes, such as the agent (`egress-agent`) or the
CLI runtime's fixed tools (`egress-tools`). It runs from the unified runtime
image with container args `["egress"]` and reuses the sandbox mode's CONNECT
code: one allowlist for every client, exact host names, port 443 only, the
same tunnel limits, refusals and address check. A NetworkPolicy decides
which pods may reach it.

| Setting                         | Meaning                                                              |
| ------------------------------- | -------------------------------------------------------------------- |
| `EGRESS_MODE`                   | `allowlist`                                                          |
| `EGRESS_ALLOWED_HOSTS`          | Comma-separated host names, matched exactly (required, at least one) |
| `EGRESS_PROXY_PORT`             | Listen port, default 3128; an invalid value refuses startup          |
| `EGRESS_MAX_TUNNELS_PER_CLIENT` | Open tunnels one client address may hold, default 256                |
| `EGRESS_MAX_TUNNELS`            | Open tunnels of all clients together, default 1024                   |
| `EGRESS_STATUS_PORT`            | Loopback status port for `/healthz` and `/metrics`, default 3129     |

- Startup refuses an entry that is not a host name (an IP literal, a single
  label, a wildcard, a URL, a `host:port`), an empty list, an invalid port,
  and any sandbox setting (`EXECUTOR_EGRESS_HOSTS`,
  `EXECUTOR_EGRESS_RUNTIME_HOSTS`, `EGRESS_CONNECT_PASSTHROUGH`).
  `EGRESS_ALLOWED_HOSTS` in any other mode refuses startup too. A refused
  entry is quoted only when it holds host-name characters alone.
- An allowed host may resolve to a cluster-private address, such as an
  internal model gateway. Loopback, link-local, unspecified and cloud
  metadata addresses are refused (`refusedModelAddress`, the agent's own
  check for model endpoints), before any dial.
- Plain HTTP is not forwarded (405). Refusals name the target like the
  sandbox mode's, with `the host is not on the egress allowlist` for a host
  outside the list and `too many open tunnels from this client` for the
  per-client limit.
- Each CONNECT ends in exactly one terminal line with `source: "allowlist"`:
  `allowed` once the upstream connection is open, or `denied` when any check
  fails, the policy's (403) or a later one (tunnel limit, DNS, address check,
  dial). Unlike the sandbox mode, a host on the list that then fails logs only
  `denied`. A client that hangs up before then logs neither. After `allowed`
  come `open` and, when the tunnel ends, `tunnel` (bytes, duration, why it
  ended). No line carries a list name, a path, a query, a header or tunnelled
  bytes. A malformed target's host is logged only when it holds host-name and
  address characters alone.

```json
{"ts":"…","event":"allowed","source":"allowlist","host":"gateway.example.com","port":443,"client":"10.0.4.17"}
{"ts":"…","event":"denied","status":403,"source":"allowlist","reason":"host","host":"example.org","port":443,"client":"10.0.4.17"}
```

- List every host the caller dials, including the defaults it uses when a
  base URL is unset, such as `api.anthropic.com`, `api.openai.com`,
  `aiplatform.googleapis.com` or `<location>-aiplatform.googleapis.com` with
  `oauth2.googleapis.com`, and `generativelanguage.googleapis.com` for the
  web page reader. [What each allowlist holds](../../docs/kubernetes-runtime.md#egress-agent-and-egress-tools)
  has the full list per role.

`admin-cli config-check --offline --role egress` runs the startup rules of
any mode without listening: `config-check: egress configuration accepted
(allowlist mode, 2 hosts)` or `config-check: egress configuration refused:
<reason>`.

## MCP egress

`["mcp-egress"]` runs the dedicated CONNECT listener for remote MCP servers
on port 3128. It admits only the hosts of the MCP servers the settings
service lists (`GET <ADMIN_URL>/internal/mcp-servers` with
`ADMIN_INTERNAL_TOKEN`, every three seconds), refuses mesh-routed hosts
(`MCP_MESH_ROUTED_HOSTS`), resolves the host itself, refuses the whole
connection when any address is private, special or in `MCP_DENY_CIDRS`, and
dials a validated address on port 443. After each poll, tunnels to hosts no
longer listed are closed. Ten seconds after the last successful poll the list
expires on its own timer, whether or not a poll is still running: every open
tunnel closes and nothing is admitted until a fresh list arrives.

`MCP_EGRESS_MODE` selects how clients are restricted: unset or `compose`
binds the one interface in the private `SUPPORT_AGENT_MCP_SUBNET` and admits
clients from that subnet only; `kubernetes` binds every interface and admits
any client, leaving the restriction to a NetworkPolicy (the subnet setting
refuses startup there). Settings, ports and log lines:
[Kubernetes runtime](../../docs/kubernetes-runtime.md#mcp-egress).

## Registry proxy

`["registry-proxy"]` runs a pull-only TLS proxy for one private registry,
on port 8443 by default. Sandboxes reach it through the sandbox mode's
passthrough under the registry's own name and trust it through a CA the
deployment mounts into them; it pulls with its own login. Settings, refusals
and logs: [Kubernetes runtime](../../docs/kubernetes-runtime.md#registry-proxy).

- `src/registry/config.ts`: the settings, the leaf and login checks.
- `src/registry/routes.ts`: methods, paths, references and allowed
  repository prefixes.
- `src/registry/upstream.ts`: the pull-scoped token exchange, the realm and
  service check of a challenge, blob redirects to allowed hosts without the
  token, the response header deadline.
- `src/registry/server.ts`: TLS name and authority, the response header
  allowlist, the proxy's own error bodies, bounds and the log line.

```sh
npm test            # policy, tunnel, MCP listener and registry proxy tests against local servers
npm run typecheck
```
