/**
 * The sandbox daemon's wire contract, shared by the daemon (`apps/sandbox`)
 * and its clients in the agent (providers, `sandbox-check`, the remote
 * workspace and the sandbox tools). Protocol 2 adds the file API on the
 * checkouts (`/v1/files/…`), the media directory (`GET /v1/media/<name>`,
 * the screenshot's `name`), `POST /v1/video`, and for the `static` provider
 * `DELETE /v1/processes`, `DELETE /v1/checkouts/<slug>`, `DELETE /v1/git-deps`
 * and `DELETE /v1/media`, and `PUT /v1/compose-overrides/<id>` and
 * `DELETE /v1/compose-overrides` (additive: an older agent never calls
 * them). Protocol 3 reserves the acceptance scratch directory and adds media import.
 * Protocol 4 adds the tree digest of the walk to a complete `changes` answer.
 * Protocol 5 moves static lifecycle Docker cleanup into the daemon.
 * The agent and sandbox images are built from the same commit; the agent
 * refuses a daemon with another protocol (the pod is deleted).
 *
 * Every request carries `Authorization: Bearer <SANDBOX_TOKEN>`, also
 * `GET /v1/health`; anything else is 401. Sidecar headers such as
 * `x-envoy-*` are ignored. No request is silent for 30 s or more: long work
 * is start-then-poll (`POST` returns an id at once, `GET` polls), and a
 * synchronous call that may take longer (a tree upload, a checkout's
 * changes, a git bundle, a screenshot, a video, a Docker check or cleanup, a file
 * removal, copy or grep) answers 200 at once with an NDJSON body: `{}`
 * keep-alive lines at most 15 s apart, then exactly one final line,
 * `{"result": …}` or `{"error": {"code", "message"}}`. Errors of plain JSON
 * endpoints are `{"error": {"code", "message"}}` with a 4xx or 5xx status.
 */

import type { TransferPolicy, WorkChangeBounds } from '../../tree-transfer/src/transfer.js';

/** Integer the agent and the daemon must agree on; a mismatch deletes the pod. */
export const SANDBOX_PROTOCOL = 5;

/** `POST /v1/docker/cleanup/<mode>`: the static provider's Docker lifecycle. */
export type DockerCleanupMode = 'suspend' | 'reset';
/** The daemon listens here, only after dockerd is ready. */
export const SANDBOX_PORT = 8080;
/** Media type of a checkout upload (`PUT /v1/checkouts/<slug>/tree`). */
export { TREE_MEDIA_TYPE } from '../../tree-transfer/src/transfer.js';
/**
 * The sentinel the daemon keeps loaded and running in the sandbox's Docker
 * store: one static binary that blocks by default and exits 0 with `--exit`.
 * Its running container protects the image from `docker system prune -af`,
 * so a healthy store always lists it; `sandbox-check` runs it with `--exit`
 * after a resume.
 */
export const SENTINEL_IMAGE = 'support-agent/sentinel:1';
/** Label every sentinel image carries. */
export const SENTINEL_LABEL = 'support-agent/sentinel';
/** Name of the blocking sentinel container (`--restart unless-stopped`). */
export const SENTINEL_CONTAINER = 'support-agent-sentinel';
/** Media type of a git bundle upload (`PUT /v1/git-deps/<host>/<path>`). */
export const GIT_BUNDLE_MEDIA_TYPE = 'application/x-git-bundle';

/**
 * Bounds of a checkout upload (`PUT /v1/checkouts/<slug>/tree`). The agent's
 * mirror builds its manifest with the same policy, so a tree the daemon
 * would refuse is refused before it is sent.
 */
export const SANDBOX_TREE_POLICY: TransferPolicy = {
  maxFiles: 100_000,
  maxFileBytes: 64 * 1024 ** 2,
  maxTotalBytes: 1024 ** 3,
};
/**
 * Bounds of one `GET /v1/checkouts/<slug>/changes` answer; the client
 * validates it with `validateWorkChanges` and these bounds. Larger change
 * sets come back incomplete (`complete: false`, a reason, up to 50 paths),
 * and so does one with a file that can't be read, changes while it is read
 * or grows past the bounds.
 */
