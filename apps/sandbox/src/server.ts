import http from 'node:http';
import { PassThrough } from 'node:stream';
import { TREE_MEDIA_TYPE } from '../../tree-transfer/src/transfer.js';
import { validateSlug, type Checkouts } from './checkouts.js';
import { validateOverrideId, type ComposeOverrides } from './compose-overrides.js';
import type { DockerSupervisor } from './docker/supervisor.js';
import { RequestError } from './errors.js';
import { invalidPath, tooLarge, validateGrep, type WorkspaceFiles } from './file-api.js';
import { Media } from './media.js';
import { validateDependency, type GitDependencies } from './git-deps.js';
import { authorized, errorBody, ndjson, readJson, requireMediaType, sendJson } from './http.js';
import type { Logger } from './log.js';
import { portOpen } from './ports.js';
import type { Processes } from './processes.js';
import {
  COMPOSE_OVERRIDE_MEDIA_TYPE,
  FILE_MEDIA_TYPE,
  FILE_MTIME_HEADER,
  GIT_BUNDLE_MEDIA_TYPE,
  SANDBOX_COMPOSE_OVERRIDE_MAX_BYTES,
  SANDBOX_FILE_MAX_BYTES,
  type DockerCleanupMode,
  type HealthResponse,
  type PortStatus,
  type StopAllResult,
} from './protocol.js';
import { validateScreenshot, validateVideo, type Browser } from './screenshot.js';
import type { WorkspaceReporter } from './workspace.js';

/** Envoy reuses idle upstream connections for 300 s; the daemon keeps them longer. */
const KEEP_ALIVE_TIMEOUT_MS = 310_000;

interface Context {
  req: http.IncomingMessage;
  res: http.ServerResponse;
  /** Capture groups of the route's pattern (raw, not decoded). */
  params: string[];
  query: URLSearchParams;
}

export interface Route {
  method: string;
  pattern: RegExp;
  handle: (context: Context) => Promise<void>;
}

export interface ServerDeps {
  token: string;
  health: HealthResponse;
  workspace: WorkspaceReporter;
  checkouts: Checkouts;
  files: WorkspaceFiles;
  processes: Processes;
  gitDeps: GitDependencies;
  browser: Browser;
  media: Media;
  composeOverrides: ComposeOverrides;
  docker: DockerSupervisor;
  /** NDJSON keep-alive interval (15 s in production). */
  keepAliveIntervalMs: number;
  log: Logger;
}

/**
 * The request body for a consumer that may stop early: stopping destroys
 * only this copy, never the request, so the connection survives to carry the
 * final NDJSON line (the rest of the body is drained). A request that breaks
 * off fails the copy.
 */
function detachedBody(req: http.IncomingMessage): AsyncIterable<Uint8Array> {
  const body = new PassThrough();
  req.on('error', (err) => body.destroy(err));
  req.on('close', () => {
    if (!req.complete) body.destroy(new RequestError(400, 'aborted', 'the request broke off'));
  });
  req.pipe(body);
  return body;
}

const json = (status: number, body: () => unknown | Promise<unknown>) => async (ctx: Context) =>
  sendJson(ctx.res, status, await body());

/** A boolean query flag (`1`/`true`, `0`/`false`); absent: undefined. */
function flag(query: URLSearchParams, name: string): boolean | undefined {
  const value = query.get(name);
  if (value === null) return undefined;
  if (value === '1' || value === 'true') return true;
  if (value === '0' || value === 'false') return false;
  throw invalidPath(`${name} must be 0 or 1`);
}

/** A whole-number query parameter; absent: undefined. */
function integer(query: URLSearchParams, name: string): number | undefined {
  const value = query.get(name);
  if (value === null) return undefined;
  if (!/^\d{1,16}$/.test(value)) throw invalidPath(`${name} must be a whole number`);
  return Number(value);
}

