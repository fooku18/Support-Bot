import fs from 'node:fs';
import path from 'node:path';
import { randomBytes } from 'node:crypto';
import { RequestError } from '../errors.js';
import type { Layout, PreviousStop } from '../layout.js';
import { errorMessage, type Logger } from '../log.js';
import type { DockerCheckResult, DockerCleanupMode, DockerResetStatus } from '../protocol.js';
import { cliOutput, DockerCli } from './cli.js';
import { Dockerd, isNetworkError } from './dockerd.js';
import { checkStore, classifyFailure, DockerUnavailableError, listImages } from './integrity.js';
import {
  asideRoots,
  killLeftovers,
  newAside,
  readRecord,
  removeWithRetries,
  treeBytes,
  unmountUnder,
  writeRecord,
  type ResetFs,
  type ResetRecord,
} from './reset.js';
import { Sentinel } from './sentinel.js';
import { DockerStartError, type DockerReport, type DockerSupervisor } from './supervisor.js';

/** dockerd refused the kept volumes themselves: its error names the volume store. */
const VOLUME_STORE_RE = /volume store|volumes\/metadata\.db/i;
/** A container's termination message is at most 4096 bytes. */
const TERMINATION_MESSAGE_BYTES = 4000;

/** Writes the container's termination message (bounded); a failed write is only logged. */
export function writeTerminationMessage(file: string, message: string, log: Logger): void {
  try {
    fs.writeFileSync(file, message.slice(0, TERMINATION_MESSAGE_BYTES));
  } catch (err) {
    log('termination-log-failed', { error: errorMessage(err) });
  }
}

export interface DockerStoreOptions {
  /** The dockerd binary (tests: a fake). */
  binary: string;
  /** The real Docker CLI, for the daemon's own calls and behind the command shim. */
  cli: string;
  /** The `ip` binary for `ip link delete docker0`. */
  ipBinary: string;
  /** The API socket (`/var/run/docker.sock`, where every client looks). */
  socketPath: string;
  /** The socket's group (`--group`), so the command account can use it; null: dockerd's default. */
  socketGroup: number | null;
  /** dockerd's whole environment: `PATH`, the proxy variables, `DOCKER_CONFIG`. */
  env: Record<string, string>;
  /** The sentinel image tar the sandbox image ships. */
  sentinelTar: string;
  readyTimeoutMs: number;
  stopTimeoutMs: number;
  /** Bound of one Docker CLI call of the daemon. */
  cliTimeoutMs: number;
  /** First wait before a lost `docker events` stream is opened again. */
  eventsReconnectMs: number;
  /** Backoff of a failing sentinel restore: the first wait, doubled up to `max`. */
  sentinelBackoffMs: { first: number; max: number };
  /** The container's termination message (`/dev/termination-log`). */
  terminationLog: string;
  /** The mount table the reset unmounts from (`/proc/self/mountinfo`). */
  mountInfo: string;
  /** The `umount` binary (`umount -l`). */
  umount: string;
  /** argv[0] names of the processes a killed dockerd leaves behind. */
  leftoverNames: readonly string[];
  /** Wait between the tries of the aside root's delete. */
  deleteRetryDelayMs: number;
  /** The reset's file operations. */
  resetFs: ResetFs;
  /** A reset while listening failed: the daemon must exit (the termination message is written). */
  onFatal: (err: Error) => void;
  layout: Layout;
  log: Logger;
}

/** A reset that failed; the daemon exits with `docker-reset-failed: <reason>`. */
export class DockerResetFailedError extends DockerStartError {
  constructor(readonly reason: string) {
    super(`docker-reset-failed: ${reason}`);
    this.name = 'DockerResetFailedError';
  }
}

/**
 * dockerd and the health of its store on the claim: the integrity check
 * after an unclean stop, the empty-store suspicion, the data-root reset, the
 * sentinel at every healthy start and its watch while the daemon runs.
 */
export class DockerStore implements DockerSupervisor {
  private readonly dockerd: Dockerd;
  private readonly sentinel: Sentinel;
  private readonly cli: DockerCli;
  private stopping = false;
  private cleaning = false;
  private listening = false;
  /** A reset is between its record and its fresh dockerd. */
  private resetting = false;
  /** The persisted reset, as last written; null when there is none. */
  private record: ResetRecord | null = null;
  private dockerStateReset = false;
  private volumesReset = false;
  /** The background delete of the aside roots, when one runs. */
  private deletion: Promise<void> | null = null;
  /** The last `POST /v1/docker/reset`. */
  private resetJob: { id: string; status: DockerResetStatus } | null = null;