export const SANDBOX_CHANGE_BOUNDS: WorkChangeBounds = {
  maxFiles: 2_000,
  maxFileBytes: 16 * 1024 ** 2,
  maxTotalBytes: 32 * 1024 ** 2,
  maxDeleted: 10_000,
};
/** Bytes a git bundle upload may have. */
export const SANDBOX_GIT_BUNDLE_MAX_BYTES = 512 * 1024 ** 2;

/** `GET /v1/health`. */
export interface HealthResponse {
  protocol: number;
  /** The daemon's package version. */
  version: string;
  /** The image's source commit (`org.opencontainers.image.revision`). */
  revision: string;
}

/** Phases of a persisted Docker data-root reset (`docker-reset.json`). */
export type DockerResetPhase = 'requested' | 'moved' | 'deleting' | 'deleteFailed';

/** `GET /v1/workspace`: the claim and the checkouts, computed per request. */
export interface WorkspaceReport {
  /** Free bytes of the claim mounted at `/workspace`. */
  freeBytes: number;
  /** The stored dockerd network state was moved aside at this start. */
  networkStateReset: boolean;
  /** The Docker data root was reset at this start or by the last `POST /v1/docker/reset`. */
  dockerStateReset: boolean;
  /** A reset in flight or its leftover; null when none. */
  dockerReset: { phase: DockerResetPhase; asideBytes: number } | null;
  /** Named volumes were lost at this start or by the last reset. */
  volumesReset: boolean;
  /** An initialized root listed no image at all at this start (marker `store-suspect`). */
  dockerStoreSuspect: boolean;
  /**
   * True until every checkout's digest is computed after a start, and when
   * this request's digest walk took longer than 5 s (a later request gets
   * that walk's result). A walk that can't list the checkouts fails the
   * request instead (500 `internal`; after a start, the background pass's
   * failure is only logged): the next request walks again, so this never
   * turns false without fresh digests.
   */
  digestsPending: boolean;
  /**
   * Per checkout slug: the tree digest of the current working tree; null
   * while pending, and unknown (null) when a transferable file exists but
   * can't be read.
   */
  checkouts: Record<string, { digest: string | null }>;
}

/** Final result of `PUT /v1/checkouts/<slug>/tree`. */
export interface UploadResult {
  /** `manifestDigest` of the uploaded tree. */
  digest: string;
  files: number;
  bytes: number;
  /** Transferable files that existed before and are not in the upload (removed). */
  removed: number;
}

/**
 * Final result of `GET /v1/checkouts/<slug>/changes` (NDJSON: the walk and
 * the content reads of a large checkout may take long): the transfer
 * module's `WorkChanges`. A missing checkout is the final line's error
 * `no-checkout`.
 */
export type { WorkChanges as ChangesResponse } from '../../tree-transfer/src/transfer.js';

/** Final result of `PUT /v1/git-deps/<host>/<path>`. */
export interface GitDependencyResult {
  /** The bare repository, `/workspace/.git-deps/<host>/<path>.git`. */
  repository: string;
  /** The URL spellings `GIT_CONFIG_GLOBAL` now rewrites to it. */
  urls: string[];
}

/**
 * `DELETE /v1/git-deps` (NDJSON result): removes every provided repository
 * and whatever else is in `/workspace/.git-deps` through descriptors (links
 * removed, never followed, also one that replaces a directory meanwhile),
 * after rewriting `gitconfig` without any rewrite, so their URLs
 * no longer resolve to a local copy. `removed` counts the repositories.
 * The `static` provider's close, like `DELETE /v1/checkouts/<slug>`.
 */
export interface RemoveGitDependenciesResult {
  removed: number;
}

/**
 * `POST /v1/processes`: starts a command; `exec` is a process with a timeout.
 * Refused with 503 `docker-reset` while a Docker data-root reset is in
 * flight and 503 `stopping` during the shutdown.
 */
