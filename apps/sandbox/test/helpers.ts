import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { vi } from 'vitest';
import {
  buildTreeManifest,
  encodeTreeStream,
  type TreeManifest,
} from '../../tree-transfer/src/transfer.js';
import { startDaemon, type Daemon, type DaemonOptions } from '../src/daemon.js';
import { nodeResetFs } from '../src/docker/reset.js';
import {
  SANDBOX_TREE_POLICY,
  SANDBOX_VIDEO_MAX_BYTES,
  SENTINEL_IMAGE,
  SENTINEL_LABEL,
  TREE_MEDIA_TYPE,
} from '../src/protocol.js';
import type { Browser } from '../src/screenshot.js';
import type { Settings } from '../src/settings.js';

export const TOKEN = 'test-token-0123456789abcdef0123456789';

/** The fake dockerd (with its engine) and the fake Docker CLI; see their headers. */
const FAKES = path.join(path.dirname(fileURLToPath(import.meta.url)), 'fakes');

/** The image the fake sentinel tar loads (the fake `docker load` reads it as JSON). */
export const SENTINEL_ID = `sha256:${'5e'.repeat(32)}`;

/** The fake engine's store (`test/fakes/dockerd.mjs`). */
export interface FakeImage {
  id: string;
  tags: string[];
  labels?: Record<string, string> | null;
  fault?: 'snapshot' | 'flaky' | 'vanish' | 'enospc' | 'mount' | 'content';
}
export interface FakeContainer {
  id: string;
  name: string | null;
  image: string;
  restart: string;
  running: boolean;
  userStopped: boolean;
  broken?: boolean;
}
export interface FakeEngine {
  images: FakeImage[];
  containers: FakeContainer[];
  seq: number;
}

export type StartOverrides = Partial<Omit<DaemonOptions, 'settings' | 'docker'>> & {
  settings?: Partial<Settings>;
  docker?: Partial<DaemonOptions['docker']>;
};

export interface Harness {
  root: string;
  workspace: string;
  record: string;
  /** The fake mount table the reset reads (empty unless a test fills it). */
  mountInfo: string;
  /** argv[0] of a "leftover containerd" the reset kills. */
  leftoverName: string;
  /** The container's termination message. */
  terminationLog: string;
  lines: Array<Record<string, unknown>>;
  /** Starts a daemon on this harness's workspace (again, for a resume). */
  start(overrides?: StartOverrides): Promise<Daemon>;
  /** The options `start` passes. */
  options(overrides?: StartOverrides): DaemonOptions;
  starts(): Array<{
    args: string[];
    env: Record<string, string>;
    kvDbPresent: boolean;
    pid: number;
    dataRootEntries: string[] | null;
  }>;
  /** Runs the fake Docker CLI against the running fake dockerd, as a command would. */
  cli(...args: string[]): { code: number | null; stdout: string; stderr: string };
  /** The fake engine's store (persisted atomically on every change). */
  engine(): FakeEngine;
  /** Edits the store; only while no fake dockerd runs on it. */
  damage(edit: (engine: FakeEngine) => void): void;
  /** Every Docker CLI call the fake dockerd answered, with its dockerd start number. */
  cliCalls(): Array<{ start: number; args: string[] }>;
  /** Removes the clean-stop marker: the previous daemon "died". */
  unclean(): void;
  /** The event names of the daemon's log lines. */
  events(): string[];
}

const harnesses: Array<{ root: string; daemons: Daemon[] }> = [];

/** Stops every daemon a test started and removes its temp directory. */
export async function cleanupHarnesses(): Promise<void> {
  for (const entry of harnesses.splice(0)) {
    for (const daemon of entry.daemons) await daemon.shutdown();
    fs.rmSync(entry.root, { recursive: true, force: true });
  }
}

/**
 * A browser without Chromium: the screenshot is the bytes `png of <url>`; a
 * recording writes `webm of <url>` (a URL containing `huge` records one byte
 * more than a video may have).
 */