  constructor(private readonly options: DockerStoreOptions) {
    const { layout, log } = options;
    this.dockerd = new Dockerd({
      binary: options.binary,
      ipBinary: options.ipBinary,
      dataRoot: layout.dockerRoot,
      socketPath: options.socketPath,
      socketGroup: options.socketGroup,
      env: options.env,
      logFile: layout.dockerdLog,
      readyTimeoutMs: options.readyTimeoutMs,
      stopTimeoutMs: options.stopTimeoutMs,
      log,
    });
    const cli = (this.cli = new DockerCli({
      binary: options.cli,
      socketPath: options.socketPath,
      env: { PATH: options.env.PATH ?? '', DOCKER_CONFIG: layout.dockerCliConfig },
      timeoutMs: options.cliTimeoutMs,
    }));
    this.sentinel = new Sentinel({
      cli,
      tar: options.sentinelTar,
      initializedMarker: layout.dockerInitialized,
      identityFile: path.join(layout.state, 'sentinel-id'),
      reconnectMs: options.eventsReconnectMs,
      restoreBackoffMs: options.sentinelBackoffMs,
      log,
    });
  }

  /**
   * An existing reset record is finished first (a `requested` or `moved`
   * one before listening; the delete of a later phase after it). Then
   * dockerd starts; a start failure other than a network error, `ENOSPC` or
   * a mount error resets the root, and so does a failed integrity check. A
   * reset runs at most once per start: a failed one exits the daemon.
   */
  async start(previous: PreviousStop): Promise<void> {
    const { layout, log } = this.options;
    this.record = readRecord(layout.dockerResetRecord, layout.dockerRoot, log);
    if (this.record?.phase === 'requested' || this.record?.phase === 'moved') {
      log('docker-reset-resumed', { phase: this.record.phase, aside: this.record.aside });
      await this.completeReset(this.record);
      return;
    }
    try {
      await this.dockerd.start();
    } catch (err) {
      if (!(err instanceof DockerStartError) || isNetworkError(err.output)) throw err;
      const kind = classifyFailure(err.output);
      if (kind === 'ENOSPC' || kind === 'mount') {
        log('dockerd-start-failed-without-reset', { reason: kind });
        throw err;
      }
      await this.requestReset(`dockerd failed to start: ${err.message}`);
      return;
    }
    if (fs.existsSync(layout.dockerInitialized)) {
      const failed = await this.inspectInitializedRoot(previous);
      if (failed !== null) {
        await this.requestReset(`integrity check failed: ${failed}`);
        return;
      }
    }
    await this.ensureSentinel();
  }

  /**
   * Before the sentinel load, on a root that held the sentinel before (a
   * brand-new claim is never looked at): after an unclean stop the
   * integrity check, and on every start the suspicion of an empty store. A
   * healthy store always lists the sentinel, which its running container
   * protects, so an empty list means a total prune or a lost store (a
   * truncated `meta.db` starts "healthy" with no images). It is only a
   * suspicion: the marker makes `POST /v1/docker/check` fail, and only a
   * reset removes it. Returns the reason of a check that calls for a reset.
   */
  private async inspectInitializedRoot(previous: PreviousStop): Promise<string | null> {
    const { log, layout } = this.options;
    let images: string[];
    try {
      images = await listImages(this.cli);
    } catch (err) {
      log('docker-list-failed', { error: errorMessage(err) });
      return null;
    }
    if (previous === 'unclean') {
      const result = await checkStore(this.cli, log, images);
      log('docker-check', { ...result, images: images.length, at: 'start' });
      if (result.reason?.startsWith('image:') === true) return result.reason;
    }
    if (images.length === 0 && !fs.existsSync(layout.storeSuspect)) {
      fs.writeFileSync(layout.storeSuspect, `${new Date().toISOString()}\n`);
      log('docker-store-suspect', {});
    }
    return null;
  }

  /**
   * A sentinel that can't be had (a full volume) doesn't stop the start:
   * the agent may still free space, and the watch tries again.
   */
  private async ensureSentinel(): Promise<void> {
    try {
      await this.sentinel.ensure();
    } catch (err) {
      this.options.log('sentinel-failed', { error: errorMessage(err) });
    }
  }

