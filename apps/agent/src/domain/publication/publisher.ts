/**
 * Trusted Git transport. Restored from 79f4c4a (publisher.ts): this is the
 * clone half; publication (staging commit, push, intents) returns with the
 * publish step.
 *
 * The clone derives project, branch and destination from a trusted
 * GitLabProjectIdentity (GitLab's own answer through the typed `get_project`
 * read), never from agent-writable `.git/config`, remotes, local journals,
 * Slack text, or SDK tool calls.
 *
 * Credential discipline:
 * - The GitLab token travels via `GIT_CONFIG_COUNT` HTTP Basic headers in
 *   the Git process environment. It is never embedded in URLs, never placed
 *   in repository environments, never written to disk and never logged.
 * - Trusted Git operations disable inherited configuration, hooks,
 *   credential helpers, URL rewrites, executable filters, and automatic
 *   submodule recursion. Fetched repository data is untrusted:
 *   repository-controlled code never executes in the credentialed transport
 *   process.
 */

import { spawn } from 'node:child_process';
import fs from 'node:fs';
import { outboundProxyUrl } from '../../infrastructure/outbound.js';
import type { GitLabProjectIdentity } from './gitlab-policy.js';

export class PublisherError extends Error {
  readonly terminal: boolean;
  /** Redacted Git stderr behind the failure, for the runner log (never a credential). */
  readonly detail: string | null;
  constructor(message: string, terminal = false, detail: string | null = null) {
    super(message);
    this.name = 'PublisherError';
    this.terminal = terminal;
    this.detail = detail;
  }
}

export interface PublisherOptions {
  identity: GitLabProjectIdentity;
  token: string;
  commandTimeoutMs?: number;
  signal?: AbortSignal;
}

/** Authentication is process-local configuration, never a checkout file or argv. */
export function trustedGitEnv(token: string | null): Record<string, string> {
  const env: Record<string, string> = {
    PATH: process.env.PATH ?? '/usr/local/bin:/usr/bin:/bin',
    HOME: '/nonexistent',
    LANG: 'C.UTF-8',
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_CONFIG_GLOBAL: '/dev/null',
    GIT_TERMINAL_PROMPT: '0',
    GIT_LFS_SKIP_SMUDGE: '1',
  };
  const config: Record<string, string> = {
    'core.hooksPath': '/dev/null',
    'core.fsmonitor': 'false',
    'credential.helper': '',
    'http.followRedirects': 'false',
    'protocol.allow': 'never',
    'protocol.https.allow': 'always',
    'protocol.http.allow': 'always',
    'protocol.file.allow': 'always',
  };
  // External remotes tunnel through the egress proxy (CONNECT); the global
  // git config is disabled above, so the proxy is set here explicitly.
  const proxy = outboundProxyUrl();
  if (proxy !== undefined) config['http.proxy'] = proxy;
  if (token)
    config['http.extraHeader'] =
      `Authorization: Basic ${Buffer.from(`oauth2:${token}`).toString('base64')}`;
  env.GIT_CONFIG_COUNT = String(Object.keys(config).length);
  Object.entries(config).forEach(([key, value], i) => {
    env[`GIT_CONFIG_KEY_${i}`] = key;
    env[`GIT_CONFIG_VALUE_${i}`] = value;
  });
  return env;
}

function assertDestination(identity: GitLabProjectIdentity, branch?: string): void {
  const url = new URL(identity.transportUrl);
  // Loopback hosts are deterministic test fixtures (file:// or http:// remotes).
  const test = ['127.0.0.1', 'localhost'].includes(new URL(`http://${identity.host}`).hostname);
  if (
    !(test && url.protocol === 'file:') &&
    (url.host !== identity.host ||
      url.pathname !== `/${identity.canonicalPath}.git` ||
      (url.protocol !== 'https:' && !(test && url.protocol === 'http:')) ||
      url.username ||
      url.password ||
      url.search ||
      url.hash)
  ) {
    throw new PublisherError('transport does not match the pinned project', true);
  }
  if (
    branch !== undefined &&
    (!/^support-agent\/[0-9a-f]{8,16}$/.test(branch) || branch === identity.targetBranch)
  ) {
    throw new PublisherError('unapproved task branch', true);
  }
}

