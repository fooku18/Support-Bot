/**
 * Git Smart HTTP broker of the CLI runtime: the agent's clones, fetches,
 * `ls-remote` checks, dependency bundles and pushes reach GitLab through
 * here, and the GitLab credential never leaves this process.
 *
 * Routes (under the runtime's bearer, `CLI_RUNTIME_TOKEN`):
 *
 * - `GET  /git/<instance>/<project>.git/info/refs?service=git-upload-pack|git-receive-pack`
 * - `POST /git/<instance>/<project>.git/git-upload-pack`
 * - `POST /git/<instance>/<project>.git/git-receive-pack`
 *
 * Every request carries the run's pins (team, credential version, GitLab
 * host; `GIT_BROKER_HEADERS`). The instance must be a ready GitLab instance
 * of that team, at that credential version and on that host, and the host
 * must be in `GITLAB_HOSTS`. The pins are checked again after the request
 * body's command section is read and right before the upstream request, so
 * a credential rotated or an instance removed meanwhile is never used. The
 * project resolves through the instance's own authenticated `get_project`
 * read, whose `path_with_namespace` must equal the requested path exactly;
 * the upstream URL is built from that answer and the admitted host. There
 * is no project allowlist: the instance's GitLab token is the permission
 * boundary, as for the typed GitLab operations.
 *
 * A receive-pack POST is a write. It is refused before any upstream request
 * unless this runtime's `CODING_PUBLISH` is `on` and the request names a
 * coding workspace. Its command section (pkt-lines up to the flush packet,
 * at most 64 KiB, identity or gzip encoded) is read first: every command
 * must update exactly `refs/heads/<taskBranchName(workspace)>` with a new
 * object (no delete, no tag, no other or extra ref, no push options or
 * certificates). Only then the section is forwarded and the pack streams
 * after it. The advertisements, also receive-pack's, are reads and need no
 * workspace.
 *
 * Upstream: HTTPS to the instance host with `Authorization: Basic`
 * (`oauth2:<token>`), through the runtime's outbound dispatcher (the egress
 * proxy when one is configured, like every credential-bearing tool
 * request), never following a redirect (a 3xx answer is a 502). Only the git
 * protocol headers are forwarded either way; an upstream error body is
 * bounded and redacted. Bodies stream with backpressure under per-route
 * deadlines, idle timeouts and byte bounds, which hold until the answer is
 * flushed: a client that stops reading is cut at them, also after the last
 * chunk or a refusal. At most `maxStreams` requests run at once (503 beyond).
 * Every 503 is refused before any upstream request and its body starts with
 * `GIT_BROKER_NOT_SENT_MARKER`.
 */

import { timingSafeEqual } from 'node:crypto';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { Readable, pipeline } from 'node:stream';
import { createGunzip } from 'node:zlib';
import { toolFetch } from '../../agent/src/infrastructure/outbound.js';
import {
  GIT_BROKER_BUSY_REASON,
  GIT_BROKER_HEADERS,
  GIT_BROKER_INSTANCE,
  GIT_BROKER_NOT_SENT_MARKER,
  GIT_BROKER_PROJECT,
  GITLAB_PROJECT_PATH_MAX,
  type GitBrokerService,
} from '../../agent/src/contracts/git-broker.js';
import { taskBranchName } from '../../agent/src/domain/publication/gitlab-policy.js';
import { validateTransportGitlabArgs } from '../../agent/src/integrations/gitlab/gitlab-operations.js';
import {
  buildGitlabRequest,
  sendGitlabRequest,
  type GitlabFetch,
} from '../../agent/src/integrations/gitlab/gitlab-rest-adapter.js';

const MiB = 1024 * 1024;

export interface GitBrokerLimits {
  /** Concurrent git requests per runtime (503 beyond). */
  maxStreams: number;
  /** `info/refs`: the whole exchange and the advertisement's size. */
  advertisementMs: number;
  advertisementBytes: number;
  uploadPackMs: number;
  uploadPackIdleMs: number;
  uploadPackRequestBytes: number;
  uploadPackResponseBytes: number;
  receivePackMs: number;
  receivePackIdleMs: number;
  /** The pkt-line command section read before anything goes upstream. */
  receivePackCommandBytes: number;
  receivePackRequestBytes: number;
  receivePackResponseBytes: number;
  /** The `get_project` read that resolves the project. */
  projectLookupMs: number;
}

