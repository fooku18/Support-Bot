import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import {
  buildTreeManifest,
  encodeTreeStream,
  type TreeManifest,
} from '../../tree-transfer/src/transfer.js';
import { startDaemon, type Daemon, type DaemonOptions } from '../src/daemon.js';
import { SANDBOX_TREE_POLICY, TREE_MEDIA_TYPE } from '../src/protocol.js';
import type { Browser } from '../src/screenshot.js';
import type { Settings } from '../src/settings.js';

export const TOKEN = 'test-token-0123456789abcdef0123456789';

/**
 * A fake dockerd: records its arguments and environment per start, answers
 * `GET /_ping` on the `--host` socket, writes network state into the data
 * root (as dockerd does) and stops on SIGTERM. Scenarios: `ok`, `slow`
 * (ready after 500 ms), `docker0-once` (the gVisor bridge error on the first
 * start), `docker0-always`, `fail` (an unrelated error), `never-ready`.
 */
const FAKE_DOCKERD = `
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
const [recordDir, scenario, ...args] = process.argv.slice(2);
const arg = (name) => args[args.indexOf(name) + 1];
const socket = arg('--host').replace('unix://', '');
const dataRoot = arg('--data-root');
const n = fs.readdirSync(recordDir).filter((f) => f.startsWith('start-')).length + 1;
const kvDb = path.join(dataRoot, 'network', 'files', 'local-kv.db');
fs.writeFileSync(
  path.join(recordDir, 'start-' + n + '.json'),
  JSON.stringify({ args, env: process.env, kvDbPresent: fs.existsSync(kvDb) }),
);
if ((scenario === 'docker0-once' && n === 1) || scenario === 'docker0-always') {
  console.error('failed to start daemon: Error initializing network controller: ' +
    'existing interface docker0 is not a bridge');
  process.exit(1);
}
if (scenario === 'fail') {
  console.error('failed to start containerd: timeout waiting for containerd to start');
  process.exit(1);
}
if (scenario === 'never-ready') {
  setInterval(() => undefined, 1000);
} else {
  fs.mkdirSync(path.dirname(kvDb), { recursive: true });
  fs.writeFileSync(kvDb, 'network state');
  setTimeout(() => {
    fs.rmSync(socket, { force: true });
    const server = http.createServer((req, res) => res.end(req.url === '/_ping' ? 'OK' : '{}'));
    server.listen(socket, () => fs.writeFileSync(path.join(recordDir, 'ready-' + n), String(Date.now())));
    process.on('SIGTERM', () => {
      fs.writeFileSync(path.join(recordDir, 'stopped-' + n), 'SIGTERM');
      server.close();
      process.exit(0);
    });
  }, scenario === 'slow' ? 500 : 0);
}
`;

export interface Harness {
  root: string;
  workspace: string;
  record: string;
  lines: Array<Record<string, unknown>>;
  /** Starts a daemon on this harness's workspace (again, for a resume). */
  start(
    overrides?: Partial<Omit<DaemonOptions, 'settings'>> & { settings?: Partial<Settings> },
  ): Promise<Daemon>;
  starts(): Array<{ args: string[]; env: Record<string, string>; kvDbPresent: boolean }>;
}

const harnesses: Array<{ root: string; daemons: Daemon[] }> = [];

/** Stops every daemon a test started and removes its temp directory. */
export async function cleanupHarnesses(): Promise<void> {
  for (const entry of harnesses.splice(0)) {
    for (const daemon of entry.daemons) await daemon.shutdown();
    fs.rmSync(entry.root, { recursive: true, force: true });
  }
}

export const fakeBrowser: Browser = {
  async screenshot(job) {
    await new Promise((resolve) => setTimeout(resolve, 300));
    return { pngB64: Buffer.from(`png of ${job.url}`).toString('base64'), consoleErrors: [] };
  },
};

export function harness(scenario = 'ok'): Harness {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'sbx-'));
  const workspace = path.join(root, 'ws');
  const record = path.join(root, 'record');
  fs.mkdirSync(record);
  const fake = path.join(root, 'fake-dockerd.mjs');
  fs.writeFileSync(fake, FAKE_DOCKERD);
  const dockerd = path.join(root, 'dockerd');
  fs.writeFileSync(
    dockerd,
    `#!/bin/sh\nexec "${process.execPath}" "${fake}" "${record}" "${scenario}" "$@"\n`,
    { mode: 0o755 },
  );
  const ip = path.join(root, 'ip');
  fs.writeFileSync(ip, `#!/bin/sh\necho "$@" >> "${record}/ip.log"\n`, { mode: 0o755 });
  const entry = { root, daemons: [] as Daemon[] };
  harnesses.push(entry);
  const lines: Array<Record<string, unknown>> = [];
  return {
    root,
    workspace,
    record,
    lines,
    async start(overrides = {}) {
      const { settings: settingOverrides, ...rest } = overrides;
      const daemon = await startDaemon({
        settings: {
          token: TOKEN,
          workspace,
          port: 0,
          revision: 'rev-test',
          proxy: { http: null, https: null, no: null },
          path: process.env.PATH ?? '/usr/bin:/bin',
          ...settingOverrides,
        },
        runAs: null,
        host: '127.0.0.1',
        registryConfig: path.join(root, 'registry', 'config.json'),
        docker: {
          binary: dockerd,
          ipBinary: ip,
          socketPath: path.join(root, 'docker.sock'),
          readyTimeoutMs: 3000,
          stopTimeoutMs: 2000,
        },
        keepAliveIntervalMs: 50,
        killGraceMs: 300,
        browser: () => fakeBrowser,
        log: (event, fields = {}) => lines.push({ event, ...fields }),
        ...rest,
      });
      entry.daemons.push(daemon);
      return daemon;
    },
    starts() {
      return fs
        .readdirSync(record)
        .filter((name) => name.startsWith('start-'))
        .sort((a, b) => Number(a.slice(6, -5)) - Number(b.slice(6, -5)))
        .map((name) => JSON.parse(fs.readFileSync(path.join(record, name), 'utf8')));
    },
  };
}

