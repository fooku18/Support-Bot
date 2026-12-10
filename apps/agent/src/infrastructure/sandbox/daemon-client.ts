/**
 * The agent's client of a sandbox daemon (`apps/sandbox/src/protocol.ts`,
 * protocol 5): health and the workspace report (the providers), the tree
 * upload, processes, ports, screenshots and changes (`sandbox-check`), and
 * the file API, videos, media, git dependencies, the Compose overrides and
 * the Docker store's check and reset (B2's remote workspace and tools). Every
 * request carries the bearer token and goes over direct
 * `node:http(s)`, never the egress proxy: the daemon is a pod IP or, for the
 * static provider, a service name.
 *
 * No call can hang: plain JSON and raw calls have a total bound; NDJSON
 * calls (the upload, the changes, a checkout's removal, the screenshot, the
 * video, a file removal, copy or grep) and every other request end when the
 * connection is silent for `IDLE_TIMEOUT_MS` (the daemon sends a keep-alive
 * line at least every 15 s); a command is start-then-poll and polled with
 * offsets.
 */
import fs from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import { Readable } from 'node:stream';
import { StringDecoder } from 'node:string_decoder';
import { pipeline } from 'node:stream/promises';
import {
  buildTreeManifest,
  encodeTreeStream,
  validateWorkChanges,
} from '../../../../tree-transfer/src/transfer.js';
import {
  COMPOSE_OVERRIDE_MEDIA_TYPE,
  FILE_MEDIA_TYPE,
  FILE_MTIME_HEADER,
  GIT_BUNDLE_MEDIA_TYPE,
  SANDBOX_CHANGE_BOUNDS,
  SANDBOX_COMPOSE_OVERRIDE_MAX_BYTES,
  SANDBOX_GIT_BUNDLE_MAX_BYTES,
  SANDBOX_FILE_MAX_BYTES,
  SANDBOX_TREE_POLICY,
  TREE_MEDIA_TYPE,
  type ChangesResponse,
  type ComposeOverrideResult,
  type CopyRequest,
  type DockerCheckResult,
  type DockerCleanupMode,
  type DockerResetStatus,
  type FileInfo,
  type GrepRequest,
  type GitDependencyResult,
  type GrepResult,
  type HealthResponse,
  type ListEntry,
  type ListResult,
  type MkdirRequest,
  type MoveRequest,
  type PortStatus,
  type ProcessStatus,
  type RemoveCheckoutResult,
  type RemoveComposeOverridesResult,
  type RemoveGitDependenciesResult,
  type RemoveMediaResult,
  type RemoveRequest,
  type ScreenshotRequest,
  type ScreenshotResult,
  type StartProcessRequest,
  type StopAllResult,
  type UploadResult,
  type VideoRequest,
  type MediaImportRequest,
  type MediaImportResult,
  type VideoResult,
  type WorkspaceReport,
  type WriteOptions,
} from '../../../../sandbox/src/protocol.js';

export type { ChangesResponse, HealthResponse, StartProcessRequest, UploadResult, WorkspaceReport };

/** Health and the workspace report: the providers' Ready poll. */
const STATUS_TIMEOUT_MS = 10_000;
/** Any other plain JSON call. */
const JSON_TIMEOUT_MS = 60_000;
/** No request may be silent this long (the protocol's keep-alives come every 15 s). */
const IDLE_TIMEOUT_MS = 30_000;
/**
 * A changes answer is at most 32 MiB of content, base64 in JSON; a file read
 * at most 16 MiB, a media file 32 MiB, a screenshot's PNG 32 MiB in base64.
 */
const MAX_RESPONSE_BYTES = 64 * 1024 ** 2;
const DEFAULT_POLL_MS = 1000;
/**
 * Output `exec` keeps: the last 4 MiB, the daemon's own window per process
 * (`MAX_RETAINED_BYTES` in `apps/sandbox/src/processes.ts`), so a long, noisy
 * command costs the agent no more than it costs the daemon.
 */
const EXEC_OUTPUT_MAX_BYTES = 4 * 1024 ** 2;