/** D1 of KAU-323: headroom over the agent's own deadlines (bundle 300 s, push 120 s). */
export const GIT_BROKER_LIMITS: GitBrokerLimits = {
  maxStreams: 4,
  advertisementMs: 30_000,
  advertisementBytes: 10 * MiB,
  uploadPackMs: 360_000,
  uploadPackIdleMs: 60_000,
  uploadPackRequestBytes: 16 * MiB,
  uploadPackResponseBytes: 2048 * MiB,
  receivePackMs: 180_000,
  receivePackIdleMs: 60_000,
  receivePackCommandBytes: 64 * 1024,
  receivePackRequestBytes: 256 * MiB,
  receivePackResponseBytes: 4 * MiB,
  projectLookupMs: 30_000,
};

/** What the broker needs of one served instance (the registry's entry). */
export interface GitBrokerInstance {
  teamId: string;
  kind: string;
  /** The instance host, as the runtime bound it (may carry a port). */
  host: string;
  credentialVersion: number;
  /** Why the instance can't be used before any probe, or null. */
  unusable: string | null;
  /** The readiness probe passed. */
  ready: boolean;
  credential: string;
  /** Outbound fetch of this instance (tests); the runtime's `toolFetch` otherwise. */
  fetchImpl?: GitlabFetch;
}

export interface GitBrokerDeps {
  /** `CLI_RUNTIME_TOKEN`. */
  token(): string;
  instance(instanceId: string): GitBrokerInstance | undefined;
  /** `GITLAB_HOSTS` (host names, lowercase). */
  admittedHosts(): ReadonlySet<string>;
  /** `CODING_PUBLISH=on`. */
  codingPublish(): boolean;
  /** Removes held credentials and token shapes from upstream text. */
  redact(text: string): string;
  log(line: string): void;
  limits?: Partial<GitBrokerLimits>;
  now?(): number;
}

type Route =
  | { kind: 'advertisement'; instanceId: string; project: string; service: GitBrokerService }
  | { kind: 'rpc'; instanceId: string; project: string; service: GitBrokerService };

class Refusal extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
  }
}