export interface Reply {
  status: number;
  body: unknown;
  text: string;
}

/** One authenticated request (JSON in and out unless `raw` is given). */
export async function call(
  daemon: Daemon,
  method: string,
  route: string,
  options: { json?: unknown; raw?: Buffer; type?: string; token?: string | null } = {},
): Promise<Reply> {
  const headers: Record<string, string> = {};
  if (options.token !== null) headers.authorization = `Bearer ${options.token ?? TOKEN}`;
  let body: Buffer | undefined;
  if (options.json !== undefined) {
    body = Buffer.from(JSON.stringify(options.json));
    headers['content-type'] = 'application/json';
  } else if (options.raw !== undefined) {
    body = options.raw;
    headers['content-type'] = options.type ?? 'application/octet-stream';
  }
  const response = await fetch(`http://127.0.0.1:${daemon.port}${route}`, {
    method,
    headers,
    body,
  });
  const text = await response.text();
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    parsed = null;
  }
  return { status: response.status, body: parsed, text };
}

/** A request sent as is (no URL normalization, unlike fetch); resolves the status. */
export function rawStatus(
  daemon: Daemon,
  method: string,
  route: string,
  body: Buffer,
  type: string,
): Promise<number> {
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        host: '127.0.0.1',
        port: daemon.port,
        method,
        path: route,
        headers: { authorization: `Bearer ${TOKEN}`, 'content-type': type },
      },
      (res) => {
        res.resume();
        resolve(res.statusCode ?? 0);
      },
    );
    req.on('error', reject);
    req.end(body);
  });
}

/** The lines of an NDJSON reply. */
export function ndjsonLines(reply: Reply): unknown[] {
  return reply.text
    .split('\n')
    .filter((line) => line !== '')
    .map((line) => JSON.parse(line));
}

/** The final line of an NDJSON reply. */
export function finalLine(reply: Reply): {
  result?: unknown;
  error?: { code: string; message: string };
} {
  const lines = ndjsonLines(reply);
  return lines[lines.length - 1] as { result?: unknown; error?: { code: string; message: string } };
}

/** A tree-v2 stream of `dir`, in memory. */
export async function encodeTree(dir: string): Promise<{ manifest: TreeManifest; bytes: Buffer }> {
  const manifest = buildTreeManifest(dir, SANDBOX_TREE_POLICY);
  const chunks: Buffer[] = [];
  for await (const chunk of encodeTreeStream(manifest, dir)) chunks.push(Buffer.from(chunk));
  return { manifest, bytes: Buffer.concat(chunks) };
}

/** Uploads `dir` as checkout `slug`; returns the reply. */
export async function upload(daemon: Daemon, slug: string, dir: string): Promise<Reply> {
  const { bytes } = await encodeTree(dir);
  return call(daemon, 'PUT', `/v1/checkouts/${slug}/tree`, { raw: bytes, type: TREE_MEDIA_TYPE });
}

/** Writes files (path → content; a `{ link }` value makes a symbolic link) below `dir`. */
export function writeTree(dir: string, files: Record<string, string | { link: string }>): void {
  for (const [relative, content] of Object.entries(files)) {
    const full = path.join(dir, relative);
    fs.mkdirSync(path.dirname(full), { recursive: true });
    if (typeof content === 'string') fs.writeFileSync(full, content);
    else fs.symlinkSync(content.link, full);
  }
}

/** Polls a process until it has ended; returns its whole output and final status. */
export async function waitProcess(
  daemon: Daemon,
  id: string,
  timeoutMs = 10_000,
): Promise<{ output: string; status: Record<string, unknown> }> {
  let offset = 0;
  let output = '';
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const reply = await call(daemon, 'GET', `/v1/processes/${id}?offset=${offset}`);
    const status = reply.body as Record<string, unknown>;
    output += status.output as string;
    offset = status.nextOffset as number;
    if (status.running === false && (status.output as string) === '') return { output, status };
    if (Date.now() > deadline) throw new Error(`process ${id} still running`);
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
}

/** Starts a command and waits for it. */
export async function run(
  daemon: Daemon,
  request: Record<string, unknown>,
): Promise<{ output: string; status: Record<string, unknown> }> {
  const reply = await call(daemon, 'POST', '/v1/processes', { json: request });
  if (reply.status !== 200) throw new Error(`start failed: ${reply.text}`);
  return waitProcess(daemon, (reply.body as { id: string }).id);
}
