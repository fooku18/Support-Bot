# Sandbox daemon workspace

The sandbox daemon is PID 1 of the sandbox image (under an init that reaps
orphaned processes; Node does not). It serves the agent an authenticated HTTP
API on port 8080 for one coding sandbox pod: checkout uploads, tree digests,
commands, port checks, screenshots and git dependencies. It also supervises
`dockerd`. The wire contract is [`src/protocol.ts`](src/protocol.ts); the agent's
clients import it by relative path.

Build: `npm run build --workspace @support-agent/sandbox` bundles the daemon and
the shared [`apps/tree-transfer`](../tree-transfer) module into one file,
`apps/sandbox/dist/main.js` (esbuild). `playwright-core` stays a runtime
dependency in `node_modules`. The image runs `node apps/sandbox/dist/main.js`.

## Endpoints

Every request needs `Authorization: Bearer <SANDBOX_TOKEN>`, `/v1/health` too;
anything else is 401. Headers a sidecar adds, such as `x-envoy-*`, are never
read. Errors are `{"error": {"code", "message"}}`. Calls that may take long
answer 200 at once with NDJSON: a `{}` line every 15 s, then one final line,
`{"result": …}` or `{"error": …}`.

| Endpoint                            | Answer                                                                                                                                      |
| ----------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------- |
| `GET /v1/health`                    | `{protocol, version, revision}`                                                                                                             |
| `GET /v1/workspace`                 | `freeBytes`, the Docker fields, `digestsPending` and each checkout's tree digest                                                            |
| `PUT /v1/checkouts/<slug>/tree`     | NDJSON; body: a tree-v2 stream (`application/x-support-agent-tree-v2`); result `{digest, files, bytes, removed}`                            |
| `GET /v1/checkouts/<slug>/changes`  | The transfer module's `WorkChanges` since the last upload, within `SANDBOX_CHANGE_BOUNDS`                                                   |
| `POST /v1/processes`                | `{command, cwd?, env?, timeoutMs?, noProxy?}` → `{id}`                                                                                      |
| `GET /v1/processes/<id>?offset=<n>` | `{running, exitCode, signal, timedOut, output, nextOffset, outputTruncated}`                                                                |
| `DELETE /v1/processes/<id>`         | Kills the process group; answers the status once the command has ended (bounded)                                                            |
| `GET /v1/ports/<port>`              | `{open}`: whether something accepts TCP on 127.0.0.1                                                                                        |
| `POST /v1/screenshot`               | NDJSON; `{url, width?, height?}` → `{pngB64, consoleErrors}` (headless Chromium, without the proxy: the pages are the sandbox's own stacks) |
| `PUT /v1/git-deps/<host>/<path>`    | NDJSON; body: a `git bundle` (`application/x-git-bundle`); result `{repository, urls}`                                                      |

## Settings

| Variable                                | Meaning                                                                                               |
| --------------------------------------- | ----------------------------------------------------------------------------------------------------- |
| `SANDBOX_TOKEN`                         | Required, at least 32 characters. The daemon removes it from its environment; no child ever gets it   |
| `SANDBOX_WORKSPACE`                     | The claim's mount, default `/workspace`                                                               |
| `SANDBOX_PORT`                          | Listen port, default 8080                                                                             |
| `SANDBOX_REVISION`                      | The image's source commit, reported by `/v1/health` (`unknown` when unset)                            |
| `HTTP_PROXY`, `HTTPS_PROXY`, `NO_PROXY` | Either spelling (upper case wins); passed in both spellings to `dockerd`, commands and the Docker CLI |

The mounted registry configuration `/etc/sandbox/docker/config.json`, if
present, is copied to `/workspace/.home/.docker/config.json` (`DOCKER_CONFIG`,
writable for the CLI plugins' state) with the Docker CLI `proxies` section
added, so a plain `docker run` or `docker build` gets the proxy too.

## The workspace

| Path                   | Owner          | Content                                                                                     |
| ---------------------- | -------------- | ------------------------------------------------------------------------------------------- |
| `/workspace/<slug>`    | uid 1000       | A checkout; its own git repository in `/workspace/<slug>/.git`                              |
| `/workspace/.sandbox`  | the daemon     | State and logs: last upload manifests, `digest-cache`, `dockerd.log`, staging, `clean-stop` |
| `/workspace/.home`     | uid 1000       | `HOME` of commands, with `.docker` (`DOCKER_CONFIG`)                                        |
| `/workspace/.tmp`      | uid 1000       | `TMPDIR` of commands (`/tmp` is memory under gVisor); emptied on every start                |
| `/workspace/.git-deps` | uid 1000       | Bare repositories of git dependencies and `gitconfig` (`GIT_CONFIG_GLOBAL`)                 |
| `/workspace/docker`    | root (dockerd) | The Docker data root                                                                        |

A slug is one plain name component; the names above are reserved.

**Checkouts.** Each checkout is a remote-less git repository at
`/workspace/<slug>/.git` (owned by uid 1000), so repository tooling sees a
normal repository and the repository's own `.gitignore` decides what is
ignored. The transfer never carries `.git`. Each upload is committed to `main`
with `git fast-import` (one pack, no loose objects) and becomes the index; `git
status` is clean after an upload and `git diff` shows the edits since.
Transferable files are those of `git ls-files --cached --others
--exclude-standard`, as they are on disk. An upload is verified completely in
staging before anything changes, then replaces the transferable files in place
(running processes and bind mounts keep their directory): extra transferable
files are removed, ignored files such as `.env` or `node_modules` are kept.

**Bounds** (in `protocol.ts`, shared with the agent): an upload has at most
100,000 files, 64 MiB per file and 1 GiB in total (`SANDBOX_TREE_POLICY`); one
changes answer carries at most 2,000 changed files, 16 MiB per file, 32 MiB in
total and 10,000 deletions (`SANDBOX_CHANGE_BOUNDS`), and is returned
incomplete with a reason beyond that; a git bundle has at most 512 MiB.

**Digests and resume.** A checkout's digest is the transfer module's
`manifestDigest` over every transferable file as it is on disk (not the
index), recomputed per request. A per-file hash cache in
`/workspace/.sandbox/digest-cache` (keyed by path, size, mtime and ctime) makes
an unchanged file a `stat`. After a start over an existing claim the daemon
listens first and computes the digests in the background; until then
`digestsPending` is true and every digest null.

**Commands** run with `bash -lc` in a process group of their own (no
terminal; stdin is `/dev/null`), as uid/gid 1000 when the daemon runs as root
and as the current user otherwise. The environment is fixed: `PATH`, `HOME`,
`TMPDIR`, `LANG=C.UTF-8`, the proxy variables in both spellings with
`NODE_USE_ENV_PROXY=1`, `GIT_CONFIG_GLOBAL`, `DOCKER_CONFIG`, plus the request's
`env` (no fixed or `SANDBOX_` name). `noProxy: true` leaves the proxy variables
out for that command. A timeout or `DELETE` sends TERM to the group and KILL
after 5 s. Output is kept up to 4 MiB per command and returned in pieces of at
most 256 KiB, never splitting a UTF-8 character.

**Git dependencies.** A bundle is unpacked with `git clone --bare` into
`/workspace/.git-deps/<host>/<path>.git`; `gitconfig` (rewritten on every start
and dependency) maps exactly `git@<host>:<path>.git`,
`ssh://git@<host>/<path>.git` and `https://<host>/<path>.git` to it and marks it
a `safe.directory`. Git matches prefixes, so a sibling such as
`<path>-client.git` is untouched, and only a repository literally named
`<path>.git…` is captured, which then fails loudly.

## Docker

The supervisor ([`src/docker`](src/docker)) starts `dockerd --iptables=false
--ip6tables=false --data-root /workspace/docker` with the proxy variables and
`DOCKER_CONFIG`, and the daemon listens only once the Docker API answers
(bounded at 120 s; otherwise the daemon exits). The API socket is
`/var/run/docker.sock`, with group 1000 when the daemon runs as root, so
commands reach it. Before every start the supervisor moves the stored network
state (`network/files/local-kv.db`, to `local-kv.db.aside`) aside and reports
`networkStateReset`; on a `docker0` or network-controller error it deletes
`docker0` and retries once. A network error never touches the data root.
`dockerd`'s output goes to `/workspace/.sandbox/dockerd.log`.

`SIGTERM` or `SIGINT` stops the running commands, then `dockerd` (bounded at
20 s), writes `/workspace/.sandbox/clean-stop` if `dockerd` stopped by itself,
and exits 0. The next start removes the marker and logs whether the previous
stop was clean.

## Tests

`npm test --workspace @support-agent/sandbox` runs the daemon's HTTP server on
an ephemeral port with a temporary workspace and a fake `dockerd`. Commands as
uid 1000, the real `dockerd` and the real screenshot need the image; its
contract test proves them.