const ROUTE =
  /^\/git\/([^/?#]+)\/([^?#]+)\.git\/(info\/refs|git-upload-pack|git-receive-pack)(?:\?([^#]*))?$/;

/** Parses the raw request target; nothing is decoded or normalized. */
function parseRoute(method: string | undefined, raw: string): Route {
  if (/[%\\]/.test(raw) || raw.includes('//')) throw new Refusal(400, 'malformed git route');
  const match = ROUTE.exec(raw);
  if (match === null) throw new Refusal(404, 'unknown git route');
  const [, instanceId = '', project = '', suffix, query] = match;
  if (!GIT_BROKER_INSTANCE.test(instanceId)) throw new Refusal(400, 'malformed instance ID');
  if (
    !GIT_BROKER_PROJECT.test(project) ||
    project.length > GITLAB_PROJECT_PATH_MAX ||
    project.endsWith('.git')
  )
    throw new Refusal(400, 'malformed project path');
  if (suffix === 'info/refs') {
    if (method !== 'GET') throw new Refusal(405, 'method not allowed');
    const service = /^service=(git-upload-pack|git-receive-pack)$/.exec(query ?? '')?.[1];
    if (service === undefined) throw new Refusal(403, 'unsupported service');
    return { kind: 'advertisement', instanceId, project, service: service as GitBrokerService };
  }
  if (method !== 'POST') throw new Refusal(405, 'method not allowed');
  if (query !== undefined) throw new Refusal(400, 'unexpected query');
  return { kind: 'rpc', instanceId, project, service: suffix as GitBrokerService };
}

function header(req: IncomingMessage, name: string): string | undefined {
  const value = req.headers[name];
  return typeof value === 'string' ? value : undefined;
}

function sameToken(given: string, expected: string): boolean {
  const a = Buffer.from(given);
  const b = Buffer.from(expected);
  return expected.length > 0 && a.length === b.length && timingSafeEqual(a, b);
}

const OBJECT_ID = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;
/** Capabilities a task branch push may announce; anything else (push options, certificates) is refused. */
const PUSH_CAPABILITIES =
  /^(?:report-status|report-status-v2|side-band-64k|side-band|quiet|atomic|ofs-delta|agent=[\x21-\x7e]{1,128}|object-format=(?:sha1|sha256)|session-id=[\x21-\x7e]{1,256})$/;

/**
 * Checks receive-pack's command section (`shallow` lines, then the ref
 * update commands, then a flush packet). Returns the bytes it consumed
 * (the section with its flush) and whether it held a command. A section of
 * only a flush packet is git's probe request before a large push.
 */
export function checkReceivePackCommands(
  section: Buffer,
  branch: string,
): { consumed: number; commands: number } | { incomplete: true } {
  const ref = `refs/heads/${branch}`;
  let at = 0;
  let commands = 0;
  for (;;) {
    if (section.length - at < 4) return { incomplete: true };
    const hex = section.subarray(at, at + 4).toString('latin1');
    if (!/^[0-9a-fA-F]{4}$/.test(hex)) throw new Refusal(400, 'malformed pkt-line');
    const length = parseInt(hex, 16);
    if (length === 0) return { consumed: at + 4, commands };
    if (length < 5) throw new Refusal(400, 'unexpected special packet in the command section');
    if (section.length - at < length) return { incomplete: true };
    let line = section.subarray(at + 4, at + length).toString('latin1');
    at += length;
    if (line.endsWith('\n')) line = line.slice(0, -1);
    if (commands === 0 && line.startsWith('shallow ')) {
      if (!OBJECT_ID.test(line.slice('shallow '.length)))
        throw new Refusal(400, 'malformed shallow line');
      continue;
    }
    const nul = line.indexOf('\0');
    const command = nul === -1 ? line : line.slice(0, nul);
    if (nul !== -1) {
      if (commands !== 0) throw new Refusal(400, 'capabilities after the first command');
      const capabilities = line
        .slice(nul + 1)
        .split(' ')
        .filter(Boolean);
      const refused = capabilities.find((capability) => !PUSH_CAPABILITIES.test(capability));
      if (refused !== undefined)
        throw new Refusal(403, `push capability refused: ${refused.slice(0, 40)}`);
    }
    const parts = command.split(' ');
    if (parts.length !== 3 || !OBJECT_ID.test(parts[0]!) || !OBJECT_ID.test(parts[1]!))
      throw new Refusal(403, 'unknown push command');
    if (parts[2] !== ref) throw new Refusal(403, 'push updates a ref other than the task branch');
    if (/^0+$/.test(parts[1]!)) throw new Refusal(403, 'push deletes the task branch');
    commands += 1;
    if (commands > 1) throw new Refusal(403, 'push updates more than one ref');
  }
}

/** A short-lived cache of resolved projects: one clone makes several requests. */
const PROJECT_CACHE_MS = 60_000;
const PROJECT_CACHE_ENTRIES = 256;

interface Exchange {
  route: Route;
  instance: GitBrokerInstance;
  /** The task branch a push may update (receive-pack POST only). */
  branch?: string;
  requestBytes: number;
  responseBytes: number;
}

export class GitBroker {
  private active = 0;
  private readonly limits: GitBrokerLimits;
  private readonly projects = new Map<string, { path: string; until: number }>();

  constructor(private readonly deps: GitBrokerDeps) {
    this.limits = { ...GIT_BROKER_LIMITS, ...deps.limits };
  }

  /** Git requests running now. */
  get streams(): number {
    return this.active;
  }

  private now(): number {
    return this.deps.now?.() ?? Date.now();
  }

  /** Answers one request to `/git/...`; never throws. */
  async handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    let route: Route | undefined;
    try {
      const bearer = /^Bearer (.+)$/.exec(header(req, 'authorization') ?? '')?.[1] ?? '';
      if (!sameToken(bearer, this.deps.token())) throw new Refusal(401, 'unauthorized');
      route = parseRoute(req.method, req.url ?? '');
      if (this.active >= this.limits.maxStreams) {
        res.setHeader('retry-after', '5');
        throw new Refusal(503, GIT_BROKER_BUSY_REASON);
      }
    } catch (error) {
      this.refuse(req, res, route, error);
      return;
    }
    // The slot is held until the response closes; `serve` bounds that.
    this.active += 1;
    res.once('close', () => {
      this.active -= 1;
    });
    try {
      await this.serve(req, res, route);
    } catch {
      // `serve` answers its own refusals; nothing else may hold the slot.
      res.destroy();
    }
  }

  private refuse(
    req: IncomingMessage,
    res: ServerResponse,
    route: Route | undefined,
    error: unknown,
  ): void {
    const refusal =
      error instanceof Refusal ? error : new Refusal(502, 'git broker request failed');
    this.deps.log(
      `git broker refused service=${route?.service ?? 'unknown'} instance=${route?.instanceId ?? 'unknown'} status=${refusal.status} reason=${refusal.message}`,
    );
    this.answer(req, res, refusal.status, refusal.message);
  }

  private answer(req: IncomingMessage, res: ServerResponse, status: number, text: string): void {
    if (res.headersSent) {
      res.destroy();
      return;
    }
    // Unread request bytes must never reach the next request on this connection.
    if (!req.complete) res.setHeader('connection', 'close');
    // A 503 is always the broker's own refusal before any upstream request; its
    // fixed marker lets the agent tell it from a 503 of the mesh in between.
    const body = status === 503 ? `${GIT_BROKER_NOT_SENT_MARKER}: ${text}\n` : `${text}\n`;
    res.writeHead(status, {
      'content-type': 'text/plain; charset=utf-8',
      'content-length': Buffer.byteLength(body),
      'cache-control': 'no-store',
    });
    res.end(body);
  }

  /** The instance after every pin check (no upstream request yet). */
  private pinnedInstance(req: IncomingMessage, route: Route): GitBrokerInstance {
    const instance = this.deps.instance(route.instanceId);
    if (instance === undefined || instance.kind !== 'gitlab')
      throw new Refusal(404, 'unknown GitLab instance');
    if (header(req, GIT_BROKER_HEADERS.team) !== instance.teamId)
      throw new Refusal(403, 'GitLab instance belongs to another workspace');
    const version = header(req, GIT_BROKER_HEADERS.credentialVersion) ?? '';
    if (!/^\d{1,15}$/.test(version) || Number(version) !== instance.credentialVersion)
      throw new Refusal(403, 'GitLab credential binding changed');
    const host = instance.host.toLowerCase();
    if ((header(req, GIT_BROKER_HEADERS.host) ?? '').toLowerCase() !== host)
      throw new Refusal(403, 'GitLab host does not match the instance');
    if (
      !/^[a-z0-9.-]+(:[0-9]{1,5})?$/.test(host) ||
      !this.deps.admittedHosts().has(host.split(':')[0]!)
    )
      throw new Refusal(403, 'GitLab host is not admitted (GITLAB_HOSTS)');
    if (instance.unusable !== null)
      throw new Refusal(503, `GitLab instance is ${instance.unusable}`);
    if (!instance.ready || instance.credential === '')
      throw new Refusal(503, 'GitLab instance is not ready');
    return instance;
  }

  /**
   * Checks again, after an await, that the instance the exchange pinned is
   * still the one the registry serves: a rotation or removal while the
   * request was read must not send the old credential upstream.
   */
  private repinned(req: IncomingMessage, exchange: Exchange): void {
    const current = this.pinnedInstance(req, exchange.route);
    const pinned = exchange.instance;
    if (
      current.teamId !== pinned.teamId ||
      current.credentialVersion !== pinned.credentialVersion ||
      current.host.toLowerCase() !== pinned.host.toLowerCase() ||
      current.credential !== pinned.credential
    )
      throw new Refusal(403, 'GitLab credential binding changed');
  }

  /** The canonical project path, through the instance's own `get_project` read. */
  private async resolveProject(
    route: Route,
    instance: GitBrokerInstance,
    signal: AbortSignal,
  ): Promise<string> {
    const key = [route.instanceId, instance.credentialVersion, instance.host, route.project].join(
      '\n',
    );
    const now = this.now();
    const cached = this.projects.get(key);
    if (cached !== undefined && cached.until > now) return cached.path;
    const result = await sendGitlabRequest(
      buildGitlabRequest(validateTransportGitlabArgs('get_project', { project: route.project })),
      instance.host,
      instance.credential,
      {
        timeoutMs: this.limits.projectLookupMs,
        maxOutputBytes: 1 * MiB,
        signal,
        fetchImpl: instance.fetchImpl,
        followRedirects: false,
      },
    );
    if (result.status === 'timed_out') throw new Refusal(504, 'GitLab project lookup timed out');
    if (result.httpStatus === 404 || result.httpStatus === 403)
      throw new Refusal(404, 'GitLab project not found or not accessible');
    if (result.status !== 'completed' || result.truncated)
      throw new Refusal(502, `GitLab project lookup failed (HTTP ${result.httpStatus ?? 'none'})`);
    let canonical: unknown;
    try {
      canonical = (JSON.parse(result.output) as { path_with_namespace?: unknown })
        .path_with_namespace;
    } catch {
      throw new Refusal(502, 'GitLab project lookup answered no project');
    }
    if (canonical !== route.project)
      throw new Refusal(403, 'project path is not the canonical GitLab path');
    if (this.projects.size >= PROJECT_CACHE_ENTRIES) this.projects.clear();
    this.projects.set(key, { path: canonical, until: now + PROJECT_CACHE_MS });
    return canonical;
  }

  /**
   * Serves one admitted request and answers it, a refusal included. The
   * deadline and the idle timeout hold until the answer is flushed or the
   * response closed; at either the response is destroyed, which frees the
   * slot. Never throws.
   */
  private async serve(req: IncomingMessage, res: ServerResponse, route: Route): Promise<void> {
    const started = this.now();
    let exchange: Exchange | undefined;
    const write = route.kind === 'rpc' && route.service === 'git-receive-pack';
    const upload = route.kind === 'rpc' && route.service === 'git-upload-pack';
    const totalMs =
      route.kind === 'advertisement'
        ? this.limits.advertisementMs
        : upload
          ? this.limits.uploadPackMs
          : this.limits.receivePackMs;
    const idleMs =
      route.kind === 'advertisement'
        ? this.limits.advertisementMs
        : upload
          ? this.limits.uploadPackIdleMs
          : this.limits.receivePackIdleMs;
    const responseBytes =
      route.kind === 'advertisement'
        ? this.limits.advertisementBytes
        : upload
          ? this.limits.uploadPackResponseBytes
          : this.limits.receivePackResponseBytes;
    const controller = new AbortController();
    /** Why the exchange stopped early (a bound, a deadline, the client). */
    let stopped: string | null = null;
    const stop = (reason: string) => {
      stopped ??= reason;
      controller.abort();
    };
    const total = setTimeout(() => stop('deadline'), totalMs);
    let idle = setTimeout(() => stop('idle'), idleMs);
    let ended = false;
    const touch = () => {
      // A late chunk must not re-arm the idle timer once the exchange ended.
      if (ended) return;
      clearTimeout(idle);
      idle = setTimeout(() => stop('idle'), idleMs);
    };
    let flush: ReturnType<typeof setTimeout> | undefined;
    res.once('close', () => {
      if (!res.writableFinished) stop('client gone');
    });
    let refused = false;
    try {
      try {
        const instance = this.pinnedInstance(req, route);
        exchange = { route, instance, requestBytes: 0, responseBytes: 0 };
        if (write) {
          // The write gate: nothing goes upstream, not even the project lookup.
          if (!this.deps.codingPublish())
            throw new Refusal(403, 'git push refused: CODING_PUBLISH is not on');
          const workspace = header(req, GIT_BROKER_HEADERS.workspace);
          if (workspace === undefined) throw new Refusal(403, 'git push refused: no workspace');
          try {
            exchange.branch = taskBranchName(workspace);
          } catch {
            throw new Refusal(400, 'git push refused: malformed workspace');
          }
        }
        const body =
          route.kind === 'rpc'
            ? await this.requestBody(req, exchange, {
                upload,
                touch,
                stop,
                signal: controller.signal,
              })
            : undefined;
        this.repinned(req, exchange);
        const project = await this.resolveProject(route, instance, controller.signal);
        // Nothing awaits between this check and the upstream request.
        this.repinned(req, exchange);
        this.deps.log(
          `git broker allowed service=${route.service} ${route.kind === 'advertisement' ? 'advertisement' : 'rpc'} instance=${route.instanceId} project=${project}${exchange.branch ? ` branch=${exchange.branch}` : ''}`,
        );
        await this.forward(req, res, exchange, project, body, {
          touch,
          signal: controller.signal,
          responseBytes,
          stop,
        });
      } catch (error) {
        refused = true;
        this.refuse(
          req,
          res,
          route,
          error instanceof Refusal
            ? error
            : stopped === 'request bound'
              ? new Refusal(413, 'git request exceeds its bound')
              : stopped === 'deadline' || stopped === 'idle'
                ? new Refusal(504, `git exchange ${stopped} exceeded`)
                : new Refusal(502, 'GitLab could not be reached'),
        );
      }
      // The answer is written, not yet flushed: the bounds hold until it is.
      // The idle timer runs on from the last chunk; a late request chunk no
      // longer re-arms it.
      ended = true;
      let signal = controller.signal;
      if (signal.aborted) {
        // The exchange already stopped: its refusal gets one idle bound to flush.
        const bound = new AbortController();
        flush = setTimeout(() => {
          stopped ??= 'idle';
          bound.abort();
        }, idleMs);
        signal = bound.signal;
      }
      await delivered(res, signal);
    } finally {
      ended = true;
      clearTimeout(total);
      clearTimeout(idle);
      clearTimeout(flush);
      this.deps.log(
        `git broker stream end service=${route.service} instance=${route.instanceId} outcome=${stopped ?? (refused ? 'refused' : 'ok')} request_bytes=${exchange?.requestBytes ?? 0} response_bytes=${exchange?.responseBytes ?? 0} ms=${this.now() - started}`,
      );
    }
  }

  /**
   * The request body to send upstream. Upload-pack streams as sent (gzip
   * included). Receive-pack is decoded, its command section read and checked
   * before anything goes upstream, and then streams on after it.
   */
  private async requestBody(
    req: IncomingMessage,
    exchange: Exchange,
    io: { upload: boolean; touch(): void; stop(reason: string): void; signal: AbortSignal },
  ): Promise<{ stream: Readable; encoding: 'gzip' | null }> {
    const encoding = (header(req, 'content-encoding') ?? 'identity').trim().toLowerCase();
    if (encoding !== 'identity' && encoding !== 'gzip')
      throw new Refusal(415, 'unsupported content encoding');
    const type = (header(req, 'content-type') ?? '').split(';')[0]?.trim();
    if (type !== `application/x-${exchange.route.service}-request`)
      throw new Refusal(415, 'unexpected content type');
    const limit = io.upload
      ? this.limits.uploadPackRequestBytes
      : this.limits.receivePackRequestBytes;
    // The request is never destroyed here: a refusal still answers, and
    // closes the connection (`answer`) instead of reading the rest.
    const counted = (source: AsyncIterator<Buffer>, head: Buffer | null) =>
      Readable.from(
        (async function* () {
          if (head !== null && head.length > 0) yield head;
          for (;;) {
            const next = await source.next();
            if (next.done) return;
            exchange.requestBytes += next.value.length;
            if (exchange.requestBytes > limit) {
              io.stop('request bound');
              throw new Error('git request exceeds its bound');
            }
            io.touch();
            yield next.value;
          }
        })(),
        { objectMode: false },
      );
    if (io.upload) {
      return {
        stream: counted(req[Symbol.asyncIterator]() as AsyncIterator<Buffer>, null),
        encoding: encoding === 'gzip' ? 'gzip' : null,
      };
    }
    // Receive-pack: decode first, so the commands checked are the commands sent.
    const decoded: Readable = encoding === 'gzip' ? pipeline(req, createGunzip(), () => {}) : req;
    const iterator = decoded[Symbol.asyncIterator]() as AsyncIterator<Buffer>;
    // A stalled client must not outlive the idle timeout or the deadline.
    const aborted = new Promise<never>((_, reject) => {
      const fail = () => reject(new Error('git exchange stopped'));
      if (io.signal.aborted) fail();
      else io.signal.addEventListener('abort', fail, { once: true });
    });
    aborted.catch(() => {});
    const nextChunk = () => Promise.race([iterator.next(), aborted]);
    let section = Buffer.alloc(0);
    let checked: { consumed: number; commands: number } | undefined;
    try {
      while (checked === undefined) {
        io.signal.throwIfAborted();
        const result = checkReceivePackCommands(
          section.subarray(0, this.limits.receivePackCommandBytes + 4),
          exchange.branch!,
        );
        if (!('incomplete' in result)) {
          if (result.consumed > this.limits.receivePackCommandBytes)
            throw new Refusal(413, 'push command section exceeds its bound');
          checked = result;
          break;
        }
        if (section.length > this.limits.receivePackCommandBytes)
          throw new Refusal(413, 'push command section exceeds its bound');
        const next = await nextChunk();
        if (next.done) throw new Refusal(400, 'push command section ends early');
        exchange.requestBytes += next.value.length;
        io.touch();
        section = Buffer.concat([section, next.value]);
      }
    } catch (error) {
      if (error instanceof Refusal || io.signal.aborted) throw error;
      throw new Refusal(400, 'malformed push request');
    }
    if (checked.commands === 0) {
      // Git's probe before a large push: a flush packet and nothing else
      // (no shallow lines either).
      if (checked.consumed !== 4) throw new Refusal(403, 'push data without a ref update');
      let more = section.length !== checked.consumed;
      if (!more) {
        try {
          more = (await nextChunk()).done !== true;
        } catch (error) {
          if (io.signal.aborted) throw error;
          throw new Refusal(400, 'malformed push request');
        }
      }
      if (more) throw new Refusal(403, 'push data without a ref update');
    }
    return { stream: counted(iterator, section), encoding: null };
  }

  private async forward(
    req: IncomingMessage,
    res: ServerResponse,
    exchange: Exchange,
    project: string,
    body: { stream: Readable; encoding: 'gzip' | null } | undefined,
    io: { touch(): void; signal: AbortSignal; responseBytes: number; stop(reason: string): void },
  ): Promise<void> {
    const { route, instance } = exchange;
    const upstream = new URL(
      route.kind === 'advertisement'
        ? `https://${instance.host}/${project}.git/info/refs?service=${route.service}`
        : `https://${instance.host}/${project}.git/${route.service}`,
    );
    const headers: Record<string, string> = {
      authorization: `Basic ${Buffer.from(`oauth2:${instance.credential}`).toString('base64')}`,
      accept:
        route.kind === 'advertisement'
          ? `application/x-${route.service}-advertisement`
          : `application/x-${route.service}-result`,
      'user-agent': /^git\/[\x21-\x7e]{1,100}$/.test(header(req, 'user-agent') ?? '')
        ? header(req, 'user-agent')!
        : 'git/support-agent-broker',
    };
    const protocol = header(req, 'git-protocol');
    if (protocol !== undefined && /^[A-Za-z0-9=:._,-]{1,256}$/.test(protocol))
      headers['git-protocol'] = protocol;
    if (body !== undefined) {
      headers['content-type'] = `application/x-${route.service}-request`;
      if (body.encoding === 'gzip') headers['content-encoding'] = 'gzip';
    }
    const doFetch = instance.fetchImpl ?? toolFetch;
    const response = await doFetch(upstream, {
      method: route.kind === 'advertisement' ? 'GET' : 'POST',
      headers,
      redirect: 'manual',
      signal: io.signal,
      ...(body !== undefined
        ? { body: Readable.toWeb(body.stream) as unknown as RequestInit['body'], duplex: 'half' }
        : {}),
    } as RequestInit);
    io.touch();
    const expected =
      route.kind === 'advertisement'
        ? `application/x-${route.service}-advertisement`
        : `application/x-${route.service}-result`;
    if (response.status !== 200 || response.type === 'opaqueredirect') {
      const excerpt = await this.errorExcerpt(response, instance.credential);
      const status = response.status;
      if (status >= 300 && status < 400) throw new Refusal(502, 'GitLab answered with a redirect');
      if (status === 401 || status === 403)
        throw new Refusal(403, `GitLab refused the request (HTTP ${status})${excerpt}`);
      if (status === 404) throw new Refusal(404, `GitLab project not found (HTTP 404)${excerpt}`);
      if (status >= 400 && status < 500 && status !== 407)
        throw new Refusal(status, `GitLab answered HTTP ${status}${excerpt}`);
      throw new Refusal(502, `GitLab answered HTTP ${status || 'without a status'}${excerpt}`);
    }
    if ((response.headers.get('content-type') ?? '').split(';')[0]?.trim() !== expected) {
      await response.body?.cancel().catch(() => {});
      throw new Refusal(502, 'GitLab answered with another content type');
    }
    res.writeHead(200, {
      'content-type': expected,
      'cache-control': 'no-cache, max-age=0, must-revalidate',
    });
    if (response.body === null) {
      res.end();
      return;
    }
    for await (const chunk of response.body as unknown as AsyncIterable<Uint8Array>) {
      exchange.responseBytes += chunk.byteLength;
      if (exchange.responseBytes > io.responseBytes) {
        io.stop('response bound');
        res.destroy();
        return;
      }
      io.touch();
      if (!res.write(chunk) && !(await writable(res, io.signal))) return;
    }
    res.end();
  }

  /**
   * A bounded, redacted excerpt of an upstream error body (never a header).
   * The exchange's own credential is redacted first: the registry may have
   * rotated or dropped it while the request was outstanding.
   */
  private async errorExcerpt(response: Response, credential: string): Promise<string> {
    const reader = response.body?.getReader();
    if (reader === undefined) return '';
    const chunks: Uint8Array[] = [];
    let size = 0;
    try {
      while (size < 2048) {
        const { done, value } = await reader.read();
        if (done) break;
        chunks.push(value);
        size += value.byteLength;
      }
    } catch {
      // The excerpt is a courtesy; the status decides.
    } finally {
      await reader.cancel().catch(() => {});
    }
    let raw = Buffer.concat(chunks).subarray(0, 2048).toString('utf8');
    if (credential !== '') {
      // Longest first: the Basic form before the bare token.
      raw = raw
        .replaceAll(Buffer.from(`oauth2:${credential}`).toString('base64'), '[redacted]')
        .replaceAll(credential, '[redacted]');
    }
    const text = this.deps
      .redact(raw)
      .replace(/[^\x20-\x7e]+/g, ' ')
      .trim()
      .slice(0, 300);
    return text ? `: ${text}` : '';
  }
}

/**
 * Waits until `res` finished (handed its last byte to the socket) or closed.
 * When `signal` aborts first (the idle timeout, the deadline), `res` is
 * destroyed. Every listener is removed when one fires.
 */
function delivered(res: ServerResponse, signal: AbortSignal): Promise<void> {
  if (res.writableFinished || res.destroyed) return Promise.resolve();
  if (signal.aborted) {
    res.destroy();
    return Promise.resolve();
  }
  return new Promise<void>((resolve) => {
    const settle = () => {
      res.off('finish', settle);
      res.off('close', settle);
      res.off('error', settle);
      signal.removeEventListener('abort', onAbort);
      resolve();
    };
    const onAbort = () => {
      res.destroy();
      settle();
    };
    res.on('finish', settle);
    res.on('close', settle);
    res.on('error', settle);
    signal.addEventListener('abort', onAbort);
  });
}

/**
 * Waits until `res` takes more data. Resolves true on `drain`, false when the
 * response closed, failed or the exchange stopped (idle timeout, deadline,
 * bound); `res` is then destroyed. Every listener is removed when one fires.
 */
function writable(res: ServerResponse, signal: AbortSignal): Promise<boolean> {
  if (signal.aborted || res.destroyed) {
    res.destroy();
    return Promise.resolve(false);
  }
  return new Promise<boolean>((resolve) => {
    const settle = (ok: boolean) => {
      res.off('drain', onDrain);
      res.off('close', onEnd);
      res.off('error', onEnd);
      signal.removeEventListener('abort', onEnd);
      if (!ok) res.destroy();
      resolve(ok);
    };
    const onDrain = () => settle(true);
    const onEnd = () => settle(false);
    res.on('drain', onDrain);
    res.on('close', onEnd);
    res.on('error', onEnd);
    signal.addEventListener('abort', onEnd);
  });
}