/**
 * Removes credentials from Git stderr: the Basic header of the trusted
 * environment (encoded and decoded), URL userinfo, and token-shaped strings.
 * The transport URL carries no credential; this is defence in depth.
 */
export function redactGitStderr(text: string, env: Record<string, string> = {}): string {
  let out = text;
  for (const value of Object.values(env)) {
    const header = /^Authorization:\s*Basic\s+(\S+)$/i.exec(value);
    if (header === null) continue;
    const encoded = header[1] as string;
    const decoded = Buffer.from(encoded, 'base64').toString('utf8');
    const secret = decoded.slice(decoded.indexOf(':') + 1);
    for (const literal of [encoded, decoded, secret].filter((entry) => entry.length >= 4))
      out = out.replaceAll(literal, '[redacted]');
  }
  return out
    .replace(/([a-z][a-z0-9+.-]*:\/\/)[^/@\s]*@/gi, '$1[redacted]@')
    .replace(/(?:Basic|Bearer)\s+[A-Za-z0-9._~+/=-]+/gi, 'Basic [redacted]')
    .replace(/(?:glpat|gldt|glptt|glrt|gloas)-[A-Za-z0-9_-]{6,}/g, '[redacted]');
}

/** Transfer progress and boilerplate that never explains a failure. */
const GIT_NOISE =
  /^(?:To |From |Enumerating |Counting |Compressing |Writing |Total |Delta |Resolving |Receiving |Unpacking |hint:|error: failed to push some refs)/;

/** The lines of (redacted) Git stderr that state why it failed, bounded. */
function stderrExcerpt(stderr: string, max = 400): string {
  const lines = stderr
    .split(/\r?\n|\r/)
    .map((line) => line.replace(/^remote:\s*/, '').trim())
    .filter((line) => line.length > 0 && !GIT_NOISE.test(line));
  const text = [...new Set(lines)].join(' | ');
  return text.length > max ? `${text.slice(0, max - 1)}…` : text;
}

/**
 * Maps a failed Git invocation to a publication error. A remote that
 * declines the push (GitLab push rules, protected branches, pre-receive
 * hooks) is distinct from a task branch that moved (non-fast-forward or a
 * stale lease); both stop publication, and the remote's own reason is kept.
 */
export function classifyGitFailure(redactedStderr: string): PublisherError {
  const excerpt = stderrExcerpt(redactedStderr);
  const detail = redactedStderr.trim().length > 0 ? redactedStderr.trim() : null;
  const withReason = (message: string) => (excerpt ? `${message}: ${excerpt}` : message);
  if (/no space left on device/i.test(redactedStderr))
    return new PublisherError(
      'Git operation failed: no space left on device (ENOSPC)',
      false,
      detail,
    );
  if (/\[remote rejected\]|pre-receive hook declined|GL-HOOK-ERR/i.test(redactedStderr))
    return new PublisherError(withReason('remote rejected the push'), true, detail);
  if (/\b40[13]\b|authentication failed|access denied/i.test(redactedStderr))
    return new PublisherError(withReason('Git authentication failed'), true, detail);
  if (/non-fast-forward|fetch first|stale info|\[rejected\]/i.test(redactedStderr))
    return new PublisherError(
      'remote task branch changed externally; explicit recovery required',
      true,
      detail,
    );
  return new PublisherError(withReason('Git operation failed or timed out'), false, detail);
}