  /**
   * Starts a reset: the `requested` record is written, then
   * `docker-initialized` and `store-suspect` are deleted (a kill in between
   * leaves the record, which the next start finishes).
   */
  private async requestReset(reason: string): Promise<void> {
    const { layout, log } = this.options;
    // An older record's aside root (being deleted) becomes a stray, deleted the same way.
    const record: ResetRecord = {
      phase: 'requested',
      aside: newAside(layout.dockerRoot),
      volumesRefused: false,
      asideBytes: 0,
      reason: reason.slice(0, 2000),
      requestedAt: new Date().toISOString(),
    };
    this.save(record);
    fs.rmSync(layout.dockerInitialized, { force: true });
    fs.rmSync(layout.storeSuspect, { force: true });
    log('docker-reset-requested', { reason: record.reason, aside: record.aside });
    await this.completeReset(record);
  }

  private save(record: ResetRecord): void {
    writeRecord(this.options.layout.dockerResetRecord, record);
    this.record = record;
  }

  private current(): ResetRecord {
    if (this.record === null) throw new Error('no reset record');
    return this.record;
  }

  /**
   * The reset from wherever its record says it stopped: dockerd stopped,
   * leftovers killed, mounts under the root lazily unmounted, the root
   * renamed aside (checked), its `volumes/` moved back into the fresh root
   * (checked), the record `moved`, dockerd started on the fresh root (if it
   * refuses the kept volumes, they go back under the aside root and it
   * starts again), the sentinel loaded. The aside root is deleted in the
   * background once the daemon listens.
   */
  private async completeReset(record: ResetRecord): Promise<void> {
    const { layout, log } = this.options;
    const root = layout.dockerRoot;
    this.resetting = true;
    try {
      // A kill between the record and the markers' delete left them.
      fs.rmSync(layout.dockerInitialized, { force: true });
      fs.rmSync(layout.storeSuspect, { force: true });
      if (record.phase === 'requested' && !fs.existsSync(record.aside)) {
        await this.dockerd.stop();
        await killLeftovers(this.options.leftoverNames, log);
        await unmountUnder(root, { ...this.options, log });
        if (fs.existsSync(root)) {
          try {
            await this.options.resetFs.rename(root, record.aside);
          } catch (err) {
            return await this.fail(record, `the rename of ${root} failed: ${errorMessage(err)}`);
          }
          // A busy mount once made `mv` fail silently: the rename is checked, never assumed.
          if (fs.existsSync(root) || !fs.existsSync(record.aside)) {
            return await this.fail(record, `${root} is still in place after its rename`);
          }
          log('docker-root-moved', { aside: record.aside });
        }
      }
      fs.mkdirSync(root, { recursive: true });
      await this.restoreVolumes(record);
      // Each step saves the record it leaves; go on from the latest.
      this.save({ ...this.current(), phase: 'moved' });
      await this.startFresh(this.current());
      this.dockerStateReset = true;
      this.volumesReset = this.current().volumesRefused;
      log('docker-reset-done', { volumesReset: this.volumesReset });
      await this.ensureSentinel();
      if (this.listening) this.deleteAside();
    } finally {
      this.resetting = false;
    }
  }

  /**
   * Named volumes (`node_modules`) survive a reset: the aside root's
   * `volumes/` is renamed back into the fresh root, checked like the root's
   * rename. If that fails the reset goes on without them (`volumesReset`).
   */
  private async restoreVolumes(record: ResetRecord): Promise<void> {
    const kept = path.join(record.aside, 'volumes');
    const fresh = path.join(this.options.layout.dockerRoot, 'volumes');
    if (record.volumesRefused || !fs.existsSync(kept)) return;
    let error: string | null = null;
    if (fs.existsSync(fresh)) error = `${fresh} exists already`;
    else {
      try {
        await this.options.resetFs.rename(kept, fresh);
      } catch (err) {
        error = errorMessage(err);
      }
    }
    if (error === null && (!fs.existsSync(fresh) || fs.existsSync(kept))) {
      error = `${kept} is still in place after its rename`;
    }
    if (error !== null) {
      this.options.log('docker-volumes-not-kept', { error });
      this.save({ ...record, volumesRefused: true });
      return;
    }
    this.options.log('docker-volumes-kept', {});
  }