/**
 * What a failed daemon call got:
 * - `unreachable` (`status` 0): no answer at all (refused, reset, idle,
 *   total timeout, abort).
 * - `refusal`: the daemon itself answered with the protocol's error body,
 *   `{"error": {code, message}}`, as `application/json` with a 4xx or 5xx
 *   status or as an NDJSON stream's final line; only this is an explicit
 *   answer, and `code` is the protocol's code.
 * - `protocol`: an answer that breaks the protocol, so nobody knows what the
 *   daemon did: a status without the daemon's error body (a gateway's 502,
 *   503 or 504), a body that isn't JSON, a stream that ends without a final
 *   line, a malformed, unexpected or second final line, a result of the
 *   wrong shape.
 * - `invalid`: a well-formed result whose content the client refuses (a
 *   change set outside the bounds).
 * - `client`: refused by the client before anything was sent (`code` says
 *   why, as the daemon would).
 */
export type DaemonErrorKind = 'unreachable' | 'refusal' | 'protocol' | 'invalid' | 'client';

/** A daemon call that failed; `kind` says what it got. */
export class DaemonError extends Error {
  constructor(
    readonly kind: DaemonErrorKind,
    /** The HTTP status; 0 without an answer. */
    readonly status: number,
    message: string,
    /** The protocol's error code: the daemon's (`refusal`) or the client's (`client`). */
    readonly code: string | null = null,
  ) {
    super(message);
    this.name = 'DaemonError';
  }
}

/** Whether the daemon itself refused with one of these protocol codes (any, without codes). */
export function daemonRefused(error: unknown, ...codes: string[]): error is DaemonError {
  return (
    error instanceof DaemonError &&
    error.kind === 'refusal' &&
    (codes.length === 0 || codes.includes(error.code ?? ''))
  );
}

interface RequestOptions {
  method: string;
  path: string;
  json?: unknown;
  /** A streamed body (the tree upload). */
  stream?: AsyncIterable<Uint8Array>;
  /** Raw bytes (a file's content). */
  raw?: Buffer;
  contentType?: string;
  /** Total bound; absent: only the idle bound. */
  timeoutMs?: number;
  signal?: AbortSignal;
}

/**
 * A finished command (`exec`): its output, at most the last
 * `EXEC_OUTPUT_MAX_BYTES`; `outputTruncated` when anything older was dropped
 * (by the daemon or the client).
 */
export interface ExecResult {
  exitCode: number | null;
  signal: string | null;
  timedOut: boolean;
  output: string;
  outputTruncated: boolean;
}

/** The daemon's `{"error": {code, message}}` (both strings, a non-empty code), or null. */
function errorOf(value: unknown): { code: string; message: string } | null {
  if (value === null || typeof value !== 'object') return null;
  const error = (value as { error?: unknown }).error;
  if (error === null || typeof error !== 'object') return null;
  const { code, message } = error as { code?: unknown; message?: unknown };
  if (typeof code !== 'string' || code === '' || typeof message !== 'string') return null;
  return { code: code.slice(0, 100), message: message.slice(0, 500) };
}

function abortError(signal: AbortSignal): Error {
  return signal.reason instanceof Error ? signal.reason : new Error('aborted');
}

export class DaemonClient {
  constructor(
    /** Base URL, e.g. `http://10.0.0.5:8080/`. */
    readonly endpoint: string,
    private readonly token: string,
    private readonly options: {
      /** How often a command or a port is polled. */
      pollMs?: number;
      /** Silence after which a request is given up. */
      idleMs?: number;
    } = {},
  ) {}

  private get pollMs() {
    return this.options.pollMs ?? DEFAULT_POLL_MS;
  }