export interface StartProcessRequest {
  /**
   * Run with `bash -c` (not a login shell: no profile is read, so the fixed
   * `PATH` with the docker shim first holds) as uid 1000 in its own process
   * group. The command ends with the group: when the leader exits, members
   * it left behind get TERM, then KILL after 5 s (`running` until then).
   */
  command: string;
  /** Relative to `/workspace`; default `/workspace`. */
  cwd?: string;
  /** Extra environment (validated names; never `SANDBOX_TOKEN`). */
  env?: Record<string, string>;
  /** Kills the process group after this long; 0 or absent: no limit. */
  timeoutMs?: number;
  /** Removes the proxy variables (both cases) for this command only. */
  noProxy?: boolean;
}

/** `POST /v1/processes` → `{ id }`. `GET /v1/processes/<id>?offset=<n>`. */
export interface ProcessStatus {
  id: string;
  running: boolean;
  /** Null while running or when killed by a signal. */
  exitCode: number | null;
  signal: string | null;
  timedOut: boolean;
  /** Combined stdout and stderr from `offset` (UTF-8, bounded per poll). */
  output: string;
  /** Pass as `offset` on the next poll. */
  nextOffset: number;
  /** Output older than the retained window was dropped. */
  outputTruncated: boolean;
}

/**
 * `DELETE /v1/processes`: ends every process group the daemon started (as
 * its shutdown does) and answers how many were running. The `static`
 * provider's suspend: processes stop, the volume stays.
 */
export interface StopAllResult {
  stopped: number;
}

/**
 * `DELETE /v1/checkouts/<slug>` (NDJSON result): removes the checkout's
 * directory and its upload state, so it is gone from the workspace report
 * and the file API; `removed` is false when there was none. The `static`
 * provider's close (a reset of the one shared sandbox between test runs).
 */
export interface RemoveCheckoutResult {
  removed: boolean;
}

/** `GET /v1/ports/<port>` → whether something accepts TCP on 127.0.0.1. */
export interface PortStatus {
  open: boolean;
}

/**
 * `POST /v1/screenshot` (NDJSON result): headless Chromium; the PNG is
 * answered and kept in the media directory. A PNG over
 * `SANDBOX_MEDIA_MAX_BYTES` fails with `too-large`.
 */
export interface ScreenshotRequest {
  url: string;
  /** Viewport, 64–4096 pixels; default 1280 × 800. */
  width?: number;
  height?: number;
}
export interface ScreenshotResult {
  /** PNG bytes, base64. */
  pngB64: string;
  consoleErrors: string[];
  /** The PNG's copy in the media directory (`GET /v1/media/<name>`). */
  name: string;
}

/** Longest recording of `POST /v1/video`. */
export const SANDBOX_VIDEO_MAX_SECONDS = 30;
/** Largest MP4 `POST /v1/video` keeps; a larger one fails (`too-large`) and leaves no file. */
export const SANDBOX_VIDEO_MAX_BYTES = 20 * 1024 ** 2;

/**
 * `POST /v1/video` (NDJSON result): opens `url` in headless Chromium with
 * Playwright's `recordVideo`, records `seconds` after the page loaded, then
 * converts the WebM to H.264 MP4 (libx264, `yuv420p`, even dimensions,
 * `-movflags +faststart`, no audio) and keeps it in the media directory.
 * The recording starts before the navigation, so the conversion keeps only
 * its last `seconds` (`-sseof`, by the recording's own timeline, not the
 * wall clock): the loaded page, never longer than `seconds`, however long
 * the page took to load. A recording shorter than `seconds` is kept whole.
 * Errors: 400 `invalid-video`; final line `too-large`,
 * `video-failed`.
 */