  /** dockerd on the fresh root, with the fallback for refused volumes. */
  private async startFresh(record: ResetRecord): Promise<void> {
    const fresh = path.join(this.options.layout.dockerRoot, 'volumes');
    try {
      await this.dockerd.start();
      return;
    } catch (err) {
      if (!(err instanceof DockerStartError)) throw err;
      const keptVolumes = !record.volumesRefused && fs.existsSync(fresh);
      if (!keptVolumes || !VOLUME_STORE_RE.test(err.output)) {
        return await this.fail(record, `dockerd failed on the fresh root: ${err.message}`);
      }
      this.options.log('docker-volumes-refused', { error: err.output.slice(-500) });
    }
    fs.mkdirSync(record.aside, { recursive: true });
    let target = path.join(record.aside, 'volumes');
    if (fs.existsSync(target)) target = `${target}-refused-${Date.now()}`;
    try {
      await this.options.resetFs.rename(fresh, target);
    } catch (err) {
      return await this.fail(record, `the refused volumes stayed in place: ${errorMessage(err)}`);
    }
    if (fs.existsSync(fresh)) {
      return await this.fail(record, 'the refused volumes stayed in place');
    }
    const refused = { ...record, volumesRefused: true };
    this.save(refused);
    try {
      await this.dockerd.start();
    } catch (err) {
      if (!(err instanceof DockerStartError)) throw err;
      await this.fail(refused, `dockerd failed on the fresh root: ${err.message}`);
    }
  }

  /**
   * A failed reset is never retried on the same root in this start: the
   * record goes back to `requested` (the next start runs it before
   * listening), the termination message names it and the daemon exits.
   */
  private async fail(record: ResetRecord, reason: string): Promise<never> {
    const { log } = this.options;
    this.save({ ...record, phase: 'requested' });
    log('docker-reset-failed', { reason });
    writeTerminationMessage(this.options.terminationLog, `docker-reset-failed: ${reason}`, log);
    await this.dockerd.stop();
    throw new DockerResetFailedError(reason);
  }

  /**
   * Deletes the record's aside root (phase `deleting`; on failure
   * `deleteFailed` with the bytes left) and any stray `docker.aside-*`,
   * in the background. A stop leaves the record for the next start.
   */
  private deleteAside(): void {
    const work = async () => {
      const { layout, log } = this.options;
      const removal = {
        fs: this.options.resetFs,
        retryDelayMs: this.options.deleteRetryDelayMs,
        stopped: () => this.stopping,
        log,
      };
      const record = this.record;
      if (record !== null && record.phase !== 'requested') {
        this.save({ ...record, phase: 'deleting' });
        const started = Date.now();
        const gone = await removeWithRetries(record.aside, removal);
        // A stop leaves the record for the next start; a newer reset owns the record now.
        if (this.stopping || this.record?.aside !== record.aside) return;
        if (gone) {
          fs.rmSync(layout.dockerResetRecord, { force: true });
          this.record = null;
          log('docker-aside-deleted', { aside: record.aside, ms: Date.now() - started });
        } else {
          const asideBytes = await treeBytes(record.aside);
          this.save({ ...record, phase: 'deleteFailed', asideBytes });
          log('docker-aside-delete-failed', { aside: record.aside, asideBytes });
        }
      }
      for (const stray of asideRoots(layout.dockerRoot)) {
        if (this.stopping || stray === this.record?.aside) continue;
        if (await removeWithRetries(stray, removal)) log('docker-aside-deleted', { aside: stray });
      }
    };
    const previous = this.deletion ?? Promise.resolve();
    this.deletion = previous.then(work).catch((err: unknown) => {
      this.options.log('docker-aside-delete-error', { error: errorMessage(err) });
    });
  }

  /**
   * Static lifecycle cleanup through the real CLI, protected config and local
   * socket. Containers are matched by ID, never by name: a workload that took
   * the sentinel's name is stopped or removed like any other. The sentinel's
   * repair pauses, the daemon's own sentinel goes too (a suspend removes it
   * after the stop) and a fresh one replaces it, so no container a workload
   * could have touched survives as the sentinel. Returns the number of
   * workload containers stopped or removed; commands are refused meanwhile.
   */
  async cleanup(mode: DockerCleanupMode): Promise<number> {
    const refusal = this.commandRefusal();
    if (refusal !== null) throw refusal;
    this.cleaning = true;
    const deadline = Date.now() + 180_000;
    const run = async (args: string[], listing = false): Promise<string> => {
      const timeoutMs = deadline - Date.now();
      if (timeoutMs <= 0) throw new RequestError(503, 'docker-cleanup', 'Docker cleanup timed out');
      const result = await this.cli.run(args, {
        timeoutMs,
        discardStdout: !listing,
        requireCompleteStdout: listing,
      });
      if (result.code !== 0)
        throw new RequestError(
          503,
          'docker-cleanup',
          `docker ${args[0]} failed: ${cliOutput(result)}`,
        );
      return result.stdout;
    };
    const list = async (all: boolean): Promise<string[]> => {
      const ids = (await run(['ps', ...(all ? ['--all'] : []), '--quiet', '--no-trunc'], true))
        .split('\n')
        .filter(Boolean);
      if (ids.some((id) => !/^[0-9a-f]{64}$/.test(id)))
        throw new RequestError(503, 'docker-cleanup', 'Docker returned an invalid container list');
      return ids;
    };
    const reset = mode === 'reset';
    try {
      await this.sentinel.pause();
      const ids = await list(reset);
      const containers = ids.filter((id) => !this.sentinel.owns(id)).length;
      if (ids.length > 0) await run(reset ? ['rm', '--force', ...ids] : ['stop', ...ids]);
      await this.sentinel.discard(reset ? [] : await list(true));
      if (reset) {
        await run(['volume', 'prune', '--all', '--force']);
        await run(['network', 'prune', '--force']);
      }
      if ((await list(reset)).length > 0)
        throw new RequestError(503, 'docker-cleanup', 'containers remain after cleanup');
      await this.ensureSentinel();
      return containers;
    } finally {
      this.cleaning = false;
      if (!this.stopping) this.sentinel.watch();
    }
  }

