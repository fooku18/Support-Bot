import { spawn, type ChildProcess } from 'node:child_process';
import { StringDecoder } from 'node:string_decoder';

const MAX_STDOUT_BYTES = 4 * 1024 * 1024;
const MAX_STDERR_BYTES = 16 * 1024;

export interface CliResult {
  /** Null when the call was killed (timeout). */
  code: number | null;
  stdout: string;
  stderr: string;
}

/** What a failed call printed, for logs and for classifying the failure. */
export function cliOutput(result: CliResult): string {
  return `${result.stderr}\n${result.stdout}`.trim().slice(-4000);
}

/**
 * The daemon's own calls of the real Docker CLI (never the command shim):
 * the API socket is named explicitly and the CLI keeps its state in a
 * daemon-owned `DOCKER_CONFIG`.
 */
export class DockerCli {
  constructor(
    private readonly options: {
      /** The real Docker CLI (`/usr/bin/docker`; tests: a fake). */
      binary: string;
      socketPath: string;
      /** `PATH` and `DOCKER_CONFIG`. */
      env: Record<string, string>;
      /** Bound of one call. */
      timeoutMs: number;
    },
  ) {}

  private env(): Record<string, string> {
    return { ...this.options.env, DOCKER_HOST: `unix://${this.options.socketPath}` };
  }

  /** Runs one call; `discardStdout` sends stdout to /dev/null (`docker save`). */
  run(
    args: string[],
    options: { discardStdout?: boolean; requireCompleteStdout?: boolean; timeoutMs?: number } = {},
  ): Promise<CliResult> {
    return new Promise((resolve) => {
      const child = spawn(this.options.binary, args, {
        env: this.env(),
        stdio: ['ignore', options.discardStdout === true ? 'ignore' : 'pipe', 'pipe'],
      });
      let stdout = '';
      let stderr = '';
      let truncated = false;
      const timeoutMs = options.timeoutMs ?? this.options.timeoutMs;
      // Stateful decoders: a character split across two chunks decodes as one.
      const out = new StringDecoder('utf8');
      const err = new StringDecoder('utf8');
      child.stdout?.on('data', (chunk: Buffer) => {
        if (stdout.length < MAX_STDOUT_BYTES) stdout += out.write(chunk);
        else truncated = true;
      });
      child.stderr?.on('data', (chunk: Buffer) => {
        stderr = (stderr + err.write(chunk)).slice(-MAX_STDERR_BYTES);
      });
      // At the end, a trailing partial character becomes U+FFFD instead of vanishing.
      const flush = () => {
        if (stdout.length < MAX_STDOUT_BYTES) stdout += out.end();
        stderr = (stderr + err.end()).slice(-MAX_STDERR_BYTES);
      };
      const timer = setTimeout(() => {
        stderr += `\ndocker ${args[0] ?? ''} timed out after ${timeoutMs} ms`;
        child.kill('SIGKILL');
      }, timeoutMs);
      child.on('error', (error) => {
        clearTimeout(timer);
        flush();
        resolve({ code: null, stdout, stderr: `${stderr}\n${error.message}` });
      });
      child.on('close', (code) => {
        clearTimeout(timer);
        flush();
        if (truncated && options.requireCompleteStdout === true)
          resolve({
            code: null,
            stdout: '',
            stderr: 'Docker CLI output exceeded the capture limit',
          });
        else resolve({ code, stdout, stderr });
      });
    });
  }

  /** A long-running call (`docker events`); the caller reads stdout and ends it. */
  stream(args: string[]): ChildProcess {
    return spawn(this.options.binary, args, {
      env: this.env(),
      stdio: ['ignore', 'pipe', 'ignore'],
    });
  }
}
