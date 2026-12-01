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
- `src/forward.ts`: optional inbound TCP relays selected by `EGRESS_FORWARDS`.
  Base Compose configures no relays and keeps the agent port private.
- `src/index.ts`: entry point; `/healthz` and `/metrics` on the loopback
  status port for the Compose healthcheck.

## Sandbox mode

`EGRESS_MODE=sandbox` turns the proxy into the coding sandboxes' proxy on
Kubernetes. It runs from the unified runtime image with container args
`["egress"]`. Every client gets the same allowlist; a NetworkPolicy, not the
client's address, decides who may reach the proxy. With `EGRESS_MODE` unset
the subnet policy above applies unchanged; any other value refuses startup.

| Setting                         | Meaning                                                                                        |
| ------------------------------- | ---------------------------------------------------------------------------------------------- |
| `EGRESS_MODE`                   | `sandbox`, or unset for the subnet policy                                                      |
| `EXECUTOR_EGRESS_HOSTS`         | Comma-separated host names builds fetch from (registries); the `build` list                    |
| `EXECUTOR_EGRESS_RUNTIME_HOSTS` | Comma-separated host names the target project's running apps need; the `runtime` list          |
| `EGRESS_PROXY_PORT`             | Listen port, default 3128 (both modes; in sandbox mode an invalid value refuses startup)       |
| `EGRESS_STATUS_PORT`            | Loopback status port for `/healthz` and `/metrics`, default 3129 (probe the proxy port by TCP) |

- The allowlist is the union of both lists, matched by exact host name (no
  wildcards, no subdomains), on port 443 only. A host on both lists counts
  as `build`. Startup refuses an entry that is not a host name (an IP
  literal, a single label, a URL), an empty union and any `EGRESS_FORWARDS`.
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
- Each decision logs one JSON line. An admitted CONNECT logs `allowed` with
  the list that matched; its later `open` and `tunnel` lines (or a 502/504
  `denied` line) carry the list too. A refusal logs `denied` with the reason
  (`host`, `port`, `malformed`, `plain-http`) and no list. A plain-HTTP line
  holds the host and port of the request, never its path or query.

```json
{"ts":"…","event":"allowed","source":"sandbox","host":"registry.npmjs.org","port":443,"list":"build","client":"10.0.4.17"}
{"ts":"…","event":"denied","status":403,"source":"sandbox","reason":"host","host":"example.org","port":443,"client":"10.0.4.17"}
```

```sh
npm test            # policy and tunnel tests against local servers
npm run typecheck
```