/** A body of `mediaType`, refused with 413 as soon as it exceeds `max` (the rest is drained). */
async function readBoundedBody(
  req: http.IncomingMessage,
  mediaType: string,
  max: number,
  what: string,
): Promise<Buffer> {
  requireMediaType(req, mediaType);
  const tooBig = () => tooLarge(`${what} may have at most ${max} bytes`);
  if (Number(req.headers['content-length'] ?? 0) > max) throw tooBig();
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    size += (chunk as Buffer).length;
    if (size > max) throw tooBig();
    chunks.push(chunk as Buffer);
  }
  return Buffer.concat(chunks);
}

const readFileBody = (req: http.IncomingMessage) =>
  readBoundedBody(req, FILE_MEDIA_TYPE, SANDBOX_FILE_MAX_BYTES, 'a file body');

/**
 * The file API's routes (protocol 2): plain JSON, except the content
 * (raw bytes both ways) and the calls that may take long (remove, copy,
 * grep: NDJSON). Exported for the agent's fake daemon.
 */
export function fileRoutes(deps: {
  files: WorkspaceFiles;
  keepAliveIntervalMs: number;
  log: Logger;
}): Route[] {
  const { files, log, keepAliveIntervalMs: interval } = deps;
  return [
    {
      method: 'GET',
      pattern: /^\/v1\/files\/stat$/,
      handle: async ({ res, query }) => sendJson(res, 200, files.stat(query.get('path'))),
    },
    {
      method: 'GET',
      pattern: /^\/v1\/files\/content$/,
      handle: async ({ res, query }) => {
        const { content, mtimeMs } = files.read(query.get('path'));
        res.writeHead(200, {
          'content-type': FILE_MEDIA_TYPE,
          'content-length': content.length,
          [FILE_MTIME_HEADER]: String(mtimeMs),
        });
        res.end(content);
      },
    },
    {
      method: 'PUT',
      pattern: /^\/v1\/files\/content$/,
      handle: async ({ req, res, query }) => {
        const options = {
          overwrite: flag(query, 'overwrite'),
          parents: flag(query, 'parents'),
          append: flag(query, 'append'),
          expectedMtimeMs: integer(query, 'expectedMtimeMs'),
        };
        const body = await readFileBody(req);
        sendJson(res, 200, await files.write(query.get('path'), body, options));
      },
    },
    {
      method: 'GET',
      pattern: /^\/v1\/files\/list$/,
      handle: async ({ res, query }) =>
        sendJson(
          res,
          200,
          await files.list(query.get('path'), {
            depth: integer(query, 'depth') ?? 1,
            hidden: flag(query, 'hidden') ?? true,
            gitignores: flag(query, 'gitignores') ?? false,
            skip: query.getAll('skip'),
          }),
        ),
    },
    {
      method: 'POST',
      pattern: /^\/v1\/files\/mkdir$/,
      handle: async ({ req, res }) => {
        files.mkdir(requestObject(await readJson(req), { path: 'string', recursive: 'boolean?' }));
        sendJson(res, 200, {});
      },
    },
    {
      method: 'POST',
      pattern: /^\/v1\/files\/move$/,
      handle: async ({ req, res }) => {
        files.move(
          requestObject(await readJson(req), {
            from: 'string',
            to: 'string',
            overwrite: 'boolean?',
          }),
        );
        sendJson(res, 200, {});
      },
    },
    {
      method: 'POST',
      pattern: /^\/v1\/files\/remove$/,
      handle: async ({ req, res }) => {
        const request = requestObject(await readJson(req), {
          path: 'string',
          directory: 'boolean',
          recursive: 'boolean?',
          force: 'boolean?',
        });
        await ndjson(res, interval, log, async () => {
          await files.remove(request);
          return {};
        });
      },
    },
    {
      method: 'POST',
      pattern: /^\/v1\/files\/copy$/,
      handle: async ({ req, res }) => {
        const request = requestObject(await readJson(req), {
          from: 'string',
          to: 'string',
          overwrite: 'boolean?',
          recursive: 'boolean?',
        });
        const controller = new AbortController();
        const abort = () => controller.abort();
        res.once('close', abort);
        try {
          if (res.destroyed) return;
          await ndjson(res, interval, log, async () => {
            await files.copy(request, controller.signal);
            return {};
          });
        } finally {
          res.off('close', abort);
        }
      },
    },
    {
      method: 'POST',
      pattern: /^\/v1\/files\/grep$/,
      handle: async ({ req, res }) => {
        const request = validateGrep(await readJson(req));
        await ndjson(res, interval, log, () => files.grep(request));
      },
    },
  ];
}

