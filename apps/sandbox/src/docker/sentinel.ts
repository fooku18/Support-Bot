import type { ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import readline from 'node:readline';
import { errorMessage, type Logger } from '../log.js';
import { SENTINEL_CONTAINER, SENTINEL_IMAGE, SENTINEL_LABEL } from '../protocol.js';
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
  Actor?: { Attributes?: Record<string, string> };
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
  }

  /** Whether the store lists the sentinel image with its label. */
  async imagePresent(): Promise<boolean> {
    const result = await this.deps.cli.run([
      'image',
      'inspect',
      '--format',
      '{{json .Config.Labels}}',
      SENTINEL_IMAGE,
    ]);
    if (result.code !== 0) return false;
    try {
      const labels = JSON.parse(result.stdout.trim()) as Record<string, string> | null;
      return labels !== null && SENTINEL_LABEL in labels;
    } catch {
      return false;
    }
  }

  /**
   * Loads the image if it is missing, then writes `docker-initialized`, then
   * makes sure the container runs. A container that exists but won't start
   * (`RWLayer … is unexpectedly nil` after a damaged store) is removed with
   * `docker rm -f` and created again. Throws when the sentinel can't be had.
   */
  async ensure(): Promise<void> {
    const { cli, log } = this.deps;
    if (!(await this.imagePresent())) {
      const load = await cli.run(['load', '--quiet', '--input', this.deps.tar]);
      if (load.code !== 0) throw new Error(`sentinel load failed: ${cliOutput(load)}`);
      if (!(await this.imagePresent())) {
        throw new Error(`${this.deps.tar} has no ${SENTINEL_IMAGE} labelled ${SENTINEL_LABEL}`);
      }
      log('sentinel-loaded', { image: SENTINEL_IMAGE });
    }
    if (!fs.existsSync(this.deps.initializedMarker)) {
      fs.writeFileSync(this.deps.initializedMarker, `${new Date().toISOString()}\n`);
      log('docker-initialized', {});
    }
    const inspect = await cli.run([
      'container',
      'inspect',
      '--format',
      '{{.State.Status}}',
      SENTINEL_CONTAINER,
    ]);
    const status = inspect.code === 0 ? inspect.stdout.trim() : null;
    // Restarting and paused containers exist and keep the image; dockerd handles them.
    if (status === 'running' || status === 'restarting' || status === 'paused') return;
    if (status !== null) {
      const start = await cli.run(['start', SENTINEL_CONTAINER]);
      if (start.code === 0) {
        log('sentinel-started', { was: status });
        return;
      }
      log('sentinel-start-failed', { was: status, error: cliOutput(start) });
      await cli.run(['rm', '--force', SENTINEL_CONTAINER]);
    }
    const created = await cli.run([
      'run',
      '--detach',
      '--name',
      SENTINEL_CONTAINER,
      '--restart',
      'unless-stopped',
      '--network',
      'none',
      SENTINEL_IMAGE,
    ]);
    if (created.code !== 0) throw new Error(`sentinel container failed: ${cliOutput(created)}`);
    log('sentinel-created', { container: SENTINEL_CONTAINER });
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
      if (this.relevant(line)) this.schedule();
    });
    child.on('exit', (code) => {
      if (this.events === child) this.events = null;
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
      return (
        event.Actor?.Attributes?.name === SENTINEL_CONTAINER &&
        CONTAINER_ACTIONS.has(event.Action ?? '')
      );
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
