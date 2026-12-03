# Remote MCP servers

Status: agreed plan, phase 1 (Bearer) approved to build. Phase 2 (OAuth) starts only after phase 1 is live and verified on staging.

## Goal

Admins connect remote MCP servers to Support-Bot the way the Anthropic Agent console and n8n's agent builder do:

- A server is defined once per workspace on its own admin page.
- Each channel switches servers on or off on the channel's Tools page, like built-in tools.
- There is no per-channel server configuration or per-channel credential (this may come later; don't block it).
- Auth phase 1: a static `Authorization: Bearer <token>`. Auth phase 2: OAuth with automatic refresh.
- The token never reaches the model, the agent or logs.

**First real server:** the n8n "Org Chart MCP Bot" workflow.
- Endpoint: `https://webhook.n8n.kaufland.systems/mcp/kec-org-chart-bot`.
- Public: Cloudflare addresses.
- Streamable HTTP with Bearer: initialize and `tools/list` succeed.
- Verified from fooku on 2026-12-02 with the real token:
  - Server `Org_Chart_MCP_Bot` 0.1.0, protocol `2025-06-18`, capabilities: `tools` only.
  - Responses are `text/event-stream` with an `Mcp-Session-Id`. `notifications/initialized` returns 202. Session `DELETE` returns 404, so the client must tolerate it.
  - Three tools, **none with annotations**, schemas 230–371 bytes, no pagination:
    - `get_org_chart` (`root?`, `max_depth?`): the tree;
    - `lookup_person` (`query`);
    - `list_unit_members` (`unit`).
  - **Test tool:** `get_org_chart` with a small `max_depth`. No specific person is needed.
- The n8n node shows `n8n.kaufland.systems/mcp/...` as its Production URL, but that host returns 404. Only the `webhook.` host works.

**Out of scope for phase 1:**
- Write or destructive tools.
- Private, in-cluster or plain-HTTP endpoints.
- Per-workspace on/off.
- Notifications.
- Known-server presets or a catalogue.
- OAuth.

## Relation to PR #76

Close PR #76 as superseded (the owner does this). Incorporate its shared client through new PRs on main:

- Start from `3b16c8a` and the generic parts of `563c200`. These are `apps/agent/src/integrations/mcp/{mcp-client,mcp-schema,mcp-provider}.ts` and their tests.
- Drop the single `mcp` kind, `MCP_ENDPOINTS`, the hand-typed list of 10 tools and the schema-in-description `mcp_call`.
- Preserve main's Datadog behaviour, in particular the log-retention preflight, partial note and cache (#98, #102).
- Fix the #76 review findings along the way:
  - Changing the endpoint keeps the token.
  - `session_lost` replays `tools/call`.
  - The catalog hash includes denied tools.
  - `verifyMcpInstance` compares the endpoint with itself.
  - Oversized schemas are reported as "not served".
  - The dotless-host boundary.

## Product decisions

### Admin UI: design A, with the channel opt-in moved to the channel page

The reference mock is `plans/remote-mcp-servers-mock-a.html`, committed next to this file. Open it in a browser.

- **Workspace tab.** A new "MCP servers" tab sits next to Channels and Tools. The list shows each server and its status. Each server has a detail page with:
  - **Connection:** endpoint, token and status. The status block shows the result of each check: DNS, public address, TLS, initialize, `tools/list`, auth.
  - **Tool permissions:** Auto or Custom, with one row per tool showing a badge and a checkbox.
  - **Used by:** a read-only list of the channels that switched the server on.
- **Channel opt-in differs from the mock.** The mock assigns channels on the server page. Instead:
  - The channel's Tools page gets a "Remote MCP servers" card with one switch per workspace server, saved with the page's Save button.
  - The server page only shows "Used by".
- **Saving.** Permission and assignment changes take effect only when Save is pressed, as on every admin form today. Nothing applies on click.

### Tool permissions (per server, on the server's admin page, apply to every channel that uses it)

- **New servers** start in Custom with no tools selected. Discovery runs immediately.
- **Custom.** The admin ticks exact tools. New tools stay off until ticked. The admin may tick a tool without a `readOnlyHint` annotation; it shows an "Unannotated — make sure the token is read-only" badge.
- **Auto** must be chosen explicitly. It admits only tools with `annotations.readOnlyHint === true && annotations.destructiveHint !== true`, minus the admin's exact denials, and including tools the server adds later. Selecting Auto shows a notice that the server and its token scope enforce what a tool really does.
- **Never selectable in phase 1:** tools marked `destructiveHint: true` or `readOnlyHint: false`, and names that look mutating.
- **Generic `tools/call`** is single-attempt. Never replay it after `session_lost`, a 401 or an ambiguous failure. Discovery may retry within bounds. Datadog keeps its own opt-in behaviour.

### Changes and lifecycle

- Every server configuration PATCH and DELETE carries the `expectedConfigRevision` from the last GET. A successful PATCH increments `configRevision`, including a save of unchanged values. A stale or missing revision returns 409. Credential and permission writes also carry `expectedEndpointRevision`. The channel Tools page saves its selections together. Under the M5 owner decision, MCP assignment writes require the assignment fingerprint from the last read. A missing or stale fingerprint returns a conflict.
- **Endpoint change:** requires re-entering the token, resets the tool selection to Custom with nothing selected, and resets the status.
- **Tools changed:** a ticked tool's schema changed, a ticked tool disappeared, or new tools appeared.
  - Show it on the server page and in the Overview attention list. No notifications in phase 1.
  - A ticked tool whose schema changed is blocked ("changed, review") until the admin saves the permissions again.
- **Failing server.** It stays switched on for its channels and counts toward their limit, but offers no tools. **Answers still work without it.** An MCP server's readiness must never fail a channel's run or readiness as a whole.
- **Deleting a server** is refused while any channel uses it ("switch it off in these channels first").
- **On/off switch.** The whole deployment has one switch, stored in the admin settings store, **default off**.
  - While it is off, admin publishes the legacy compiled document, no MCP dispatch happens, and stored servers are kept.
  - Turning it off again republishes the legacy shape.
  - It is audited.

### Limits

| Limit | Value | Why |
|---|---|---|
| Bearer token | 16 or more characters, no whitespace | Redaction must not collide with ordinary text |
| Servers per channel | 16 | 1 built-in role + 16 server roles fit the parser's 32 roles per binding |
| Policy | unchanged `MAX_ROLES` 64, `MAX_POLICY_BYTES` 65,536 | Check the compiled policy in the write transaction and report which limit was hit |
| Input schema per tool | 16 KB | Larger schemas are marked "Schema too large" and can't be selected |
| Input schemas per channel | 128 KB total | Bounds what the model's describe call can return |
| Tool name | 1–128 characters, MCP spec charset | Remote names are arguments to a fixed function |
| Server response | 4 MB (from #76) | Model-facing output is trimmed by existing output caps (48 KB) |
| Endpoints | `https` on port 443 only, public addresses only | No userinfo, query, fragment, IP literals or single-label/private suffixes |

## Architecture

### Data (admin, migration `0009-mcp-servers`, SQLite and Postgres)

- **`mcp_servers`**: id (immutable, globally unique), team_id (FK to the workspace), slug, label, endpoint, permission mode, allowed tools, denied tools, endpoint revision, grant generation, created/updated audit fields. Constraints: `UNIQUE (team_id, id)`, `UNIQUE (team_id, slug)`.
- **Credential.** The encrypted Bearer is stored like today's tool secrets: AES-256-GCM with `ADMIN_STORE_KEY`, with AAD bound to purpose and owner. Use a separate `mcp_server_credentials` table if that keeps ciphertext out of ordinary reads.
- **`mcp_server_status`** is keyed to its server and holds the bounded discovery inventory, readiness and per-check results. It is admin-only. Reject reports for a stale config revision.
- **`channel_mcp_servers`**: PK `(team_id, channel_id, server_id)`, with composite FKs to the channel and to `mcp_servers(team_id, id)`. Cross-workspace assignment is impossible in SQL.
- **Deletion.** Define semantics on both backends, including workspace deletion by an older admin image.

### Authorization and compiled document

- One additive role per assigned server, named `mcp-<hex>`, with `action: 'mcp.use'`, `resourceType: 'mcp'`, and resource the bare server ID. The grant and the check use the same string.
- Bind `[builtInRole, ...serverRoles]` per channel.
- Add an optional `mcpServers` array to `ChannelToolAssignment` with: server ID, slug, label, endpoint digest, endpoint revision, grant generation, ready, detail.
  - **Omit it when empty**, so unchanged documents stay byte-identical for older readers (`admin-document.ts:103`).
  - It carries no catalog hash, so upstream drift doesn't churn `config_versions` or abort Studio.

### Runtime (cli-runtime)

- **Bearer release.** cli-runtime fetches the Bearer from admin via `POST /internal/mcp-servers/:id/access-token`. The call is gated on the service token **and** `ADMIN_SECRET_TOKEN`. If that secret is absent, credential release is disabled. The token is cached in memory and redacted in output.
- **Discovery.** cli-runtime runs paginated `tools/list` and classifies each tool: read-only, unannotated, mutating, destructive, oversized, invalid name, duplicate. It posts bounded, sanitized summaries to admin (512 KB status cap).
- **Catalog.** It serves `GET /mcp/catalog` and the readiness of each server. The catalog hash covers **only allowed, served tools** and their execution-relevant schemas.
- **Execution.** `POST /mcp` executes after verifying the binding: endpoint digest, revision, grant generation, catalog hash.

### Egress and SSRF

- **Shared predicate.** Use one hardened public-destination check across the direct and CONNECT paths. It extends `apps/egress/src/net.ts` `isPrivateAddress` with special-purpose and documentation ranges (`192.0.0.0/24`, `192.0.2.0/24`, `198.18.0.0/15`, `198.51.100.0/24`, `203.0.113.0/24`, `2002::/16`, `2001::/32`, `64:ff9b:1::/48`, cluster and organization ranges).
- **Connection rules:**
  - Resolve all address families, reject a mixed answer, and dial the validated IP.
  - Verify TLS for the original hostname.
  - Refuse redirects, credentials in URLs and direct fallback.
  - Validate the origin and path before attaching the credential.
- **Kubernetes:** an in-process checked undici dialer in cli-runtime. There is no `EGRESS_PROXY_URL` there and no new proxy workload.
- **Compose:** a dedicated public-only MCP CONNECT listener/service on `apps/egress` (`MCP_EGRESS_PROXY_URL`), wired only to the MCP clients.
  - Fail closed if `EGRESS_PROXY_URL` is set without `MCP_EGRESS_PROXY_URL`.
  - The existing proxy stays unchanged for other clients.
- Adding a server never needs a redeploy.

### Agent, Studio, Code Mode

- **Readiness.** `verifyMcpServer` compares runtime readiness and catalog against the compiled endpoint digest and revision. This fixes #76's self-comparison.
- **Run acceptance** pins the server binding and `toolCatalogHash`, persisted for cold resume. The binding is re-validated at execution.
- **Model tools.** Two fixed, host-authored tools:
  - `mcp_describe_tools(server?)` returns bounded metadata, with full schemas on demand.
  - `mcp_call(server, tool, arguments)` validates arguments with Ajv against the same schema in agent and runtime.
  - Strip or escape untrusted prose from descriptions.
- **Code Mode.** `external_mcp_describe_tools` and `external_mcp_call` run the same per-server `mcp.use` check, including on describe.
- **Studio** has guard parity.

### Rollout and rollback

- **Rollout:** ship readers first, with emission and dispatch off (the on/off switch). Enable after staging qualification.
- **Rollback:** switch off, verify that admin republished the legacy shape, drain affected runs, then change images. The additive tables stay.

## Delivery: phase 1 (estimate 10–15 engineer-days)

The slices are stacked PRs: M1 targets main, each later slice targets the previous slice's branch (`feat/mcp-servers-m1-core` … `feat/mcp-servers-m5-ui`), all in one dedicated worktree. Each PR must keep main releasable on its own, since the on/off switch is off by default. The owner merges bottom-up. After each squash merge, rebase the next branch onto main and retarget its PR. Every PR includes its tests at the tiers in `docs/testing.md`. Slice names are M1–M5, to keep them apart from the coding-sandbox plan's B-slices.

| Slice | Content | Acceptance (in addition to unit tests) |
|---|---|---|
| **M1 · plan and shared MCP core** | First commit: this file and the mock. Then port the #76 client, schema and provider onto main. Datadog keeps retention. Generic calls are single-attempt. Allowed-only catalog hash. Per-tool blocked reasons. | Datadog/retention tests unchanged and green. Replay test: no second `tools/call`. Hash stable when a denied tool changes. |
| **M2 · data, store, compiler, internal API** | Contracts plus generated copies. `0009-mcp-servers`. Store CRUD with the endpoint-change rules. Per-server roles. Optional `mcpServers`, omitted when empty. Capacity checks. `/internal/mcp-servers*` and `/api/installations/:teamId/mcp-servers`. The on/off switch (default off, legacy emission while off). | SQLite and Postgres upgrade. A previous-image reader accepts the document while the switch is off or nothing is assigned. Cross-workspace refusal. `runner` gets 403 on access-token. Delete refused while assigned. |
| **M3 · egress and runtime** | Checked dialer. Compose MCP CONNECT service. Bearer release and redaction. Discovery and classification. `/mcp/catalog`. `POST /mcp` binding check. `config-check` parity. | DNS rebinding, mixed families, `10.0.0.1.nip.io` refused, redirects refused, endpoint change isolates the token, stale status reports rejected, schema drift blocks the changed tool. |
| **M4 · agent, Studio, Code Mode** | Per-server binding and authorization. Fixed describe/call tools. Run pins and cold resume. Code Mode tools. Studio parity. Failing-server isolation. | T3: two servers sharing a tool name plus an unassigned third. One server down while answers still work. Revoke or edit mid-run. Restart and resume. Code Mode end to end. |
| **M5 · admin UI and docs** | "MCP servers" tab, list, detail page (connection with per-check status, tool permissions, Used by). Channel Tools-page card. Overview attention items. Settings switch. `docs/mcp.md`, `docs/authorization.md`, `docs/kubernetes-runtime.md`. | CSRF, escaping/XSS, multi-checkbox and Save semantics tests. The UI matches the mock with the opt-in change. Browser check at desktop and phone width. |

**Deployment repo (support-agent-backend):**

- **MD0, now, read-only.** Verify the staging mesh outbound path:
  - Find the Istio `outboundTrafficPolicy`, any sidecar or egress gateway, and anything that resolves by hostname, so that the in-process check really decides the final destination.
  - Write the staging checklist.
  - If the check would not hold, report it with a scoped proposal before work on M3 starts.
- **MD1, after M5 is merged and the image is published:**
  - Run `scripts/pin-support-bot.sh` and the render/pin/config checks, then open an MR (the owner merges).
  - Staging deploy with MCP off. Verify migrations, grants (`bootstrap-postgres.mjs`) and an unchanged compiled document.
  - Smoke tests: `https://10.0.0.1.nip.io/...` is refused; the n8n endpoint connects. The owner enters the token in the staging admin UI.
  - Check which annotations n8n sends.
  - The owner approves switching MCP on. Then enable the n8n server for channel `test-1234` with `get_org_chart` ticked (Custom).
  - Live check in Slack.
  - Rehearse off and on.

## Verification loop with the n8n org-chart server

The n8n server is the reference server for every slice, not only for staging. It's real and public, and it has the quirks a generic stub would miss: Streamable HTTP over Cloudflare, n8n's response framing and session handling, probably no annotations, and a misleading "Production URL".

**Test instance (ready, set up 2026-12-02):**

| Item | Value |
|---|---|
| Instance folder | `~/support-agent-mcp-test` on fooku |
| Compose project | `support-agent-mcp` |
| Subnets | 172.30.20–22.0/24 |
| Admin UI | `https://fooku.tail5833c7.ts.net:8444` (Tailscale, admin `test-admin`) |
| Slack app | `support-agent-mcp` |
| Harness sender | shared (`B0C4VT4GFEY` / `U0C4Q8T6NT0`) |
| Driver token | `E2E_ADMIN_TOKEN` set |

- The stack was started from a detached runner worktree, `~/Projects/support-bot-worktrees/mcp-test-runner`, at `e2b7aef` (the image tag `main-e2b7aef28bc9`).
- To test a slice, build its images with their own tag. Set `NATIVE_IMAGE_TAG` and run `test:stack:up` from the slice's worktree.
- Test channel: `#support-agent-mcp-test` (`C0CNR5APFQB`), enabled. The harness sender is registered for it.
- **Baseline T4 (stub) on `main-e2b7aef28bc9`, 2026-12-02:** 7 of 8 pass. `stub-cancel-control-stops-a-held-run` fails with `expected_answer_fact_missing`, the known failure on main. Our slices must not add failures beyond this baseline.
- Never touch `~/support-agent-test` (the coding-sandbox instance) or port 8443.
- fooku has no passwordless sudo, so anything that needs root goes to the owner.

**Ground rules:**
- **Personal data.** Calls use only `get_org_chart` with a small `max_depth` (e.g. 1–2). No real responses go into the repo, PRs, logs or artifacts. Fixtures are sanitized with synthetic names and emails, keeping the structure.
- **Token storage.** The Bearer token lives only in `~/support-agent-mcp-test/secrets/n8n-org-chart-token` on fooku (0600) and in the staging admin store. It's never in env files that agents print, or in chat.
- **Low load.** Only a handful of calls per run, and no loops against n8n.
- **Determinism.** Every live layer has a deterministic twin in T3 that runs without the network.

**Layers, from cheap to expensive:**

| Layer | What | Runs | Introduced in |
|---|---|---|---|
| **L0 · recorded contract** | A one-off capture of n8n's `initialize`, `tools/list` and one `get_org_chart` call with `max_depth` 1: headers, content type (JSON or SSE), session header, schema and annotations. Sanitized into `tests/fixtures/mcp/n8n-org-chart/`. The T3 stub MCP server replays it. | Every commit, offline (T1–T3) | M1 |
| **L1 · live probe** | A dev script (`npm run mcp:probe -- --instance-dir D --server n8n-org-chart`) drives the slice's real code path against the endpoint. It reports per-check results and **diffs the live `tools/list` against the L0 fixture**, so n8n-side drift shows up as "fixture stale" rather than as a mysterious test failure. | Every slice before review, about 10 s, no Docker | M1 (client), M3 (through cli-runtime's checked dialer and Bearer release) |
| **L2 · instance check, stub model** | On the MCP test instance: admin creates the n8n server, discovery shows the three tools, `get_org_chart` is ticked and the test channel switches it on. A new model-stub directive, `STUB_MCP <server> <tool> <json-args>`, makes the scripted model call `mcp_call`. The answer posted in Slack must contain the tool result. The stack is real and the MCP server is real; there's no model cost. | M2 (admin/store part), M4 and M5 | M4 adds `STUB_MCP` and the stub scenario `mcp-org-chart.json` |
| **L3 · gateway live (T5)** | A real model gets a natural question ("Show me the top two levels of the org chart.") and must choose `mcp_call` on its own. The live driver gains MCP-server assignment for the test channel, next to tool kinds. | Once after M4, again after M5 | M5 |
| **L4 · staging** | MD1 on `test-1234`. | Once | MD1 |

**Scenarios checked against n8n at L1/L2 as each piece lands:**
- **Happy path:** connect, discover three unannotated tools, call `get_org_chart`.
- **Wrong token:** "Token rejected".
- **n8n's displayed Production URL** (`n8n.kaufland.systems/mcp/…`): a 404 with a hint to use the `webhook.` host.
- **Endpoint change:** the token is required again and the selection resets.
- **Auto mode admits nothing** while n8n sends no `readOnlyHint`; Custom works.
- **Switch off:** the legacy document is published and no dispatch happens.
- **Covered by the stub only:** a server that is down or slow (failing-server isolation), DNS rebinding, redirects. n8n can't simulate these safely. (estimate 6.5–10 engineer-days, starts after phase 1 is verified)

- **Placement.** Admin owns OAuth 2.1 per MCP spec 2026-07-28. Registration order: an issuer-bound pre-registered client first, then a Client ID Metadata Document served at `/mcp/oauth/client-metadata.json`. DCR is deprecated in the spec; add it only if a named server needs it.
- **Discovery:** RFC 9728, 8414 and 8707, with an exact issuer check.
- **Authorization:** PKCE S256 and a canonical `resource`. Use a same-origin handoff page, because admin's CSP `form-action` blocks direct form posts. Callback at `GET /mcp/oauth/callback`.
- **Refresh:** DB-fenced rotation. Claim the grant generation in a short transaction, call the issuer outside it, then publish in a fenced transaction. If the result is uncertain, quarantine the refresh token and require reconnect. `invalid_grant` leads to `reauth_required`.
- **Runs** pin the grant generation, and a routine refresh doesn't change it. cli-runtime caches tokens until expiry and on a 401 re-fetches once without replaying `tools/call`.
- **Slices:**
  - O1: tables (`0010-mcp-oauth`: `mcp_oauth_grants`, `mcp_oauth_states`), discovery, CIMD, callback.
  - O2: fenced refresh and broker.
  - O3: UI and runtime cache.
  - O4: deploy, adding render assertions that the callback and CIMD are reachable while `/internal/*` stays denied, an admin egress check on port 443, and live consent → refresh → reconnect.

## Open acceptance items

- **Staging mesh path (MD0).** It decides whether the in-process check is enough.
- **n8n tool annotations (MD1).** They decide whether Auto can ever admit n8n tools. Today it sends none, so Auto admits nothing; ask the workflow owner to add `readOnlyHint: true` if Auto is wanted.

## M1 verification record

Status: Human review. Base: `main` at `87a8258`. The first slice commit retains both handoff files byte-for-byte.

- Shared transport, schema validation and provider ported from #76. Datadog opts into its existing call replay, readiness grace, catalog identity and retention checks. Remote MCP dispatch remains unwired.
- L0 retains the n8n SSE envelope, synthetic session header, three tool schemas and a depth-1 call result with synthetic content. The offline client and T3 tools suite replay it over loopback HTTP. One nested text field uses a synthetic key.
- L1: `npm run mcp:probe -- --instance-dir ~/support-agent-mcp-test --server n8n-org-chart` passed. Initialize, Bearer authentication, discovery, the depth-1 call and session cleanup succeeded. Discovery matched the recording. Only check outcomes and catalog differences are printed.
- T0: typecheck, lint, Knip and formatting passed. The two handoff paths are excluded from Prettier to preserve their original formatting.
- T1: 2,200 package tests passed. The two PostgreSQL tests omitted by the host-only run passed against PostgreSQL in the [T3 settings suite](../artifacts/native/settings/65781faf/summary.json).
- T2: 175 tests passed. The unchanged Datadog suites and the new MCP regressions passed together (64 tests).
- T3: [application evidence](../artifacts/native/application/3a7205bf/summary.json) and [tools evidence](../artifacts/native/tools/05d98c29/summary.json) are retained locally. Both use random per-run resource names. The tools images use the slice-specific tag `m1-core-local`.
- T4/T5 and deployment are outside M1. M2 awaits a clean M1 review cycle.

### M1 review round 1

Rebased onto `main` at `231096a`. Both generic permission modes now block a mutating verb on either side of an underscore or camel-case boundary. Discovery blocks uncompilable schemas before serving the tool. Generic input and output validation select draft-07 or 2020-12 by dialect, with bounded content-keyed caches. Datadog keeps its original classifier and draft-07 profile. Both profiles fail closed for asynchronous validators.

The client redacts its Bearer before trimming success and error text or extracting permission hints. The live comparison checks tool-name multiplicities before permitting the depth-1 call.

- T0 passed. T2 passed all 191 tests. The unchanged Datadog suites and the MCP regression suite passed all 73 focused tests.
- T3 passed all [83 application checks](../artifacts/native/application/182b2085/summary.json), [19 tools checks](../artifacts/native/tools/6db6d706/summary.json) and [2 settings checks](../artifacts/native/settings/6ed96306/summary.json). The tools images used tag `m1-core-r1`.
- One L1 probe matched all three recorded definitions. Authentication, initialization, listing, one depth-1 call and cleanup passed.
- T1 passed 2,398 package tests on the final rerun. A preceding run missed the console line in the isolated-vm Code Mode test while returning the expected tool result. All 12 tests in that file passed separately. The two host-skipped PostgreSQL tests passed in T3 settings.

### M1 review round 2

Base `231096a`. Discovery sanitizes upstream JSON keys and values before exposing or bounding them. Echoes in tool names or execution schemas exclude that tool with reason `credential_echo`. Input and output validation report fixed reasons and masked paths. The Datadog profile retains its existing short required-property diagnostic.

Generic discovery recognizes acronym boundaries and defaults undeclared schemas to 2020-12. The output schemas of served tools contribute to the catalog hash. A complete discovery pins output validators for those tools across pages and reconnects. Generic calls require an admitted tool, and the probe and replay select only `get_org_chart`. Tools that require the SDK task API remain unavailable to ordinary calls. Datadog retains its classifier, draft-07 profile and SDK output validation.

- T0 passed. T2 passed all 191 tests. The unchanged Datadog suites and the MCP regression suite passed all 79 focused tests, including a synthetic credential echo across discovery, validation and call output.
- T3 passed all [83 application checks](../artifacts/native/application/75f40b7a/summary.json), [19 tools checks](../artifacts/native/tools/a859f452/summary.json) and [2 settings checks](../artifacts/native/settings/0ab53b3c/summary.json).
- One L1 probe matched all three recorded definitions. Authentication, initialization, listing, one depth-1 call and cleanup passed.
- T1 passed 2,404 package tests. The two PostgreSQL tests omitted by the host-only run passed in T3 settings.

### M1 review round 3

Base `231096a`. Generic discovery checks the page envelope, then validates and classifies each entry independently. A wire test combines a healthy tool, an unsupported boolean property schema, an unnamed entry and malformed schema identifiers or references. The healthy tool stays callable with either permission selection. Envelope, page, response-size and tool-count limits remain in force. Datadog keeps its existing SDK discovery and classifier.

Generic schema validation checks identifier and reference types and the selected dialect's meta-schema before compilation. Compile and cleanup exceptions become cached refusals for that schema. The generic mutating-name filter also covers the additional destructive and state-changing verbs in the round 3 review.

- T0 passed. T2 passed all 191 tests, including the CLI dependency-ownership check. The unchanged Datadog suites and the MCP regression suite passed all 83 focused tests.
- T3 passed all [83 application checks](../artifacts/native/application/0ab4ef79/summary.json), [19 tools checks](../artifacts/native/tools/4590bcb5/summary.json) and [2 settings checks](../artifacts/native/settings/a4be81bc/summary.json).
- One L1 probe matched all three definitions and passed the depth-1 call and cleanup. After that probe, the dependency-ownership check prompted a switch from a direct Zod import to the SDK result parser with explicit envelope checks. The final implementation passed offline wire verification and T3 replay.
- T1 passed 2,408 package tests. The two PostgreSQL tests omitted by the host-only run passed in T3 settings.

### M1 review round 4

Rebased onto `main` at `c69a044`. Each uncached upstream schema compiles in a fresh dialect-specific Ajv instance. The bounded caches store the resulting validator or refusal. Regression tests cover reserved meta-schema identifiers in both dialects, a healthy sibling and a separate discovery afterwards.

The session checks JSON primitive representations for credential echoes, including numeric values whose wire representation loses precision. Schema echoes block the tool. A final redaction pass covers catalog data, readiness detail and rendered call output. The blocked list retains an entry for each upstream occurrence even where several labels sanitize to the same string.

All proposed round 4 verbs were added to the generic classifier. None matched a recorded n8n tool or a read tool in the Datadog fixtures. Datadog retains its separate classifier.

- T0 passed. T2 passed all 191 tests. The unchanged Datadog suites and the MCP regression suite passed all 88 focused tests.
- T3 passed all [83 application checks](../artifacts/native/application/90bd8a9e/summary.json), [19 tools checks](../artifacts/native/tools/61b064d4/summary.json) and [2 settings checks](../artifacts/native/settings/85003421/summary.json).
- T1 passed 2,415 package tests. The two PostgreSQL tests omitted by the host-only run passed in T3 settings.
- One L1 probe ran after the final offline suites. All three live definitions matched the recording. Authentication, initialization, listing, one depth-1 call and cleanup passed.

## M2 verification record

M2 is based on M1 (`0386687`, PR #126). Migration `0009-mcp-servers` adds the deployment switch, workspace-owned servers, encrypted credentials, discovery status and channel assignments. Both databases use the existing settings write transaction. Channel deletion cascades to assignments, direct server deletion is restricted, and the previous admin's channel-first workspace deletion also removes the new rows.

Custom approvals carry the reviewed schema digest. Saving a stale digest is refused. Endpoint changes require a fresh token and reset status and permissions. The credential broker checks the runtime caller and both tokens before decrypting, and requires the config revision so an old endpoint binding cannot fetch a replacement credential.

- SQLite and PostgreSQL upgrade tests passed. Both backends exercised direct SQL cross-workspace refusal, assigned-server deletion refusal and the pre-MCP admin's workspace deletion order. HTTP tests covered the runner's 403 even with both tokens, and disabled release without the secret token.
- The previous `main-e2b7aef28bc9` admin image produced byte-identical JSON for both synthetic compatibility cases (switch off with an assignment, switch on without assignments). The corresponding agent image's bundled reader accepted both. Switch-off republication, per-server role binding and transaction rollback at the server-count, input-schema, role-count and policy-byte limits passed.
- L1 passed once. All three live tool definitions matched the recording. The probe completed one depth-1 call and cleanup.
- L2 admin/store passed on `support-agent-mcp` at port 8444. The admin API returned 201, and readback showed Custom with no selections or assigned channels. The switch stayed off. The compiled document's byte digest matched the pre-upgrade instance before and after creating the server.
- T0 passed (`typecheck:all`, lint, knip and format). T1 passed 2,421 package tests. The two PostgreSQL cases omitted from the host-only run passed in T3 settings. T2 passed all 191 root tests. The focused Datadog and MCP suites passed all 88 tests.
- T3 passed all [83 application checks](../artifacts/native/application/8b69e274/summary.json), [19 tools checks](../artifacts/native/tools/df4b7c6a/summary.json), [18 backup checks](../artifacts/native/backup/601e0577/summary.json) and [2 settings checks](../artifacts/native/settings/1054f2cf/summary.json). The backup runner used a short local path pointing at this checkout because its PostgreSQL socket exceeded the operating system's path limit at the full worktree path.
- T4 on `support-agent-mcp`, tag `mcp-m2-data-final`, matched the main baseline. Seven of eight scenarios passed. Only `stub-cancel-control-stops-a-held-run` failed with `expected_answer_fact_missing`. The driver restored gateway mode, and API readback confirmed MCP off and the persisted n8n server unassigned. Instance evidence is in `artifacts/native-live/suite-eed82eec-f697-466d-b1d8-2819d45218fb/summary.json` under the designated instance directory.

Status: Human review. M2 is ready for its stacked PR review.

### M2 review round 1

The credential broker checks the deployment switch inside its read transaction. A credential PATCH requires the endpoint revision the administrator saw. Migration and deletion tests exercise these boundaries on SQLite and PostgreSQL.

Every compiled candidate, including the prospective document while off, must fit in 1 MiB. Discovery retains the latest inventory when a channel would exceed its schema budget. That channel keeps the assignment with a capacity failure, and healthy siblings retain their capacity. A subsequent report re-evaluates the binding. Compilation uses admin-authored failure messages. Status ingestion scrubs credential-shaped text and checks enum values without coercion. The workspace server PATCH accepts up to 512 KiB, covering a full 1,000-tool selection.

- All nine MCP store tests passed on SQLite and on a disposable PostgreSQL instance. The HTTP regression saved and read back 1,000 Custom pins. The previous image's compiler matched both legacy documents byte for byte and its reader accepted them.
- T0 passed. T2 passed 191 tests. The seven focused MCP and Datadog suites passed 88 tests. T3 passed all [83 application checks](../artifacts/native/application/715efe4b/summary.json), [19 tools checks](../artifacts/native/tools/478a7827/summary.json), [18 backup checks](../artifacts/native/backup/9f6c4c08/summary.json) and [2 settings checks](../artifacts/native/settings/4d3fc042/summary.json).

- Owner decision, 2026-12-03: token creation and replacement require at least 16 characters and prohibit whitespace. The dedicated instance’s n8n token passed a length-only check.
- T1 passed before rebasing. T4 on `support-agent-mcp` exercised the new full-document size check on ordinary settings writes and matched main at 7/8. Only `stub-cancel-control-stops-a-held-run` failed (`expected_answer_fact_missing`). Gateway mode was restored. Instance evidence: `artifacts/native-live/suite-4aeb5baa-e2fa-4f8d-88ac-df44ee682fa5/summary.json`.

### M2 review round 2

Discovery status writes scrub the server's stored Bearer before persisting inventory or diagnostics. Permission saves require the endpoint revision from the form. With MCP off, runtime listing returns an empty inventory and status writes return 403. Removing an assignment rechecks capacity-blocked siblings in the same transaction.

The 1 MiB admission check applies to published and prospective documents that carry MCP bindings. It reserves enough bytes for every binding to report the longest admin-authored failure at once. The previous admin image created a legacy workspace with a document over 1 MiB. The upgraded admin opened it and preserved the exact bytes. The previous compiler and reader also passed both compatibility cases for switch-off and empty assignments.

- T0 passed. T1 passed 2,429 package tests. T2 passed 191 tests. The focused MCP and Datadog suites passed all 88 tests. All 10 MCP store tests passed on SQLite and PostgreSQL.
- T3 passed all [83 application checks](../artifacts/native/application/418e0802/summary.json), [19 tools checks](../artifacts/native/tools/7b518afb/summary.json), [18 backup checks](../artifacts/native/backup/bcd195c9/summary.json) and [2 settings checks](../artifacts/native/settings/aedcd230/summary.json). The settings suite covered the two PostgreSQL cases skipped in the host-only package run.
- T4 on the dedicated instance, image tag `mcp-m2-review2`, matched the main baseline. Seven scenarios passed and only `stub-cancel-control-stops-a-held-run` failed with `expected_answer_fact_missing`. The driver restored gateway mode and the admin API confirmed MCP off. Instance evidence is in `artifacts/native-live/suite-34b68f4f-3b19-4886-b815-709a590aca71/summary.json`.

### M2 review round 3

The admission audit traced the compiler inputs to configuration writes, runtime reports and the generated document headers.

- MCP discovery can change each binding's readiness and detail, including a sibling's capacity failure or recovery. Document admission reserves `false` and the longest serialized admin-authored detail for every MCP binding.
- Runtime probes can change readiness and detail for GitLab, Atlassian, Datadog, Cloudflare, Slack and Optimizely on every assigned channel. The complete document reserves `false` and the JSON encoding of 200 UTF-16 code units at up to six bytes each. Non-probed kinds derive readiness from configuration.
- A content change increments the document version and changes the policy ID. The complete document reserves 16 decimal digits for both. The 65,536-byte policy check uses the same maximum-width policy ID. The document hash always has 64 ASCII characters. Roles, grants and channel bindings do not depend on reports.
- Report times, reporter IDs, inventory entries and tool counts stay outside the published document. Installation identity, credential versions, grant generation, channel names, models, prompts and other assigned settings change through configuration writes. The legacy compilation path retains its existing admission rules.

Every server PATCH now checks the configuration revision in the write transaction. Tests cover two editors at the same endpoint, a stale attempt to clear a newer denial, and a repeated save that advances the revision. Capacity recovery runs in the report or assignment transaction and needs no subsequent report from a blocked sibling.

- Type checking, lint, knip and formatting passed. T1 passed 2,432 package tests. T2 passed 191 tests, and all 88 focused MCP and Datadog tests passed. All 13 MCP store cases passed on SQLite and PostgreSQL.
- T3 passed all [83 application checks](../artifacts/native/application/759e709c/summary.json), [19 tools checks](../artifacts/native/tools/d5b676df/summary.json), [18 backup checks](../artifacts/native/backup/bbd8a087/summary.json) and [2 settings checks](../artifacts/native/settings/4fde52db/summary.json). The settings suite covered the two PostgreSQL cases skipped by the host-only run.
- The previous compiler matched both legacy documents byte for byte and the previous agent read them. Upgrade preserved the oversized legacy document produced by the previous admin image.
- T4 on the dedicated instance with image tag `mcp-m2-review3-final` matched the main baseline. Seven of eight scenarios passed. Only `stub-cancel-control-stops-a-held-run` failed with `expected_answer_fact_missing`. The driver restored gateway mode, and the admin API confirmed MCP off. Instance evidence is in `artifacts/native-live/suite-ad5ba737-c137-4512-b56f-38cadad56b78/summary.json`.

### M2 review round 4

DELETE checks the caller's expected configuration revision in the deletion transaction before checking assignments. The HTTP regression rotates the credential, refuses missing and stale revisions, reads the surviving server after each refusal, and deletes with the current revision. Label, endpoint, credential, mode, allowed-tool and denied-tool writes all use the revision-checked PATCH path.

Built-in probe details are normalized to well-formed Unicode after truncation to 200 UTF-16 code units. Control characters are stripped before truncation. JSON quotes and backslashes cost two bytes per code unit, BMP scalars up to three, and supplementary scalars four per pair. The compiler measures the serialized worst-case string, giving 600 payload bytes, or 602 with JSON delimiters. The previous PR image refused a synthetic 200-channel configuration sharing four probes with one MCP binding. The updated image admitted it with all 800 built-in details at maximum width (667,446 serialized document bytes in that fixture).

Capacity blocks remain persisted per channel. Usage-changing permission edits, endpoint changes and credential resets recheck affected bindings in the same transaction, as do reports and assignment changes. Deletion requires zero assignments, so a successful delete has no channel usage to release. Store regressions check the published sibling binding immediately after each capacity-releasing write.

- Type checking, lint, knip and formatting passed. T1 passed 2,437 package tests. T2 passed 191 tests, and the focused MCP and Datadog suites passed all 88 tests. All 16 MCP store cases passed on SQLite and PostgreSQL, including persisted and published Unicode readback.
- T3 passed all [83 application checks](../artifacts/native/application/e7ac1ca8/summary.json), [19 tools checks](../artifacts/native/tools/b8e96d3c/summary.json), [18 backup checks](../artifacts/native/backup/63200afa/summary.json) and [2 settings checks](../artifacts/native/settings/e9251cb1/summary.json). The settings suite covered the two PostgreSQL cases skipped by the host-only run.
- The previous compiler matched both legacy documents byte for byte and the previous agent read them. Upgrade preserved the oversized legacy document produced by the previous admin image.
- T4 on the dedicated instance, tag `mcp-m2-review4`, matched the main baseline. Seven of eight scenarios passed. Only `stub-cancel-control-stops-a-held-run` failed with `expected_answer_fact_missing`. Gateway mode was restored and the admin API confirmed MCP off. Instance evidence is in `artifacts/native-live/suite-e91314c5-97a4-4935-864d-4a59789adce1/summary.json`.

### M3 runtime and CONNECT policy verification

- The cli-runtime transport pins the endpoint, checks all DNS answers and verifies TLS for the original hostname. The registry checks the current assignment, endpoint digest and revision, grant generation and served catalog hash. Losing an assignment or enabling a new endpoint invalidates use of the previous binding. The dedicated listener refreshes the admin host list every three seconds and refuses new tunnels ten seconds after its last successful poll.
- The orchestrator's 2026-12-03 decision adds `MCP_DENY_CIDRS` to both transports. A bare address is /32 or /128. Tests cover private addresses, configured ranges, IPv4-mapped and NAT64 answers, DNS rebinding, mesh wildcard and exact matches, endpoint and schema changes, and credential redaction. A loopback TLS fixture verified original-host SNI and redirect refusal.
- T0 passed. T1 passed 2,581 package tests, with two PostgreSQL cases covered by T3 settings. T2 passed 199 tests. The focused MCP, Datadog and cli-runtime checks passed all 123 tests. The destination and CONNECT suites passed all 22 tests.
- T3 passed all [83 application checks](../artifacts/native/application/5c9f34c8/summary.json), [20 tools checks](../artifacts/native/tools/e41c1dc6/summary.json) and [2 settings checks](../artifacts/native/settings/de8d7661/summary.json). The tools image returned 404 on both MCP routes with the switch off. The listener image accepted valid synthetic configuration and refused a missing service token in offline config-check.
- One client L1 probe matched the three-tool n8n fixture and completed the single depth-one call.

### M3 Compose isolation verification

- Owner decision, 2026-12-03, option A. Only cli-runtime and `mcp-egress` join the internal `mcp` bridge. On the separate internal `mcp-admin` bridge, the listener reads admin's host list with the service token. It binds its CONNECT port to the client interface and checks the source subnet. The existing egress service and sandbox policy retain their original definitions.
- On the rebased branch, `npm run typecheck:all`, lint, knip and format passed. T1 passed 2,599 tests with two PostgreSQL cases covered by T3 settings. T2 passed 199 tests. All 125 focused MCP, Datadog and cli-runtime checks passed. Synthetic TLS tests passed through both the Kubernetes dialer and the actual CONNECT listener. A private or denied DNS answer reached admin's public-address failure path.
- T3 passed all [83 application checks](../artifacts/native/application/57342e0c/summary.json), [21 tools checks](../artifacts/native/tools/d53857d0/summary.json) and [2 settings checks](../artifacts/native/settings/943af065/summary.json). The tools suite used Compose's network memberships, the listener image and the native-answer image. Cli-runtime received the disabled-list refusal, admin could not reach CONNECT, and native-answer could not reach either new interface. The synthetic admin observed only the authenticated host-list request from the listener.
- T4 on the dedicated `support-agent-mcp` project, tag `mcp-m3-isolation`, passed seven of eight stub scenarios. Only `stub-cancel-control-stops-a-held-run` failed with `expected_answer_fact_missing`, matching the main baseline. Instance evidence is in `artifacts/native-live/suite-d0b8fbc2-7dfe-4806-8dc6-926fa9ab711d/summary.json`. Gateway mode was restored. The final image tag `mcp-m3-final` passed T3 tools and started on the dedicated instance with MCP confirmed off.
- Live n8n discovery through the deployed CONNECT path awaits the owner's approval for temporary enablement.

### M3 review round 1

- Both transports check the whole DNS answer against the pinned IANA special-purpose ranges. IPv6 requires global unicast. The checked candidates retain both families, with at most eight connection attempts. The CONNECT listener shares a five-second TCP connection budget across its candidates. The direct transport uses Node's TCP family selection. A negative TLS test sets the process default to accept an untrusted certificate and verifies that the MCP tunnel still refuses it.
- A blocked inventory name starts with a reserved display marker. A real admin transaction accepted two colliding blocked labels alongside a selectable 128-character name. The selectable tool remained callable.
- The enabled-path regression runs at T2. It replaces the destination policy only inside the Vitest worker, so the production Docker entry points retain their private-address refusal. The test starts the real admin, SQLite store, cli-runtime HTTP server and a synthetic TLS peer. It covers Bearer release, discovery, persisted status, catalog lookup, a single tool call and switch-off in both direct and CONNECT mode. A separate CONNECT case verifies a persisted DNS failure. T3 continues to exercise the production images and Compose isolation.
- T0 passed. T1 passed 2,616 package tests and T2 passed 203 tests. The focused agent suites passed 126 checks and the egress suites passed 38. T3 passed all [83 application checks](../artifacts/native/application/5173d85f/summary.json), [21 tools checks](../artifacts/native/tools/f5cba2a4/summary.json) and [2 settings checks](../artifacts/native/settings/2a7c4f36/summary.json).
- T4 on the dedicated instance with image tag `mcp-m3-r1-final` passed seven of eight. Only `stub-cancel-control-stops-a-held-run` failed with `expected_answer_fact_missing`, matching the main baseline. Instance evidence is in `artifacts/native-live/suite-2d826d25-0fcb-4673-b5de-a2b14fab7e0a/summary.json`. The driver restored gateway mode, and admin confirmed MCP was off.

### M3 review round 2

- Direct and CONNECT tests counted a single POST at the TLS peer for 421, 503 and a reset after the body arrived. The dispatcher streams the body once, disables idempotent retries and returns the first response. Session discovery retains its one bounded retry on session loss.
- Cli-runtime checks every resolved address before asking admin for the Bearer in both transport modes. A denied CONNECT destination generated zero release requests. A TLS peer with a missing issuer produced a persisted failed TLS check.
- CIDR and mesh-host list errors identify the variable and one-based entry position. Native deployment preflight compares IPv4 ranges for all five subnets and reports both conflicting variables. The listener logs an admitted CONNECT with the normalized host, port and unique server ID when available. It omits HTTP headers and endpoint paths.
- T0 passed. T1 passed 2,616 tests with two PostgreSQL cases covered by T3 settings. T2 passed 206 checks, including enabled discovery and dispatch over HTTP. The focused agent suites passed 126 checks and the egress suites passed 38. T3 passed all [83 application checks](../artifacts/native/application/c72433d7/summary.json), [21 tools checks](../artifacts/native/tools/a50638d7/summary.json) and [2 settings checks](../artifacts/native/settings/cb1a72cf/summary.json).
- Final-image T4 on `support-agent-mcp` (tag `mcp-m3-r2-final`) matched the baseline at 7/8. Only `stub-cancel-control-stops-a-held-run` failed with `expected_answer_fact_missing`. Gateway mode was restored. Dedicated instance evidence is in `artifacts/native-live/suite-d05e2a0b-5e5c-4895-af49-199aa406347a/summary.json`.
- **Blocked live verification.** The owner approved one discovery on the dedicated instance at implementation revision `7210495`. Admin confirmed one stored n8n server and zero assignments. After enablement the normal discovery reported a DNS failure before credential release. Admin recorded one status write and zero token reads. The listener admitted zero connections. Initialize and list were never reached, and no tool was called. The credential was absent from the listener, cli-runtime and admin logs and the stored status. After immediate switch-off the internal server list was empty and the published legacy document matched its pre-enable content hash. No second attempt was made.

### M3 Compose DNS correction

- In proxy mode cli-runtime validates the HTTPS endpoint and mesh-host exclusions locally. The CONNECT listener resolves the endpoint and applies the destination policy. Direct mode retains its pre-release DNS check and dial-time recheck.
- The existing ProxyAgent owns the tunnel and opens it during dispatch. The implementation uses the approved token-before-CONNECT fallback. With public DNS unavailable to cli-runtime, the enabled-path test exercises successful discovery and a tool call. A separate refusal observes one admin token read, no Bearer in the CONNECT request and zero upstream requests.
- T0 passed. T1 passed 2,616 checks with two PostgreSQL cases covered by T3 settings. T2 passed 206 checks, including both HTTP transport paths. The focused agent and egress suites passed 126 and 38 checks respectively. T3 passed all [83 application checks](../artifacts/native/application/f55bc772/summary.json), [21 tools checks](../artifacts/native/tools/fa2fbcf0/summary.json) and [2 settings checks](../artifacts/native/settings/a659a614/summary.json).
- Final-image T4 on the dedicated instance (tag `mcp-m3-connect-dns`) passed seven of eight. Only `stub-cancel-control-stops-a-held-run` failed with the known `expected_answer_fact_missing`. Gateway mode was restored. Instance evidence is in `artifacts/native-live/suite-459fb677-b09e-43cb-bb58-d9fc65daba0d/summary.json`.
- **Live discovery passed** on the dedicated test instance at implementation revision `1023b1c`. Admin confirmed one stored n8n server and zero assignments before temporary enablement. The listener admitted one CONNECT to the expected host on port 443 with the matching server ID. DNS, public address, TLS, authentication, initialization and tool listing passed. All three tools were unannotated. No tool was selected, assigned or called. The credential was absent from the listener, cli-runtime and admin logs and the stored status. Switch-off was confirmed, the internal server list was empty and the published legacy document matched its pre-enable content hash.

### M3 review round 3

- Generic tool classification now treats a conjunction, action transition or second read verb as the end of the initial read clause. Tests exercise noun forms and compound actions in Auto and Custom.
- Cli-runtime checks the complete serialized outbound MCP status and response against active credentials. A colliding generated inventory reason becomes a checked blocked reason. If other status fields still collide, the runtime fails readiness closed. A colliding catalog or tool response is withheld to preserve the pinned contract. The tests inspect the status POST bytes, catalog and tool HTTP responses, and malformed-request errors.
- Both transports persist insufficient scope as a failed authentication check with a distinct bounded detail. The listener logs the sorted IDs of listed servers sharing the admitted host.
- T0 passed. T1 passed 2,616 checks, with two PostgreSQL cases covered by T3 settings. T2 passed 209 checks. The focused agent and egress suites passed 126 and 38 checks respectively. T3 passed all [83 application checks](../artifacts/native/application/b8b9a10c/summary.json), [21 tools checks](../artifacts/native/tools/cdd1c07f/summary.json) and [2 settings checks](../artifacts/native/settings/bd9f075d/summary.json).
- T4 on the dedicated instance (tag `mcp-m3-r3`) matched the 7/8 baseline. Only `stub-cancel-control-stops-a-held-run` failed with `expected_answer_fact_missing`. Gateway mode was restored and admin confirmed MCP off. Instance evidence is in `artifacts/native-live/suite-459c28c3-9f48-4d7b-8d74-1ffe6fb665f5/summary.json`. No live discovery ran this round.

### M3 review round 4

- Each MCP HTTP request retains the credentials present when it starts and the credential acquired for its binding. At serialization cli-runtime checks the response against those credentials and the current entries. Removing a sibling while a call was in flight delivered the original clean result over HTTP. The companion test withheld a result containing the retired sibling credential. The upstream counted one tool call in each case.
- Owner decision: generic tool names containing any listed mutating verb segment are blocked in Auto and Custom, even if a read-only hint is present. This also excludes legitimate reads such as `get_user_by_email`. The three n8n tools retain their classifications. Datadog uses its existing classifier.
- T0 passed. T1 passed 2,616 checks with two PostgreSQL cases covered by T3 settings. T2 passed 211 checks. The focused agent and egress suites passed 126 and 38 checks respectively. T3 passed all [83 application checks](../artifacts/native/application/b2987e07/summary.json), [21 tools checks](../artifacts/native/tools/e73a699f/summary.json) and [2 settings checks](../artifacts/native/settings/f3388874/summary.json).
- T4 on the dedicated instance (tag `mcp-m3-r4-final`) matched the 7/8 baseline. Only `stub-cancel-control-stops-a-held-run` failed with `expected_answer_fact_missing`. Gateway mode was restored and admin confirmed MCP off. Instance evidence is in `artifacts/native-live/suite-d727b274-cdf7-4de8-8c5e-bccb145c1644/summary.json`. No live discovery ran this round.

### M3 merge-gate verification

- The GitHub CI tools job now builds `native-answer`, `cli-runtime` and `egress` with the same `ci-${{ github.sha }}` tag used by the tools suite. A local build with one fresh tag passed all [21 tools checks](../artifacts/native/tools/2d53e457/summary.json), including the native-answer network isolation check.
- The binding regression starts with an empty response guard, discovers the server and acquires its credential, then retires the entry. A fresh guard accepts the synthetic collision after retirement. The original guard withholds it while allowing a clean response.
- T0 passed, T1 passed 2,617 tests, and T2 passed 211 tests. This change only updates CI preparation, its verification record and a test. The previous final-image T4 qualification applies.

### M4 verification · agent, Studio and Code Mode

Base `038cee3`. Native migration `0004-mcp-run-pins` gives existing requests an empty pin list. Acceptance obtains catalogs in parallel and retains only the server ID and slug, endpoint digest and revision, grant generation and served catalog hash. Cold resume reads the original pins. Agent and Studio use the same per-server policy and binding checks for direct reads and the two Code Mode functions. Catalog descriptions are host-authored. Model-facing input schemas omit descriptive annotations and preserve validation keywords.

- T3 passed [89 application checks](../artifacts/native/application/400606fa/summary.json), [21 tools checks](../artifacts/native/tools/33a72a48/summary.json), [18 backup checks](../artifacts/native/backup/54168438/summary.json) and [2 settings checks](../artifacts/native/settings/61848ddc/summary.json). The application suite exercised two servers sharing a tool name, an unassigned third, an unavailable sibling, revocation during inference and a fresh process resuming with the original pins. A changed schema prevented dispatch on resume.
- The L2 deterministic twin used the stub model and the recorded n8n contract. It made exactly one depth-one call and delivered only the count of nonempty tree lines to the Slack test double.
- L1 on the dedicated instance passed initialization, authorization, catalog comparison, one depth-one call and cleanup. Live L2 and L3 await owner approval. The L2 file requires explicit invocation and checks the enabled switch, the sole reference server, Custom selection and channel assignment. The default T4 suite still has eight scenarios. The live checks are documented in [testing](../docs/testing.md#remote-mcp-instance-checks).
- T0 passed protocol parity, all workspace typechecks, lint, knip and formatting. T1 passed 2,631 package tests with two existing conditional skips. T2 passed all 213 integration tests.
- T4 on `support-agent-mcp`, admin port 8444, image tag `mcp-m4-agent`: all eight default scenarios passed, including `stub-cancel-control-stops-a-held-run`. The driver restored gateway mode. Admin API readback confirmed MCP off, one stored n8n server and zero assignments. Dedicated instance evidence: `artifacts/native-live/suite-7be602f4-65de-4aee-8457-44ba05dff798/summary.json`.

### M4 review round 1

- The L2 driver checks the designated instance, the enabled MCP switch and the reference endpoint under the environment lock before issuing a stack command. T2 counted zero stack commands for each refusal. Ordinary scenarios refused a stored or compiled channel MCP assignment before posting to Slack.
- Studio continued an active chat across an MCP readiness publication and still refused dispatch when membership was revoked. Code Mode returned the external describe result under `data`. The org-chart stub reported depth and node count only and refused prose and excess depth.
- T3 passed [90 application checks](../artifacts/native/application/cf9e1b34/summary.json), [21 tools checks](../artifacts/native/tools/6412a923/summary.json), [18 backup checks](../artifacts/native/backup/56f4c6f5/summary.json) and [2 settings checks](../artifacts/native/settings/464ffa74/summary.json). The synthetic peer recorded the tool POST and dropped its response. A fresh process resumed the suspended run and the peer count stayed at one.
- T0 passed protocol parity, workspace typechecks, lint, knip and formatting. T1 passed 2,636 package tests with two conditional PostgreSQL skips. T2 passed 220 integration tests. L1 passed the fixture comparison and one depth-one call on the designated instance. Live L2 and L3 await the orchestrator's go for the final reviewed head.
- T4 is blocked on the dedicated instance. After five scenarios passed, `stub-long-answer-preview-file-and-recall` timed out with `native_answer_timeout_no_retry`. The test thread had no delivery receipt or file, and native status counted one uncertain delivery. The subsequent idle check refused to proceed. Gateway restoration and final-image T4 qualification require operator reconciliation. Instance evidence is in `artifacts/native-live/suite-105829cf-1d8a-439e-9b3a-d2c555634e90/summary.json`.

### M4 review round 2

- Direct L2 runs and runs using `--switch-mode` check the designated instance, switch, endpoint and complete three-tool reference inventory while holding the environment lock. The direct switch-off regression ran zero stack commands. Ordinary scenarios require the stored assignment count, including when a previous pass matches the scenario and images.
- The [T3 backup run](../artifacts/native/backup/6e938938/summary.json) started the packaged native agent built from pre-migration main `e33cb30`. It read the existing pinned request through inspection and result retrieval, then inserted a new request with its old write path. PostgreSQL gave the new row an empty pin array. All 21 backup checks passed. T3 also passed [90 application](../artifacts/native/application/277b3192/summary.json), [21 tools](../artifacts/native/tools/7aaa3bdb/summary.json) and [2 settings](../artifacts/native/settings/29ddaba3/summary.json) checks.
- During the earlier T4 timeout, Slack rate-limited the adapter's authority check and the answer-file delivery was refused. The owner authorized one native-store rebuild on the dedicated instance. A private custom-format dump preserved the uncertain receipt. All 47 table counts and hashes and the schema and grants matched across the dump. Instance archive: `artifacts/native-rebuild-20261203T152001Z/native_answer.dump`, SHA-256 `c5b427ffb114f61ed17aee149825b0d8b3b741901f293171bea3bdc7a8e7402a`.
- After provisioning and upgrading the fresh database, gateway mode was restored. Native status was idle with zero uncertain deliveries. Admin showed MCP off, one configured server and zero assignments. The isolated long-answer scenario passed all three steps on the `ebd27da` application images and restored gateway mode (`artifacts/native-live/69ffd088-af83-4f66-a09e-262197e52598/report.json`). L1 matched the reference catalog, made one depth-one call and passed cleanup. Live L2 and L3 await the orchestrator's go for the final reviewed head.
- T0 passed protocol parity, workspace typechecks, lint, knip and formatting. T1 passed 2,636 package tests with two conditional PostgreSQL skips. T2 passed 226 integration tests.
- All eight default T4 scenarios ran and passed on `mcp-m4-r2`, including cancellation and the long-answer scenario. The suite allowed 65 seconds between scenarios after the earlier Slack rate limit. Gateway mode was restored. Native status was idle with zero uncertain deliveries, and admin confirmed MCP off, one server and zero assignments. Dedicated instance evidence: `artifacts/native-live/suite-69f1c35d-69ce-4d8a-a6c7-aeab4fa78425/summary.json`.

### M4 review round 3

- The L2 stub recognizes the person glyph, email field and optional parenthesized label in a reference root. Regression tests cover synthetic roots and a lookup error containing an email. Both standalone L1 probes passed with MCP off. The owner approved the second depth-one call to establish the delimiters. Only the masked structure of its two lines was retained.
- Ordinary stub scenarios verify stored MCP assignments before posting and before reusing a pass. Gateway scenarios can use a preconfigured channel with an assignment or without an admin token. L2 evidence files and driver logs use structural fields. T2 checked all files and captured logs for a synthetic email on success and failure.
- Code Mode rejects an HTTP 200 refusal carrying `status: not_run`. The [T3 application suite](../artifacts/native/application/dd47313c/summary.json) checked the rejected `Promise.allSettled` entry. All 90 application, [21 tools](../artifacts/native/tools/ee3ae56f/summary.json), [21 backup](../artifacts/native/backup/8d614a4c/summary.json) and [2 settings](../artifacts/native/settings/49dbd394/summary.json) checks passed.
- T0 passed protocol parity, workspace typechecks, lint, knip and formatting. T1 passed 2,641 tests with two conditional PostgreSQL skips. T2 passed all 229 integration tests. Live L2 and L3 await the orchestrator's go at the reviewed head.
- T4 ran all eight default scenarios on image tag `mcp-m4-r3`. All passed, gateway mode was restored and the native service was idle with zero uncertain deliveries. Admin readback confirmed MCP off, one server and zero assignments. Dedicated instance evidence: `artifacts/native-live/suite-b7fef40f-8be9-4c6b-8bd1-73896f5d490c/summary.json`.

### M4 review round 4

- The model stub validates every chart record after removing its tree connector and indentation. The synthetic cases include valid descendants, error prose in a child, and a malformed descendant under a valid child.
- Before changing built-in tool assignments, the L2 driver saves the channel identity and original tool kinds and instance IDs. A failed restore records `channel_tool_restore_unconfirmed`. A disk-resume regression forced a restore failure after the Slack post, resumed the same request, restored the original GitLab instance and counted exactly one post. The evidence retained the scenario hash, model and attempt identifiers and excluded the synthetic email.
- T3 passed all [90 application](../artifacts/native/application/572c62da/summary.json), [21 tools](../artifacts/native/tools/ec0b79c4/summary.json), [21 backup](../artifacts/native/backup/78a128b5/summary.json) and [2 settings](../artifacts/native/settings/41a933d6/summary.json) checks. The standalone L1 probe matched the fixture and passed one depth-one call and cleanup with MCP off. Live L2 and L3 await the reviewed-head go.
- T0 passed protocol parity, workspace typechecks, lint, knip and formatting. T1 passed 2,643 tests with two conditional PostgreSQL skips. T2 passed all 230 integration tests.
- T4 ran all eight default scenarios on `mcp-m4-r4` and all passed. Gateway mode was restored. Native was idle with zero uncertain deliveries, and admin showed MCP off, one server and zero assignments. Dedicated instance evidence: `artifacts/native-live/suite-600943ad-c849-4650-ae9d-9befde353d4b/summary.json`.

### M4 live verification after narrow review round 5

- The dedicated instance ran images built from reviewed commit `63ca5b3635ac19005f168e59a708368f052aeeb9`. Before enablement it was idle in gateway mode with zero uncertain deliveries, MCP off, one reference server and zero assignments. During the checks only the designated test channel had n8n assigned, in Custom mode with only `get_org_chart` selected.
- **L2 passed once.** The stub issued one `mcp_call` for `get_org_chart` with `max_depth: 1`. Its Slack answer carried the validated marker for depth 1 and two nodes. Dedicated instance evidence: `artifacts/native-live/4cd124ff-750b-41a7-8ef7-b3c9967488fc/report.json`.
- **L3 passed once.** In response to the natural-language question, the gateway model chose `mcp_call` itself and invoked `get_org_chart` once with `max_depth: 2`. The returned tree had depth 2 and 14 nodes. An in-memory comparison matched identifiers from 10 nodes in the delivered Slack answer.
- After switch-off, the internal server list was empty. Admin showed the original Custom selection with no tools selected, zero MCP assignments and the original built-in tool assignments. The legacy document was republished at version 139. Its version-independent content hash matched version 136, and its assignments omitted `mcpServers`. The instance was idle in gateway mode with zero uncertain deliveries.

### M5 channel MCP assignment concurrency

- Owner-approved addition. GET on the channel MCP assignment resource returns `serverIds` and a fingerprint of the workspace, channel and sorted assignment IDs. PUT requires that fingerprint. A missing or stale fingerprint returns HTTP 409 and asks the admin to reload the Tools page.
- The combined Tools form checks CSRF and saves built-in and MCP selections in one transaction. A stale MCP selection rolls back the form. A built-in-only form retains its existing semantics. The tests exercise fresh and stale saves, a missing fingerprint, unchecked and multiple checked boxes, and a request without CSRF.
- T0 passed. T1 passed 2,656 tests with two conditional PostgreSQL skips. All 230 T2 tests passed. T3 passed [90 application checks](../artifacts/native/application/1211f6ad/summary.json) and [both PostgreSQL settings checks](../artifacts/native/settings/cf07fc7b/summary.json).

### M5 admin UI verification

- The workspace tab lists servers and links to their connection checks, tool permissions and read-only list of assigned channels. Assignment is on the channel Tools page. The deployment switch controls access to the workspace UI. The detail page and Overview identify changed schemas and missing selected tools. The owner subsequently approved an admin-only reviewed inventory to identify new tools.
- Admin HTTP tests cover CSRF, escaping server-controlled labels and inventory, write-only credentials, multiple selections, stale inventories and saving permission or assignment changes. The live test driver can prepare and remove the reference channel assignment using its current fingerprint.
- Browser verification used synthetic server and channel data at 1440 × 900 and 390 × 844. The detail page used two columns on desktop and one on the phone without horizontal overflow. The dedicated instance retains the screenshots under `artifacts/m5-ui-browser/`.
- T0 passed generated protocol parity, typechecks, lint, knip and formatting. T1 passed 2,657 tests with two conditional PostgreSQL skips. All 234 T2 tests passed.
- T3 passed [90 application](../artifacts/native/application/ea249f56/summary.json), [21 tools](../artifacts/native/tools/b8f9eb90/summary.json), 21 backup and [two PostgreSQL settings checks](../artifacts/native/settings/e7a77a65/summary.json). Live L3 awaits owner approval at the final reviewed head.
- All eight T4 scenarios passed on the dedicated instance with image tag `mcp-m5-ui`. After gateway mode was restored, native was idle with zero uncertain deliveries. MCP was off with one stored server and zero assigned channels. Dedicated instance evidence: `artifacts/native-live/suite-65a64fc1-c4e3-40ea-9ef1-e923d497f217/summary.json`.

### M5 reviewed inventory

- The owner approved migration `0012-mcp-reviewed-inventory` beyond the original data section. It adds one admin-only table. Upgrade seeds each endpoint from its stored tool list. New and repointed endpoints wait for their first list, including a successful empty list. A failed discovery with no list keeps the baseline pending.
- The permission form submits the displayed names and checks their inventory fingerprint within the write transaction. A newly discovered sibling stays marked new in both permission modes until a Save includes it. Changes to a displayed tool require a reload. The server page and Overview use the same notices.
- SQLite and PostgreSQL upgrade tests cover populated, empty, failed and absent inventories and verify that the existing config versions are byte-identical across migration. On both backends the previous admin image seeded a synthetic store and then read and edited it after upgrade with MCP off.
- Browser checks at 1440 × 900 and 390 × 844 showed the new-tool notice without horizontal overflow. Dedicated instance screenshots are `artifacts/m5-ui-browser/reviewed-desktop.png` and `artifacts/m5-ui-browser/reviewed-phone.png`.
- T0 passed generated protocol parity, typechecks, lint, knip and formatting. T1 passed 2,658 tests with two conditional PostgreSQL skips. T2 passed all 234 tests. T3 passed [90 application](../artifacts/native/application/c7a935be/summary.json), [21 tools](../artifacts/native/tools/5add444e/summary.json), [21 backup](../artifacts/native/backup/aa7a30fc/summary.json) and [two PostgreSQL settings checks](../artifacts/native/settings/d8abd55b/summary.json).
- T4 passed all eight scenarios on the dedicated instance with image tag `mcp-m5-reviewed`. The instance returned to gateway mode and was idle with zero uncertain deliveries. MCP stayed off with one server and zero assigned channels. Dedicated instance evidence: `artifacts/native-live/suite-17ec3673-3b76-4ad2-ad57-a49156533878/summary.json`. Live L3 awaits owner approval at the final reviewed head.

### M5 review round 1

- Guest sessions can view MCP servers and save channel assignments. The deployment switch and every server mutation require a signed-in admin. Guest HTTP tests submit each route with a valid CSRF token and check the read-only pages.
- The permission form accepts up to 2 MiB. The boundary test parses the rendered controls and saves all 1,000 tools with 128-character names over HTTP. Rendering tests check that blocked and oversized tools are disabled, that unannotated tools can be selected only in Custom, and that untrusted descriptions, blocked names and status text are safe. Forged selections leave the configuration revision unchanged.
- The channel Save checks the MCP assignment fingerprint before comparing the IDs. Identical assignments cause no MCP mutation, audit entry or recompile. The live reference assignment command checks the selected schema hash against the current inventory and makes no assignment request on drift.
- T0 passed generated protocol parity, typechecks, lint, knip and formatting. T1 passed 2,659 tests with two conditional PostgreSQL skips. T2 passed all 235 tests. T3 passed [90 application](../artifacts/native/application/2e62cca6/summary.json), [21 tools](../artifacts/native/tools/1b0110ce/summary.json), [21 backup](../artifacts/native/backup/ab6da8e5/summary.json) and [two PostgreSQL settings checks](../artifacts/native/settings/2fdf6d7d/summary.json).
- T4 passed all eight scenarios on `mcp-m5-r1` (dedicated instance evidence `artifacts/native-live/suite-1f39585f-4fcb-443d-be7a-69a7f8d74d11/summary.json`). Gateway mode was restored, with MCP off, one server, zero assignments and zero uncertain deliveries.

### M5 review round 2

- The channel Tools form applies built-in and remote assignments in one audited write and checks the final policy. Coverage includes a swap at exactly 64 roles and rollback of a 65-role edit. Guest server details show effective access, and each server in the channel picker shows its slug. Overview and the workspace list keep surviving servers when a listed server is deleted during rendering.
- L1 and L3 are pending at the final reviewed head. After the orchestrator gives the go, run the standalone L1 probe once immediately before the approved L3. M5 repeats only L3, which exercises the M5 assignment path end to end. The M4 L2 result stands.
- T0 passed generated protocol parity, typechecks, lint, knip and formatting. T1 passed 2,661 tests with two conditional PostgreSQL skips. T2 passed all 235 tests. T3 passed [90 application](../artifacts/native/application/03825124/summary.json), [21 tools](../artifacts/native/tools/d559020e/summary.json), [21 backup](../artifacts/native/backup/cf37b2fa/summary.json) and [two PostgreSQL settings checks](../artifacts/native/settings/fa8b5e48/summary.json).
- The dedicated instance records the per-scenario T4 results for image tag `mcp-m5-r2` in `artifacts/native-live/suite-8cce27f7-f0af-4383-9e7b-c876a78b8ad5/summary.json`.

### M5 review round 3

- Guests see classification alongside effective access. The guest render test grants an unannotated tool in Custom and checks both its classification warning and its Allowed badge.
- A permission Save over the Auto denial limit explains that the 1,000 entries include denials for disappeared tools. The HTTP regression fills the limit with absent names, attempts one additional denial, verifies that the saved list survives, then switches to Custom and verifies that the denial list clears and the selected tool is pinned.
- The five existing M5 commits rebased onto main without patch changes. L1 and L3 remain pending at the final reviewed head.
- T0 passed generated protocol parity, typechecks, lint, knip and formatting. T1 passed 2,665 tests with two conditional PostgreSQL skips. T2 passed all 235 tests. T3 passed [90 application](../artifacts/native/application/fad82349/summary.json), [21 tools](../artifacts/native/tools/c0c4dc50/summary.json), [21 backup](../artifacts/native/backup/d1ffb811/summary.json) and [two PostgreSQL settings checks](../artifacts/native/settings/d84c4a7a/summary.json).
- The dedicated instance records per-scenario T4 results for image tag `mcp-m5-r3` in `artifacts/native-live/suite-54d476a3-f5d8-4848-b561-3e7cc0dcb83e/summary.json`.

### M5 live verification after narrow review round 4

- The dedicated MCP test instance ran images built from reviewed commit `d253942a43c7e802e4de3f3c90fab6ab89045bc9`. Before L1 it was idle in gateway mode with zero uncertain deliveries, MCP off, one reference server and zero MCP assignments.
- **L1 passed once.** The standalone probe matched the recorded three-tool catalog, completed one `get_org_chart` call at depth 1 and closed cleanly.
- **L3 passed once.** The M5 assignment command assigned only the reference server to the test channel, in Custom mode with only `get_org_chart` selected. In response to “Show me the top two levels of the org chart,” the gateway model chose `mcp_call` and called `get_org_chart` once with `max_depth: 2`. The result contained nine distinct nodes across two levels. In-memory comparison matched six nodes in the delivered Slack answer.
- After switch-off and removal through the M5 assignment path, the channel had zero MCP assignments. Readback confirmed the original server permissions and built-in tools, the pre-run legacy document content hash, and an idle gateway with zero uncertain deliveries. L2 was last run at M4.