  /**
   * One request. Resolves with the status and, for NDJSON, the final line;
   * otherwise the whole body. Rejects with an `unreachable` `DaemonError`
   * (status 0) when no answer came (refused, reset, idle, total timeout,
   * abort), also when the connection ends in the middle of the body.
   */
  private request(
    options: RequestOptions,
    onLine?: (line: unknown) => void,
  ): Promise<{ status: number; text: string; bytes: Buffer; headers: http.IncomingHttpHeaders }> {
    const base = this.endpoint.endsWith('/') ? this.endpoint : `${this.endpoint}/`;
    const url = new URL(options.path, base);
    const transport = url.protocol === 'https:' ? https : http;
    const signals = [options.signal, options.timeoutMs && AbortSignal.timeout(options.timeoutMs)];
    const signal = AbortSignal.any(signals.filter((s): s is AbortSignal => !!s));
    const body =
      options.raw ??
      (options.json === undefined ? undefined : Buffer.from(JSON.stringify(options.json)));
    const headers: Record<string, string> = {
      accept: 'application/json, application/x-ndjson, application/octet-stream',
      authorization: `Bearer ${this.token}`,
    };
    if (options.json !== undefined) headers['content-type'] = 'application/json';
    if (options.stream || options.raw) {
      headers['content-type'] = options.contentType ?? 'application/octet-stream';
    }
    return new Promise<{
      status: number;
      text: string;
      bytes: Buffer;
      headers: http.IncomingHttpHeaders;
    }>((resolve, reject) => {
      const request = transport.request(
        url,
        { method: options.method, headers, agent: false, signal },
        (response) => {
          const status = response.statusCode ?? 0;
          const ndjson =
            onLine !== undefined &&
            status === 200 &&
            (response.headers['content-type'] ?? '').startsWith('application/x-ndjson');
          const chunks: Buffer[] = [];
          let size = 0;
          let pending = '';
          // One decoder for the whole body: a character split across two
          // chunks (a path such as `café.txt`) must decode as one.
          const decoder = new StringDecoder('utf8');
          response.on('data', (chunk: Buffer) => {
            size += chunk.length;
            if (size > MAX_RESPONSE_BYTES) {
              request.destroy(new Error('the answer is too large'));
              return;
            }
            if (!ndjson) {
              chunks.push(chunk);
              return;
            }
            pending += decoder.write(chunk);
            let newline = pending.indexOf('\n');
            while (newline >= 0) {
              const line = pending.slice(0, newline).trim();
              pending = pending.slice(newline + 1);
              if (line.length > 0) {
                try {
                  onLine(JSON.parse(line));
                } catch {
                  onLine(undefined);
                }
              }
              newline = pending.indexOf('\n');
            }
          });
          response.on('end', () => {
            const bytes = Buffer.concat(chunks);
            resolve({
              status,
              text: ndjson ? pending + decoder.end() : bytes.toString('utf8'),
              bytes,
              headers: response.headers,
            });
          });
          response.on('error', reject);
        },
      );
      const idleMs = this.options.idleMs ?? IDLE_TIMEOUT_MS;
      request.setTimeout(idleMs, () => request.destroy(new Error(`no data for ${idleMs} ms`)));
      request.on('error', reject);
      if (options.stream) {
        pipeline(Readable.from(options.stream), request).catch((error: unknown) =>
          request.destroy(error as Error),
        );
      } else {
        request.end(body);
      }
    }).catch((error: unknown) => {
      const reason = signal.aborted ? abortError(signal) : (error as Error);
      throw new DaemonError('unreachable', 0, `sandbox daemon unreachable: ${reason.message}`);
    });
  }

  private async json<T>(options: RequestOptions): Promise<T> {
    const { status, text, headers } = await this.request({
      timeoutMs: JSON_TIMEOUT_MS,
      ...options,
    });
    if (status !== 200) throw answerError(status, text, headers);
    try {
      return JSON.parse(text) as T;
    } catch {
      throw new DaemonError('protocol', status, 'sandbox daemon answered invalid JSON');
    }
  }

  /** A call whose 200 answer is raw bytes (a file, a media file); errors are JSON. */
  private async bytes(
    options: RequestOptions,
  ): Promise<{ bytes: Buffer; headers: http.IncomingHttpHeaders }> {
    const { status, text, bytes, headers } = await this.request({
      timeoutMs: JSON_TIMEOUT_MS,
      ...options,
    });
    if (status === 200) return { bytes, headers };
    throw answerError(status, text, headers);
  }

