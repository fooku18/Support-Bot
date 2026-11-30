# Remote MCP tools

Status: Proposed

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
redirects, caps bodies, validates arguments, and pins the catalog per run. A
read-only spike of that code on 2026-11-30 (upstream `a4dfd8c`) mapped every
unit to "shared", "parameter" or "Datadog only"; the line references below are
from it.

### 1. Shared MCP client (refactor, no behaviour change)

- Move the transport-generic parts of `integrations/datadog/` into
  `integrations/mcp/`: `mcp-client.ts` (error categories, guarded fetch, body
  cap, content rendering, output bounding, `McpSession`), `mcp-catalog.ts`
  (partition, hash, search, describe) and `mcp-schema.ts` (today's
  `datadog-schema.ts`).
- Datadog-specific parts stay in `integrations/datadog/` and are passed in as
  a profile: request URL and pinned endpoint, name pattern, exclude predicate
  (`MUTATING_TOOL_PATTERN`), error wording, truncation marker, refusal
  classifier, permission hint, fingerprint salt.
- Every Datadog export stays (as alias or thin wrapper), including the
  `DatadogMcpSession` constructor the qualification script uses. Module state
  (`callSignal`, the ajv cache) exists once. Datadog tests, wording, contract
  ids and hashes are unchanged; the test suite passing unmodified is the
  acceptance criterion.
- Two traps to fix in the same step: `prepare()` in
  `apps/tool-runtime/src/main.ts` falls through to the Datadog provider for any
  unknown kind (make it explicit), and `AdmittedKind` derives from
  `CLI_RUNTIME_KINDS` (the `mcp` kind is excluded from host allowlists and gets
  its own endpoint list).

### 2. The `mcp` kind

- Kind `mcp`, title "MCP server", policy code `mc`. A credential kind and a
  cli-runtime kind: the token is stored encrypted by admin and read only by the
  cli-runtime (with `ADMIN_SECRET_TOKEN` where set). Not ready without a token
  and a ready probe, like Datadog.
- Settings: `endpoint` (an absolute URL without user info, query or fragment)
  and `tools` (1 to 50 tool names, the positive allowlist). Compiled into the
  document: `tools` only; the endpoint stays with the runtime, like Datadog's
  site.
- Endpoint allowlist: `MCP_ENDPOINTS`, a comma-separated list of exact URLs on
  the cli-runtime, parsed by its own parser (no lowercasing of paths). An
  instance whose endpoint is not listed is `blocked` and its token is never
  fetched. `http:` is accepted only for an endpoint listed exactly (for
  in-cluster servers behind mesh mTLS); everything else is https. The guarded
  fetch gains an `allowHttp` option that Datadog never sets.
- Egress: an https endpoint's host is admitted by the Compose egress policy on
  443. An http endpoint works only on a direct route (Kubernetes without
  `EGRESS_PROXY_URL`, or a single-label Compose service); `prepare()` blocks it
  with a clear detail when a proxy would carry it.
- Catalog: the runtime lists the server's tools, keeps only those in
  `settings.tools` (before hashing, so the runtime refuses everything else),
  and reports readiness with the catalog hash. Routes `GET /mcp/catalog` and
  `POST /mcp`, the same shape as Datadog's. The agent verifies the binding
  (endpoint shape, adapter, contract, fingerprint, credential version, hash)
  and pins it per run.
- Model tools: `mcp_describe_tools` and `mcp_call` (capability `mcp`, Code Mode
  `external_mcp_*`), behind the existing before/after authorization. The
  descriptions name the instance label. `mcp_call`'s description lists the
  allowed tools with their one-line descriptions, so a small server needs no
  describe step; the describe tool returns full schemas.
- Results are untrusted data: bounded text (48 KB), non-text content named not
  inlined, tool descriptions capped at 2,000 characters, the server's errors as
  fixed sentences.
- One `mcp` instance per channel (the existing one-per-kind rule). A deployment
  hosts all its own tools on one server; different channels can get different
  allowlists through separate instances.

### Not taken

- A plugin folder loaded into the agent: the agent holds model keys, its
  database password and the internal admin token, and the tool wiring changes
  daily.
- Direct registration of each remote tool as its own Mastra tool: the
  description listing covers small servers; revisit if T5 shows the extra step
  hurts.
- A per-instance deny list: the positive allowlist covers it.

## Work

- [ ] Step 1, refactor: `integrations/mcp/{mcp-client,mcp-catalog,mcp-schema}.ts`,
      Datadog wrapper and aliases, explicit `prepare()` branch, generic
      catalog-report and read handler in the runtime, generic
      `mcpReadViaRuntime`. T0 to T3 green with the Datadog tests unchanged.
- [ ] Step 2, kind: `contracts/tool-kinds.ts` (kind, settings, validation,
      `AssignedTool.tools`), generated copies, `dto.ts`, `admin-document.ts`,
      `tool-assignments.ts`, `tool-profile.ts`; `mcp-server-provider.ts`;
      runtime `MCP_ENDPOINTS`, prepare, probe, stale check, secrets, status,
      routes; agent readiness `verifyMcpInstance`, runtime client, binding,
      catalog entries, discovery, allowed names, labels; admin form, compile,
      icon; egress policy; `deploy/compose.yaml`, `.env.example`.
- [ ] Tests: kind validation, guarded fetch http cases, provider and runtime
      handler with the existing fake MCP server helper, allowlist enforced in
      the runtime, `verifyMcpInstance`, catalog and discovery, admin compile and
      app, egress, admin contract, T3 `tools` vertical with a stub server.
- [ ] `docs/mcp.md` (setup, allowlist, trust model, http rule); kinds lists in
      `docs/authorization.md` and `docs/kubernetes-runtime.md`.
- [ ] T4 on a test instance; T5: a stub MCP server with one synthetic tool,
      a question that needs it, in native and Code Mode.

## Verification

- Deterministic: T0 to T4 per `docs/testing.md`. Not run yet.
- Live: T5 scenario above. BLOCKED until it passes.
- Evidence: none yet.

## Rollout

Ships with the next image. Deployments that want it set `MCP_ENDPOINTS` on the
cli-runtime, create an `mcp` instance (endpoint, tools, token) and assign it.
Compose instances need `MCP_ENDPOINTS` in their env files (`env:parity`).
Rolling admin back to a version without the kind removes `mcp` instances and
their credentials at startup: roll forward and recreate them.

## Open items

- [ ] The owner's check of this plan before implementation.
