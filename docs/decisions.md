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
| `coder/websocket` | Socket Mode |
| `tetratelabs/wazero` | WebAssembly for Code Mode |
| `evanw/esbuild` | removes types from Code Mode scripts |
| `modernc.org/sqlite` | reads the old settings file, import only |
| `go.yaml.in/yaml` | Kubernetes templates |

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

## D20: A sandbox can be thrown away

The TypeScript version kept the disk of an idle sandbox for two days, compared a
second copy of every checkout after each command and repaired Docker's store after a
bad stop. Most of its code and its worst waits came from that. Now a sandbox has no
state that matters: the changes are stored after every run (D5), and the next sandbox
begins with them. With 40,000 files a command waits 40 ms for all this instead of 20
seconds, storing takes 0.3 seconds and a new sandbox is ready after 6. Lost with it: images, containers, installed dependencies and
git-ignored files. Downloaded packages are kept apart for the next sandbox of the same
project, so an install runs again but downloads little. A cache is shared only between
channels that may read every project it was used for, because its content is written by
those projects' code.

## D21: Secrets in files are shown as markers

A model that reads `[redacted]` and edits the file writes `[redacted]` into it. A model
that reads the secret has it. So a file is shown with `[secret-…]` in place of each
secret, ten hex digits of a keyed hash of it: the same secret has the same marker
everywhere, which also shows that two files hold the same one. An edit works on the
text the model saw, and the server puts the secrets back before it writes. The markers
of a thread are kept in memory and found again by reading the file. Only files count, not
output, where a secret can be cut off. A marker nobody knows is refused, and so are a
command with a marker and a new `[redacted]`. A random-looking secret read once is hidden
in everything the thread shows afterwards, also where nothing around it says what it is,
until the server restarts.

A command can still print a secret in a form nobody recognizes, encoded for example.
That is why no credential of the operator is in a sandbox at all: what can leak is what
the repository holds, to people who can read the repository.

## D22: Two runtimes, chosen by what is configured

Sandboxes are pods when `SANDBOX_POD_TEMPLATE` is set and Docker containers when
`SANDBOX_NETWORK` is. The template is the operator's, because storage, nodes and the
runtime class are theirs; the server refuses one that would open the host. It speaks
the API directly, four calls on two kinds of objects.

Docker is for development. Docker inside the sandbox needs `SYS_ADMIN` under both, which
gVisor contains and runc does not. With runc every command of a sandbox can become root in
it through its own Docker, mount `/proc` once more and write the settings of the machine's
kernel: it can take over the machine. The server needs the Docker socket as well.

The daemon listens on port 17080, not on 8080 as before, because every service of a
repository shares the network of the sandbox and 8080 is what many of them want.

## D23: The browser is driven from Go

A screenshot and a video take a dozen DevTools messages over a pipe, so the daemon sends
them itself. The image still has Playwright's Chromium and `playwright-core`, for
scripts of the model that click through a page.

The image has what most repositories expect: Git, Docker with Compose and Buildx, Node
with npm, pnpm and yarn, Go, Python, Task, make, jq, ripgrep, curl and ffmpeg. Anything
else runs from its own image with `docker run`. There is no SSH client, because port 22
is closed and a clone over SSH should fail at once.