export interface VideoRequest {
  url: string;
  /** Whole seconds, 1–`SANDBOX_VIDEO_MAX_SECONDS`. */
  seconds: number;
  /** Viewport and video size, 64–4096 pixels; default 1280 × 800. */
  width?: number;
  height?: number;
}
export interface VideoResult {
  /** The MP4 in the media directory (`GET /v1/media/<name>`). */
  name: string;
  bytes: number;
  /**
   * The MP4's length as `ffprobe` measures it (`format=duration`, rounded to
   * whole milliseconds): `seconds` of the loaded page (its load is cut),
   * possibly a frame or two less, never more; less if the whole recording
   * was shorter.
   */
  durationMs: number;
  consoleErrors: string[];
}

/**
 * A directory at a checkout's root that never transfers (as if every
 * checkout's `.git/info/exclude` named it, for untracked files): where an
 * acceptance flow writes its recording, so the recording stays out of the
 * checkout's tree, its digest and its merge request.
 */
export const SANDBOX_SCRATCH_DIR = '.acceptance';

/** Longest recording `POST /v1/media/import` keeps (a longer one is cut to its first part). */
export const SANDBOX_IMPORT_MAX_SECONDS = 120;

/**
 * `POST /v1/media/import` (NDJSON result; protocol 3): converts a
 * recording a command wrote in a checkout (a WebM or MP4, for example the
 * video of a Playwright interaction test) to H.264 MP4 as `POST /v1/video`
 * does, at most its first `SANDBOX_IMPORT_MAX_SECONDS`, and keeps it in the
 * media directory under a new `video-…mp4` name. `path` is a file API path
 * (`<checkout>/<relative path>`), read as the file API reads (never through
 * a link out of its checkout, at most `SANDBOX_FILE_MAX_BYTES`); the source
 * stays where it is. Errors: 400 `invalid-video` (not a WebM or MP4 by its
 * first bytes), the file API's path errors; final line `too-large`,
 * `video-failed`.
 */
export interface MediaImportRequest {
  path: string;
}
export interface MediaImportResult {
  /** The MP4 in the media directory (`GET /v1/media/<name>`). */
  name: string;
  bytes: number;
  durationMs: number;
}

/**
 * The media directory `/workspace/.media` holds what the screenshot, the
 * video and the import wrote, under generated names (`screenshot-<UTC time>-<hex>.png`,
 * `video-<UTC time>-<hex>.mp4`); it survives a resume and only
 * `DELETE /v1/media` empties it. `GET /v1/media/<name>` answers one file's
 * bytes (`image/png` or `video/mp4`), at most `SANDBOX_MEDIA_MAX_BYTES`; 400
 * `invalid-media-name` for anything but such a name, 404 `no-such-media`.
 */
export const SANDBOX_MEDIA_MAX_BYTES = 32 * 1024 ** 2;
/** A media name: what the daemon generates, nothing else (no path, no link). */
export const SANDBOX_MEDIA_NAME = /^(screenshot|video)-\d{8}T\d{6}Z-[0-9a-f]{8}\.(png|mp4)$/;

/**
 * `DELETE /v1/media`: empties the media directory (the `static` provider's
 * close; nothing else ever empties it). `removed` counts the screenshots
 * and videos.
 */
export interface RemoveMediaResult {
  removed: number;
}

/**
 * `PUT /v1/compose-overrides/<id>` stores a generated Compose override
 * outside every checkout, in the daemon's own directory
 * `/workspace/.sandbox/compose-overrides` (root, 0755; each file 0644, so
 * `docker compose` run as the command account reads it and no command can
 * change it). The body is the YAML (`COMPOSE_OVERRIDE_MEDIA_TYPE`, at most
 * `SANDBOX_COMPOSE_OVERRIDE_MAX_BYTES`; 413 `too-large`, 415
 * `unsupported-media-type`); the id matches
 * `SANDBOX_COMPOSE_OVERRIDE_ID_PATTERN` (400 `invalid-override-id`), the
 * agent uses the Compose project name. It replaces `<id>.yml` atomically
 * and keeps the `SANDBOX_COMPOSE_OVERRIDES_KEPT` stored last. Compose opens
 * the answered path later, so its parents must stay the daemon's: the
 * daemon makes `/workspace` and `.sandbox` its own (0755) before it listens
 * (a claim it can't make safe ends the start with `workspace-unsafe: …` in
 * the termination message), and a store that finds either no longer so
 * fails with 500 `workspace-unsafe`.
 */