  /**
   * An NDJSON call: `{}` keep-alives, then exactly one `{"result"}` or
   * `{"error"}` line. Anything else (a line that isn't JSON or an object, a
   * second final line, a stream that ends without one, an `error` without
   * the protocol's code and message) is a `protocol` failure, never the
   * daemon's answer.
   */
  private async ndjson<T>(options: RequestOptions): Promise<T> {
    let final: unknown;
    let broken: string | null = null;
    const { status, text, headers } = await this.request(options, (line) => {
      if (broken !== null) return;
      if (line === undefined || line === null || typeof line !== 'object' || Array.isArray(line))
        broken = 'sandbox daemon sent a malformed line';
      else if (Object.keys(line).length === 0) return;
      else if (final !== undefined) broken = 'sandbox daemon sent a second final line';
      else final = line;
    });
    if (status !== 200) throw answerError(status, text, headers);
    if (broken !== null) throw new DaemonError('protocol', status, broken);
    // An incomplete last line (no newline) is no final line either.
    if (final === undefined || text.trim() !== '')
      throw new DaemonError('protocol', status, 'sandbox daemon ended the stream without a result');
    if ('error' in (final as object)) {
      const error = errorOf(final);
      if (error === null)
        throw new DaemonError('protocol', status, 'sandbox daemon sent a malformed error line');
      throw new DaemonError(
        'refusal',
        status,
        `sandbox daemon: ${error.code}: ${error.message}`,
        error.code,
      );
    }
    if (!('result' in (final as object)))
      throw new DaemonError('protocol', status, 'sandbox daemon sent an unexpected final line');
    return (final as { result: T }).result;
  }

  health() {
    return this.json<HealthResponse>({
      method: 'GET',
      path: 'v1/health',
      timeoutMs: STATUS_TIMEOUT_MS,
    });
  }

  workspace(signal?: AbortSignal) {
    return this.json<WorkspaceReport>({
      method: 'GET',
      path: 'v1/workspace',
      timeoutMs: STATUS_TIMEOUT_MS,
      signal,
    });
  }

  /**
   * Uploads `dir` as checkout `slug` (tree v2, `SANDBOX_TREE_POLICY`): the
   * manifest is built first, so a tree the daemon would refuse never leaves.
   */
  uploadTree(slug: string, dir: string, signal?: AbortSignal): Promise<UploadResult> {
    const manifest = buildTreeManifest(dir, SANDBOX_TREE_POLICY);
    return this.ndjson<UploadResult>({
      method: 'PUT',
      path: `v1/checkouts/${encodeURIComponent(slug)}/tree`,
      stream: encodeTreeStream(manifest, dir),
      contentType: TREE_MEDIA_TYPE,
      signal,
    });
  }

  /**
   * Provides a git dependency from a `git bundle` file (`PUT
   * /v1/git-deps/<host>/<path>`): the daemon clones it bare into
   * `/workspace/.git-deps/<host>/<path>.git` and rewrites that repository's
   * `.git` URLs to it. A bundle above the bound never leaves.
   */
  provideGitDependency(
    host: string,
    project: string,
    bundleFile: string,
    signal?: AbortSignal,
  ): Promise<GitDependencyResult> {
    const { size } = fs.statSync(bundleFile);
    if (size > SANDBOX_GIT_BUNDLE_MAX_BYTES)
      throw new DaemonError(
        'client',
        413,
        `git bundle has ${size} bytes, above the ${SANDBOX_GIT_BUNDLE_MAX_BYTES} byte limit`,
        'too-large',
      );
    const parts = [host, ...project.split('/')];
    // URL resolution would collapse `.`/`..` and send another, valid path.
    if (parts.some((part) => part === '' || part === '.' || part === '..'))
      throw new DaemonError(
        'client',
        400,
        `invalid git dependency ${host}/${project}`,
        'invalid-path',
      );
    const segments = parts.map(encodeURIComponent).join('/');
    return this.ndjson<GitDependencyResult>({
      method: 'PUT',
      path: `v1/git-deps/${segments}`,
      stream: fs.createReadStream(bundleFile),
      contentType: GIT_BUNDLE_MEDIA_TYPE,
      signal,
    });
  }

