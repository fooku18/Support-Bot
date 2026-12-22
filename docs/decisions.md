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

## D12: Our own client for MCP, with the handshake

A tool needs little of MCP: list the tools of one address, call one, read the
answer as JSON or as an event stream. That is 400 lines on the standard library.
They keep the credential at that address, bound every answer and explain errors
like every other service.

The client asks for version 2025-06-18, the newest one in which a stream ends
with the answer: from 2025-11-25 a server may close it early and expect the client
to come back for the rest. Version 2026-07-28 drops the handshake and sessions. The
[specification](https://modelcontextprotocol.io/specification/2026-07-28/basic/versioning)
lets servers speak both: such a server answers our handshake and serves us as
before, whatever it prefers. One that speaks only the new version refuses the
handshake with status 400 or 404 and one of the codes -32020, -32022 and -32601;
the client turns them into a message that names both sides' versions. Supporting it
means `_meta` in every request and the headers `Mcp-Method`, `Mcp-Name` and
`Mcp-Param-*`, and belongs into `internal/mcp` once a server needs it.

## D14: Types are removed in a process of its own

This adds to D4. esbuild cannot be stopped, and its parser needs exponential time
for some programs: 18 nested conditionals in 170 bytes take two seconds, 40 take
months. Deep nesting overflows its stack, which ends the whole process. It also
computes constants: an `enum` of 700 bytes whose values double took 4.6 GiB. So
the server starts its own binary again for each script, with an empty
environment, to remove the types. It is killed after 5 seconds, and Linux gives
it no more than 64 MiB on top of what a Go program needs. That costs 10 ms per
script.

Lost: the server must be allowed to start itself, which a container is. On other
systems than Linux the memory of that process has no limit.

## D30: `golang.org/x/crypto` for scrypt

The passwords of the TypeScript version are scrypt hashes, and people keep them
when their accounts move. Go's standard library has PBKDF2 but no scrypt. A
second hash next to it would mean two ways to check a password for good.

## D31: Settings pages without a script

The pages are forms that the server renders with `html/template`. There is no
build step, no framework and no copy of the state in the browser. The policy can
forbid scripts altogether, which makes text from Slack or a service harmless even
where escaping would fail. Lost: a page does not notice a colleague's change until
it is saved or opened again.

`ADMIN_PUBLIC_URL`, `ADMIN_OIDC_*`, `ADMIN_PASSWORD_LOGIN`, `SLACK_CLIENT_ID` and
`SLACK_CLIENT_SECRET` keep their names, so an operator copies them. The pages are
on when the address is known, single sign-on when its provider is (D6).
`ADMIN_PASSWORD_LOGIN` stays a switch, because a company that manages its people in
one place must be able to close the other door.

## D18: A model of the catalog decides about messages without a mention

`THREAD_REPLY_MODEL` names the entry of `MODEL_CATALOG` that decides whether a
message without a mention is meant for the bot. Without it the default model does,
so nobody has to set it. It replaces a classification service and its three
settings. Of 147 real messages that were not for the bot, the service would have
answered 19, Claude Sonnet 1, and the smallest models 10 and 17. A decision takes
about a second and 1,300 tokens, and is recorded like any other model request,
with the purpose `decide`.

`REANSWER_LADDER` orders the models of the catalog by strength, which nothing else
knows. The buttons for another model after a vote need it; without it the bot
offers the same model and more thought.

Lost: a decision about an alert costs more than the classifier's. At most 200
decisions in an hour and channel bound that.
