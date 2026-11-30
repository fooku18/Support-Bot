# Remote MCP tools

Status: In progress

## Summary

A deployment sometimes needs tools that only make sense for itself: its org
chart, its team map, an internal service. Today every tool is a kind compiled
into the image, so each one needs an upstream change and lands in this
repository.

Goal: one generic `mcp` tool kind. An admin points an instance at an
operator-allowlisted MCP server (Streamable HTTP, bearer token), names the
tools it may use, and assigns it per channel like any other tool. The
deployment then hosts its own tools on its own MCP server, outside this
repository.

Out of scope: OAuth, stdio and SSE transports, MCP resources and prompts,
write tools, more than one `mcp` instance per channel, discovering servers.

## Decisions and approach

Built on the Datadog MCP client, which already pins its endpoint, refuses
redirects, caps bodies, validates arguments, and pins the catalog per run.

### 1. Shared MCP client (refactor, no behaviour change)

- The transport-generic parts of `integrations/datadog/` moved to
  `integrations/mcp/`: `mcp-client.ts` (error categories, guarded fetch, body
  cap, content rendering, output bounding, catalog partition and hash,
  `McpSession`) and `mcp-schema.ts` (argument and output schema validation).
- Datadog keeps its endpoint, wording, refusal classifier, permission hint,
  truncation marker and mutating-tool filter as a profile, plus the
  `DatadogMcpSession` constructor the qualification script uses.
- No alias layer (greenfield rule): callers and tests import the generic
  names. The Datadog test assertions are unchanged; only imports and
  identifiers changed.
- `prepare()` in the tool runtime branches to `mcp` before the host checks,
  and `AdmittedKind` excludes `mcp` (it has its own endpoint list).

### 2. The `mcp` kind

- Kind `mcp`, title "MCP server", policy code `mc`, an MCP kind for
  authorization (`mcp.use`). A credential kind and a cli-runtime kind: the
  token is stored encrypted by admin and read only by the cli-runtime. Not
  ready without a token and a ready probe.
- Settings: `endpoint` (absolute URL, no user info, query or fragment) and
  `tools` (1 to 10 tool names, the positive allowlist). Nothing of it is
  compiled into the agent document; endpoint and allowlist stay with the
  runtime, like Datadog's site.
- `MCP_ENDPOINTS` on the cli-runtime: comma list of exact URLs, validated at
  startup. An instance whose endpoint is not listed is `blocked` and its token
  is never read.
- `http:` only for a host without dots (a Compose or same-namespace
  Kubernetes service): such hosts are never proxied (`proxiedHost`), so no
  plain HTTP crosses the egress proxy. Everything else is `https`, and the
  Compose egress policy admits the host of each `https` entry on 443.
- Catalog: the runtime lists the server's tools, keeps only those in
  `settings.tools` before hashing, and reports readiness with the catalog
  hash; the detail names allowed tools the server lacks. Routes
  `GET /mcp/catalog` and `POST /mcp`. The agent verifies the binding
  (endpoint, adapter, contract, fingerprint, credential version, hash) and
  pins it per run.
- One model tool, `mcp_call` (capability `mcp`, Code Mode
  `external_mcp_call`). Its description names the instance label and lists
  each allowed tool with the first 500 characters of its description and its
  full argument schema. Tools whose schema exceeds 4,000 bytes are left out of
  the catalog, so ten tools stay under about 45 KB per model request.
- Results are untrusted data: bounded text (48 KB), non-text content named
  not inlined, tool descriptions capped at 2,000 characters, the server's
  errors as fixed sentences, the token redacted.

### YAGNI cuts (2026-11-30)

- No `mcp_describe_tools`: with at most 10 allowed tools, the call tool's
  description carries the schemas. Add a describe step when a server needs
  more tools than fit there.
- No allowlist in the agent document: the runtime filters before hashing, so
  the agent's pinned catalog already holds only allowed tools.
- No compatibility aliases for the moved Datadog names.
- No proxy special case for `http`: the dotless-host rule keeps `http` on the
  direct route by construction.

### Not taken

- A plugin folder loaded into the agent: the agent holds model keys, its
  database password and the internal admin token, and the tool wiring changes
  daily.
- Direct registration of each remote tool as its own Mastra tool: the
  description listing covers small servers; revisit if T5 shows the call
  shape hurts.
- A per-instance deny list: the positive allowlist covers it.

## Work

- [x] Step 1, refactor: `integrations/mcp/{mcp-client,mcp-schema}.ts`,
      Datadog profile and session subclass, shared runtime catalog fetch and
      runtime call on the agent side.
- [x] Step 2, kind: contract (`tool-kinds.ts`, generated copies, DTO),
      `mcp-server-provider.ts`, runtime `MCP_ENDPOINTS`, prepare, probe,
      stale check, secrets, status, routes; agent readiness
      `verifyMcpInstance`, runtime client, binding, `mcp_call`, discovery,
      labels; admin form and settings parsing, icon; egress policy;
      `deploy/compose.yaml`, `.env.example`.
- [x] Tests: kind validation, `MCP_ENDPOINTS`, guarded fetch http cases,
      provider allowlist, runtime blocking, handler and redaction, agent
      verification, agent binding and `mcp_call` description, admin form,
      egress, admin contract, T3 `tools` with an `http` stub on the tools
      network.
- [x] `docs/mcp.md`; kinds lists in `docs/authorization.md` and
      `docs/kubernetes-runtime.md`.
- [ ] T4 on a test instance; T5: a stub MCP server with one synthetic tool,
      a question that needs it, in native and Code Mode.

## Verification

- Deterministic: see the pull request for T0 to T3 results.
- Live: T5 scenario above. BLOCKED: not run yet.

## Rollout

Ships with the next image. Deployments that want it set `MCP_ENDPOINTS` on the
cli-runtime, create an `mcp` instance (endpoint, tools, token) and assign it.
Compose instances add `MCP_ENDPOINTS` to their env files. Rolling admin back
to a version without the kind removes `mcp` instances and their credentials at
startup: roll forward and recreate them.

## Open items

- [ ] T4 and T5 on the test instance.