export interface ComposeOverrideResult {
  /** The stored file's absolute path, to pass to `docker compose -f`. */
  path: string;
}
/**
 * `DELETE /v1/compose-overrides` (additive in protocol 2): empties the
 * override directory (the `static` provider's close and reset; a start and
 * a suspend keep it). `removed` counts the stored overrides; 500
 * `workspace-unsafe` as for a store.
 */
export interface RemoveComposeOverridesResult {
  removed: number;
}
export const COMPOSE_OVERRIDE_MEDIA_TYPE = 'application/yaml';
export const SANDBOX_COMPOSE_OVERRIDE_MAX_BYTES = 1024 ** 2;
export const SANDBOX_COMPOSE_OVERRIDE_ID_PATTERN = '[a-z0-9][a-z0-9_-]{0,62}';
export const SANDBOX_COMPOSE_OVERRIDES_KEPT = 32;

/**
 * `POST /v1/docker/check` (NDJSON result): positive-evidence integrity check
 * of the store. While a reset is in flight it is refused with 503
 * `docker-reset`; an unreachable Docker API is a 503 `docker-unavailable`
 * (a transport or server error is never a failed check).
 */
export interface DockerCheckResult {
  ok: boolean;
  /** Why it failed: `store-suspect`, `image:<id>`, `ENOSPC`, `mount`. */
  reason: string | null;
}

/**
 * `POST /v1/docker/reset` → `{ id }` (409 `docker-reset-running` while one
 * runs); `GET /v1/docker/reset` polls the last one (`running: false, ok:
 * null` before any). It stops the running commands first and refuses new
 * ones (503 `docker-reset`) until it ends; `running` stays true until the
 * old root's delete has ended too. A failed reset ends the daemon with
 * `docker-reset-failed: <reason>` as the termination message.
 */
export interface DockerResetStatus {
  running: boolean;
  ok: boolean | null;
  error: string | null;
}

// --- File API (`/v1/files/…`) ----------------------------------------------
//
// Paths are relative to `/workspace` (`<slug>/<path>`) and lie inside an
// uploaded checkout; `""` is `/workspace` itself, which only `stat` and
// `list` accept (it lists the checkouts). A path has no empty, `.` or `..`
// component, no NUL or backslash and at most `SANDBOX_FILE_MAX_PATH_BYTES`
// bytes; reserved top-level names (`.sandbox`, `.home`, `.tmp`, `.git-deps`,
// `.media`, `docker`, `docker.aside-*`) and any `.git` component (any case)
// are refused for every operation.
//
// Links: a write, append, delete, move, copy target or mkdir never goes
// through a symbolic link in any parent component (refused), and never
// writes through one as its last component either (a delete or move acts on
// the link itself). A read, stat, list root, copy source or grep root follows
// links only while every step resolves inside the same checkout (outside its
// `.git`) and is refused otherwise. Entries below a listed, copied, removed
// or searched directory are never followed.
//
// Errors (`ErrorBody` code, status): `invalid-path` 400, `refused` 403
// (reserved, outside the checkout, through a link, the checkout itself),
// `no-such-path` 404 (also a valid slug without a checkout), `exists` 409,
// `not-a-directory` 409, `is-a-directory` 409, `not-empty` 409, `stale` 409
// (`expectedMtimeMs` differs), `too-large` 413, `unsupported-media-type` 415;
// also `permission-denied` 403 and `no-space` 507 from the file system. The
// file API touches checkouts only: it works during a Docker data-root reset.