  /**
   * The checkout's changes since its last upload (NDJSON: a cold walk of a
   * large checkout may take long), validated against the bounds.
   */
  async changes(slug: string, signal?: AbortSignal): Promise<ChangesResponse> {
    const raw = await this.ndjson<unknown>({
      method: 'GET',
      path: `v1/checkouts/${encodeURIComponent(slug)}/changes`,
      signal,
    });
    try {
      return validateWorkChanges(raw, SANDBOX_CHANGE_BOUNDS);
    } catch (error) {
      throw new DaemonError(
        'invalid',
        200,
        `sandbox daemon sent invalid changes: ${(error as Error).message}`,
      );
    }
  }

  async startProcess(request: StartProcessRequest, signal?: AbortSignal): Promise<string> {
    const { id } = await this.json<{ id: string }>({
      method: 'POST',
      path: 'v1/processes',
      json: request,
      signal,
    });
    return id;
  }

  processStatus(id: string, offset = 0, signal?: AbortSignal) {
    return this.json<ProcessStatus>({
      method: 'GET',
      path: `v1/processes/${encodeURIComponent(id)}?offset=${offset}`,
      signal,
    });
  }

  /** Kills the process group; the daemon answers once the command has ended. */
  stopProcess(id: string) {
    return this.json<ProcessStatus>({
      method: 'DELETE',
      path: `v1/processes/${encodeURIComponent(id)}`,
    });
  }

  /** Ends every process group the daemon started (the `static` provider's suspend). */
  async stopAllProcesses(): Promise<number> {
    const { stopped } = await this.json<StopAllResult>({ method: 'DELETE', path: 'v1/processes' });
    return stopped;
  }

  /** Removes a checkout and its upload state (the `static` provider's close). */
  async removeCheckout(slug: string, signal?: AbortSignal): Promise<boolean> {
    const { removed } = await this.ndjson<RemoveCheckoutResult>({
      method: 'DELETE',
      path: `v1/checkouts/${encodeURIComponent(slug)}`,
      signal,
    });
    return removed;
  }

  /** Removes every provided git dependency and its URL rewrites (the `static` provider's close). */
  async removeGitDependencies(signal?: AbortSignal): Promise<number> {
    const { removed } = await this.ndjson<RemoveGitDependenciesResult>({
      method: 'DELETE',
      path: 'v1/git-deps',
      signal,
    });
    return removed;
  }

  /** Empties the media directory (the `static` provider's close). */
  async removeMedia(signal?: AbortSignal): Promise<number> {
    const { removed } = await this.json<RemoveMediaResult>({
      method: 'DELETE',
      path: 'v1/media',
      signal,
    });
    return removed;
  }

  /** Empties the stored Compose overrides (the `static` provider's close). */
  async removeComposeOverrides(signal?: AbortSignal): Promise<number> {
    const { removed } = await this.json<RemoveComposeOverridesResult>({
      method: 'DELETE',
      path: 'v1/compose-overrides',
      signal,
    });
    return removed;
  }

  /**
   * Runs a command to its end: start, then poll with offsets. `timeoutMs` is
   * the daemon's kill timer; an abort (or a poll that fails twice in a row)
   * stops the process before the error is thrown, so nothing keeps running.
   */
  async exec(
    request: StartProcessRequest & { timeoutMs: number },
    signal?: AbortSignal,
    beforeStart?: () => (() => void) | undefined,
  ): Promise<ExecResult> {
    if (beforeStart) signal?.throwIfAborted();
    const restoreOnRefusal = beforeStart?.();
    const id = await this.startProcess(request, signal).catch((error: unknown) => {
      if (daemonRefused(error)) restoreOnRefusal?.();
      throw error;
    });
    let output = '';
    let offset = 0;
    let truncated = false;
    let failures = 0;
    try {
      for (;;) {
        signal?.throwIfAborted();
        let status: ProcessStatus;
        try {
          status = await this.processStatus(id, offset, signal);
          failures = 0;
        } catch (error) {
          if (signal?.aborted || ++failures >= 2) throw error;
          continue;
        }
        output += status.output;
        offset = status.nextOffset;
        truncated ||= status.outputTruncated;
        if (output.length > EXEC_OUTPUT_MAX_BYTES / 4) {
          const kept = tailUtf8(output, EXEC_OUTPUT_MAX_BYTES);
          if (kept.length < output.length) {
            output = kept;
            truncated = true;
          }
        }
        // A finished command may still have output beyond one poll's piece.
        if (!status.running && status.output.length === 0)
          return {
            exitCode: status.exitCode,
            signal: status.signal,
            timedOut: status.timedOut,
            output,
            outputTruncated: truncated,
          };
        if (status.running) await sleep(this.pollMs, signal);
      }
    } catch (error) {
      await this.stopProcess(id).catch(() => undefined);
      throw error;
    }
  }