/**
 * The screenshot, the video and the media directory (protocol 2's media
 * copy, `POST /v1/video` and `DELETE /v1/media`). Exported for the agent's fake daemon.
 */
export function mediaRoutes(deps: {
  browser: Browser;
  media: Media;
  files: WorkspaceFiles;
  keepAliveIntervalMs: number;
  log: Logger;
}): Route[] {
  const { browser, media, files, log, keepAliveIntervalMs: interval } = deps;
  let importing = false;
  return [
    {
      method: 'POST',
      pattern: /^\/v1\/media\/import$/,
      handle: async ({ req, res }) => {
        const body = (await readJson(req)) as { path?: unknown } | null;
        if (importing)
          throw new RequestError(409, 'import-busy', 'a video import is already running');
        const controller = new AbortController();
        const abort = () => controller.abort();
        res.once('close', abort);
        importing = true;
        try {
          if (res.destroyed) return;
          const { content } = files.read(body?.path);
          const source = String(body?.path);
          Media.recordingKind(content, source);
          await ndjson(res, interval, log, () =>
            media.importVideo(content, source, controller.signal),
          );
        } finally {
          importing = false;
          res.off('close', abort);
        }
      },
    },
    {
      method: 'POST',
      pattern: /^\/v1\/screenshot$/,
      handle: async ({ req, res }) => {
        const job = validateScreenshot(await readJson(req));
        await ndjson(res, interval, log, () => media.screenshot(browser, job));
      },
    },
    {
      method: 'POST',
      pattern: /^\/v1\/video$/,
      handle: async ({ req, res }) => {
        const job = validateVideo(await readJson(req));
        await ndjson(res, interval, log, () => media.video(browser, job));
      },
    },
    {
      method: 'DELETE',
      pattern: /^\/v1\/media$/,
      handle: json(200, () => media.removeAll()),
    },
    {
      method: 'GET',
      pattern: /^\/v1\/media\/([^/]+)$/,
      handle: async ({ res, params }) => {
        const { content, contentType } = media.read(params[0] ?? '');
        res.writeHead(200, { 'content-type': contentType, 'content-length': content.length });
        res.end(content);
      },
    },
  ];
}

/**
 * The generated Compose overrides (`PUT /v1/compose-overrides/<id>` and
 * `DELETE /v1/compose-overrides`, additive in protocol 2). Exported for the
 * agent's fake daemon.
 */
export function composeOverrideRoutes(deps: { composeOverrides: ComposeOverrides }): Route[] {
  return [
    {
      method: 'PUT',
      pattern: /^\/v1\/compose-overrides\/([^/]+)$/,
      handle: async ({ req, res, params }) => {
        const id = validateOverrideId(params[0] ?? '');
        const body = await readBoundedBody(
          req,
          COMPOSE_OVERRIDE_MEDIA_TYPE,
          SANDBOX_COMPOSE_OVERRIDE_MAX_BYTES,
          'an override',
        );
        sendJson(res, 200, deps.composeOverrides.store(id, body));
      },
    },
    {
      method: 'DELETE',
      pattern: /^\/v1\/compose-overrides$/,
      handle: json(200, () => deps.composeOverrides.removeAll()),
    },
  ];
}

type FieldKind = 'string' | 'boolean' | 'boolean?';
type Fields<T extends Record<string, FieldKind>> = {
  [K in keyof T as T[K] extends 'boolean?' ? never : K]: T[K] extends 'string' ? string : boolean;
} & { [K in keyof T as T[K] extends 'boolean?' ? K : never]?: boolean };

