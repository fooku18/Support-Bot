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
| `POST /v1/docker/check`             | NDJSON; result `{ok, reason}`: the integrity check (below); `store-suspect` without looking; 503 `docker-reset` during a reset              |
| `POST /v1/docker/reset`             | `{id}`: stops the running commands, then resets the data root (below); 409 `docker-reset-running` while one runs                            |
| `GET /v1/docker/reset`              | `{running, ok, error}` of the last reset (`running` until the old root is deleted); `{running: false, ok: null, error: null}` before any    |

## Settings

| Variable                                | Meaning                                                                                               |
| --------------------------------------- | ----------------------------------------------------------------------------------------------------- |
| `SANDBOX_TOKEN`                         | Required, at least 32 characters. The daemon removes it from its environment; no child ever gets it   |
| `SANDBOX_WORKSPACE`                     | The claim's mount, default `/workspace`                                                               |
| `SANDBOX_PORT`                          | Listen port, default 8080                                                                             |
| `SANDBOX_REVISION`                      | The image's source commit, reported by `/v1/health` (`unknown` when unset)                            |
| `HTTP_PROXY`, `HTTPS_PROXY`, `NO_PROXY` | Either spelling (upper case wins); passed in both spellings to `dockerd`, commands and the Docker CLI |
| `SANDBOX_SENTINEL_TAR`                  | The sentinel image tar, default `/usr/local/share/sandbox/sentinel.tar`                               |

The mounted registry configuration `/etc/sandbox/docker/config.json`, if
present, is copied to `/workspace/.home/.docker/config.json` (`DOCKER_CONFIG`,
writable for the CLI plugins' state) with the Docker CLI `proxies` section
added, so a plain `docker run` or `docker build` gets the proxy too.

## The workspace

| Path                   | Owner          | Content                                                                                   |
| ---------------------- | -------------- | ----------------------------------------------------------------------------------------- |
| `/workspace/<slug>`    | uid 1000       | A checkout; its own git repository in `/workspace/<slug>/.git`                            |
| `/workspace/.sandbox`  | the daemon     | State and logs: upload manifests, `digest-cache`, `dockerd.log`, staging, markers (below) |
| `/workspace/.home`     | uid 1000       | `HOME` of commands, with `.docker` (`DOCKER_CONFIG`)                                      |
| `/workspace/.tmp`      | uid 1000       | `TMPDIR` of commands (`/tmp` is memory under gVisor); emptied on every start              |
| `/workspace/.git-deps` | uid 1000       | Bare repositories of git dependencies and `gitconfig` (`GIT_CONFIG_GLOBAL`)               |
| `/workspace/docker`    | root (dockerd) | The Docker data root                                                                      |

A slug is one plain name component; the names above and `docker.aside-*` (a
Docker data root being deleted after a reset) are reserved.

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
`dockerd`'s output goes to `/workspace/.sandbox/dockerd.log`. The daemon's own
Docker CLI calls use the real CLI (`/usr/bin/docker`) with the socket named
explicitly and `DOCKER_CONFIG=/workspace/.sandbox/docker-cli`.

### The sentinel

The sandbox image ships a tiny image as a tar (`SANDBOX_SENTINEL_TAR`). At
every healthy start (after the integrity check, if one runs) the daemon loads
it if `support-agent/sentinel:1` with the label `support-agent/sentinel` is
missing, writes `/workspace/.sandbox/docker-initialized` once it is in the
store, and starts the container `support-agent-sentinel` from it (`--detach
--restart unless-stopped --network none`) unless it is running. A container
that exists but won't start (`RWLayer … is unexpectedly nil`) is removed with
`docker rm --force` and created again. The running container keeps `docker
system prune -af` from removing the image, so a healthy store always lists it.
A sentinel that can't be had (a full volume) is logged and doesn't stop the
start.

While the daemon listens it watches `docker events` (opened again after every
dockerd restart, and looked at once whenever the stream opens): when the
sentinel container dies, stops or is removed, or any image is deleted or
untagged, it restores the sentinel within a fraction of a second.

### Integrity check and the suspect store

The check uses positive evidence only, never an inventory comparison: if the
sentinel is listed, `docker save` of it to `/dev/null` succeeds (its content
blobs are readable), and `docker create --pull never --network none
--entrypoint true <image ID>` followed by `docker rm --volumes --force`
succeeds for every listed image (`docker image ls --all --quiet --no-trunc`;
their snapshots exist). A failure counts only when the image is still listed
afterwards and a second attempt fails with a content-store or snapshot error
(`… does not exist`, `not found`, `unexpectedly nil` naming a snapshot,
content, blob, layer or digest), so an image a prune or a build removed in
between never counts. A full volume (`no space left on device`) or a broken
mount (`read-only file system`, `input/output error`, a stale or
disconnected mount) ends the check with the reason `ENOSPC` or `mount`, which
never resets. Any other failure is inconclusive and logged. The result names
the reason: `image:<ID>`, `ENOSPC`, `mount` or `store-suspect`.

On a root that held the sentinel before (`docker-initialized`; a brand-new
claim is never looked at), before the sentinel load:

- after an unclean stop (no `clean-stop` marker), the check runs;
- on every start, when no image at all is listed, the daemon writes
  `/workspace/.sandbox/store-suspect` and reports `dockerStoreSuspect: true`
  (a healthy store always lists the protected sentinel, so an empty list is a
  total prune or a lost store, like a truncated `meta.db`). The sentinel is
  then loaded again as usual. Only a reset removes the marker; while it
  exists `POST /v1/docker/check` fails with `store-suspect`.

The daemon never reads a command's output: only a failed check or a failed
dockerd start resets the store.

### Data-root reset

A reset runs when dockerd fails to start for a reason other than a network
error, a full volume or a broken mount, when the integrity check at start
fails with `image:<ID>`, and on `POST /v1/docker/reset`. It is a persisted
transition in `/workspace/.sandbox/docker-reset.json` (`phase`, `aside`,
`volumesRefused`, `asideBytes`, `reason`, `requestedAt`; written atomically):

1. the `requested` record is written, then `docker-initialized` and
   `store-suspect` are deleted (the record guards a reset in flight);
2. dockerd is stopped, leftover `containerd` and `containerd-shim*`
   processes (by argv[0]) are killed, every mount at or under the root is
   unmounted with `umount -l` (deepest first, from `/proc/self/mountinfo`),
   and the root is renamed to `/workspace/docker.aside-<time>-<random>`;
   the rename is checked (the root gone, the aside there), never assumed;
3. the aside root's `volumes/` is renamed back into the fresh root and
   checked the same way; if that fails the reset goes on without them
   (`volumesRefused`, reported as `volumesReset: true`);
4. the record becomes `moved` and dockerd starts on the fresh root; only if
   its error names the volume store are the kept volumes moved back under
   the aside root (`volumesRefused`) and dockerd started again; any other
   failure leaves them in place and fails the reset;
5. the sentinel is loaded (rewriting `docker-initialized`), the daemon
   listens, and the aside root is deleted in the background: phase
   `deleting`, then the record is removed, or after the first try and three
   retries the phase becomes `deleteFailed` with the bytes left
   (`asideBytes`). Stray `docker.aside-*` roots are deleted the same way.

Named volumes (`node_modules`) therefore survive a reset unless
`volumesReset` says otherwise; images, containers and build cache don't.
Commands are refused (`503`, code `docker-reset`) while the phase is
`requested`, `moved` or `deleting`, and accepted with no record or
`deleteFailed`, which ends the agent's wait (a failed delete is no failed
reset; the next start tries again). Checkout names `docker.aside-*` are
reserved.