export const fakeBrowser: Browser = {
  async screenshot(job) {
    return { png: Buffer.from(`png of ${job.url}`), consoleErrors: [] };
  },
  async record(job, dir) {
    const webm = path.join(dir, 'page.webm');
    fs.writeFileSync(
      webm,
      job.url.includes('huge')
        ? Buffer.alloc(SANDBOX_VIDEO_MAX_BYTES + 1)
        : `webm of ${job.url} for ${job.seconds} s`,
    );
    // A page under `/slow` took 7 s to load; any other 1.25 s.
    const loadMs = job.url.includes('/slow') ? 7000 : 1250;
    return { webm, loadMs, consoleErrors: ['an error'] };
  },
};

/** The fake browser taking 300 ms per screenshot and recording, long enough for keep-alive lines. */
export const slowBrowser: Browser = {
  async screenshot(job) {
    await new Promise((resolve) => setTimeout(resolve, 300));
    return fakeBrowser.screenshot(job);
  },
  async record(job, dir) {
    await new Promise((resolve) => setTimeout(resolve, 300));
    return fakeBrowser.record(job, dir);
  },
};

export function harness(scenario = 'ok'): Harness {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'sbx-'));
  const workspace = path.join(root, 'ws');
  const record = path.join(root, 'record');
  fs.mkdirSync(record);
  const socket = path.join(root, 'docker.sock');
  const dockerd = path.join(root, 'dockerd');
  fs.writeFileSync(
    dockerd,
    `#!/bin/sh\nexec "${process.execPath}" "${FAKES}/dockerd.mjs" "${record}" "${scenario}" "$@"\n`,
    { mode: 0o755 },
  );
  const dockerCli = path.join(root, 'real-docker');
  fs.writeFileSync(
    dockerCli,
    `#!/bin/sh\nexec "${process.execPath}" "${FAKES}/docker.mjs" "${socket}" "${record}" "$@"\n`,
    { mode: 0o755 },
  );
  const sentinelTar = path.join(root, 'sentinel.tar');
  fs.writeFileSync(
    sentinelTar,
    JSON.stringify({ id: SENTINEL_ID, tags: [SENTINEL_IMAGE], labels: { [SENTINEL_LABEL]: '1' } }),
  );
  fs.writeFileSync(`${sentinelTar}.id`, `${SENTINEL_ID}\n`);
  // A fake ffmpeg: records its arguments, copies its input to its output
  // (the last argument); fails while `<record>/ffmpeg-fails` exists.
  const ffmpeg = path.join(root, 'ffmpeg');
  fs.writeFileSync(
    ffmpeg,
    `#!/bin/sh\nprintf '%s\\n' "$@" > "${record}/ffmpeg-args"\n` +
      `if [ -e "${record}/ffmpeg-fails" ]; then echo 'Invalid data found when processing input' >&2; exit 1; fi\n` +
      `in=; out=; while [ "$#" -gt 0 ]; do [ "$1" = -i ] && in=$2; out=$1; shift; done\n` +
      `cp "$in" "$out"\n`,
    { mode: 0o755 },
  );
  // A fake ffprobe: records its arguments and prints the length the fake
  // ffmpeg was asked for (`-t`), or `<record>/ffprobe-duration` if it exists;
  // fails while `<record>/ffprobe-fails` exists.
  const ffprobe = path.join(root, 'ffprobe');
  fs.writeFileSync(
    ffprobe,
    `#!/bin/sh\nprintf '%s\\n' "$@" > "${record}/ffprobe-args"\n` +
      `if [ -e "${record}/ffprobe-fails" ]; then echo 'moov atom not found' >&2; exit 1; fi\n` +
      `if [ -e "${record}/ffprobe-duration" ]; then cat "${record}/ffprobe-duration"; exit 0; fi\n` +
      `awk 'take { print $0 ".000000"; exit } $0 == "-t" { take = 1 }' "${record}/ffmpeg-args"\n`,
    { mode: 0o755 },
  );
  const ip = path.join(root, 'ip');
  fs.writeFileSync(ip, `#!/bin/sh\necho "$@" >> "${record}/ip.log"\n`, { mode: 0o755 });
  const engineFile = path.join(workspace, 'docker', 'fake-engine.json');
  // The reset's view of the system: an empty mount table and a umount that drops the line.
  const mountInfo = path.join(root, 'mountinfo');
  fs.writeFileSync(mountInfo, '');
  const umount = path.join(root, 'umount');
  fs.writeFileSync(
    umount,
    `#!/bin/sh\necho "$@" >> "${record}/umount.log"\n` +
      `awk -v mp="$2" '$5 != mp' "${mountInfo}" > "${mountInfo}.new" && mv "${mountInfo}.new" "${mountInfo}"\n`,
    { mode: 0o755 },
  );
  const leftoverName = `fake-containerd-${path.basename(root)}`;
  const entry = { root, daemons: [] as Daemon[] };
  harnesses.push(entry);
  const lines: Array<Record<string, unknown>> = [];
  const options = (overrides: StartOverrides = {}): DaemonOptions => {
    const { settings: settingOverrides, docker: dockerOverrides, ...rest } = overrides;
    return {
      settings: {
        token: TOKEN,
        workspace,
        port: 0,
        revision: 'rev-test',
        proxy: { http: null, https: null, no: null },
        path: process.env.PATH ?? '/usr/bin:/bin',
        sentinelTar,
        ...settingOverrides,
      },
      runAs: null,
      host: '127.0.0.1',
      registryConfig: path.join(root, 'registry', 'config.json'),
      registryCaSource: path.join(root, 'registry', 'certs.d'),
      dockerCertsDir: path.join(root, 'docker-certs.d'),
      shimDir: path.join(root, 'shim'),
      docker: {
        binary: dockerd,
        cli: dockerCli,
        ipBinary: ip,
        socketPath: socket,
        readyTimeoutMs: 3000,
        stopTimeoutMs: 2000,
        cliTimeoutMs: 10_000,
        eventsReconnectMs: 100,
        sentinelBackoffMs: { first: 100, max: 400 },
        terminationLog: path.join(root, 'termination-log'),
        mountInfo,
        umount,
        leftoverNames: [leftoverName],
        deleteRetryDelayMs: 20,
        resetFs: nodeResetFs,
        ...dockerOverrides,
      },
      keepAliveIntervalMs: 50,
      killGraceMs: 300,
      browser: () => fakeBrowser,
      ffmpeg,
      ffprobe,
      log: (event, fields = {}) => lines.push({ event, ...fields }),
      ...rest,
    };
  };
  return {
    root,
    workspace,
    record,
    mountInfo,
    leftoverName,
    terminationLog: path.join(root, 'termination-log'),
    lines,
    options,
    async start(overrides = {}) {
      const daemon = await startDaemon(options(overrides));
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
    cli(...args) {
      const result = spawnSync(dockerCli, args, { encoding: 'utf8' });
      return { code: result.status, stdout: result.stdout, stderr: result.stderr };
    },
    engine() {
      return JSON.parse(fs.readFileSync(engineFile, 'utf8')) as FakeEngine;
    },
    damage(edit) {
      const engine: FakeEngine = fs.existsSync(engineFile)
        ? (JSON.parse(fs.readFileSync(engineFile, 'utf8')) as FakeEngine)
        : { images: [], containers: [], seq: 0 };
      edit(engine);
      fs.mkdirSync(path.dirname(engineFile), { recursive: true });
      // Atomic like the fake's own save, so no reader ever sees half a store.
      fs.writeFileSync(`${engineFile}.tmp`, JSON.stringify(engine, null, 1));
      fs.renameSync(`${engineFile}.tmp`, engineFile);
    },
    cliCalls() {
      const file = path.join(record, 'cli.log');
      if (!fs.existsSync(file)) return [];
      return fs
        .readFileSync(file, 'utf8')
        .split('\n')
        .filter((line) => line !== '')
        .map((line) => JSON.parse(line) as { start: number; args: string[] });
    },
    unclean() {
      fs.rmSync(path.join(workspace, '.sandbox', 'clean-stop'), { force: true });
    },
    events() {
      return lines.map((line) => String(line.event));
    },
  };
}