  async portOpen(port: number, signal?: AbortSignal): Promise<boolean> {
    const status = await this.json<PortStatus>({ method: 'GET', path: `v1/ports/${port}`, signal });
    return status.open === true;
  }

  /** Polls the port until something accepts TCP on it or `timeoutMs` passed. */
  async waitForPort(port: number, timeoutMs: number, signal?: AbortSignal): Promise<boolean> {
    const deadline = Date.now() + timeoutMs;
    for (;;) {
      if (await this.portOpen(port, signal)) return true;
      if (Date.now() + this.pollMs > deadline) return false;
      await sleep(this.pollMs, signal);
    }
  }

  /** A screenshot; the PNG is answered and kept in the media directory as `name`. */
  screenshot(request: ScreenshotRequest, signal?: AbortSignal) {
    return this.ndjson<ScreenshotResult>({
      method: 'POST',
      path: 'v1/screenshot',
      json: request,
      signal,
    });
  }

  /** Records a page as H.264 MP4 into the media directory (bounded length and size). */
  video(request: VideoRequest, signal?: AbortSignal) {
    return this.ndjson<VideoResult>({ method: 'POST', path: 'v1/video', json: request, signal });
  }

  /**
   * Converts a recording a command wrote in a checkout (`<slug>/<path>`) to
   * H.264 MP4 in the media directory (`POST /v1/media/import`).
   */
  importVideo(path: string, signal?: AbortSignal) {
    return this.ndjson<MediaImportResult>({
      method: 'POST',
      path: 'v1/media/import',
      json: { path } satisfies MediaImportRequest,
      signal,
    });
  }

  /** Runs the daemon's fixed lifecycle cleanup on its own Docker socket. */
  async dockerCleanup(mode: DockerCleanupMode, signal?: AbortSignal): Promise<number> {
    const result = await this.ndjson<{ containers?: unknown }>({
      method: 'POST',
      path: `v1/docker/cleanup/${mode}`,
      signal,
    });
    const count = result?.containers;
    if (typeof count !== 'number' || !Number.isSafeInteger(count) || count < 0)
      throw new DaemonError('protocol', 200, 'sandbox daemon sent an invalid cleanup result');
    return count;
  }

  /**
   * `POST /v1/docker/check`: the store's positive-evidence integrity check
   * (NDJSON). A result of another shape is a `protocol` failure, never a
   * verdict.
   */
  async dockerCheck(signal?: AbortSignal): Promise<DockerCheckResult> {
    const result = await this.ndjson<unknown>({ method: 'POST', path: 'v1/docker/check', signal });
    const { ok, reason } = (result ?? {}) as { ok?: unknown; reason?: unknown };
    if (typeof ok !== 'boolean' || !(reason === null || typeof reason === 'string'))
      throw new DaemonError('protocol', 200, 'sandbox daemon sent an invalid check result');
    return { ok, reason };
  }

  /**
   * `POST /v1/docker/reset`, then polls `GET /v1/docker/reset` until it has
   * ended (start-then-poll); the last status. A daemon whose reset failed
   * exits, so a poll then fails without an answer (status 0).
   */
  async dockerReset(signal?: AbortSignal): Promise<DockerResetStatus> {
    await this.json<{ id: string }>({ method: 'POST', path: 'v1/docker/reset', signal });
    for (;;) {
      const status = await this.json<DockerResetStatus>({
        method: 'GET',
        path: 'v1/docker/reset',
        timeoutMs: STATUS_TIMEOUT_MS,
        signal,
      });
      if (!status.running) return status;
      await sleep(this.pollMs, signal);
    }
  }