/** A JSON object body with exactly these fields (unknown ones are refused). */
function requestObject<T extends Record<string, FieldKind>>(body: unknown, shape: T): Fields<T> {
  if (body === null || typeof body !== 'object' || Array.isArray(body)) {
    throw new RequestError(400, 'invalid-request', 'the body must be a JSON object');
  }
  for (const [key, value] of Object.entries(body)) {
    const kind = shape[key];
    if (kind === undefined) throw new RequestError(400, 'invalid-request', `unknown field ${key}`);
    const expected = kind === 'string' ? 'string' : 'boolean';
    if (typeof value !== expected) {
      throw new RequestError(400, 'invalid-request', `${key} must be a ${expected}`);
    }
  }
  for (const [key, kind] of Object.entries(shape)) {
    if (!kind.endsWith('?') && !(key in body)) {
      throw new RequestError(400, 'invalid-request', `${key} is required`);
    }
  }
  return body as Fields<T>;
}

/** The protocol's routes (`protocol.ts`). Paths are matched raw: nothing is decoded. */
export function sandboxRoutes(deps: ServerDeps): Route[] {
  const { log, keepAliveIntervalMs: interval } = deps;
  return [
    { method: 'GET', pattern: /^\/v1\/health$/, handle: json(200, () => deps.health) },
    {
      method: 'GET',
      pattern: /^\/v1\/workspace$/,
      handle: json(200, () => deps.workspace.report()),
    },
    {
      method: 'PUT',
      pattern: /^\/v1\/checkouts\/([^/]+)\/tree$/,
      handle: async ({ req, res, params }) => {
        const slug = validateSlug(params[0] ?? '');
        requireMediaType(req, TREE_MEDIA_TYPE);
        await ndjson(res, interval, log, () => deps.checkouts.upload(slug, detachedBody(req)));
      },
    },
    {
      method: 'DELETE',
      pattern: /^\/v1\/checkouts\/([^/]+)$/,
      handle: async ({ res, params }) => {
        const slug = validateSlug(params[0] ?? '');
        await ndjson(res, interval, log, () => deps.checkouts.removeCheckout(slug));
      },
    },
    {
      method: 'GET',
      pattern: /^\/v1\/checkouts\/([^/]+)\/changes$/,
      handle: async ({ res, params }) => {
        const slug = validateSlug(params[0] ?? '');
        await ndjson(res, interval, log, () => deps.checkouts.changes(slug));
      },
    },
    {
      method: 'POST',
      pattern: /^\/v1\/processes$/,
      handle: async ({ req, res }) => sendJson(res, 200, deps.processes.start(await readJson(req))),
    },
    {
      method: 'DELETE',
      pattern: /^\/v1\/processes$/,
      handle: async ({ res }) =>
        sendJson(res, 200, {
          stopped: await deps.processes.stopAll(),
        } satisfies StopAllResult),
    },
    {
      method: 'GET',
      pattern: /^\/v1\/processes\/([^/]+)$/,
      handle: async ({ res, params, query }) =>
        sendJson(res, 200, deps.processes.status(params[0] ?? '', query.get('offset'))),
    },
    {
      method: 'DELETE',
      pattern: /^\/v1\/processes\/([^/]+)$/,
      handle: async ({ res, params }) =>
        sendJson(res, 200, await deps.processes.stop(params[0] ?? '')),
    },
    {
      method: 'GET',
      pattern: /^\/v1\/ports\/(\d{1,5})$/,
      handle: async ({ res, params }) => {
        const port = Number(params[0]);
        if (port < 1 || port > 65535) {
          throw new RequestError(400, 'invalid-port', 'port must be 1–65535');
        }
        sendJson(res, 200, { open: await portOpen(port) } satisfies PortStatus);
      },
    },
    ...mediaRoutes(deps),
    ...composeOverrideRoutes(deps),
    {
      method: 'POST',
      pattern: /^\/v1\/docker\/cleanup\/(suspend|reset)$/,
      handle: async ({ res, params }) => {
        const refusal = deps.docker.commandRefusal();
        if (refusal !== null) throw refusal;
        await ndjson(res, interval, log, async () => ({
          containers: await deps.docker.cleanup(params[0] as DockerCleanupMode),
        }));
      },
    },
    {
      method: 'POST',
      pattern: /^\/v1\/docker\/check$/,
      handle: async ({ res }) => {
        // A reset in flight is refused before the stream starts: a 503, not a failed check.
        const refusal = deps.docker.commandRefusal();
        if (refusal !== null) throw refusal;
        await ndjson(res, interval, log, () => deps.docker.check());
      },
    },
    {
      method: 'POST',
      pattern: /^\/v1\/docker\/reset$/,
      handle: json(200, () =>
        deps.docker.startReset(async () => {
          await deps.processes.stopAll();
        }),
      ),
    },
    {
      method: 'GET',
      pattern: /^\/v1\/docker\/reset$/,
      handle: json(200, () => deps.docker.resetStatus()),
    },
    ...fileRoutes(deps),
    {
      method: 'PUT',
      pattern: /^\/v1\/git-deps\/([^/]+)\/(.+)$/,
      handle: async ({ req, res, params }) => {
        const dep = validateDependency(params[0] ?? '', params[1] ?? '');
        requireMediaType(req, GIT_BUNDLE_MEDIA_TYPE);
        await ndjson(res, interval, log, () => deps.gitDeps.provide(dep, detachedBody(req)));
      },
    },
    {
      method: 'DELETE',
      pattern: /^\/v1\/git-deps$/,
      handle: async ({ res }) => {
        await ndjson(res, interval, log, () => deps.gitDeps.removeAll());
      },
    },
  ];
}