async function git(
  args: string[],
  cwd: string,
  env: Record<string, string>,
  timeoutMs = 30_000,
  input?: Buffer | string,
  signal?: AbortSignal,
): Promise<string> {
  signal?.throwIfAborted();
  return await new Promise((resolve, reject) => {
    const child = spawn('git', args, {
      cwd,
      env,
      stdio: ['pipe', 'pipe', 'pipe'],
      signal,
      timeout: timeoutMs,
      killSignal: 'SIGKILL',
    });
    const output: Buffer[] = [];
    let bytes = 0;
    let stderr = '';
    let overflow = false;
    child.stdout.on('data', (chunk: Buffer) => {
      bytes += chunk.length;
      if (bytes > 8 * 1024 * 1024) {
        overflow = true;
        child.kill('SIGKILL');
      } else output.push(chunk);
    });
    child.stderr.on('data', (chunk: Buffer) => {
      stderr = (stderr + chunk.toString()).slice(-8000);
    });
    child.on('error', () => reject(new PublisherError('Git transport interrupted or unavailable')));
    child.on('close', (code) => {
      if (code !== 0 || overflow) reject(classifyGitFailure(redactGitStderr(stderr, env)));
      else resolve(Buffer.concat(output).toString('utf8').trimEnd());
    });
    child.stdin.on('error', () => {});
    child.stdin.end(input);
  });
}

export async function cloneApprovedProject(
  options: PublisherOptions & { checkoutDir: string; taskBranch: string },
): Promise<{ baseCommit: string; baseTree: string }> {
  const { identity, token, checkoutDir, taskBranch } = options;
  assertDestination(identity, taskBranch);
  if (fs.existsSync(checkoutDir) && fs.readdirSync(checkoutDir).length)
    throw new PublisherError('clone target must be empty', true);
  fs.mkdirSync(checkoutDir, { recursive: true });
  const env = trustedGitEnv(token);
  await git(
    [
      'clone',
      '--depth',
      '1',
      '--single-branch',
      '--no-tags',
      '--no-recurse-submodules',
      '--branch',
      identity.targetBranch,
      identity.transportUrl,
      '.',
    ],
    checkoutDir,
    env,
    options.commandTimeoutMs ?? 120_000,
    undefined,
    options.signal,
  );
  await git(['checkout', '-qb', taskBranch], checkoutDir, trustedGitEnv(null));
  return {
    baseCommit: await git(['rev-parse', 'HEAD'], checkoutDir, trustedGitEnv(null)),
    baseTree: await git(['rev-parse', 'HEAD^{tree}'], checkoutDir, trustedGitEnv(null)),
  };
}

/**
 * A git dependency for the sandbox (decision 68): the project's target
 * branch with its whole history, through the same trusted transport and
 * pinned identity as `cloneApprovedProject`, packed as a `git bundle` (a
 * shallow clone's bundle can't be cloned: its parents are missing). The
 * bundle holds that branch and `HEAD` only: no remote, configuration, hooks
 * or credential; the credential stays in this process's environment.
 */
export async function bundleApprovedProject(
  options: PublisherOptions & { workDir: string; bundleFile: string },
): Promise<{ commit: string }> {
  const { identity, token, workDir, bundleFile } = options;
  assertDestination(identity);
  if (fs.existsSync(workDir) && fs.readdirSync(workDir).length)
    throw new PublisherError('clone target must be empty', true);
  fs.mkdirSync(workDir, { recursive: true });
  const timeoutMs = options.commandTimeoutMs ?? 300_000;
  await git(
    [
      'clone',
      '--bare',
      '--single-branch',
      '--no-tags',
      '--branch',
      identity.targetBranch,
      identity.transportUrl,
      '.',
    ],
    workDir,
    trustedGitEnv(token),
    timeoutMs,
    undefined,
    options.signal,
  );
  const branch = `refs/heads/${identity.targetBranch}`;
  await git(['symbolic-ref', 'HEAD', branch], workDir, trustedGitEnv(null));
  await git(
    ['bundle', 'create', '--quiet', bundleFile, 'HEAD', branch],
    workDir,
    trustedGitEnv(null),
    timeoutMs,
    undefined,
    options.signal,
  );
  return { commit: await git(['rev-parse', 'HEAD'], workDir, trustedGitEnv(null)) };
}