  /**
   * Stores a generated Compose override in the daemon's directory, outside
   * every checkout, as `<id>.yml` (replacing it); answers the absolute path
   * to pass to `docker compose -f`. Content above
   * `SANDBOX_COMPOSE_OVERRIDE_MAX_BYTES` is refused here.
   */
  async storeComposeOverride(id: string, yaml: string, signal?: AbortSignal): Promise<string> {
    const raw = Buffer.from(yaml, 'utf8');
    if (raw.length > SANDBOX_COMPOSE_OVERRIDE_MAX_BYTES)
      throw new DaemonError(
        'client',
        413,
        `the override has ${raw.length} bytes, more than ${SANDBOX_COMPOSE_OVERRIDE_MAX_BYTES}`,
        'too-large',
      );
    const result = await this.json<ComposeOverrideResult>({
      method: 'PUT',
      path: `v1/compose-overrides/${encodeURIComponent(id)}`,
      raw,
      contentType: COMPOSE_OVERRIDE_MEDIA_TYPE,
      signal,
    });
    if (typeof result?.path !== 'string' || !result.path.startsWith('/'))
      throw new DaemonError('protocol', 200, 'sandbox daemon sent an invalid override path');
    return result.path;
  }

  /** One file of the media directory, by the name a screenshot or video answered. */
  async media(
    name: string,
    signal?: AbortSignal,
  ): Promise<{ content: Buffer; contentType: string }> {
    const { bytes, headers } = await this.bytes({
      method: 'GET',
      path: `v1/media/${encodeURIComponent(name)}`,
      signal,
    });
    return { content: bytes, contentType: String(headers['content-type'] ?? '') };
  }

  // --- the file API (paths relative to /workspace; README "File API") -------

  /** A file's or directory's `FileInfo`; a link is followed only inside its checkout. */
  stat(filePath: string, signal?: AbortSignal) {
    return this.json<FileInfo>({
      method: 'GET',
      path: fileQuery('stat', { path: filePath }),
      signal,
    });
  }

  /** A regular file's bytes (at most `SANDBOX_FILE_MAX_BYTES`) and its `mtimeMs`. */
  async readFile(
    filePath: string,
    signal?: AbortSignal,
  ): Promise<{ content: Buffer; mtimeMs: number }> {
    const { bytes, headers } = await this.bytes({
      method: 'GET',
      path: fileQuery('content', { path: filePath }),
      signal,
    });
    return { content: bytes, mtimeMs: Number(headers[FILE_MTIME_HEADER]) };
  }

  /**
   * Writes a file atomically (overwrite and parents by default); answers its
   * `FileInfo`. Content above `SANDBOX_FILE_MAX_BYTES` is refused here,
   * before anything is sent.
   */
  writeFile(
    filePath: string,
    content: Buffer | Uint8Array | string,
    options: WriteOptions = {},
    signal?: AbortSignal,
  ): Promise<FileInfo> {
    const raw = typeof content === 'string' ? Buffer.from(content, 'utf8') : Buffer.from(content);
    if (raw.length > SANDBOX_FILE_MAX_BYTES) {
      return Promise.reject(
        new DaemonError(
          'client',
          413,
          `${filePath} has ${raw.length} bytes, more than ${SANDBOX_FILE_MAX_BYTES}`,
          'too-large',
        ),
      );
    }
    const query: Record<string, string> = { path: filePath };
    for (const key of ['overwrite', 'parents', 'append'] as const) {
      if (options[key] !== undefined) query[key] = options[key] ? '1' : '0';
    }
    if (options.expectedMtimeMs !== undefined) {
      query.expectedMtimeMs = String(Math.trunc(options.expectedMtimeMs));
    }
    return this.json<FileInfo>({
      method: 'PUT',
      path: fileQuery('content', query),
      raw,
      contentType: FILE_MEDIA_TYPE,
      signal,
    });
  }