/** Bytes of one path in a request. */
export const SANDBOX_FILE_MAX_PATH_BYTES = 4096;
/** Bytes one read answers and one write (or an append's result) may hold. */
export const SANDBOX_FILE_MAX_BYTES = 16 * 1024 ** 2;
/** Entries one `list` answers; more is 413 `too-large`. */
export const SANDBOX_LIST_MAX_ENTRIES = 20_000;
/** Deepest `list` (`depth`). */
export const SANDBOX_LIST_MAX_DEPTH = 64;
/** Entries and bytes one recursive copy may create (checked before and during copying). */
export const SANDBOX_COPY_MAX_ENTRIES = 20_000;
export const SANDBOX_COPY_MAX_BYTES = 1024 ** 3;
/** Deepest directory copied, relative to the source root. */
export const SANDBOX_COPY_MAX_DEPTH = 64;
/** Matches one grep answers at most (`maxTotalMatches` is clamped to it). */
export const SANDBOX_GREP_MAX_MATCHES = 1000;
/** Files one grep reads at most. */
export const SANDBOX_GREP_MAX_FILES = 20_000;
/** Larger files are skipped by grep. */
export const SANDBOX_GREP_MAX_FILE_BYTES = 4 * 1024 ** 2;
/** Longest grep pattern (UTF-16 units). */
export const SANDBOX_GREP_MAX_PATTERN = 1000;
/** Maximum context lines on each side of a grep match. */
export const SANDBOX_GREP_MAX_CONTEXT_LINES = 20;
/** Media type of a file body (`PUT /v1/files/content`) and of a read's answer. */
export const FILE_MEDIA_TYPE = 'application/octet-stream';
/** Header of a read's answer: the file's `mtimeMs`. */
export const FILE_MTIME_HEADER = 'x-sandbox-mtime-ms';

/** A directory, a regular file, or anything else (a FIFO, a socket, a device). */
export type FileType = 'file' | 'directory' | 'other';

/**
 * `GET /v1/files/stat?path=<p>`, and the answer of a write. Of a link: the
 * entry it resolves to, with `symlinkTarget` set.
 */
export interface FileInfo {
  /** The requested path. */
  path: string;
  name: string;
  type: FileType;
  /** Bytes; 0 for a directory. */
  size: number;
  /** Modification time in whole milliseconds; `expectedMtimeMs` compares it. */
  mtimeMs: number;
  /** Birth time in whole milliseconds (0 when the file system keeps none). */
  birthtimeMs: number;
  /** Permission bits (`0o755` is 493). */
  mode: number;
  /** The link's text when the path itself is a symbolic link, else null. */
  symlinkTarget: string | null;
  /** The resolved path relative to `/workspace` (`path` itself without links). */
  realPath: string;
}

/**
 * `GET /v1/files/list?path=<p>&depth=<1–64>&hidden=0|1&gitignores=0|1&skip=<name>…`:
 * the entries below a directory, depth first with names sorted, never
 * through a link (a link's `type` is its target's when that resolves inside
 * the checkout, else `file`). `depth` 1 (default) is a `readdir`; `hidden=0`
 * (default 1) leaves out names starting with `.` (but keeps `.gitignore`
 * files with `gitignores=1`); `skip` names directories neither entered nor
 * listed (`node_modules`). `.git` is never listed. On `""` it answers the
 * checkouts only. More than `SANDBOX_LIST_MAX_ENTRIES` is 413 `too-large`.
 */
export interface ListEntry {
  /** Relative to the listed directory, `/`-separated. */
  path: string;
  name: string;
  type: FileType;
  /** Bytes of a regular file (not set for a link). */
  size?: number;
  isSymlink?: boolean;
  symlinkTarget?: string;
}
export interface ListResult {
  entries: ListEntry[];
}

/**
 * `PUT /v1/files/content?path=<p>&overwrite=0|1&parents=0|1&append=0|1&expectedMtimeMs=<n>`
 * with a `FILE_MEDIA_TYPE` body of at most `SANDBOX_FILE_MAX_BYTES` (413
 * `too-large` above): written atomically (a temporary file in the same
 * directory, renamed over the target), owned by the command account; a new
 * file gets mode 0644, a replaced one keeps its permission bits. Answers
 * the written file's `FileInfo`. `GET /v1/files/content?path=<p>` answers a
 * regular file's bytes (at most `SANDBOX_FILE_MAX_BYTES`, else 413) as
 * `FILE_MEDIA_TYPE` with its `mtimeMs` in `FILE_MTIME_HEADER`.
 */
