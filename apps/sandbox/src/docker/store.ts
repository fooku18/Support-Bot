import fs from 'node:fs';
import type { Layout, PreviousStop } from '../layout.js';
import { errorMessage, type Logger } from '../log.js';
import { DockerCli } from './cli.js';
import { Dockerd } from './dockerd.js';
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
 * dockerd and the health of its store on the claim: the sentinel at every
 * healthy start and its watch while the daemon runs.
 */
export class DockerStore implements DockerSupervisor {
  private readonly dockerd: Dockerd;
  private readonly sentinel: Sentinel;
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
    const cli = new DockerCli({
      binary: options.cli,
      socketPath: options.socketPath,
      env: { PATH: options.env.PATH ?? '', DOCKER_CONFIG: layout.dockerCliConfig },
      timeoutMs: options.cliTimeoutMs,
    });
    this.sentinel = new Sentinel({
      cli,
      tar: options.sentinelTar,
      initializedMarker: layout.dockerInitialized,
      reconnectMs: options.eventsReconnectMs,
      log,
    });
  }

  async start(_previous: PreviousStop): Promise<void> {
    await this.dockerd.start();
    await this.ensureSentinel();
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
