/**
 * A fake sandbox daemon. One server serves every pod under `/pods/<key>/`;
 * the expected token comes from `tokenFor(key)` (the pod's own
 * `SANDBOX_TOKEN` in the simulated API).
 *
 * - `GET /v1/health` and `GET /v1/workspace`, the providers' endpoints, answer
 *   what the test sets per key (`behaviors`, `defaults`).
 * - Protocol 2's file API (`/v1/files/…`), `POST /v1/screenshot`,
 *   `POST /v1/video`, `GET /v1/media/<name>` and
 *   `PUT /v1/compose-overrides/<id>` are the daemon's own routes
 *   (`fileRoutes`, `mediaRoutes`, `composeOverrideRoutes` and `serveRoute`
 *   of `apps/sandbox`) over a
 *   temporary workspace per key (`workspaceDir(key)`): the same paths, link
 *   rules, bounds and error codes. A checkout is any directory the test
 *   creates there (`addCheckout`); the browser and ffmpeg are fakes: a
 *   screenshot is a 1×1 PNG, a video the bytes `mp4 of <url> for <s> s`.
 */
import fs from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { ComposeOverrides } from '../../../../sandbox/src/compose-overrides.js';
import { WorkspaceFiles } from '../../../../sandbox/src/file-api.js';
import { daemonAccount, reservedName, workspaceLayout } from '../../../../sandbox/src/layout.js';
import { Media } from '../../../../sandbox/src/media.js';
import type { Browser } from '../../../../sandbox/src/screenshot.js';
import {
  composeOverrideRoutes,
  fileRoutes,
  mediaRoutes,
  serveRoute,
  type Route,
} from '../../../../sandbox/src/server.js';
import type {
  HealthResponse,
  WorkspaceReport,
} from '../../../src/infrastructure/sandbox/daemon-client.js';
import { SANDBOX_PROTOCOL } from '../../../../sandbox/src/protocol.js';

/** A 1×1 PNG. */
const PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=',
  'base64',
);

const fakeBrowser = (calls: string[]): Browser => ({
  async screenshot(job) {
    calls.push(`screenshot ${job.url}`);
    return { png: PNG, consoleErrors: [] };
  },
  async record(job, dir) {
    calls.push(`video ${job.url}`);
    const webm = path.join(dir, 'page.webm');
    fs.writeFileSync(webm, `mp4 of ${job.url} for ${job.seconds} s`);
    return { webm, loadMs: 500, consoleErrors: [] };
  },
});

export interface DaemonBehavior {
  protocol?: number;
  revision?: string;
  /** Answer `/v1/health` with this status instead. */
  healthStatus?: number;
  /** `digestsPending: true` for this many workspace polls. */
  pendingPolls?: number;
  report?: Partial<WorkspaceReport>;
}

export const SETTLED: WorkspaceReport = {
  freeBytes: 10 * 1024 ** 3,
  networkStateReset: true,
  dockerStateReset: false,
  dockerReset: null,
  volumesReset: false,
  dockerStoreSuspect: false,
  digestsPending: false,
  checkouts: {},
};

export class FakeDaemon {
  readonly behaviors = new Map<string, DaemonBehavior>();
  /** Applies to every key without its own behaviour. */
  defaults: DaemonBehavior = {};
  readonly polls = new Map<string, number>();
  readonly requests: { key: string; path: string; authorized: boolean }[] = [];
  /** Every screenshot and video the fake browser took, as `screenshot <url>` or `video <url>`. */
  readonly browserCalls: string[] = [];
  private server!: http.Server;
  private base = '';
  private root: string | null = null;
  private readonly workspaces = new Map<string, { dir: string; routes: Route[] }>();

  constructor(private readonly tokenFor: (key: string) => string | undefined) {}

  static async start(tokenFor: (key: string) => string | undefined): Promise<FakeDaemon> {
    const daemon = new FakeDaemon(tokenFor);
    daemon.server = http.createServer((req, res) => daemon.handle(req, res));
    await new Promise<void>((resolve) => daemon.server.listen(0, '127.0.0.1', resolve));
    daemon.base = `http://127.0.0.1:${(daemon.server.address() as AddressInfo).port}`;
    return daemon;
  }

  url(key: string) {
    return `${this.base}/pods/${key}/`;
  }

  stop() {
    this.server.closeAllConnections();
    if (this.root !== null) fs.rmSync(this.root, { recursive: true, force: true });
    return new Promise<void>((resolve) => this.server.close(() => resolve()));
  }

  /** The workspace (`/workspace`) of pod `key`, created on first use with its `.media`. */
  workspaceDir(key: string): string {
    return this.workspace(key).dir;
  }

  /** Creates checkout `slug` in pod `key`'s workspace with these files; answers its directory. */
  addCheckout(key: string, slug: string, files: Record<string, string> = {}): string {
    const dir = path.join(this.workspaceDir(key), slug);
    fs.mkdirSync(dir, { recursive: true });
    for (const [name, content] of Object.entries(files)) {
      fs.mkdirSync(path.dirname(path.join(dir, name)), { recursive: true });
      fs.writeFileSync(path.join(dir, name), content);
    }
    return dir;
  }

