import fs from 'node:fs';
import type { Layout, PreviousStop } from '../layout.js';
import { errorMessage, type Logger } from '../log.js';
import { DockerCli } from './cli.js';
import { Dockerd } from './dockerd.js';
import { checkStore, listImages } from './integrity.js';
import { Sentinel } from './sentinel.js';
import type { DockerReport, DockerSupervisor } from './supervisor.js';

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
  layout: Layout;
  log: Logger;
}

/**
 * dockerd and the health of its store on the claim: the integrity check
 * after an unclean stop, the empty-store suspicion, the sentinel at every
 * healthy start and its watch while the daemon runs.
 */
export class DockerStore implements DockerSupervisor {
  private readonly dockerd: Dockerd;
  private readonly sentinel: Sentinel;
  private readonly cli: DockerCli;
  private stopping = false;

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
      reconnectMs: options.eventsReconnectMs,
      log,
    });
  }

  async start(previous: PreviousStop): Promise<void> {
    await this.dockerd.start();
    if (fs.existsSync(this.options.layout.dockerInitialized)) {
      await this.inspectInitializedRoot(previous);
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
   * reset removes it.
   */
  private async inspectInitializedRoot(previous: PreviousStop): Promise<void> {
    const { log, layout } = this.options;
    let images: string[];
    try {
      images = await listImages(this.cli);
    } catch (err) {
      log('docker-list-failed', { error: errorMessage(err) });
      return;
    }
    if (previous === 'unclean') {
      const result = await checkStore(this.cli, log, images);
      log('docker-check', { ...result, images: images.length, at: 'start' });
    }
    if (images.length === 0 && !fs.existsSync(layout.storeSuspect)) {
      fs.writeFileSync(layout.storeSuspect, `${new Date().toISOString()}\n`);
      log('docker-store-suspect', {});
    }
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

  afterListen(): void {
    this.dockerd.markListening();
    this.sentinel.watch();
  }

  report(): DockerReport {
    return {
      networkStateReset: this.dockerd.networkStateReset,
      dockerStateReset: false,
      dockerReset: null,
      volumesReset: false,
      dockerStoreSuspect: fs.existsSync(this.options.layout.storeSuspect),
    };
  }

  acceptsCommands(): boolean {
    return !this.stopping;
  }

  async stop(): Promise<boolean> {
    this.stopping = true;
    await this.sentinel.pause();
    return this.dockerd.stop();
  }
}