Every start finishes an existing record first: `requested` or `moved` before
listening (a `requested` one whose aside root exists continues after the
rename instead of renaming again; kept volumes still under the aside root are
moved back unless `volumesRefused`), and the delete of a later phase after
listening. A reset that fails (the rename, the volumes' fallback or the fresh
start) is never retried on that root in that start: the record goes back to
`requested`, `docker-reset-failed: <reason>` is written to the termination
message (`/dev/termination-log`, at most 4000 bytes) and the daemon exits 1
(without listening at a start; after stopping its commands and its server when
it listened), so the provider counts it and the next start retries it before
listening. A full volume or a broken mount is reported (the start fails, or
the check names it) and never resets.

`POST /v1/docker/reset` refuses commands at once, stops the running ones
(TERM, KILL after 5 s), pauses the sentinel watch, runs the steps above, and
watches `docker events` again on the fresh dockerd. `GET /v1/docker/reset`
says `running` until the aside root's delete has ended (removed or
`deleteFailed`), then `ok: true`. `dockerStateReset` and `volumesReset` in
`GET /v1/workspace` describe this start or the last reset.

**For the image package.** The tar holds one image, tagged
`support-agent/sentinel:1` (`SENTINEL_IMAGE` in `protocol.ts`) with the label
`support-agent/sentinel=1` (`SENTINEL_LABEL`), whose entrypoint is one static
binary that blocks until `SIGTERM` or `SIGINT` and exits 0 at once with
`--exit` (`sandbox-check` runs `docker run --rm support-agent/sentinel:1
--exit`). It is PID 1 of its container, which ignores signals it has no
handler for, so it installs one for both (otherwise `docker stop` waits for
its timeout and kills it). A way to build it in `deploy/Dockerfile`:

1. a stage from a pinned C toolchain compiles, with `-static -Os`,
   `static void bye(int s) { _exit(0); }` and
   `int main(int c, char **v) { if (c > 1 && !strcmp(v[1], "--exit")) return 0; signal(SIGTERM, bye); signal(SIGINT, bye); for (;;) pause(); }`
   (a Go program with `CGO_ENABLED=0` works as well);
2. the same stage writes the image tar without Docker (`docker load` reads
   the `docker save` layout): `layer.tar` with `/sentinel`, a config JSON
   (`"architecture"`, `"os": "linux"`, `"config": {"Entrypoint": ["/sentinel"], "Labels": {"support-agent/sentinel": "1"}}`,
   `"rootfs": {"type": "layers", "diff_ids": ["sha256:<sha256 of layer.tar>"]}`)
   named `<sha256 of the config>.json`, and `manifest.json`
   (`[{"Config": "<sha>.json", "RepoTags": ["support-agent/sentinel:1"], "Layers": ["layer.tar"]}]`),
   packed with `tar`; `jq` and `sha256sum` are enough;
3. the `sandbox` target copies it to `/usr/local/share/sandbox/sentinel.tar`.

The contract test should load it into a throwaway dockerd and run it with
`--exit` (exit 0) and without (still running after a second, stopped within
a second by `docker stop`).

`SIGTERM` or `SIGINT` stops the running commands, then `dockerd` (bounded at
20 s), writes `/workspace/.sandbox/clean-stop` if `dockerd` stopped by itself,
and exits 0. The next start removes the marker and logs whether the previous
stop was clean.

## Tests

`npm test --workspace @support-agent/sandbox` runs the daemon's HTTP server on
an ephemeral port with a temporary workspace and a fake `dockerd`. Commands as
uid 1000, the real `dockerd` and the real screenshot need the image; its
contract test proves them.