  /**
   * `POST /v1/docker/check`. Fails without looking while the store is
   * suspect; an unreachable Docker API is a 503, never a failed check.
   */
  async check(): Promise<DockerCheckResult> {
    const { layout, log } = this.options;
    if (fs.existsSync(layout.storeSuspect)) {
      log('docker-check', { ok: false, reason: 'store-suspect', at: 'request' });
      return { ok: false, reason: 'store-suspect' };
    }
    try {
      const result = await checkStore(this.cli, log);
      log('docker-check', { ...result, at: 'request' });
      return result;
    } catch (err) {
      if (err instanceof DockerUnavailableError) {
        throw new RequestError(503, 'docker-unavailable', err.message);
      }
      throw err;
    }
  }

  /**
   * `POST /v1/docker/reset`: refuses commands at once, stops the running
   * ones, then resets; the status stays `running` until the aside root's
   * delete has ended. A failed reset makes the daemon exit (`onFatal`).
   */
  startReset(stopCommands: () => Promise<void>): { id: string } {
    if (this.stopping) throw new RequestError(503, 'stopping', 'the sandbox is stopping');
    if (this.resetJob?.status.running === true || this.commandRefusal() !== null) {
      throw new RequestError(409, 'docker-reset-running', 'a Docker data-root reset is running');
    }
    const status: DockerResetStatus = { running: true, ok: null, error: null };
    const id = `r-${randomBytes(8).toString('hex')}`;
    this.resetJob = { id, status };
    this.resetting = true;
    this.options.log('docker-reset-started', { id });
    void (async () => {
      try {
        await stopCommands();
        await this.sentinel.pause();
        await this.requestReset('requested by the agent');
        this.sentinel.watch();
        await this.deletion;
        Object.assign(status, { running: false, ok: true });
      } catch (err) {
        this.resetting = false;
        Object.assign(status, { running: false, ok: false, error: errorMessage(err) });
        this.options.onFatal(err instanceof Error ? err : new Error(String(err)));
      }
    })();
    return { id };
  }

  resetStatus(): DockerResetStatus {
    return this.resetJob?.status ?? { running: false, ok: null, error: null };
  }

  afterListen(): void {
    this.listening = true;
    this.dockerd.markListening();
    this.sentinel.watch();
    this.deleteAside();
  }

  report(): DockerReport {
    const record = this.record;
    return {
      networkStateReset: this.dockerd.networkStateReset,
      dockerStateReset: this.dockerStateReset,
      dockerReset: record === null ? null : { phase: record.phase, asideBytes: record.asideBytes },
      volumesReset: this.volumesReset,
      dockerStoreSuspect: fs.existsSync(this.options.layout.storeSuspect),
    };
  }

  commandRefusal(): RequestError | null {
    if (this.stopping) return new RequestError(503, 'stopping', 'the sandbox is stopping');
    if (this.cleaning)
      return new RequestError(503, 'docker-cleanup-running', 'container cleanup is running');
    const phase = this.record?.phase ?? null;
    if (this.resetting || (phase !== null && phase !== 'deleteFailed')) {
      return new RequestError(
        503,
        'docker-reset',
        `a Docker data-root reset is in progress (phase ${phase ?? 'requested'}); ` +
          'commands start again once GET /v1/workspace shows dockerReset null or deleteFailed',
      );
    }
    return null;
  }

  async stop(): Promise<boolean> {
    this.stopping = true;
    await this.sentinel.pause();
    return this.dockerd.stop();
  }
}