export interface WriteOptions {
  /** Default true; false: an existing file is `exists`. */
  overwrite?: boolean;
  /** Default true: missing directories are created (0755); false: `no-such-path`. */
  parents?: boolean;
  /** Appends to the existing content (or creates the file); the result is bounded like a write. */
  append?: boolean;
  /** An existing file whose `mtimeMs` differs is `stale`. */
  expectedMtimeMs?: number;
}

/** `POST /v1/files/mkdir` → `{}`; an existing directory is no error. */
export interface MkdirRequest {
  path: string;
  /** Default true: creates missing parents; false: a missing parent is `no-such-path`. */
  recursive?: boolean;
}

/**
 * `POST /v1/files/remove` (NDJSON, result `{}`: a recursive removal may take
 * long). `directory: false` deletes a file or a link (a directory is
 * `is-a-directory`); `directory: true` removes a directory (anything else
 * is `not-a-directory`; a non-empty one without `recursive` is
 * `not-empty`). A recursive removal never follows a link. With `force` a
 * missing path is no error. The checkout directory itself is refused.
 */
export interface RemoveRequest {
  path: string;
  directory: boolean;
  recursive?: boolean;
  force?: boolean;
}

/**
 * `POST /v1/files/copy` (NDJSON, result `{}`): a file, or with `recursive` a
 * directory (links inside it are copied as links, each file atomically),
 * within the copy entry, byte and depth limits (checked before and during
 * copying). Missing parents of `to` are created.
 * `overwrite` (default true) false: an existing target file is `exists`;
 * inside a directory copy, existing files are then kept.
 */
export interface CopyRequest {
  from: string;
  to: string;
  overwrite?: boolean;
  recursive?: boolean;
}

/**
 * `POST /v1/files/move` → `{}`: a rename (a link moves as the link). Missing
 * parents of `to` are created. `overwrite` (default true) false: an existing
 * target is `exists`. Into its own subtree is `invalid-path`.
 */
export interface MoveRequest {
  from: string;
  to: string;
  overwrite?: boolean;
}

/**
 * `POST /v1/files/grep` (NDJSON): a JavaScript regular expression (flag `i`
 * unless `caseSensitive`), its first match per line, over the files below
 * `path` (or that one file), in a worker thread: it stops by itself after
 * 30 s (`incomplete: 'time'`) and is ended after 60 s (final line
 * `grep-timeout`). Files over `SANDBOX_GREP_MAX_FILE_BYTES` or with a NUL
 * byte in their first 8 KiB are skipped; `.git` and links below `path` are
 * never entered. An invalid pattern is 400 `invalid-pattern`.
 */
export interface GrepRequest {
  pattern: string;
  path: string;
  /** Default true. */
  caseSensitive?: boolean;
  /** Default false: names starting with `.` are skipped. */
  includeHidden?: boolean;
  maxCountPerFile?: number;
  /** Clamped to `SANDBOX_GREP_MAX_MATCHES`. */
  maxTotalMatches?: number;
  /** 0–20 lines before and after each match. */
  contextLines?: number;
  /** Directory names not entered (`node_modules`). */
  skipDirectoryNames?: string[];
}
export interface GrepMatch {
  /** 1-based. */
  line: number;
  /** 0-based UTF-16 index of the match in the line. */
  column: number;
  /** The line, at most 2000 characters. */
  text: string;
  before?: string[];
  after?: string[];
}
export interface GrepResult {
  /** The files with matches, by path relative to `path` (`""`: `path` is that file). */
  files: Array<{ path: string; matches: GrepMatch[] }>;
  /** Why it stopped early (`matches`, `files`, `time`); null when it searched everything. */
  incomplete: 'matches' | 'files' | 'time' | null;
  /** Files read. */
  scanned: number;
}

/** The error body of every endpoint. */
export interface ErrorBody {
  error: { code: string; message: string };
}
