# Sandbox daemon workspace

The sandbox daemon is PID 1 of the sandbox image (under an init that reaps
orphaned processes; Node does not). It serves the agent an authenticated HTTP
API on port 8080 for one coding sandbox pod: checkout uploads, tree digests,
a file API on the checkouts, commands, port checks, screenshots, videos and
git dependencies. It also supervises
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

| Endpoint                            | Answer                                                                                                                                                                                                                                                                      |
| ----------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `GET /v1/health`                    | `{protocol, version, revision}`                                                                                                                                                                                                                                             |
| `GET /v1/workspace`                 | `freeBytes`, the Docker fields, `digestsPending` and each checkout's tree digest                                                                                                                                                                                            |
| `PUT /v1/checkouts/<slug>/tree`     | NDJSON; body: a tree-v2 stream (`application/x-support-agent-tree-v2`); result `{digest, files, bytes, removed}`                                                                                                                                                            |
| `GET /v1/checkouts/<slug>/changes`  | NDJSON; result: the transfer module's `WorkChanges` since the last upload, within `SANDBOX_CHANGE_BOUNDS` (error `no-checkout`)                                                                                                                                             |
| `DELETE /v1/checkouts/<slug>`       | NDJSON; result `{removed}`: removes the checkout and its upload state (the `static` provider's close)                                                                                                                                                                       |
| `POST /v1/processes`                | `{command, cwd?, env?, timeoutMs?, noProxy?}` → `{id}`                                                                                                                                                                                                                      |
| `GET /v1/processes/<id>?offset=<n>` | `{running, exitCode, signal, timedOut, output, nextOffset, outputTruncated}`                                                                                                                                                                                                |
| `DELETE /v1/processes/<id>`         | Kills the process group; answers the status once the command has ended (bounded)                                                                                                                                                                                            |
| `DELETE /v1/processes`              | `{stopped}`: ends every running process group, as the shutdown does (the `static` provider's suspend)                                                                                                                                                                       |
| `GET /v1/ports/<port>`              | `{open}`: whether something accepts TCP on 127.0.0.1                                                                                                                                                                                                                        |
| `POST /v1/screenshot`               | NDJSON; `{url, width?, height?}` → `{pngB64, consoleErrors, name}` (headless Chromium, without the proxy: the pages are the sandbox's own stacks; the PNG is kept in `.media` as `name`)                                                                                    |
| `POST /v1/video`                    | NDJSON; `{url, seconds, width?, height?}` → `{name, bytes, durationMs, consoleErrors}`: a Playwright recording converted to H.264 MP4 in `.media` (below)                                                                                                                   |
| `POST /v1/media/import`             | NDJSON; `{path}` (a checkout file, as the file API reads it) → `{name, bytes, durationMs}`: a WebM or MP4 a command recorded, converted like a video from its start (at most `SANDBOX_IMPORT_MAX_SECONDS`, 120) and kept in `.media`; 400 `invalid-video` for anything else |
| `GET /v1/media/<name>`              | The bytes of a screenshot (`image/png`) or video (`video/mp4`) in `.media`                                                                                                                                                                                                  |
| `DELETE /v1/media`                  | `{removed}`: empties `.media`, counting the screenshots and videos (the `static` provider's close)                                                                                                                                                                          |
| `PUT /v1/compose-overrides/<id>`    | Body: a generated Compose override (`application/yaml`, at most 1 MiB); result `{path}`, the stored file to pass to `docker compose -f` (below); 500 `workspace-unsafe`                                                                                                     |
| `DELETE /v1/compose-overrides`      | `{removed}`: empties the override directory, counting the stored overrides (the `static` provider's close); 500 `workspace-unsafe`                                                                                                                                          |
| `GET /v1/files/stat?path=`          | `FileInfo` (below)                                                                                                                                                                                                                                                          |
| `GET /v1/files/content?path=`       | The file's bytes (`application/octet-stream`), its `mtimeMs` in `x-sandbox-mtime-ms`                                                                                                                                                                                        |
| `PUT /v1/files/content?path=&…`     | Body: the bytes (`application/octet-stream`); query `overwrite`, `parents`, `append`, `expectedMtimeMs`; answers `FileInfo`                                                                                                                                                 |
| `GET /v1/files/list?path=&…`        | `{entries}`; query `depth` (1–64), `hidden`, `gitignores`, `skip` (repeatable)                                                                                                                                                                                              |
| `POST /v1/files/mkdir`              | `{path, recursive?}` → `{}`                                                                                                                                                                                                                                                 |
| `POST /v1/files/move`               | `{from, to, overwrite?}` → `{}`                                                                                                                                                                                                                                             |
| `POST /v1/files/remove`             | NDJSON; `{path, directory, recursive?, force?}` → `{}`                                                                                                                                                                                                                      |
| `POST /v1/files/copy`               | NDJSON; `{from, to, overwrite?, recursive?}` → `{}`                                                                                                                                                                                                                         |
| `POST /v1/files/grep`               | NDJSON; `{pattern, path, caseSensitive?, includeHidden?, maxCountPerFile?, maxTotalMatches?, contextLines?, skipDirectoryNames?}` → `{files, incomplete, scanned}`                                                                                                          |
| `PUT /v1/git-deps/<host>/<path>`    | NDJSON; body: a `git bundle` (`application/x-git-bundle`); result `{repository, urls}`                                                                                                                                                                                      |
| `DELETE /v1/git-deps`               | NDJSON; result `{removed}`: every provided repository and its URL rewrites go (the `static` provider's close)                                                                                                                                                               |
| `POST /v1/docker/cleanup/<mode>`    | NDJSON result `{containers}`: `suspend` stops every container by ID; `reset` removes them and prunes unused volumes and networks. Both replace the sentinel (below) and use the daemon's own Docker CLI.                                                                    |
| `POST /v1/docker/check`             | NDJSON; result `{ok, reason}`: the integrity check (below); `store-suspect` without looking; 503 `docker-reset` during a reset                                                                                                                                              |
| `POST /v1/docker/reset`             | `{id}`: stops the running commands, then resets the data root (below); 409 `docker-reset-running` while one runs                                                                                                                                                            |
| `GET /v1/docker/reset`              | `{running, ok, error}` of the last reset (`running` until the old root is deleted); `{running: false, ok: null, error: null}` before any                                                                                                                                    |

## Settings

| Variable                                | Meaning                                                                                               |
| --------------------------------------- | ----------------------------------------------------------------------------------------------------- |
| `SANDBOX_TOKEN`                         | Required, at least 32 characters. The daemon removes it from its environment; no child ever gets it   |
| `SANDBOX_WORKSPACE`                     | The claim's mount, default `/workspace`                                                               |
| `SANDBOX_PORT`                          | Listen port, default 8080                                                                             |
| `SANDBOX_REVISION`                      | The image's source commit, reported by `/v1/health` (`unknown` when unset)                            |
| `HTTP_PROXY`, `HTTPS_PROXY`, `NO_PROXY` | Either spelling (upper case wins); passed in both spellings to `dockerd`, commands and the Docker CLI |
| `GOPRIVATE`                             | Private Go module patterns for commands and containers. Builds require Dockerfile `ARG GOPRIVATE`.    |
| `SANDBOX_SENTINEL_TAR`                  | The sentinel image tar, default `/usr/local/share/sandbox/sentinel.tar`                               |

A deployment can set `GOPRIVATE` in the sandbox pod environment. The static
Compose sandbox does not inherit it from the deployment environment.

The daemon writes `/workspace/.home/.docker/config.json` (`DOCKER_CONFIG`,
writable for the CLI plugins' state) with the Docker CLI `proxies` section,
so a plain `docker run` or `docker build` gets the proxy too.

Registry proxy CAs mounted at `/etc/sandbox/certs.d/<host>/ca.crt` are
installed as `/etc/docker/certs.d/<host>/ca.crt` before `dockerd` starts
([private registry images](../../docs/sandbox.md#private-registry-images)).
The mounted registry configuration `/etc/sandbox/docker/config.json`, if
present, is copied into that file too, without any login for a host with a
CA installed (its `auths` and `credHelpers` entries and the `credsStore`).
With no other registry's login left, nothing of it is copied.

## The workspace

| Path                   | Owner          | Content                                                                                                          |
| ---------------------- | -------------- | ---------------------------------------------------------------------------------------------------------------- |
| `/workspace`           | the daemon     | The claim's root, 0755 (below)                                                                                   |
| `/workspace/<slug>`    | uid 1000       | A checkout; its own git repository in `/workspace/<slug>/.git`                                                   |
| `/workspace/.sandbox`  | the daemon     | State and logs: upload manifests, `digest-cache`, `dockerd.log`, staging, markers, the Compose overrides (below) |
| `/workspace/.home`     | uid 1000       | `HOME` of commands, with `.docker` (`DOCKER_CONFIG`)                                                             |
| `/workspace/.tmp`      | uid 1000       | `TMPDIR` of commands; emptied in place on every start (a template may mount it at `/tmp`)                        |
| `/workspace/.git-deps` | uid 1000       | Bare repositories of git dependencies and `gitconfig` (`GIT_CONFIG_GLOBAL`)                                      |
| `/workspace/.media`    | the daemon     | Screenshots and videos (below); kept across resumes, emptied only by `DELETE /v1/media`                          |
| `/workspace/docker`    | root (dockerd) | The Docker data root                                                                                             |

A slug is one plain name component of at most 255 characters (letters,
digits, `.`, `_` and `-`, not starting with `.` or `-`); the names above and
`docker.aside-*` (a Docker data root being deleted after a reset) are
reserved. The last upload's manifest is `/workspace/.sandbox/checkouts/<slug>`,
written under a fixed-length temporary name and renamed into place.

**The claim's root and the daemon's directories.** On every start, before
it starts `dockerd` or listens, the daemon makes the claim's root its own
(root:root in the image, whatever the volume brought: a provisioner may
create it 0777 or for another uid) with mode 0755, through a descriptor
opened without following a link. Commands (uid 1000) then traverse and read
it to reach their checkouts, `.home`, `.tmp`, `.git-deps` and the overrides,
but can't add anything at the top level or rename `.sandbox`, `.media` or
the Docker data root. Nothing uid 1000 runs writes at the top level: the
daemon creates checkouts and the command account's directories. `.sandbox`,
its directories and `.media` are made real directories (a link or file in
their place is replaced) with mode 0755; one that belongs to another uid
fails the start, because only a claim whose root commands could once write
can hold one, and its contents (the `docker-reset.json` record naming what
to delete, upload manifests, markers) can't be trusted. Last, the start
verifies the path `/workspace` → `.sandbox` → `compose-overrides`: each a
real directory (not a link), owned by the daemon's uid, with neither group
nor other write permission (no sticky-bit exception: the daemon sets these
modes itself). A claim it can't make safe (a root that is a link, a root it
can't take over, a file system that refuses a change of owner or mode, as a
root-squashed volume does even for a root that is the daemon's) ends the start
before anything listens: `workspace-unsafe: <reason>` goes to the
termination message and the daemon exits 1. The root, `.sandbox` and its
other contents (state, the reset record) are protected the same way as the
overrides.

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
An extra transferable file that exists but can't be inspected (`EIO`) fails
the upload (`unreadable-path`) before anything changes; if one fails after
the commit, `main` and the index go back to the previous upload and no new
manifest is written, so the previous upload stays the base of `changes` (the
next upload replaces whatever the failed one left). That rollback runs only
in the repository the upload committed to: if the checkout directory or its
`.git` is no longer the same directory (device and inode recorded when the
upload began), it is skipped and logged as `upload-restore-skipped`.

**Unsafe paths.** Commands run as uid 1000 and may change a checkout or
`.git-deps` while the root daemon works in it, so the daemon never makes a
change there by a full path. It opens the checkout directory once per upload
(below `/workspace`, `O_DIRECTORY | O_NOFOLLOW`) and keeps that descriptor;
every removal, `rmdir`, `mkdir`, rename and replacement opens the parents of
its path one after the other from it, each with `O_DIRECTORY | O_NOFOLLOW`,
and acts on the last name in the last one (`/proc/self/fd/<fd>/<name>`, the
file API's walk): the kernel resolves only that name, in that directory. A
parent a command swaps for a link after it was opened is therefore never
followed; the change lands in the directory that was opened, wherever the
command moved it. Nothing is reused across operations: right before each
removal the parents are opened again, and a parent that is a link or a file
by then fails the upload with `unsafe-path` (`main` and the index go back,
no new manifest); the linked directory is never touched. Placement replaces a
link or file in the way of an uploaded directory with a directory (unlinking
the link itself), and fails with `unsafe-path` if a command keeps swapping
it. A directory in the way of an uploaded file, a non-directory `.git`, and
the whole checkout on `DELETE /v1/checkouts/<slug>` are removed by a walk on
descriptors: a link is unlinked, a directory is opened with `O_NOFOLLOW`,
emptied by names relative to it and removed by name from its pinned parent;
one that became a link or was refilled meanwhile is tried again from its
parent (three tries). The checkout's name must still lead to the directory
the upload started in (same inode) before each placement and removal, or the
upload fails with `unsafe-path`. The daemon's git calls run as uid 1000 with
the pinned descriptor as their working directory (`/proc/self/fd/<fd>`), so
they start in the upload's checkout; they can do nothing a command can't.

**Bounds** (in `protocol.ts`, shared with the agent): an upload has at most
100,000 files, 64 MiB per file and 1 GiB in total (`SANDBOX_TREE_POLICY`); one
changes answer carries at most 2,000 changed files, 16 MiB per file, 32 MiB in
total and 10,000 deletions (`SANDBOX_CHANGE_BOUNDS`), and is returned
incomplete with a reason beyond that; a git bundle has at most 512 MiB.

**Digests and resume.** A checkout's digest is the transfer module's
`manifestDigest` over every transferable file as it is on disk (not the
index), recomputed per request. A per-file hash cache in
`/workspace/.sandbox/digest-cache` (keyed by path, size, mtime and ctime) makes
an unchanged file a `stat`. An entry is only ever written from one read of
the file whose descriptor's stat was the same before and after it, and never
for a file changed within 2 s of that read (a write in the same timestamp
tick would leave size, mtime and ctime unchanged); an upload caches nothing,
since a command may rewrite a placed file at once. After a start over an
existing claim the daemon listens first and computes the digests in the
background; until then `digestsPending` is true and every digest null. One
walk runs at a time and concurrent requests share it; it gives the event loop
a turn every 10 ms, so a walk of cached `stat`s never holds up a deadline. A
request answers after at most 5 s: if no walk that started after the last
upload ended has finished by then, it reports `digestsPending: true` with
null digests, and the walk's result goes to the next request (within 60 s,
unless an upload ended since the walk started; a request waiting for a walk
an upload superseded waits for the next one). The background pass's result
is served the same way, so the first request after it doesn't walk again. A
walk that can't list the checkouts (`EIO` on `/workspace/.sandbox/checkouts`)
fails the requests waiting for it (500 `internal`) and is dropped, so the next
request walks again; a failed background pass is logged as `digests-failed`
and leaves the digests to the next request's walk. `digestsPending` turns
false only with fresh digests, so the agent's resume wait keeps polling until
a walk succeeds.

The digest and changes passes pin the checkout and open each parent by name
with `O_DIRECTORY` and `O_NOFOLLOW`. Each observation inspects and reads
the entry through the same pinned parent. A file is read through one
descriptor (`O_NOFOLLOW`, `O_NONBLOCK`) whose
inode is the one its `lstat` found, at most its size plus one byte, with the
same stat before and after. A path whose type or content changes in between
(a link replaced by a file, a file by a link, a file that grows) is
inspected again, up to three times. It is gone only when its `lstat` (or a
parent's) says `ENOENT` or `ENOTDIR`, or a parent is no longer a directory.
A transferable file that exists but can't be read (`EIO`, `EACCES`, or still
changing after three tries) is never taken for a deletion: the checkout's
digest is reported as unknown (`null`, with `digestsPending` false; logged as
`digest-failed`) and its changes come back incomplete with the reason `could
not read <path>: <code>` (`changed while reading` for a writer). A changed
file's content for `changes` is read within the bounds still left (never
more than one byte beyond them): one that grew past them makes the answer
incomplete (`changed files exceed the size bounds at <path>`), and so does
one whose content is no longer what the walk hashed.

**File API.** `/v1/files/…` serves the agent's remote workspace file
system (Mastra's `WorkspaceFilesystem`: every method is one bounded request).
Paths are relative to `/workspace` and lie inside an uploaded checkout
(`<slug>/…`, a slug as above; a valid slug without an upload is
`no-such-path`, never created). A path has no empty, `.` or `..` component,
no NUL or backslash and at most 4096 bytes (`invalid-path`). The reserved
top-level names (above, `.media` included) and any `.git` component (any
case; the daemon's repository and git control data the transfer never
carries) are `refused` for every operation; `""` is `/workspace` itself,
whose `stat` and `list` answer the checkouts only.

_Links._ Every operation reaches its target by opening one directory after
the other from the checkout with `O_NOFOLLOW | O_DIRECTORY` and acting on
names relative to the last one (`/proc/self/fd/<fd>/<name>`), so no
component on the way is a link, also when a command swaps one at the same
moment (as the upload's changes above). A write, append,
mkdir, delete, move, copy target or the parents of any of them never go
through a link (`refused`), and a write never replaces a link with a file;
a delete or move of a link acts on the link itself. A read, stat, list root,
copy source or grep root follows links only when the path resolves inside
the same checkout and outside its `.git` (then the resolved path is walked
the same way), and is `refused` otherwise; `stat` reports the link's text
(`symlinkTarget`) and the resolved path (`realPath`). Entries below a
listed, copied, removed or searched directory are never followed: `list`
reports them with `isSymlink` (`type` `directory` only when the target is a
directory inside the checkout), a recursive copy copies them as links and a
recursive removal unlinks them. Rule: reads follow in-checkout links, the
way repositories use them (`README.md -> docs/README.md`), and the way
Mastra's own contained local file system resolves them; writes don't, so a
link can never redirect a change.

_Writes_ are atomic: a temporary file (`.sandbox-write-<random>`, created
with `O_EXCL | O_NOFOLLOW`) in the target's directory, owned by uid 1000
(the command account, like an uploaded checkout), renamed over the target
(or hard-linked when `overwrite=0`, so a file that appears meanwhile is
`exists`). A new file is 0644, a replaced one keeps its permission bits, a
created directory is 0755 and uid 1000. A new directory's mode and owner
are set through a descriptor opened like every walked directory, and a
copied link is handed to uid 1000 through an `O_PATH` descriptor of the
link itself: a link or other file a command puts in the new name's place
meanwhile is `refused`, never changed. `expectedMtimeMs` (whole
milliseconds, as `FileInfo.mtimeMs`) refuses a changed file with `stale`.
An append writes the old content plus the new one the same way.

<!-- coderabbit-ai-generated:v1 -->

<!-- coderabbit-ai-generated-section:v1:b665f99a043253d342a6ff9cdbca55134e7f1b4e4577e3bd79977ad9ec45631a -->

_Bounds_ (`protocol.ts`): a read and a write (an append's result too) at
most 16 MiB (`too-large`, 413; a body is refused as soon as it exceeds it);
a `list` at most 20,000 entries (413; list less deep); a recursive copy at
most 20,000 entries, 1 GiB and 64 levels below the source root. These copy
limits are checked before and during copying, and copying stops if the
client disconnects. Files already copied stay in place. A grep
reads at most 20,000 files, skips files over 4 MiB or with a NUL byte in the
first 8 KiB, and answers at most 1000 matches (`incomplete` says why it
stopped early: `matches`, `files`, `time`). Content travels raw
(`application/octet-stream`), so the API is binary-safe; everything else is
JSON. Remove, copy and grep may take long and answer NDJSON.

<!-- /coderabbit-ai-generated:v1 -->

_Grep_ runs the request's JavaScript regular expression (as Mastra's grep
tool does: the first match per line, `column` a UTF-16 index) in a worker
thread over directory descriptors the daemon opened, so a pattern that
backtracks for minutes never stalls the event loop: the worker stops by
itself after 30 s between files and lines (`incomplete: 'time'`) and is
ended after 60 s (`grep-timeout`). The bundle is also the worker's entry.

_Errors_ (`ErrorBody` codes): `invalid-path` 400, `refused` 403,
`permission-denied` 403, `no-such-path` 404, `exists`, `not-a-directory`,
`is-a-directory`, `not-empty`, `stale` (all 409), `too-large` 413,
`unsupported-media-type` 415, `no-space` 507, `invalid-pattern` 400,
`grep-timeout` 504. The file API touches checkouts only, so it keeps
working while a Docker data-root reset is in flight (commands are refused
then). It doesn't serialize with an upload of the same checkout: the agent
never runs both at once.

**Commands** run with `bash -c` in a process group of their own (no
terminal; stdin is `/dev/null`), as uid/gid 1000 when the daemon runs as root
and as the current user otherwise. It is not a login shell: no profile is
read (`/etc/profile` would reset `PATH`), so `PATH` is exactly the shim
directory (below) followed by the daemon's own. The environment is fixed: `PATH`, `HOME`,
`TMPDIR`, `LANG=C.UTF-8`, the proxy variables in both spellings with
`NODE_USE_ENV_PROXY=1`, `GIT_CONFIG_GLOBAL`, `DOCKER_CONFIG`, plus the request's
`env` (no fixed or `SANDBOX_` name). `noProxy: true` leaves the proxy variables
out for that command. `GOPRIVATE` combines the deployment and request patterns,
removing duplicates, and remains available with `noProxy: true`. A timeout
or `DELETE` sends TERM to the group and KILL after 5 s. A command has ended
only once its whole group has: when the `bash -c` leader exits, whatever it
left in its group (a helper started with `&`) gets TERM, then KILL after
5 s, also for a command without a timeout; until the group is empty the
command is `running` and the timeout, `DELETE` and the stop of all commands
(shutdown, Docker reset) still apply to it. The exit code is the leader's.
A helper that must keep running is a command of its own whose leader
doesn't exit: `POST /v1/processes` without `timeoutMs`
(for example `exec npm run dev`), stopped with `DELETE`. Output is kept up to 4 MiB per command and returned in pieces of at
most 256 KiB, never splitting a UTF-8 character.

**Media.** `/workspace/.media` holds every screenshot (`POST /v1/screenshot`
keeps its PNG) and video (`POST /v1/video`) under a generated name
(`screenshot-<UTC time>-<8 hex>.png`, `video-<UTC time>-<8 hex>.mp4`), until
publication attaches them to a merge request. The daemon creates it on start
(a link or file in its place is replaced, the directory is kept, so it survives a
resume; only `DELETE /v1/media`, the `static` provider's close, empties it)
and owns it (root, 0755 in the image): commands can't add
anything there, so no link can be planted, and `GET /v1/media/<name>`
answers only such a generated name, opened with `O_NOFOLLOW`, at most 32 MiB
(`SANDBOX_MEDIA_MAX_BYTES`). Each file is staged and then hard-linked in, so
a name never shows a partial file. The file API refuses `.media`. An
import (`POST /v1/media/import`) reads the recording through the file API
(no link out of the checkout, at most 16 MiB), checks its first bytes (EBML
or `ftyp`) and converts it as below, without `-sseof`: a scripted flow's
recording is kept from its start. Untracked files in a checkout's root
`.acceptance/` directory (`SANDBOX_SCRATCH_DIR`) are excluded from the sandbox's changes
and tree digest. An acceptance flow writes its recording there. A file already
present in the agent-side mirror can still be uploaded to the sandbox. A video
opens the URL in headless Chromium with Playwright's `recordVideo` (viewport
and video size `width` × `height`, default 1280 × 800), waits `seconds`
(1–30, `SANDBOX_VIDEO_MAX_SECONDS`) after the page loaded, closes the page
and converts the WebM in `/workspace/.sandbox/staging` with `ffmpeg -sseof
-<seconds> -i <webm> -t <seconds> -c:v libx264 -preset veryfast -pix_fmt
yuv420p -vf scale=trunc(iw/2)*2:trunc(ih/2)*2 -movflags +faststart -an` (an
MP4 that browsers and GitLab play inline; bounded at 180 s). The recording
starts with the page, before the navigation: `-sseof` keeps its last
`seconds`, the loaded page, and `-t` bounds the MP4 to `seconds`, however
long the page took to load. The cut follows the recording's own timeline,
not the wall clock: on a slow machine the first frame comes late and the
timeline is shorter than the measured load, which is only logged
(`video-saved`, `loadMs`). A recording shorter than `seconds` is kept
whole. The result's
`durationMs` is the MP4's length as `ffprobe -show_entries format=duration`
measures it, rounded to whole milliseconds: the encoder may end a frame or two
before `seconds`, never after. A probe that fails or finds no length fails
with `video-failed` and keeps no file. An MP4 over 20 MiB (`SANDBOX_VIDEO_MAX_BYTES`) fails with
`too-large` and a failed conversion with `video-failed`; neither leaves a
file, and the staging directory goes in every case. A screenshot's PNG over
32 MiB fails with `too-large`.

**Compose overrides.** `PUT /v1/compose-overrides/<id>` stores the
override the agent's `compose_up` and `compose_down` generate outside every
checkout, as `/workspace/.sandbox/compose-overrides/<id>.yml`, and answers
that path; `docker compose` gets it with `-f` after the repository's own
files. A command can therefore neither take the override's place nor lose a
file of its own to it: nothing is ever written into a checkout. The id
matches `[a-z0-9][a-z0-9_-]{0,62}` (400 `invalid-override-id`; the agent
uses the Compose project name, one per checkout), the body is at most 1 MiB
(`SANDBOX_COMPOSE_OVERRIDE_MAX_BYTES`, 413 `too-large`) of
`application/yaml` (415). The directory belongs to the daemon (root, 0755;
created on start, a link or file in its place replaced, kept across
starts) and each file is 0644: commands, which run `docker compose` as uid
1000, read the overrides but can't add, replace or link anything there.
Compose opens the returned path later, so its parents matter as much: the
start makes and verifies them the daemon's (above), and each store checks
`/workspace` and `.sandbox` again and refuses with 500 `workspace-unsafe` if
either is no longer a real directory of the daemon's without group or other
write (it never repairs them while commands run). A
store opens the directory with `O_DIRECTORY | O_NOFOLLOW`, writes a
temporary file (`O_EXCL | O_NOFOLLOW`, fsynced) and renames it over
`<id>.yml` by names relative to that descriptor: a reader sees the old or
the new file, and a link at the name is replaced, never followed. It then
keeps the 32 overrides written last (`SANDBOX_COMPOSE_OVERRIDES_KEPT`, the
new one always) and removes everything else in the directory. Starts and
suspends keep the overrides; only `DELETE /v1/compose-overrides` (the
`static` provider's close and reset, so a test scenario can't read an
earlier one's) empties the directory, with the same checks as a store, and
answers `{removed}`, the number of stored overrides.

**Git dependencies.** A bundle is unpacked with `git clone --bare` into
`/workspace/.git-deps/<host>/<path>.git`; `gitconfig` (rewritten on every start
and dependency) maps exactly `git@<host>:<path>.git`,
`ssh://git@<host>/<path>.git` and `https://<host>/<path>.git` to it and marks it
a `safe.directory`. Git matches prefixes, so a sibling such as
`<path>-client.git` is untouched, and only a repository literally named
`<path>.git…` is captured, which then fails loudly. `DELETE /v1/git-deps`
(the `static` provider's close) first rewrites `gitconfig` without any
rewrite, so no URL resolves to a local copy any more, then removes
everything else in `.git-deps` with the descriptor walk above (a link is
removed, never followed, also one a command puts in a directory's place
meanwhile) and counts the repositories it removed. It and the provides run
one at a time. A provide pins the repository's parent before the clone: each
directory from `.git-deps` down is opened (or made, owned by uid 1000) below
the previous one with `O_DIRECTORY | O_NOFOLLOW`, a link or file on the way
is `unsafe-destination`; git clones into that descriptor
(`/proc/self/fd/<fd>`), and moving the old repository aside, renaming the
clone into place and removing the old one all go by name through it, so a
directory a command swaps for a link while git runs redirects nothing.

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

<!-- coderabbit-ai-generated:v1 -->

<!-- coderabbit-ai-generated-section:v1:841a29acb21a8c67adfdc2ee568674e6f37edd0bd176fa22bc8c94d66d218516 -->

The sandbox image ships a tiny image as a tar (`SANDBOX_SENTINEL_TAR`).
The adjacent `.id` file pins its config and manifest digests. The daemon
reloads the archive if the sentinel tag does not resolve to a shipped ID.
If you override the tar path, supply the matching `<tar>.id` generated by
`deploy/sandbox/sentinel-image.sh`.

The daemon starts the sentinel by verified image ID with no network and a
read-only root. It records the ID of the container it created in daemon
state. The preferred name is `support-agent-sentinel`; if another container
holds that name, Docker assigns a name to the sentinel. The daemon keeps a
running sentinel by its recorded ID. If it stops, the daemon replaces it.
The running sentinel protects its image from `docker system prune -af`.
A sentinel that cannot be created at startup (for example, on a full
volume) is logged and does not block daemon startup.

The daemon watches Docker events and replaces a stopped or removed
sentinel. It also rechecks the sentinel on image deletion, untagging or
reconnect. Failed repairs retry with backoff from 1 second to 60 seconds.

Static cleanup (`POST /v1/docker/cleanup/suspend` or
`POST /v1/docker/cleanup/reset`, after the agent's `DELETE /v1/processes`)
refuses commands while it runs. The daemon pauses repair and stops or
removes every container by ID, so a workload that took the sentinel's name
goes too. It removes the old sentinel on suspend as well. Reset also prunes
unused named volumes and networks. After cleanup the daemon creates a fresh
sentinel. The response counts the affected workload containers, never the
sentinel.

<!-- /coderabbit-ai-generated:v1 -->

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

### The docker shim

At every start the daemon writes `/usr/local/lib/sandbox/bin/docker` (root,
0755), and every command's `PATH` starts with that directory. The shim
execs the real CLI (`/usr/bin/docker`) and rewrites only these calls (after
the CLI's global options such as `--context` or `-H`):

- `run`, `create`, `container run`, `container create`: adds `--network
host` (bridge networks have no outbound access under gVisor), `--mount
type=bind,source=/workspace/.git-deps,target=/workspace/.git-deps,readonly`,
  `-e GIT_CONFIG_GLOBAL=/workspace/.git-deps/gitconfig` and `-e
GIT_SSH_COMMAND=ssh -o BatchMode=yes -o ConnectTimeout=5` (port 22 is
  dropped, so an SSH dependency that wasn't provided fails at once instead
  of hanging). When set, `GOPRIVATE` comes from a default env file;
  caller-supplied env files and `-e` take precedence;
- `build`, `image build`, `builder build`, `buildx build`: adds `--network
host` and, when set, `--build-arg GOPRIVATE`.

The added options come right after the command, ahead of the call's own,
so an explicit `-e GIT_SSH_COMMAND=…` given by the call wins. An explicit
`--network`, `--network=…`, `--net` or `--net=…` keeps the call's network:
for `run` and `create` it counts only among the options before the image (the
container's own arguments don't), for `build` anywhere. Compose talks to the
API itself and gets host networking from its generated override.

`SIGTERM` or `SIGINT` stops the running commands, then `dockerd` (bounded at
20 s), writes `/workspace/.sandbox/clean-stop` if `dockerd` stopped by itself,
and exits 0. The next start removes the marker and logs whether the previous
stop was clean.

### For the image package

| Path                                    | What                                                                             |
| --------------------------------------- | -------------------------------------------------------------------------------- |
| `/usr/local/share/sandbox/sentinel.tar` | The sentinel image tar (`SANDBOX_SENTINEL_TAR` overrides it)                     |
| `/usr/bin/docker`                       | The real Docker CLI (with the Compose and buildx plugins)                        |
| `/usr/local/lib/sandbox/bin`            | Created by the daemon (root, writable image layer); holds the generated shim     |
| `/dev/termination-log`                  | The termination message (Kubernetes' default `terminationMessagePath`)           |
| `umount`, `ip`, `bash`                  | util-linux's `umount -l`, iproute2's `ip link delete docker0`, the command shell |
| `ffmpeg`, `ffprobe`                     | With libx264: a video's WebM → MP4 conversion, and the MP4's measured length     |

The sentinel tar holds one image, tagged `support-agent/sentinel:1`
(`SENTINEL_IMAGE` in `protocol.ts`) with the label `support-agent/sentinel=1`
(`SENTINEL_LABEL`), whose entrypoint is one static binary that blocks until
`SIGTERM` or `SIGINT` and exits 0 at once with `--exit` (`sandbox-check` runs
`docker run --rm support-agent/sentinel:1 --exit`). It is PID 1 of its
container, which ignores signals it has no handler for, so it installs one
for both (otherwise `docker stop` waits for its timeout and kills it). A way
to build it in `deploy/Dockerfile`:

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

## Tests

`npm test --workspace @support-agent/sandbox` runs the daemon's HTTP server on
an ephemeral port with a temporary workspace, a fake `dockerd` with a small
scripted engine ([`test/fakes/dockerd.mjs`](test/fakes/dockerd.mjs): a JSON
store in the data root, image faults, start failures, `docker events`) and a
fake Docker CLI ([`test/fakes/docker.mjs`](test/fakes/docker.mjs)). The reset's
renames and deletes go through a seam (`ResetFs`) so tests can make them
fail, stay silent or stop at a kill point.

Commands as uid 1000, the real `dockerd`, the real sentinel, the real video and the real
screenshot need the image; its contract test
([`tests/integration/sandbox-image.sh`](../../tests/integration/sandbox-image.sh),
[docs](../../docs/sandbox.md#the-image-contract-test)) proves them under runc
and under gVisor (`runsc --platform=systrap`):

1. **Sentinel:** the image's tar loads (tag and label as above); `docker run
--rm support-agent/sentinel:1 --exit` exits 0; without it the container
   runs and ends on `SIGTERM` from `docker stop` (exit code 0); after a start,
   `support-agent-sentinel` is running, survives `docker system prune -af`,
   and is back within seconds after `docker stop` + `docker system prune
-af` (the image reloaded) or `docker rm -f`.
2. **Start, stop, start** on the same volume with an image and a Compose
   container with `restart: unless-stopped`: the second start reports
   `networkStateReset: true`, `dockerStateReset: false`,
   `dockerStoreSuspect: false`; the container and the sentinel run again.
3. **Truncated `meta.db`**, after a clean stop and after an unclean one
   (`docker kill` of the sandbox container): truncate containerd's metadata
   database (`truncate -s 0
/workspace/docker/containerd/daemon/io.containerd.metadata.v1.bolt/meta.db`;
   confirm the path on the pinned Docker version). The next start reports
   `dockerStoreSuspect: true` and `dockerStateReset: false`; `POST
/v1/docker/check` ends with `{"ok": false, "reason": "store-suspect"}`;
   `POST /v1/docker/reset` then `GET /v1/docker/reset` until `running` is
   false gives `ok: true`; a named volume written before the damage still has
   its file; `GET /v1/workspace` shows `dockerStoreSuspect: false`,
   `dockerReset: null`, and the sentinel runs.
4. **A real reset with busy mounts:** with a container running, `kill -9`
   dockerd inside the sandbox (`docker exec <sandbox> pkill -9 dockerd`),
   then `POST /v1/docker/reset`: it succeeds (leftover containerd and shims
   killed, overlay mounts lazily unmounted, the rename checked), and the
   aside root is gone afterwards.
5. **Termination message:** with a host file mounted at
   `/dev/termination-log` and an invalid `/etc/docker/daemon.json` mounted
   read-only (so the start and the reset's fresh start both fail), the
   container exits 1 without listening, the file says `docker-reset-failed:
dockerd failed on the fresh root: …`, and `docker-reset.json` stays
   `requested`; without the broken file the next start finishes the reset
   before it listens.
6. **Shim and `PATH`:** as uid 1000, `type -P docker` is
   `/usr/local/lib/sandbox/bin/docker` and first in `PATH` (no profile is
   read); a plain `docker run` reaches the proxy; `git clone
git@<host>:<path>.git` inside a `docker run` of an image with git resolves
   to a provided git dependency; an unprovided SSH URL fails within seconds
   instead of hanging.
7. **A claim root commands could write:** on a volume whose root is 0777
   and owned by uid 1000, the daemon starts with the root and `.sandbox`
   `0:0:755`; a command can't create anything at the top level, rename
   `.sandbox` or move the override directory; an upload, a command in it
   and a Compose stack with a stored override work. With `.sandbox` handed
   to uid 1000 the next start exits 1 without starting `dockerd` or
   listening, and the termination message says `workspace-unsafe:
/workspace/.sandbox belongs to uid 1000, not the daemon's uid 0`.
