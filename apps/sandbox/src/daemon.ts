import fs from 'node:fs';
import type http from 'node:http';
import type { AddressInfo } from 'node:net';
import packageJson from '../package.json' with { type: 'json' };
import { Checkouts } from './checkouts.js';
import { commandEnv, type CommandEnvironment } from './child-env.js';
import { DigestCache } from './digest-cache.js';
import { WorkspaceFiles } from './file-api.js';
import { ComposeOverrides } from './compose-overrides.js';
import { Media } from './media.js';
import { installRegistryCas, writeDockerConfig } from './docker/registry.js';
import { writeDockerShim } from './docker/shim.js';
import type { ResetFs } from './docker/reset.js';
import { DockerStore, writeTerminationMessage } from './docker/store.js';
import type { DockerSupervisor } from './docker/supervisor.js';
import { gitRunner } from './git.js';
import { GitDependencies } from './git-deps.js';
import type { RunAs } from './identity.js';
import {
  daemonAccount,
  prepareWorkspace,
  UnsafeWorkspaceError,
  workspaceLayout,
  type PreviousStop,
} from './layout.js';
import { errorMessage, type Logger } from './log.js';
import { Processes } from './processes.js';
import { SANDBOX_PROTOCOL } from './protocol.js';
import type { Browser } from './screenshot.js';
import { createSandboxServer, sandboxRoutes } from './server.js';
import { proxyVariables, type Settings } from './settings.js';
import { WorkspaceReporter } from './workspace.js';

export interface DaemonOptions {
  settings: Settings;
  /** The command account (`commandIdentity`); null: the current user. */
  runAs: RunAs;
  /** Listen address (`0.0.0.0` in the pod). */
  host: string;
  /** The mounted registry configuration (`/etc/sandbox/docker/config.json`). */
  registryConfig: string;
  /** The mounted registry proxy CAs (`/etc/sandbox/certs.d`, `<host>/ca.crt`). */
  registryCaSource: string;
  /** Where dockerd reads them (`/etc/docker/certs.d`). */
  dockerCertsDir: string;
  /** Where the command shim `docker` is written; first in every command's `PATH`. */
  shimDir: string;
  docker: {
    /** dockerd. */
    binary: string;
    /** The real Docker CLI (`/usr/bin/docker`). */
    cli: string;
    ipBinary: string;
    socketPath: string;
    readyTimeoutMs: number;
    stopTimeoutMs: number;
    cliTimeoutMs: number;
    eventsReconnectMs: number;
    /** Backoff of a failing sentinel restore (1 s doubling to 60 s). */
    sentinelBackoffMs: { first: number; max: number };
    /** The container's termination message (`/dev/termination-log`). */
    terminationLog: string;
    /** `/proc/self/mountinfo`. */
    mountInfo: string;
    umount: string;
    /** argv[0] names of what a killed dockerd leaves running. */
    leftoverNames: readonly string[];
    deleteRetryDelayMs: number;
    resetFs: ResetFs;
  };
  /** NDJSON keep-alive interval (15 s). */
  keepAliveIntervalMs: number;
  /** TERM → KILL grace for a command's process group. */
  killGraceMs: number;
  /** How long a workspace request waits for a digest walk (default 5 s). */
  digestWaitMs?: number;
  /** The hash cache's racily-clean window (default 2 s). */
  digestRacyMs?: number;
  /** A grep's soft and hard time limits (default 30 s and 60 s). */
  grepLimitsMs?: { soft: number; hard: number };
  /** The screenshot and video browser, given the environment it runs with. */
  browser: (env: () => Record<string, string>) => Browser;
  /** The ffmpeg that converts a recorded video to MP4. */
  ffmpeg: string;
  /** The ffprobe that measures the MP4's length. */
  ffprobe: string;
  log: Logger;
}

export interface Daemon {
  server: http.Server;
  port: number;
  /**
   * Settles when the daemon must exit non-zero (a Docker reset failed while
   * it listened; the termination message names it), after it has stopped.
   */
  fatal: Promise<Error>;
  /** Settles when the background digest pass after the start has ended. */
  digests: Promise<void>;
  /** Stops commands, then dockerd; writes the clean-stop marker if dockerd stopped cleanly. */
  shutdown(): Promise<boolean>;
}

/**
 * The start sequence: workspace directories (the claim's root and the
 * daemon's directories made and verified its own; a claim it can't make
 * safe ends the start with `workspace-unsafe: <reason>` in the termination
 * message), the Docker configuration and
 * command shim, the git dependency configuration, dockerd and its store
 * (ready before anything listens), then the server, then the background
 * work (digests, the sentinel watch, an aside root's delete).
 */