  private workspace(key: string): { dir: string; routes: Route[] } {
    let entry = this.workspaces.get(key);
    if (entry !== undefined) return entry;
    this.root ??= fs.mkdtempSync(path.join(os.tmpdir(), 'fake-daemon-'));
    const dir = path.join(this.root, key, 'workspace');
    const staging = path.join(this.root, key, 'staging');
    // The workspace and `.sandbox` are the daemon's, 0755: the override store verifies them.
    for (const sub of [dir, staging, path.join(dir, '.media'), path.join(dir, '.sandbox')]) {
      fs.mkdirSync(sub, { recursive: true });
      fs.chmodSync(sub, 0o755);
    }
    // A fake ffmpeg: copies its input (after -i) to its output (the last argument).
    const ffmpeg = path.join(this.root, key, 'ffmpeg');
    fs.writeFileSync(
      ffmpeg,
      '#!/bin/sh\nin=; out=; while [ "$#" -gt 0 ]; do [ "$1" = -i ] && in=$2; out=$1; shift; done\ncp "$in" "$out"\n',
      { mode: 0o755 },
    );
    // A fake ffprobe: the length the fake browser wrote into the "recording" (`for <n> s`).
    const ffprobe = path.join(this.root, key, 'ffprobe');
    fs.writeFileSync(
      ffprobe,
      '#!/bin/sh\nfor f; do :; done\nsed -n \'s/.* for \\([0-9]*\\) s$/\\1.000000/p\' "$f"\n',
      { mode: 0o755 },
    );
    const isCheckout = (slug: string) => {
      if (reservedName(slug) || slug.startsWith('.')) return false;
      try {
        return fs.lstatSync(path.join(dir, slug)).isDirectory();
      } catch {
        return false;
      }
    };
    const files = new WorkspaceFiles({
      root: dir,
      runAs: null,
      hasCheckout: isCheckout,
      checkouts: () => fs.readdirSync(dir).filter(isCheckout).sort(),
    });
    const media = new Media({
      dir: path.join(dir, '.media'),
      staging,
      ffmpeg,
      ffprobe,
      log: () => undefined,
    });
    const shared = { keepAliveIntervalMs: 50, log: () => undefined };
    const routes = [
      ...fileRoutes({ files, ...shared }),
      ...mediaRoutes({ browser: fakeBrowser(this.browserCalls), media, files, ...shared }),
      ...composeOverrideRoutes({
        composeOverrides: new ComposeOverrides({
          layout: workspaceLayout(dir),
          account: daemonAccount(),
          log: () => undefined,
        }),
      }),
    ];
    entry = { dir, routes };
    this.workspaces.set(key, entry);
    return entry;
  }

  private handle(req: http.IncomingMessage, res: http.ServerResponse) {
    const routed =
      /^\/pods\/([^/]+)(\/v1\/(?:files|media|screenshot|video|compose-overrides)(?:[/?].*)?)$/.exec(
        req.url ?? '',
      );
    if (routed) {
      const [, key, rest] = routed as unknown as [string, string, string];
      const expected = this.tokenFor(key);
      this.requests.push({
        key,
        path: rest.split('?')[0]?.slice('/v1/'.length) ?? '',
        authorized: expected !== undefined && req.headers.authorization === `Bearer ${expected}`,
      });
      req.url = rest;
      // An unknown key has no token: a random one refuses every request.
      const token = expected ?? `no-token-${Math.random()}`;
      void serveRoute({ token, log: () => undefined }, this.workspace(key).routes, req, res);
      return;
    }
    const match = /^\/pods\/([^/]+)\/v1\/(health|workspace)$/.exec(req.url ?? '');
    const send = (status: number, body: unknown) => {
      res.writeHead(status, { 'content-type': 'application/json' });
      res.end(JSON.stringify(body));
    };
    if (!match) return send(404, { error: { code: 'not_found', message: 'no route' } });
    const [, key, endpoint] = match as unknown as [string, string, string];
    const expected = this.tokenFor(key);
    const authorized = expected !== undefined && req.headers.authorization === `Bearer ${expected}`;
    this.requests.push({ key, path: endpoint, authorized });
    if (!authorized) return send(401, { error: { code: 'unauthorized', message: 'token' } });
    const behavior = { ...this.defaults, ...this.behaviors.get(key) };
    if (endpoint === 'health') {
      if (behavior.healthStatus)
        return send(behavior.healthStatus, { error: { code: 'x', message: 'x' } });
      const health: HealthResponse = {
        protocol: behavior.protocol ?? SANDBOX_PROTOCOL,
        version: '0.1.0',
        revision: behavior.revision ?? 'rev-a',
      };
      return send(200, health);
    }
    const polls = (this.polls.get(key) ?? 0) + 1;
    this.polls.set(key, polls);
    const pending = polls <= (behavior.pendingPolls ?? 0);
    return send(200, {
      ...SETTLED,
      ...behavior.report,
      ...(pending ? { digestsPending: true } : {}),
    });
  }
}