/** Polls `check` until it holds (bounded); returns how long it took. */
export async function eventually(
  check: () => boolean | Promise<boolean>,
  timeoutMs = 5000,
): Promise<number> {
  const started = Date.now();
  for (;;) {
    if (await check()) return Date.now() - started;
    if (Date.now() - started > timeoutMs) throw new Error(`not within ${timeoutMs} ms`);
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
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

/**
 * Every entry below `dir`, never through a link: `path/` for a directory,
 * `path -> text` for a link, `path: content` for a file.
 */
export function treeOf(dir: string): string[] {
  const out: string[] = [];
  const walk = (relative: string) => {
    for (const name of fs.readdirSync(path.join(dir, relative)).sort()) {
      const entry = relative === '' ? name : `${relative}/${name}`;
      const full = path.join(dir, entry);
      const stat = fs.lstatSync(full);
      if (stat.isSymbolicLink()) out.push(`${entry} -> ${fs.readlinkSync(full)}`);
      else if (stat.isDirectory()) {
        out.push(`${entry}/`);
        walk(entry);
      } else out.push(`${entry}: ${fs.readFileSync(full, 'utf8')}`);
    }
  };
  walk('');
  return out;
}

type FsMutation = 'renameSync' | 'rmSync' | 'unlinkSync' | 'rmdirSync';

/**
 * A command racing the daemon: the first call of one of `calls` (a spied
 * `fs` function and the index of its path argument) whose path `matches`
 * runs `swap` first, then the call itself. Returns how often it swapped.
 */
export function swapBefore(
  calls: Array<[FsMutation, number]>,
  matches: (target: string) => boolean,
  swap: (target: string) => void,
): () => number {
  let swapped = 0;
  for (const [name, index] of calls) {
    const original = fs[name] as (...args: unknown[]) => unknown;
    vi.spyOn(fs, name).mockImplementation(((...args: unknown[]) => {
      const target = String(args[index]);
      if (swapped === 0 && matches(target)) {
        swapped += 1;
        swap(target);
      }
      return original(...args);
    }) as never);
  }
  return () => swapped;
}

/**
 * Runs `swap` once, right before the listing of the directory `dir` (by its
 * path, or through a `/proc/self/fd/<fd>` that leads to it) after `skip`
 * earlier ones. It hooks Node's fs binding below `fs.readdir`, so it also
 * reaches the listings inside Node's own recursive `fs.promises.rm`, which
 * no spy on `fs` sees. Call `restore` when done.
 */
export function swapBeforeListing(
  dir: string,
  swap: () => void,
  skip = 0,
): { swapped: () => number; restore: () => void } {
  const real = fs.realpathSync(dir);
  const binding = (
    process as unknown as { binding(name: string): Record<string, unknown> }
  ).binding('fs');
  const original = binding.readdir as (...args: unknown[]) => unknown;
  let swapped = 0;
  binding.readdir = function (this: unknown, ...args: unknown[]) {
    if (swapped === 0) {
      const raw = args[0];
      let target = Buffer.isBuffer(raw) ? raw.toString('utf8') : String(raw);
      if (target.startsWith('/proc/self/fd/')) {
        try {
          target = fs.readlinkSync(target);
        } catch {
          // Not a descriptor of this process: not the directory.
        }
      }
      if ((target === dir || target === real) && (skip -= 1) < 0) {
        swapped += 1;
        swap();
      }
    }
    return original.apply(this, args);
  };
  return {
    swapped: () => swapped,
    restore: () => {
      binding.readdir = original;
    },
  };
}