/**
 * The daemon's HTTP server. Every request is authenticated, `/v1/health`
 * too; headers a sidecar adds (`x-envoy-*`) are never read. Socket errors of
 * accepted connections (the kubelet's TCP probe resets its connection) only
 * close that connection: with `restartPolicy: Never` a crash would be final.
 */
export function createSandboxServer(
  options: { token: string; log: Logger },
  routes: Route[],
): http.Server {
  const server = http.createServer({
    keepAliveTimeout: KEEP_ALIVE_TIMEOUT_MS,
    headersTimeout: KEEP_ALIVE_TIMEOUT_MS + 10_000,
    // Uploads may stream for many minutes; silence is bounded by keep-alives instead.
    requestTimeout: 0,
  });
  server.on('clientError', (_err, socket) => socket.destroy());
  server.on('request', (req: http.IncomingMessage, res: http.ServerResponse) => {
    req.on('error', () => undefined);
    res.on('error', () => undefined);
    void serveRoute(options, routes, req, res);
  });
  return server;
}

/**
 * Answers one request from `routes`: authentication, matching (the raw
 * path, nothing decoded), errors as `ErrorBody`. Exported for the agent's
 * fake daemon.
 */
export async function serveRoute(
  options: { token: string; log: Logger },
  routes: Route[],
  req: http.IncomingMessage,
  res: http.ServerResponse,
): Promise<void> {
  try {
    if (!authorized(req, options.token)) {
      throw new RequestError(401, 'unauthorized', 'missing or wrong bearer token');
    }
    const [rawPath = '', rawQuery = ''] = (req.url ?? '').split('?', 2);
    const matching = routes.filter((route) => route.pattern.test(rawPath));
    const route = matching.find((candidate) => candidate.method === req.method);
    if (route === undefined) {
      throw matching.length > 0
        ? new RequestError(405, 'method-not-allowed', 'method not allowed')
        : new RequestError(404, 'not-found', 'no such endpoint');
    }
    const params = (route.pattern.exec(rawPath) ?? []).slice(1);
    await route.handle({ req, res, params, query: new URLSearchParams(rawQuery) });
  } catch (err) {
    if (!res.headersSent) {
      const { status, body } = errorBody(err, options.log);
      sendJson(res, status, body);
    } else if (!res.writableEnded) {
      res.destroy();
    }
  } finally {
    // A refused or failed request may leave its body unread: drain it so the reply arrives.
    if (!req.complete) req.resume();
  }
}