export async function startDaemon(options: DaemonOptions): Promise<Daemon> {
  const { settings, runAs, log } = options;
  const layout = workspaceLayout(settings.workspace);
  const account = daemonAccount();
  let previousStop: PreviousStop;
  try {
    previousStop = prepareWorkspace(layout, runAs, account);
  } catch (err) {
    // A claim the daemon can't make its own never serves: the pod fails with the reason.
    if (err instanceof UnsafeWorkspaceError) {
      log('workspace-unsafe', { error: err.message });
      writeTerminationMessage(options.docker.terminationLog, err.message, log);
    }
    throw err;
  }
  log('workspace-prepared', {
    workspace: layout.root,
    previousStop,
    commandUid: runAs?.uid ?? null,
  });
  // Registry proxy CAs, before dockerd starts; with one, the sandbox gets no
  // registry login: the proxy pulls with its own.
  const registryCas = installRegistryCas({
    source: options.registryCaSource,
    target: options.dockerCertsDir,
  });
  const registryLogin = fs.existsSync(options.registryConfig);
  if (registryCas.length > 0 || registryLogin)
    log('registry-trust', {
      caHosts: registryCas,
      registryConfig: !registryLogin ? 'none' : registryCas.length > 0 ? 'skipped' : 'copied',
    });
  writeDockerConfig({
    source: options.registryConfig,
    copyRegistryConfig: registryCas.length === 0,
    dir: layout.dockerConfig,
    proxy: settings.proxy,
    runAs,
  });
  writeDockerShim({
    dir: options.shimDir,
    realDocker: options.docker.cli,
    gitDeps: layout.gitDeps,
    gitConfig: layout.gitConfig,
  });
  const environment: CommandEnvironment = {
    path: `${options.shimDir}:${settings.path}`,
    home: layout.home,
    tmp: layout.tmp,
    gitConfig: layout.gitConfig,
    dockerConfig: layout.dockerConfig,
    goPrivate: settings.goPrivate,
    proxy: settings.proxy,
  };
  const git = gitRunner(runAs, { path: settings.path, home: layout.home });
  const gitDeps = new GitDependencies({ layout, runAs, git, log });
  gitDeps.regenerate();
  let failed!: (err: Error) => void;
  const failure = new Promise<Error>((resolve) => (failed = resolve));
  const docker: DockerSupervisor = new DockerStore({
    ...options.docker,
    onFatal: (err) => failed(err),
    socketGroup: runAs?.gid ?? null,
    env: {
      PATH: settings.path,
      DOCKER_CONFIG: layout.dockerConfig,
      ...proxyVariables(settings.proxy),
    },
    sentinelTar: settings.sentinelTar,
    layout,
    log,
  });
  await docker.start(previousStop);

  const cache = DigestCache.load(layout.digestCache, { racyMs: options.digestRacyMs });
  const checkouts = new Checkouts({ layout, runAs, git, cache, log });
  const workspace = new WorkspaceReporter({
    root: layout.root,
    checkouts,
    cache,
    docker: () => docker.report(),
    log,
    waitMs: options.digestWaitMs,
  });
  const processes = new Processes({
    workspace: layout.root,
    runAs,
    environment: () => environment,
    killGraceMs: options.killGraceMs,
    commandRefusal: () => docker.commandRefusal(),
    log,
  });
  const deps = {
    token: settings.token,
    health: {
      protocol: SANDBOX_PROTOCOL,
      version: packageJson.version,
      revision: settings.revision,
    },
    workspace,
    checkouts,
    files: new WorkspaceFiles({
      root: layout.root,
      runAs,
      hasCheckout: (slug) => checkouts.has(slug),
      checkouts: () => checkouts.list(),
      grepLimitsMs: options.grepLimitsMs,
    }),
    processes,
    gitDeps,
    browser: options.browser(() => commandEnv(environment, { noProxy: true })),
    media: new Media({
      dir: layout.media,
      staging: layout.staging,
      ffmpeg: options.ffmpeg,
      ffprobe: options.ffprobe,
      log,
    }),
    composeOverrides: new ComposeOverrides({ layout, account, log }),
    docker,
    keepAliveIntervalMs: options.keepAliveIntervalMs,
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
  const digests = workspace.computeDigests();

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
  const fatal = failure.then(async (err) => {
    log('fatal', { error: errorMessage(err) });
    await shutdown();
    return err;
  });
  return { server, port, digests, fatal, shutdown };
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
