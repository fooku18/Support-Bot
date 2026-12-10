import type { ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import readline from 'node:readline';
import { errorMessage, type Logger } from '../log.js';
import { SENTINEL_CONTAINER, SENTINEL_IMAGE } from '../protocol.js';
import { cliOutput, type DockerCli } from './cli.js';

/** Events that may have cost the sentinel its container or its image. */
const CONTAINER_ACTIONS = new Set(['die', 'stop', 'destroy']);
const IMAGE_ACTIONS = new Set(['delete', 'untag']);
/** Collects a burst of events (a prune) into one restore. */
const DEBOUNCE_MS = 100;
const MAX_RECONNECT_MS = 30_000;
/** An events stream that lived this long was connected; the backoff starts over. */
const CONNECTED_MS = 5_000;

interface DockerEvent {
  Type?: string;
  Action?: string;
  Actor?: { ID?: string };
}

/**
 * The sentinel: an image loaded from the tar the sandbox image ships and a
 * blocking container `support-agent-sentinel` (`--restart unless-stopped`)
 * started from it. Its running container keeps `docker system prune -af`
 * from removing the image, so a healthy store always lists it, and an empty
 * image list at a start is evidence of a lost store. While the daemon runs,
 * `docker events` is watched and a stopped, removed or pruned sentinel is
 * restored within seconds.
 */
export class Sentinel {
  private watching = false;
  private containerId: string | null = null;
  /** Restores that failed in a row; the backoff grows with them. */
  private failures = 0;
  /** No restore runs before this time (after a failure). */
  private retryAt = 0;
  private events: ChildProcess | null = null;
  private reconnectTimer: NodeJS.Timeout | null = null;
  private debounceTimer: NodeJS.Timeout | null = null;
  private reconnectMs: number;
  /** Restores run one at a time. */
  private chain: Promise<void> = Promise.resolve();

  constructor(
    private readonly deps: {
      cli: DockerCli;
      /** The sentinel image tar (`/usr/local/share/sandbox/sentinel.tar`). */
      tar: string;
      /** `docker-initialized`, written once the sentinel image is in the store. */
      initializedMarker: string;
      /** Daemon-owned record of the container it created. */
      identityFile: string;
      /** First wait before `docker events` is run again. */
      reconnectMs: number;
      /**
       * Wait after a failed restore, doubled per failure in a row up to `max`;
       * events in between are taken up by the next try.
       */
      restoreBackoffMs: { first: number; max: number };
      log: Logger;
    },
  ) {
    this.reconnectMs = deps.reconnectMs;
    if (fs.existsSync(deps.identityFile)) {
      const id = fs.readFileSync(deps.identityFile, 'utf8').trim();
      if (/^[a-f0-9]{64}$/.test(id)) this.containerId = id;
    }
  }

  owns(id: string): boolean {
    return id === this.containerId;
  }

  /** Remove only the container we created, even if it was renamed. */
  async discard(listed: string[]): Promise<void> {
    if (this.containerId !== null && listed.includes(this.containerId)) {
      const removed = await this.deps.cli.run(['rm', '--force', this.containerId]);
      if (removed.code !== 0) throw new Error(`sentinel removal failed: ${cliOutput(removed)}`);
    }
    this.containerId = null;
    fs.rmSync(this.deps.identityFile, { force: true });
  }

  /** Keep the shipped image and a daemon-created container in the store. */
  async ensure(): Promise<void> {
    const { cli, log } = this.deps;
    const ids = fs.readFileSync(`${this.deps.tar}.id`, 'utf8').trim().split('\n');
    if (ids.some((id) => !/^sha256:[a-f0-9]{64}$/.test(id)))
      throw new Error('invalid shipped sentinel image ID');
    const tagged = async () => {
      const result = await cli.run(['image', 'inspect', '--format', '{{.Id}}', SENTINEL_IMAGE]);
      const id = result.stdout.trim();
      return result.code === 0 && ids.includes(id) ? id : null;
    };
    let image = await tagged();
    if (image === null) {
      const load = await cli.run(['load', '--quiet', '--input', this.deps.tar]);
      if (load.code !== 0) throw new Error(`sentinel load failed: ${cliOutput(load)}`);
      image = await tagged();
      if (image === null) throw new Error('loaded sentinel does not match the shipped image ID');
      log('sentinel-loaded', { image: SENTINEL_IMAGE });
    }
    if (!fs.existsSync(this.deps.initializedMarker)) {
      fs.writeFileSync(this.deps.initializedMarker, `${new Date().toISOString()}\n`);
      log('docker-initialized', {});
    }
    const listed = await cli.run(['ps', '--all', '--no-trunc', '--format', '{{.ID}} {{.Names}}']);
    if (listed.code !== 0) throw new Error(`sentinel listing failed: ${cliOutput(listed)}`);
    const rows = listed.stdout
      .trim()
      .split('\n')
      .map((row) => row.split(' '));
    const oldId = this.containerId;
    if (oldId !== null && rows.some(([id]) => id === oldId)) {
      const inspect = await cli.run([
        'container',
        'inspect',
        '--format',
        '{{.State.Status}}',
        oldId,
      ]);
      if (inspect.code === 0 && inspect.stdout.trim() === 'running') return;
      // Never start an existing stopped container. Construct a fresh one.
      await this.discard([oldId]);
    }
    // The preferred name is for diagnostics only. Keep a conflicting workload
    // (including its name and files) on suspend, and let Docker name the sentinel.
    const name = rows.some(([id, name]) => name === SENTINEL_CONTAINER && id !== oldId);
    const created = await cli.run([
      'create',
      ...(name ? [] : ['--name', SENTINEL_CONTAINER]),
      '--pull',
      'never',
      '--restart',
      'unless-stopped',
      '--network',
      'none',
      '--read-only',
      image,
    ]);
    const id = created.stdout.trim();
    if (created.code !== 0 || !/^[a-f0-9]{64}$/.test(id))
      throw new Error(`sentinel creation failed: ${cliOutput(created)}`);
    this.containerId = id;
    fs.writeFileSync(this.deps.identityFile, `${id}\n`, { mode: 0o600 });
    const started = await cli.run(['start', id]);
    if (started.code !== 0) throw new Error(`sentinel start failed: ${cliOutput(started)}`);
    log('sentinel-created', { container: id });
  }

  /** Watches `docker events` until `pause`; reconnects whenever the stream ends. */
  watch(): void {
    if (this.watching) return;
    this.watching = true;
    this.reconnectMs = this.deps.reconnectMs;
    // A fresh dockerd deserves a try at once.
    this.failures = 0;
    this.retryAt = 0;
    this.connect();
  }

  /** Ends the watch (before dockerd stops) and waits for a restore in flight. */
  async pause(): Promise<void> {
    this.watching = false;
    for (const timer of [this.reconnectTimer, this.debounceTimer]) {
      if (timer !== null) clearTimeout(timer);
    }
    this.reconnectTimer = null;
    this.debounceTimer = null;
    this.events?.kill('SIGKILL');
    this.events = null;
    await this.chain;
  }

  private connect(): void {
    if (!this.watching) return;
    const started = Date.now();
    const child = this.deps.cli.stream(['events', '--format', '{{json .}}']);
    this.events = child;
    child.on('error', () => undefined);
    readline.createInterface({ input: child.stdout! }).on('line', (line) => {
      if (this.events === child && this.relevant(line)) this.schedule();
    });
    child.on('exit', (code) => {
      if (this.events !== child) return;
      this.events = null;
      if (!this.watching) return;
      if (Date.now() - started >= CONNECTED_MS) this.reconnectMs = this.deps.reconnectMs;
      this.deps.log('docker-events-ended', { exitCode: code, retryMs: this.reconnectMs });
      this.reconnectTimer = setTimeout(() => {
        this.reconnectTimer = null;
        this.connect();
      }, this.reconnectMs);
      this.reconnectMs = Math.min(this.reconnectMs * 2, MAX_RECONNECT_MS);
    });
    // Whatever happened while no stream was open (a dockerd restart, a prune) is looked at now.
    this.schedule();
  }

  private relevant(line: string): boolean {
    let event: DockerEvent;
    try {
      event = JSON.parse(line) as DockerEvent;
    } catch {
      return false;
    }
    if (event.Type === 'container') {
      return event.Actor?.ID === this.containerId && CONTAINER_ACTIONS.has(event.Action ?? '');
    }
    return event.Type === 'image' && IMAGE_ACTIONS.has(event.Action ?? '');
  }

  private schedule(delayMs = DEBOUNCE_MS): void {
    if (!this.watching || this.debounceTimer !== null) return;
    const wait = Math.max(delayMs, this.retryAt - Date.now());
    this.debounceTimer = setTimeout(() => {
      this.debounceTimer = null;
      this.chain = this.chain.then(() => this.restore());
    }, wait);
  }

  /**
   * One restore. A sentinel that keeps failing (a container that won't
   * start emits the very events that schedule the next restore) is tried
   * again with a growing backoff instead of several times a second.
   */
  private async restore(): Promise<void> {
    if (!this.watching) return;
    // Scheduled before the last failure (by its own events): wait for the backoff.
    if (Date.now() < this.retryAt) {
      this.schedule(this.retryAt - Date.now());
      return;
    }
    try {
      await this.ensure();
      if (this.failures > 0) this.deps.log('sentinel-restored', { attempts: this.failures + 1 });
      this.failures = 0;
      this.retryAt = 0;
    } catch (err) {
      this.failures += 1;
      const { first, max } = this.deps.restoreBackoffMs;
      const retryMs = Math.min(first * 2 ** Math.min(this.failures - 1, 30), max);
      this.retryAt = Date.now() + retryMs;
      this.deps.log('sentinel-restore-failed', {
        error: errorMessage(err),
        attempt: this.failures,
        retryMs,
      });
      this.schedule(retryMs);
    }
  }
}
