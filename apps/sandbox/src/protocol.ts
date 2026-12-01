/**
 * The sandbox daemon's wire contract (PR B1), shared by the daemon
 * (`apps/sandbox`) and its clients in the agent (providers, `sandbox-check`).
 *
 * Every request carries `Authorization: Bearer <SANDBOX_TOKEN>`, also
 * `GET /v1/health`; anything else is 401. Sidecar headers such as
 * `x-envoy-*` are ignored. No request is silent for 30 s or more: long work
 * is start-then-poll (`POST` returns an id at once, `GET` polls), and a
 * synchronous call that may take longer (a tree upload, a checkout's
 * changes, a git bundle, a screenshot, a Docker check) answers 200 at once
 * with an NDJSON body: `{}` keep-alive lines at most 15 s apart, then
 * exactly one final line, `{"result": …}` or `{"error": {"code",
 * "message"}}`. Errors of plain JSON endpoints are `{"error": {"code",
 * "message"}}` with a 4xx or 5xx status.
 */

import type { TransferPolicy, WorkChangeBounds } from '../../tree-transfer/src/transfer.js';

/** Integer the agent and the daemon must agree on; a mismatch deletes the pod. */
export const SANDBOX_PROTOCOL = 1;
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

/** `GET /v1/ports/<port>` → whether something accepts TCP on 127.0.0.1. */
export interface PortStatus {
  open: boolean;
}

/** `POST /v1/screenshot` (NDJSON result). */
export interface ScreenshotRequest {
  url: string;
  width?: number;
  height?: number;
}
export interface ScreenshotResult {
  /** PNG bytes, base64. */
  pngB64: string;
  consoleErrors: string[];
}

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

/** The error body of every endpoint. */
export interface ErrorBody {
  error: { code: string; message: string };
}
