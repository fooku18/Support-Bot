import fs from 'node:fs';
import type http from 'node:http';
import type { AddressInfo } from 'node:net';
import packageJson from '../package.json' with { type: 'json' };
import type { CommandEnvironment } from './child-env.js';
import { Dockerd } from './docker/dockerd.js';
import { writeDockerConfig } from './docker/registry.js';
import type { DockerSupervisor } from './docker/supervisor.js';
import type { RunAs } from './identity.js';
import { prepareWorkspace, workspaceLayout } from './layout.js';
import { errorMessage, type Logger } from './log.js';
import { Processes } from './processes.js';
import { SANDBOX_PROTOCOL } from './protocol.js';
import { createSandboxServer, sandboxRoutes } from './server.js';
import { proxyVariables, type Settings } from './settings.js';

export interface DaemonOptions {
  settings: Settings;
  /** The command account (`commandIdentity`); null: the current user. */
  runAs: RunAs;
  /** Listen address (`0.0.0.0` in the pod). */
  host: string;
  /** The mounted registry configuration (`/etc/sandbox/docker/config.json`). */
  registryConfig: string;
  docker: {
    binary: string;
    ipBinary: string;
    socketPath: string;
    readyTimeoutMs: number;
    stopTimeoutMs: number;
  };
  /** TERM → KILL grace for a command's process group. */
  killGraceMs: number;
  log: Logger;
}

export interface Daemon {
  server: http.Server;
  port: number;
  /** Stops commands, then dockerd; writes the clean-stop marker if dockerd stopped cleanly. */
  shutdown(): Promise<boolean>;
}

/**
 * The start sequence: workspace directories, the Docker configuration,
 * dockerd (ready before anything listens), then the server.
 */
export async function startDaemon(options: DaemonOptions): Promise<Daemon> {
  const { settings, runAs, log } = options;
  const layout = workspaceLayout(settings.workspace);
  const previousStop = prepareWorkspace(layout, runAs);
  log('workspace-prepared', {
    workspace: layout.root,
    previousStop,
    commandUid: runAs?.uid ?? null,
  });
  writeDockerConfig({
    source: options.registryConfig,
    dir: layout.dockerConfig,
    proxy: settings.proxy,
    runAs,
  });
  const environment: CommandEnvironment = {
    path: settings.path,
    home: layout.home,
    tmp: layout.tmp,
    gitConfig: layout.gitConfig,
    dockerConfig: layout.dockerConfig,
    proxy: settings.proxy,
  };
  const docker: DockerSupervisor = new Dockerd({
    ...options.docker,
    dataRoot: layout.dockerRoot,
    socketGroup: runAs?.gid ?? null,
    env: {
      PATH: settings.path,
      DOCKER_CONFIG: layout.dockerConfig,
      ...proxyVariables(settings.proxy),
    },
    logFile: layout.dockerdLog,
    log,
  });
  await docker.start();

  const processes = new Processes({
    workspace: layout.root,
    runAs,
    environment: () => environment,
    killGraceMs: options.killGraceMs,
    acceptsCommands: () => docker.acceptsCommands(),
    log,
  });
  const deps = {
    token: settings.token,
    health: {
      protocol: SANDBOX_PROTOCOL,
      version: packageJson.version,
      revision: settings.revision,
    },
    processes,
    log,
  };
  const server = createSandboxServer(deps, sandboxRoutes(deps));
  try {
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject);
      server.listen(settings.port, options.host, () => {
        server.off('error', reject);
        resolve();
      });
    });
  } catch (err) {
    await docker.stop();
    throw err;
  }
  const port = (server.address() as AddressInfo).port;
  log('listening', { port, revision: settings.revision });
  docker.afterListen();

  let stopping: Promise<boolean> | null = null;
  const shutdown = (): Promise<boolean> => {
    stopping ??= (async () => {
      log('stopping', {});
      server.close();
      server.closeAllConnections();
      await processes.stopAll();
      const clean = await docker.stop();
      if (clean) fs.writeFileSync(layout.cleanStop, `${new Date().toISOString()}\n`);
      log('stopped', { clean });
      return clean;
    })();
    return stopping;
  };
  return { server, port, shutdown };
}

/**
 * PID 1: SIGTERM (the kubelet, also on a forced delete) and SIGINT stop the
 * daemon, then the process exits 0. The image runs the daemon under an init
 * that reaps orphaned processes (Node does not).
 */
export function installShutdown(
  daemon: Pick<Daemon, 'shutdown'>,
  signals: Pick<NodeJS.EventEmitter, 'on'>,
  exit: (code: number) => void,
  log: Logger,
): void {
  const stop = (signal: string) => {
    log('signal', { signal });
    daemon.shutdown().then(
      () => exit(0),
      (err: unknown) => {
        log('stop-failed', { error: errorMessage(err) });
        exit(1);
      },
    );
  };
  signals.on('SIGTERM', () => stop('SIGTERM'));
  signals.on('SIGINT', () => stop('SIGINT'));
}
