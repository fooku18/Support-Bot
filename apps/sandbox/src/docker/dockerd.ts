import { spawn, type ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { errorMessage, type Logger } from '../log.js';
import { DockerStartError } from './supervisor.js';

/** dockerd output naming the bridge or the network controller (spike r11 Result 1). */
const NETWORK_ERROR_RE = /docker0|network controller/i;
const POLL_MS = 100;
const OUTPUT_TAIL_BYTES = 16 * 1024;
const LOG_ROTATE_BYTES = 10 * 1024 * 1024;

export interface DockerdOptions {
  /** The dockerd binary (tests: a fake). */
  binary: string;
  /** The `ip` binary for `ip link delete docker0`. */
  ipBinary: string;
  /** `--data-root`, on the claim: `/workspace/docker`. */
  dataRoot: string;
  /** The API socket (`/var/run/docker.sock`, where every client looks). */
  socketPath: string;
  /** The socket's group (`--group`), so the command account can use it; null: dockerd's default. */
  socketGroup: number | null;
  /** dockerd's whole environment: `PATH`, the proxy variables, `DOCKER_CONFIG`. */
  env: Record<string, string>;
  /** dockerd's output, appended (`/workspace/.sandbox/dockerd.log`). */
  logFile: string;
  readyTimeoutMs: number;
  stopTimeoutMs: number;
  log: Logger;
}

type Launch = { ready: true } | { ready: false; reason: string; output: string };

function ping(socketPath: string): Promise<boolean> {
  return new Promise((resolve) => {
    const request = http.get({ socketPath, path: '/_ping', timeout: 1000 }, (response) => {
      response.resume();
      resolve(response.statusCode === 200);
    });
    request.on('timeout', () => request.destroy());
    request.on('error', () => resolve(false));
  });
}

const delay = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/** Whether dockerd's output names the bridge or the network controller. */
export function isNetworkError(output: string): boolean {
  return NETWORK_ERROR_RE.test(output);
}

/**
 * Runs `dockerd --iptables=false --ip6tables=false` with its data root on
 * the claim. Under gVisor the stored network state breaks the next start
 * (`existing interface docker0 is not a bridge`), so it is moved aside
 * before every start; a `docker0` or network-controller error deletes the
 * bridge and retries once. A network error never touches the data root.
 * The store's health (sentinel, integrity, reset) is `DockerStore`'s.
 */
export class Dockerd {
  private child: ChildProcess | null = null;
  private exited: Promise<void> = Promise.resolve();
  /** The stored network state was moved aside at a start of this daemon. */
  networkStateReset = false;
  private listening = false;
  private stopping = false;

  constructor(private readonly options: DockerdOptions) {}

  async start(): Promise<void> {
    this.stopping = false;
    for (let attempt = 1; ; attempt += 1) {
      this.moveNetworkStateAside();
      const launch = await this.launch();
      if (launch.ready) {
        this.options.log('dockerd-ready', { attempt });
        return;
      }
      this.options.log('dockerd-start-failed', { attempt, reason: launch.reason });
      if (attempt === 1 && isNetworkError(launch.output)) {
        await this.deleteBridge();
        continue;
      }
      const output = launch.output.trim().slice(-2000);
      throw new DockerStartError(`${launch.reason}: ${output}`, output);
    }
  }

  /** From now on an exit of dockerd is no start failure but an event to log. */
  markListening(): void {
    this.listening = true;
  }

  /** Stops dockerd within the bound; true when it exited by itself (a clean stop). */
  async stop(): Promise<boolean> {
    this.stopping = true;
    const child = this.child;
    if (child === null || child.exitCode !== null || child.signalCode !== null) return false;
    child.kill('SIGTERM');
    const clean = await Promise.race([
      this.exited.then(() => child.exitCode === 0),
      delay(this.options.stopTimeoutMs).then(() => null),
    ]);
    if (clean !== null) {
      this.options.log('dockerd-stopped', { clean });
      return clean;
    }
    child.kill('SIGKILL');
    await Promise.race([this.exited, delay(5000)]);
    this.options.log('dockerd-stopped', { clean: false, killed: true });
    return false;
  }

  private moveNetworkStateAside(): void {
    const state = path.join(this.options.dataRoot, 'network', 'files', 'local-kv.db');
    if (!fs.existsSync(state)) return;
    fs.renameSync(state, `${state}.aside`);
    this.networkStateReset = true;
    this.options.log('network-state-moved-aside', { path: state });
  }

  private async deleteBridge(): Promise<void> {
    const code = await new Promise<number | null>((resolve) => {
      const child = spawn(this.options.ipBinary, ['link', 'delete', 'docker0'], {
        stdio: 'ignore',
        env: { PATH: this.options.env.PATH ?? '' },
      });
      child.on('error', () => resolve(null));
      child.on('exit', (exitCode) => resolve(exitCode));
    });
    this.options.log('docker0-deleted', { exitCode: code });
  }

  private openLog(): fs.WriteStream {
    try {
      if (fs.statSync(this.options.logFile).size > LOG_ROTATE_BYTES) {
        fs.renameSync(this.options.logFile, `${this.options.logFile}.1`);
      }
    } catch {
      // No log yet.
    }
    const stream = fs.createWriteStream(this.options.logFile, { flags: 'a', mode: 0o644 });
    stream.on('error', () => undefined);
    return stream;
  }

  private async launch(): Promise<Launch> {
    const { options } = this;
    const args = [
      '--iptables=false',
      '--ip6tables=false',
      '--data-root',
      options.dataRoot,
      '--host',
      `unix://${options.socketPath}`,
      ...(options.socketGroup === null ? [] : ['--group', String(options.socketGroup)]),
    ];
    const logStream = this.openLog();
    let tail = '';
    const child = spawn(options.binary, args, {
      env: options.env,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    this.child = child;
    const ended: { reason: string | null } = { reason: null };
    this.exited = new Promise((resolve) => {
      child.on('error', (err) => {
        ended.reason = `dockerd could not start: ${errorMessage(err)}`;
        resolve();
      });
      child.on('exit', (code, signal) => {
        ended.reason = `dockerd exited (${signal ?? `code ${code}`})`;
        logStream.end();
        if (this.listening && !this.stopping) {
          options.log('dockerd-exited', { exitCode: code, signal });
        }
        resolve();
      });
    });
    const collect = (chunk: Buffer) => {
      logStream.write(chunk);
      tail = (tail + chunk.toString('utf8')).slice(-OUTPUT_TAIL_BYTES);
    };
    child.stdout.on('data', collect);
    child.stderr.on('data', collect);
    const deadline = Date.now() + options.readyTimeoutMs;
    for (;;) {
      if (ended.reason !== null) {
        // Let the last output arrive before it is judged.
        await delay(POLL_MS);
        return { ready: false, reason: ended.reason, output: tail };
      }
      if (await ping(options.socketPath)) return { ready: true };
      if (Date.now() >= deadline) {
        child.kill('SIGKILL');
        await this.exited;
        return {
          ready: false,
          reason: `dockerd not ready within ${options.readyTimeoutMs} ms`,
          output: tail,
        };
      }
      await delay(POLL_MS);
    }
  }
}
