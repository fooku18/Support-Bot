# Decisions

Newest last. A decision is changed by a new entry that names the old one.

## D1: One process instead of eight services

The TypeScript version ran the Slack adapter, agent, settings service, tool
runtime, Code Mode worker, two egress proxies and a proxy for MCP. Most of its
code moved data and authority between them. One process checks authority where it
is used and needs no internal tokens, sync or contract versions.

What the split protected is kept by types ([the four gates](architecture.md#the-four-gates)).
Lost: a bug that runs foreign code in the server reaches every credential. The
two places that run foreign code are outside: scripts run in WebAssembly,
repository code in the sandbox.

## D2: PostgreSQL only

SQLite stays readable for the settings import. One backend halves the storage
tests, and recovery needs PostgreSQL's locks.

## D3: Restart instead of drain

Every step is stored, so a restart continues every run. The deploy fence, the
eleven-minute stop window and the list of runs that survive a deploy are gone.
Users see a short pause instead of a refusal.

## D4: Code Mode inside the server

QuickJS-NG's own WebAssembly build runs under wazero. Tried on 2026-12-22: an
endless loop, unbounded memory and recursion, a script that waits forever, and
attempts to read files and the environment are all contained. Twenty pages of
half a megabyte are fetched, grouped and sorted in 1.6 seconds. Plain
computation is about ten times slower than V8; scripts combine reads, they do
not compute. A script starts in 40 ms.

## D5: Git bundles instead of a mirror on disk

The agent kept a second copy of every checkout and synchronized it after every
command. A bundle carries the same trees, is checked by Git itself and fits in a
database row. The server needs no volume.

## D6: Fewer settings

A feature is on when what it needs is configured. Switches that only staged a
rollout are gone: follow-ups, webhooks, merge request status, digests, mentions,
review comments, drafts, the web lookup policy's log mode.

## D7: Dependencies

| Module | Why not the standard library |
| --- | --- |
| `jackc/pgx` | PostgreSQL driver |
| `coder/websocket` | Socket Mode, and Chromium's DevTools in the sandbox |
| `tetratelabs/wazero` | WebAssembly for Code Mode |
| `evanw/esbuild` | removes types from Code Mode scripts |
| `modernc.org/sqlite` | reads the old settings file, import only |
| `go.yaml.in/yaml` | Kubernetes templates and Compose files |

Tools of the gate: `staticcheck`, `govulncheck`.

## D8: Model settings keep their names, and one hash guards Claude's thinking

`MODEL_CATALOG`, `MODEL_DEFAULT_KEY` and the `NATIVE_ANTHROPIC_*`,
`NATIVE_OPENAI_*` and `NATIVE_VERTEX_*` variables work as in the TypeScript
version, so an operator copies them. Only the connections the catalog uses need
credentials.

Newer Claude models refuse thinking whose preceding instructions, tools or
messages changed. The beta setting that lets the API drop such thinking is not
passed on by every gateway, and it hides mistakes. So each thinking block is
stored with a hash of what was in front of it, and is sent only while that hash
still matches. The hash covers every reason for a change: new instructions, a
tool found later, a shortened history, a deleted file.

## D9: Messages are stored as `json`, not `jsonb`

`jsonb` reorders keys, rewrites numbers and refuses a NUL character, which a
model or a tool can produce. A step that cannot be stored would be repeated for
ever. Nobody searches inside these columns.

## D10: A page reader with three settings

Claude does not take video, so a second model watches it: a Gemini model behind
`PAGE_READER_MODEL` and `PAGE_READER_API_KEY`, with `PAGE_READER_BASE_URL` for a
gateway. It is on when model and key are set, and the server does not start with
only one of them (D6). They replace the `NATIVE_WEB_FETCH_*` settings, because
the same model is meant to read web pages.

## D11: PDFs are counted by our own reader

A provider refuses the whole request, and so every later one of the thread, for
an encrypted PDF or one with too many pages. Both must be known before the file
is stored. `internal/pdf` reads only the page tree, never content, and bounds
what it unpacks. A PDF library would add text, fonts and pictures, all of it
code that parses files from strangers. What the reader gets wrong is caught when
the provider refuses the request (FIL-18).

## D16: One proxy, for sandboxes only

The TypeScript version sent every request of the bot through one of three more
proxies. The server now connects directly. What the proxies protected is kept like
this: a sandbox still has `lumi egress` as its only way out; an address somebody else
chose is checked in `internal/netguard`, at the moment of the connection; a credential
is only used for the host it was stored with. Lost: a stolen credential of the server
could be sent to any host, where the old proxies knew only a few. An operator who
wants that back runs a second `lumi egress` for the server and names it in
`HTTPS_PROXY`; a NetworkPolicy alone knows addresses, not hosts.

`lumi egress` also holds the login of the private image registry, which was a proxy of
its own. It answers for that one registry with a certificate only the sandboxes trust,
and cannot read any other tunnel.

## D17: New names for the allowed hosts

`EGRESS_HOSTS` and `EGRESS_INTERNAL_HOSTS` replace `EXECUTOR_EGRESS_HOSTS` and
`EXECUTOR_EGRESS_RUNTIME_HOSTS`, against the rule of D8, because they mean something
else: an entry can name a port, and only a host in the second list may have a private
address. Before, whoever controlled the DNS of a listed host could point it into the
operator's network.

`REFUSED_DESTINATIONS` replaces `MCP_DENY_CIDRS` and `MCP_MESH_ROUTED_HOSTS` and holds
for web pages and links too. The `REGISTRY_PROXY_*` settings keep their names.