  /** The entries below a directory (`depth` 1 is a readdir); `""` lists the checkouts. */
  async listFiles(
    filePath: string,
    options: { depth?: number; hidden?: boolean; gitignores?: boolean; skip?: string[] } = {},
    signal?: AbortSignal,
  ): Promise<ListEntry[]> {
    const query = new URLSearchParams({ path: filePath });
    if (options.depth !== undefined) query.set('depth', String(options.depth));
    if (options.hidden !== undefined) query.set('hidden', options.hidden ? '1' : '0');
    if (options.gitignores !== undefined) query.set('gitignores', options.gitignores ? '1' : '0');
    for (const name of options.skip ?? []) query.append('skip', name);
    const result = await this.json<ListResult>({
      method: 'GET',
      path: `v1/files/list?${query.toString()}`,
      signal,
    });
    return result.entries;
  }

  async mkdir(request: MkdirRequest, signal?: AbortSignal): Promise<void> {
    await this.json<object>({ method: 'POST', path: 'v1/files/mkdir', json: request, signal });
  }

  async move(request: MoveRequest, signal?: AbortSignal): Promise<void> {
    await this.json<object>({ method: 'POST', path: 'v1/files/move', json: request, signal });
  }

  /** Deletes a file or link, or a directory (NDJSON: a recursive removal may take long). */
  async remove(request: RemoveRequest, signal?: AbortSignal): Promise<void> {
    await this.ndjson<object>({ method: 'POST', path: 'v1/files/remove', json: request, signal });
  }

  /** Copies a file or, recursively, a directory (NDJSON). */
  async copy(request: CopyRequest, signal?: AbortSignal): Promise<void> {
    await this.ndjson<object>({ method: 'POST', path: 'v1/files/copy', json: request, signal });
  }

  /** A regular-expression search below a path, run by the daemon (NDJSON). */
  grep(request: GrepRequest, signal?: AbortSignal) {
    return this.ndjson<GrepResult>({
      method: 'POST',
      path: 'v1/files/grep',
      json: request,
      signal,
    });
  }
}

function fileQuery(endpoint: 'stat' | 'content', query: Record<string, string>): string {
  return `v1/files/${endpoint}?${new URLSearchParams(query).toString()}`;
}

/**
 * A non-200 answer: the daemon's refusal when it carries the protocol's
 * error body as JSON, else a `protocol` failure (a gateway's or proxy's own
 * answer, or a body cut short), whose status says nothing of the daemon.
 */
function answerError(status: number, text: string, headers: http.IncomingHttpHeaders): DaemonError {
  const json = /^application\/json\b/i.test(headers['content-type'] ?? '');
  let error: { code: string; message: string } | null = null;
  if (json) {
    try {
      error = errorOf(JSON.parse(text));
    } catch {
      error = null;
    }
  }
  if (error === null)
    return new DaemonError(
      'protocol',
      status,
      `sandbox daemon answered ${status} without its error body`,
    );
  return new DaemonError(
    'refusal',
    status,
    `sandbox daemon answered ${status} ${error.code}: ${error.message}`,
    error.code,
  );
}

/** The last at most `maxBytes` of `text` in UTF-8, starting at a whole character. */
function tailUtf8(text: string, maxBytes: number): string {
  const bytes = Buffer.from(text, 'utf8');
  if (bytes.length <= maxBytes) return text;
  let start = bytes.length - maxBytes;
  while (start < bytes.length && ((bytes[start] as number) & 0xc0) === 0x80) start += 1;
  return bytes.subarray(start).toString('utf8');
}

function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(abortError(signal));
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      reject(abortError(signal!));
    };
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

/**
 * The first step may run once the daemon finished its start work: digests
 * computed and no Docker reset in flight (`deleteFailed` is terminal).
 */
export function workspaceSettled(report: WorkspaceReport): boolean {
  return (
    report.digestsPending === false &&
    (report.dockerReset === null || report.dockerReset.phase === 'deleteFailed')
  );
}
