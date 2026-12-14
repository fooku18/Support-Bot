/**
 * Trusted Git transport for clone and publication. Restored from 79f4c4a
 * (publisher.ts).
 *
 * The publisher derives project, branch, target, and destination from a
 * trusted GitLabProjectIdentity (GitLab's own answer through the typed
 * `get_project` read), never from agent-writable `.git/config`, remotes,
 * local journals, Slack text, or SDK tool calls. Merge requests are handled
 * by the typed GitLab operations in the tool runtime (see
 * publish-project.ts); this module only moves Git objects.
 *
 * Credential discipline:
 * - The agent holds no GitLab credential. Remote Git goes through the CLI
 *   runtime's Git broker (`apps/tool-runtime/src/git-broker.ts`), which
 *   adds the instance's credential upstream. Git reaches the broker with
 *   the runtime bearer and the run's pins (team, credential version, host;
 *   on a push the workspace) as `http.extraHeader` entries in its process
 *   environment only: never in argv, a remote URL, a checkout's config, a
 *   bundle or a log. `http.proxy` is empty, so the broker traffic stays
 *   inside the cluster. The canonical remote identity (the pinned project's
 *   `transportUrl`) stays separate from that transport.
 * - Trusted Git operations disable inherited configuration, hooks,
 *   credential helpers, URL rewrites, executable filters, and automatic
 *   submodule recursion. Fetched repository data is untrusted:
 *   repository-controlled code never executes in the credentialed transport
 *   process.
 * - Publication builds the commit in a protected staging repository from
 *   the captured candidate of the mirror (`candidate-store.ts`). The commit
 *   tree is verified against the candidate before any push.
 * - The commit's author and committer are the GitLab token's own user
 *   (`GET /user`), so GitLab push rules that require a known commit author
 *   accept it. A declined push keeps the remote's redacted reason.
 *
 * Durability (GitLab and the agent share no transaction):
 * - Publication intent (project ID, task branch, target branch, expected
 *   remote head, tested tree hash, commit, run) is persisted before remote
 *   writes.
 * - Only the task branch is ever pushed, never the target/default branch.
 *   Remote branches are never deleted and unrelated history is never
 *   overwritten. Follow-ups build on the recorded published head;
 *   non-fast-forward conflicts require explicit recovery (no blind force).
 * - A lost push acknowledgment reuses the same commit: a remote head equal
 *   to the local one counts as pushed.
 *
 * Adaptations: the transfer module is the shared `apps/tree-transfer`; the
 * intent drops the pre-#51 `attempt` (a run has one attempt) and gains the
 * merge request title the agent last wrote (`publish-project.ts` updates a
 * title only while it is still the agent's); the options lose the unused
 * `stagingRoot`.
 */

import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';
import { setTimeout as delay } from 'node:timers/promises';
import { SANDBOX_TREE_POLICY } from '../../../../sandbox/src/protocol.js';
import { validateRelativePath, type TreeManifest } from '../../../../tree-transfer/src/transfer.js';
import {
  GIT_BROKER_BUSY_REASON,
  GIT_BROKER_HEADERS,
  GIT_BROKER_NOT_SENT_MARKER,
  gitBrokerRepositoryUrl,
} from '../../contracts/git-broker.js';
import { redactGitlabTokens } from '../../integrations/gitlab/gitlab-redaction.js';
import { taskBranchName, type GitLabProjectIdentity } from './gitlab-policy.js';

export type PublicationState =
  'publication_pending' | 'branch_confirmed' | 'mr_outcome_uncertain' | 'completed' | 'failed';

/**
 * The channel's GitLab assignment a publication went through: the
 * task-completion sweep reads the task MR through the same assignment,
 * while the channel still has it.
 */
export interface PublicationAssignment {
  teamId: string;
  channelId: string;
  instanceId: string;
}

export interface PublicationIntent {
  version: 1;
  assignment: PublicationAssignment;
  projectId: number;
  canonicalPath: string;
  host: string;
  taskBranch: string;
  targetBranch: string;
  transportUrl: string;
  expectedRemoteHead: string | null;
  testedTreeHash: string;
  commit: string | null;
  tree: string | null;
  operationId: string;
  runId: string;
  runSeq: number;
  state: PublicationState;
  mrIid: number | null;
  mrUrl: string | null;
  /** The title the agent last gave the task MR: a different one is a person's and stays. */
  mrTitle: string | null;
  lastError: string | null;
  updatedAtMs: number;
}

export class PublisherError extends Error {
  readonly terminal: boolean;
  /** Redacted Git stderr behind the failure, for the runner log (never a credential). */
  readonly detail: string | null;
  /** The remote may have changed (a push or write whose answer was lost): never replayed. */
  readonly uncertain: boolean;
  /**
   * The Git broker refused Git's first request, the advertisement, with its
   * own 503 (busy or the instance not ready): no receive-pack request was
   * sent. Nothing changed; a retry is safe.
   */
  readonly notSent: boolean;
  constructor(
    message: string,
    terminal = false,
    detail: string | null = null,
    uncertain = false,
    notSent = false,
  ) {
    super(message);
    this.name = 'PublisherError';
    this.terminal = terminal;
    this.detail = detail;
    this.uncertain = uncertain;
    this.notSent = notSent;
  }
}

/** Author and committer of published commits: the GitLab token's own user. */
export interface CommitIdentity {
  name: string;
  email: string;
}

/**
 * The CLI runtime's Git broker and the run's pins: where remote Git goes and
 * what it presents there. The GitLab host comes from the pinned identity.
 */
export interface GitBrokerTarget {
  /** `CLI_RUNTIME_URL`. */
  url: string;
  /** `CLI_RUNTIME_TOKEN`. */
  token: string;
  instanceId: string;
  teamId: string;
  credentialVersion: number;
}

export interface PublisherOptions {
  identity: GitLabProjectIdentity;
  broker: GitBrokerTarget;
  commandTimeoutMs?: number;
  signal?: AbortSignal;
}

/** The headers git presents to the broker (a push also names its workspace). */
export interface GitBrokerPins {
  broker: GitBrokerTarget;
  host: string;
  workspaceId?: string;
}

/**
 * Authentication is process-local configuration, never a checkout file or
 * argv. Without pins the environment is for local operations only.
 */
export function trustedGitEnv(pins: GitBrokerPins | null): Record<string, string> {
  const env: Record<string, string> = {
    PATH: process.env.PATH ?? '/usr/local/bin:/usr/bin:/bin',
    HOME: '/nonexistent',
    LANG: 'C.UTF-8',
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_CONFIG_GLOBAL: '/dev/null',
    GIT_TERMINAL_PROMPT: '0',
    GIT_LFS_SKIP_SMUDGE: '1',
  };
  // An ordered list: `http.extraHeader` repeats, one entry per header.
  const config: Array<[string, string]> = Object.entries({
    'core.hooksPath': '/dev/null',
    'core.fsmonitor': 'false',
    'credential.helper': '',
    'http.followRedirects': 'false',
    'protocol.allow': 'never',
    'protocol.https.allow': 'always',
    'protocol.http.allow': 'always',
    'protocol.file.allow': 'always',
    'pack.threads': '1',
    // The broker is a cluster service: never through a proxy.
    'http.proxy': '',
  });
  if (pins !== null) {
    const header = (name: string, value: string | number) => {
      const text = String(value);
      if (!/^[\x21-\x7e](?:[\x20-\x7e]{0,510}[\x21-\x7e])?$/.test(text))
        throw new PublisherError('invalid Git broker pin', true);
      config.push(['http.extraHeader', `${name}: ${text}`]);
    };
    header('Authorization', `Bearer ${pins.broker.token}`);
    header(GIT_BROKER_HEADERS.team, pins.broker.teamId);
    header(GIT_BROKER_HEADERS.credentialVersion, pins.broker.credentialVersion);
    header(GIT_BROKER_HEADERS.host, pins.host);
    if (pins.workspaceId !== undefined) header(GIT_BROKER_HEADERS.workspace, pins.workspaceId);
  }
  env.GIT_CONFIG_COUNT = String(config.length);
  config.forEach(([key, value], i) => {
    env[`GIT_CONFIG_KEY_${i}`] = key;
    env[`GIT_CONFIG_VALUE_${i}`] = value;
  });
  return env;
}

/**
 * Where a remote Git operation on the pinned project goes, and its
 * environment: the broker's repository URL with the pins, or for a
 * deterministic test's local `file:` remote (loopback hosts only, see
 * `assertDestination`) that remote without any.
 */
export function gitRemote(
  identity: GitLabProjectIdentity,
  broker: GitBrokerTarget,
  workspaceId?: string,
): { url: string; env: Record<string, string> } {
  if (new URL(identity.transportUrl).protocol === 'file:')
    return { url: identity.transportUrl, env: trustedGitEnv(null) };
  let url: string;
  try {
    url = gitBrokerRepositoryUrl(broker.url, broker.instanceId, identity.canonicalPath);
  } catch {
    throw new PublisherError('Git broker target is invalid', true);
  }
  return {
    url,
    env: trustedGitEnv({
      broker,
      host: identity.host,
      ...(workspaceId !== undefined ? { workspaceId } : {}),
    }),
  };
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
 * Removes credentials from Git stderr: the broker bearer and any Basic
 * header of the trusted environment (encoded and decoded), URL userinfo,
 * and token-shaped strings.
 * The transport URL carries no credential; this is defence in depth.
 */
export function redactGitStderr(text: string, env: Record<string, string> = {}): string {
  let out = text;
  for (const value of Object.values(env)) {
    const bearer = /^Authorization:\s*Bearer\s+(\S+)$/i.exec(value)?.[1];
    if (bearer !== undefined && bearer.length >= 4) out = out.replaceAll(bearer, '[redacted]');
    const header = /^Authorization:\s*Basic\s+(\S+)$/i.exec(value);
    if (header === null) continue;
    const encoded = header[1] as string;
    const decoded = Buffer.from(encoded, 'base64').toString('utf8');
    const secret = decoded.slice(decoded.indexOf(':') + 1);
    for (const literal of [encoded, decoded, secret].filter((entry) => entry.length >= 4))
      out = out.replaceAll(literal, '[redacted]');
  }
  return redactGitlabTokens(out)
    .replace(/([a-z][a-z0-9+.-]{0,24}:\/\/)[^/@\s]*@/gi, '$1[redacted]@')
    .replace(/(Basic|Bearer)\s+[A-Za-z0-9._~+/=-]+/gi, '$1 [redacted]');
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
 * Git stopped at its first request, the `info/refs` advertisement, because
 * the broker refused it with its own 503: no receive-pack request was ever
 * sent, so nothing can have changed. It takes all three: Git's fatal line
 * for a failed advertisement (a failed receive-pack POST reports `RPC
 * failed` instead), no `RPC failed` anywhere, and the broker's marker as the
 * body Git shows. A 503 of the mesh in between, a `remote:` sideband line
 * of GitLab or the broker's 502 for a GitLab 5xx never pass.
 */
function brokerRefusedAdvertisement(stderr: string): boolean {
  if (/RPC failed/.test(stderr)) return false;
  const lines = stderr.split(/\r?\n|\r/);
  return (
    lines.some((line) =>
      /^fatal: unable to access '[^']*': The requested URL returned error: 503\s*$/.test(line),
    ) && lines.some((line) => line.startsWith(`remote: ${GIT_BROKER_NOT_SENT_MARKER}: `))
  );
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
  if (brokerRefusedAdvertisement(redactedStderr))
    return new PublisherError(
      withReason('Git broker refused the request before GitLab (HTTP 503)'),
      false,
      detail,
      false,
      true,
    );
  return new PublisherError(withReason('Git operation failed or timed out'), false, detail);
}

/**
 * The broker refused Git's advertisement as busy (all its slots taken):
 * nothing was sent, and capacity comes back within seconds.
 */
function brokerBusy(error: unknown): boolean {
  return (
    error instanceof PublisherError &&
    error.notSent &&
    (error.detail ?? '')
      .split(/\r?\n|\r/)
      .some(
        (line) =>
          line.trimEnd() === `remote: ${GIT_BROKER_NOT_SENT_MARKER}: ${GIT_BROKER_BUSY_REASON}`,
      )
  );
}

/**
 * The waits before a read's second and third try while the broker is busy.
 * Git does not show the broker's `Retry-After`; these stay under it.
 */
const BROKER_BUSY_BACKOFF_MS = [1_000, 2_000];

/**
 * The least time left before a read's deadline for another try. Git's exit
 * can come seconds after its timeout (its HTTP helper keeps the pipes open),
 * so a try with less would only end past the deadline.
 */
const MIN_READ_ATTEMPT_MS = 2_000;

/**
 * A read through the broker (`ls-remote`, `fetch`). A busy refusal of its
 * advertisement is tried again, at most three tries within `timeoutMs` in
 * all: a confirmation must not turn uncertain over seconds of full slots.
 * A try starts only with `MIN_READ_ATTEMPT_MS` left; otherwise the last
 * refusal stands. Never for a push: only reads come here.
 */
async function gitRead(
  args: string[],
  cwd: string,
  env: Record<string, string>,
  timeoutMs: number,
  signal?: AbortSignal,
): Promise<string> {
  const deadline = Date.now() + timeoutMs;
  for (let attempt = 0; ; attempt += 1) {
    try {
      return await git(args, cwd, env, Math.max(1, deadline - Date.now()), undefined, signal);
    } catch (error) {
      const wait = BROKER_BUSY_BACKOFF_MS[attempt];
      if (
        wait === undefined ||
        !brokerBusy(error) ||
        deadline - Date.now() < wait + MIN_READ_ATTEMPT_MS
      )
        throw error;
      await delay(wait, undefined, { signal });
      if (deadline - Date.now() < MIN_READ_ATTEMPT_MS) throw error;
    }
  }
}

function yieldCpu(pid: number | undefined): void {
  if (pid === undefined) return;
  try {
    os.setPriority(pid, 10);
  } catch {
    return;
  }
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
    yieldCpu(child.pid);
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

/** Longest NUL-delimited record of a streamed listing (mode, type, object ID, path). */
const MAX_GIT_RECORD_BYTES = 64 * 1024;

/**
 * Streams a NUL-delimited Git listing record by record, so a tree with many
 * files is never held whole (the sandbox's tree policy admits more than the
 * 8 MiB bound of `git`). `onRecord` may throw to stop.
 */
async function gitRecords(
  args: string[],
  cwd: string,
  env: Record<string, string>,
  onRecord: (record: string) => void,
  timeoutMs = 60_000,
  signal?: AbortSignal,
  emptyExitCode?: number,
): Promise<void> {
  signal?.throwIfAborted();
  await new Promise<void>((resolve, reject) => {
    const child = spawn('git', args, {
      cwd,
      env,
      stdio: ['ignore', 'pipe', 'pipe'],
      signal,
      timeout: timeoutMs,
      killSignal: 'SIGKILL',
    });
    yieldCpu(child.pid);
    let pending: Buffer = Buffer.alloc(0);
    let stderr = '';
    let stopped: unknown = null;
    const stop = (error: unknown) => {
      stopped ??= error;
      child.kill('SIGKILL');
    };
    child.stdout.on('data', (chunk: Buffer) => {
      if (stopped !== null) return;
      pending = pending.length === 0 ? chunk : Buffer.concat([pending, chunk]);
      let start = 0;
      try {
        for (let at = pending.indexOf(0, start); at >= 0; at = pending.indexOf(0, start)) {
          onRecord(pending.subarray(start, at).toString('utf8'));
          start = at + 1;
        }
      } catch (error) {
        stop(error);
        return;
      }
      pending = pending.subarray(start);
      if (pending.length > MAX_GIT_RECORD_BYTES)
        stop(new PublisherError('Git listing record too long', true));
    });
    child.stderr.on('data', (chunk: Buffer) => {
      stderr = (stderr + chunk.toString()).slice(-8000);
    });
    child.on('error', () => reject(new PublisherError('Git transport interrupted or unavailable')));
    child.on('close', (code) => {
      if (stopped !== null) return reject(stopped);
      if (code === emptyExitCode) return resolve();
      if (code !== 0) return reject(classifyGitFailure(redactGitStderr(stderr, env)));
      try {
        if (pending.length > 0) onRecord(pending.toString('utf8'));
      } catch (error) {
        return reject(error);
      }
      resolve();
    });
  });
}

const OBJECT_ID = /^[0-9a-f]{40,64}$/;

export async function listCommitTree(
  dir: string,
  commit: string,
  onEntry: (entry: { mode: string; oid: string; size: number; path: string }) => void,
  signal?: AbortSignal,
  file?: string,
): Promise<void> {
  if (!OBJECT_ID.test(commit)) throw new PublisherError('invalid commit', true);
  await gitRecords(
    ['ls-tree', '-rlz', '--full-tree', commit, ...(file ? ['--', file] : [])],
    dir,
    trustedGitEnv(null),
    (record) => {
      const tab = record.indexOf('\t');
      const [mode = '', , oid = '', size = ''] = record.slice(0, tab).split(/ +/);
      onEntry({ mode, oid, size: Number(size), path: record.slice(tab + 1) });
    },
    undefined,
    signal,
  );
}

export async function grepCommit(
  dir: string,
  commit: string,
  pattern: string,
  onPath: (path: string) => void,
  signal?: AbortSignal,
): Promise<void> {
  if (!OBJECT_ID.test(commit)) throw new PublisherError('invalid commit', true);
  const prefix = `${commit}:`;
  await gitRecords(
    ['grep', '-F', '-I', '-l', '-z', '-e', pattern, commit, '--'],
    dir,
    trustedGitEnv(null),
    (record) => onPath(record.startsWith(prefix) ? record.slice(prefix.length) : record),
    undefined,
    signal,
    1,
  );
}

async function withIntentIndex<T>(
  dir: string,
  commit: string,
  signal: AbortSignal | undefined,
  work: (env: Record<string, string>) => Promise<T>,
): Promise<T> {
  if (!OBJECT_ID.test(commit)) throw new PublisherError('invalid commit', true);
  const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'changed-paths-'));
  const index = path.join(scratch, 'index');
  const env = { ...trustedGitEnv(null), GIT_INDEX_FILE: index };
  try {
    const current = path.join(dir, '.git', 'index');
    if (fs.existsSync(current)) fs.copyFileSync(current, index);
    else await git(['read-tree', commit], dir, env, 60_000, undefined, signal);
    await git(['add', '--all', '--intent-to-add'], dir, env, 60_000, undefined, signal);
    return await work(env);
  } finally {
    fs.rmSync(scratch, { recursive: true, force: true });
  }
}

export async function changedPaths(
  dir: string,
  commit: string,
  signal?: AbortSignal,
): Promise<{ changed: string[]; moved: string[] }> {
  return withIntentIndex(dir, commit, signal, async (env) => {
    const records: string[] = [];
    await gitRecords(
      ['diff', '--name-status', '-z', '-M', '--no-ext-diff', commit, '--'],
      dir,
      env,
      (record) => {
        if (record) records.push(record);
      },
      undefined,
      signal,
    );
    const changed: string[] = [];
    const moved: string[] = [];
    for (let i = 0; i < records.length; i++) {
      if (records[i]!.startsWith('R')) moved.push(records[++i]!);
      changed.push(records[++i]!);
    }
    return { changed, moved };
  });
}

export async function checkoutDiff(
  dir: string,
  commit: string,
  maxChars: number,
  signal?: AbortSignal,
): Promise<string> {
  return withIntentIndex(dir, commit, signal, async (env) => {
    const diff = (extra: string[]) =>
      git(
        ['diff', '-M', '--no-ext-diff', '--no-color', ...extra, commit, '--'],
        dir,
        env,
        60_000,
        undefined,
        signal,
      );
    const stat = await diff(['--stat=200']);
    const patch = await diff([]).catch((error: unknown) => {
      signal?.throwIfAborted();
      return `The patch could not be read (${error instanceof Error ? error.message.slice(0, 200) : 'error'}); read the files.`;
    });
    const text = `${stat}\n${patch}`;
    return text.length <= maxChars
      ? text
      : `${text.slice(0, maxChars)}\n[… ${text.length - maxChars} more characters; read the files for the rest]`;
  });
}

export async function readBlobHead(
  dir: string,
  oid: string,
  maxBytes: number,
  signal?: AbortSignal,
): Promise<Buffer> {
  if (!OBJECT_ID.test(oid)) throw new PublisherError('invalid object', true);
  signal?.throwIfAborted();
  const env = trustedGitEnv(null);
  return await new Promise((resolve, reject) => {
    const child = spawn('git', ['cat-file', 'blob', oid], {
      cwd: dir,
      env,
      stdio: ['ignore', 'pipe', 'pipe'],
      signal,
      timeout: 30_000,
      killSignal: 'SIGKILL',
    });
    yieldCpu(child.pid);
    const chunks: Buffer[] = [];
    let bytes = 0;
    let capped = false;
    let stderr = '';
    child.stdout.on('data', (chunk: Buffer) => {
      if (capped) return;
      chunks.push(chunk.subarray(0, maxBytes - bytes));
      bytes = Math.min(maxBytes, bytes + chunk.length);
      if (bytes >= maxBytes) {
        capped = true;
        child.kill('SIGKILL');
      }
    });
    child.stderr.on('data', (chunk: Buffer) => {
      stderr = (stderr + chunk.toString()).slice(-8000);
    });
    child.on('error', () => reject(new PublisherError('Git transport interrupted or unavailable')));
    child.on('close', (code) => {
      if (capped || code === 0) resolve(Buffer.concat(chunks));
      else reject(classifyGitFailure(redactGitStderr(stderr, env)));
    });
  });
}

export async function cloneApprovedProject(
  options: PublisherOptions & { checkoutDir: string; taskBranch: string },
): Promise<{ baseCommit: string; baseTree: string }> {
  const { identity, checkoutDir, taskBranch } = options;
  assertDestination(identity, taskBranch);
  if (fs.existsSync(checkoutDir) && fs.readdirSync(checkoutDir).length)
    throw new PublisherError('clone target must be empty', true);
  fs.mkdirSync(checkoutDir, { recursive: true });
  const timeoutMs = options.commandTimeoutMs ?? 120_000;
  const remote = gitRemote(identity, options.broker);
  await git(
    [
      'clone',
      '--no-checkout',
      '--depth',
      '1',
      '--single-branch',
      '--no-tags',
      '--no-recurse-submodules',
      '--branch',
      identity.targetBranch,
      remote.url,
      '.',
    ],
    checkoutDir,
    remote.env,
    timeoutMs,
    undefined,
    options.signal,
  );
  const local = trustedGitEnv(null);
  const baseCommit = await git(
    ['rev-parse', 'HEAD'],
    checkoutDir,
    local,
    timeoutMs,
    undefined,
    options.signal,
  );
  const baseTree = await git(
    ['rev-parse', `${baseCommit}^{tree}`],
    checkoutDir,
    local,
    timeoutMs,
    undefined,
    options.signal,
  );
  await checkApprovedTreeSize(checkoutDir, baseTree, local, timeoutMs, options.signal);
  await git(
    ['checkout', '-qb', taskBranch, baseCommit],
    checkoutDir,
    local,
    timeoutMs,
    undefined,
    options.signal,
  );
  return { baseCommit, baseTree };
}

async function checkApprovedTreeSize(
  dir: string,
  tree: string,
  env: Record<string, string>,
  timeoutMs: number,
  signal?: AbortSignal,
): Promise<void> {
  const { maxFiles, maxFileBytes, maxTotalBytes } = SANDBOX_TREE_POLICY;
  let entries = 0;
  let bytes = 0;
  // Count each path, even when multiple paths share a Git object. Include
  // directories and gitlinks in the entry budget to bound inode use too.
  await gitRecords(
    ['ls-tree', '-rtz', '--full-tree', '--format=%(objecttype) %(objectsize)', tree],
    dir,
    env,
    (record) => {
      if (++entries > maxFiles)
        throw new PublisherError(`checkout exceeds the tree entry limit (${maxFiles})`, true);
      if (record === 'tree -' || record === 'commit -') return;
      const match = /^blob (\d+)$/.exec(record);
      const size = Number(match?.[1]);
      if (!Number.isSafeInteger(size))
        throw new PublisherError('Git did not report a valid checkout blob size', true);
      if (size > maxFileBytes)
        throw new PublisherError(
          `checkout exceeds the per-file limit (${maxFileBytes} bytes)`,
          true,
        );
      bytes += size;
      if (bytes > maxTotalBytes)
        throw new PublisherError(
          `checkout exceeds the expanded tree limit (${maxTotalBytes} bytes)`,
          true,
        );
    },
    timeoutMs,
    signal,
  );
}

/**
 * A task merge request's branch as a checkout (`CODING_MR_MENTIONS=on`):
 * the task branch with its history and the target branch, through the same
 * trusted transport and pinned identity as `cloneApprovedProject`. The
 * checkout is on the task branch at `expectedHead`; its base is the merge
 * base with the target branch. A head other than `expectedHead` refuses.
 */
export async function cloneTaskBranch(
  options: PublisherOptions & { checkoutDir: string; taskBranch: string; expectedHead: string },
): Promise<{ baseCommit: string }> {
  const { identity, checkoutDir, taskBranch } = options;
  assertDestination(identity, taskBranch);
  if (fs.existsSync(checkoutDir) && fs.readdirSync(checkoutDir).length)
    throw new PublisherError('clone target must be empty', true);
  fs.mkdirSync(checkoutDir, { recursive: true });
  const timeoutMs = options.commandTimeoutMs ?? 300_000;
  const remote = gitRemote(identity, options.broker);
  const env = remote.env;
  await git(
    [
      'clone',
      '--no-checkout',
      '--single-branch',
      '--no-tags',
      '--no-recurse-submodules',
      '--branch',
      taskBranch,
      remote.url,
      '.',
    ],
    checkoutDir,
    env,
    timeoutMs,
    undefined,
    options.signal,
  );
  const local = trustedGitEnv(null);
  const head = await git(
    ['rev-parse', 'HEAD'],
    checkoutDir,
    local,
    timeoutMs,
    undefined,
    options.signal,
  );
  if (head !== options.expectedHead)
    throw new PublisherError('the task branch moved while it was cloned; try again', true);
  // Budget each path, not each object: Git can store a blob or subtree once
  // even if checkout will write it at many paths. Include directories and
  // gitlinks in the entry budget, since checkout can create those too.
  let entries = 0;
  let bytes = 0;
  const { maxFiles, maxFileBytes, maxTotalBytes } = SANDBOX_TREE_POLICY;
  await gitRecords(
    ['ls-tree', '-rltz', '--full-tree', head],
    checkoutDir,
    local,
    (record) => {
      if (++entries > maxFiles)
        throw new PublisherError(
          `task branch tree exceeds the entry-count bound (${maxFiles})`,
          true,
        );
      const tab = record.indexOf('\t');
      const [, type, , size] = record.slice(0, tab).split(/ +/);
      if (type === 'tree' || type === 'commit') return;
      if (type !== 'blob' || size === undefined || !/^\d+$/.test(size))
        throw new PublisherError('could not determine a task branch blob size', true);
      const length = Number(size);
      if (length > maxFileBytes)
        throw new PublisherError(
          `task branch blob exceeds the per-file byte bound (${maxFileBytes})`,
          true,
        );
      bytes += length;
      if (bytes > maxTotalBytes)
        throw new PublisherError(
          `task branch tree exceeds the total byte bound (${maxTotalBytes})`,
          true,
        );
    },
    timeoutMs,
    options.signal,
  );
  const target = `refs/remotes/origin/${identity.targetBranch}`;
  await git(
    ['fetch', '--no-tags', remote.url, `+refs/heads/${identity.targetBranch}:${target}`],
    checkoutDir,
    env,
    timeoutMs,
    undefined,
    options.signal,
  );
  const baseCommit = await git(
    ['merge-base', head, target],
    checkoutDir,
    local,
    timeoutMs,
    undefined,
    options.signal,
  );
  // Populate the index and working tree from the exact commit we admitted,
  // retaining the local task branch set by clone and using no transport token.
  await git(
    ['read-tree', '--reset', '-u', head],
    checkoutDir,
    local,
    timeoutMs,
    undefined,
    options.signal,
  );
  return { baseCommit };
}

/**
 * A git dependency for the sandbox: the project's target branch with its whole
 * history, through the same trusted transport and pinned identity as
 * `cloneApprovedProject`, packed as a `git bundle` (a shallow clone's bundle
 * can't be cloned: its parents are missing). The bundle holds that branch and
 * `HEAD` only: no remote, configuration, hooks or credential; the credential
 * stays in this process's environment.
 */
export async function bundleApprovedProject(
  options: PublisherOptions & { workDir: string; bundleFile: string },
): Promise<{ commit: string }> {
  const { identity, workDir, bundleFile } = options;
  assertDestination(identity);
  const remote = gitRemote(identity, options.broker);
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
      remote.url,
      '.',
    ],
    workDir,
    remote.env,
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

/**
 * Streamed publication candidate: the verified manifest (path/mode/size/
 * sha256, link targets) plus a reader for each regular file's bytes.
 * Publication streams every file through blob creation while re-verifying
 * its content hash, so the commit is provably the tested candidate without
 * buffering any file. A link's blob is its target from the manifest; the
 * reader is never asked for a link.
 */
export interface SnapshotSource {
  manifest: TreeManifest;
  read: (relativePath: string) => fs.ReadStream;
}

export function snapshotTreeHash(
  entries: Array<{ path: string; sha256: string; mode?: string }>,
): string {
  const hash = createHash('sha256');
  for (const file of [...entries].sort((a, b) => (a.path < b.path ? -1 : 1))) {
    hash.update(`${file.path}\0${file.mode ?? '100644'}\0${file.sha256}\0`);
  }
  return hash.digest('hex').slice(0, 32);
}

/** Creates one blob by streaming (bounded memory) while re-verifying the hash. */
async function streamBlob(
  stagingDir: string,
  source: Readable,
  expectedSha256: string,
): Promise<string> {
  const hash = createHash('sha256');
  return await new Promise<string>((resolve, reject) => {
    const child = spawn('git', ['hash-object', '-w', '--stdin'], {
      cwd: stagingDir,
      env: trustedGitEnv(null),
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    yieldCpu(child.pid);
    let blob = '';
    child.stdout.on('data', (chunk: Buffer) => {
      blob += chunk.toString('utf8');
    });
    child.stderr.on('data', () => {});
    child.on('error', () => reject(new PublisherError('Git transport interrupted or unavailable')));
    child.on('close', (code) => {
      if (code !== 0) {
        reject(new PublisherError('Git blob creation failed', true));
        return;
      }
      if (hash.digest('hex') !== expectedSha256) {
        reject(
          new PublisherError(
            'candidate file changed after verification; publication stopped',
            true,
          ),
        );
        return;
      }
      resolve(blob.trim());
    });
    // Hash updates precede the pipe's write; the pipe handles backpressure.
    source.on('data', (chunk) => {
      hash.update(chunk as Buffer);
    });
    source.on('error', () =>
      reject(new PublisherError('candidate file could not be read; publication stopped', true)),
    );
    source.pipe(child.stdin);
    child.stdin.on('error', () => {});
  });
}

/** Submodule entries (mode 160000) of a fetched commit's tree: path -> commit. */
async function gitlinksOf(stagingDir: string, commit: string): Promise<Map<string, string>> {
  const gitlinks = new Map<string, string>();
  await gitRecords(
    ['ls-tree', '-r', '-z', '--full-tree', commit],
    stagingDir,
    trustedGitEnv(null),
    (record) => {
      if (!record.startsWith('160000 ')) return;
      const match = /^160000 commit ([0-9a-f]{40,64})\t(.+)$/s.exec(record);
      if (match !== null) gitlinks.set(match[2] as string, match[1] as string);
    },
  );
  return gitlinks;
}

/**
 * A snapshot leaf equal to, below or above a submodule path would change
 * the submodule, which publication does not support.
 */
function assertSubmodulesUntouched(
  manifest: TreeManifest,
  gitlinks: ReadonlyMap<string, string>,
): void {
  if (gitlinks.size === 0) return;
  const above = new Map<string, string>();
  for (const gitlink of gitlinks.keys()) {
    const parts = gitlink.split('/');
    for (let i = 1; i < parts.length; i += 1) above.set(parts.slice(0, i).join('/'), gitlink);
  }
  for (const entry of manifest.files) {
    const parts = entry.path.split('/');
    for (let i = 1; i <= parts.length; i += 1) {
      const prefix = parts.slice(0, i).join('/');
      if (gitlinks.has(prefix))
        throw new PublisherError(`submodule path changed: ${prefix.slice(0, 200)}`, true);
    }
    const covered = above.get(entry.path);
    if (covered !== undefined)
      throw new PublisherError(`submodule path changed: ${covered.slice(0, 200)}`, true);
  }
}

/**
 * Build objects directly from the streamed candidate: no checkout, hooks, or
 * filters. Regular files stream through blob creation, a link's blob is its
 * manifest target (mode 120000), and every submodule entry (160000) of the
 * confirmed parent is carried into the index unchanged (the checkout
 * holds no submodule content).
 *
 * The parent is the task branch's confirmed head (`parentCommit`, re-fetched
 * and compared) or, for the first publication, the commit the checkout was
 * cloned at (`baseCommit`), fetched from the clone itself (`baseRepository`)
 * so a target branch that moved since the clone doesn't stop it; the merge
 * request shows the change against its merge base.
 *
 * A tree equal to the base refuses (nothing to publish). A tree equal to
 * `parentCommit` is already published: an earlier run pushed it and stopped
 * before its merge request, so that head is the commit (`reused`). A task
 * branch that moved past the parent to a commit of exactly this tree on that
 * parent is a push whose acknowledgment was lost: that commit is `reused`
 * too. Any other move stops publication.
 */
export async function buildStagingCommit(
  options: PublisherOptions & {
    stagingDir: string;
    snapshot: SnapshotSource;
    message: string;
    taskBranch: string;
    /** The GitLab token's own user (GitLab push rules require a known author). */
    author: CommitIdentity;
    parentCommit?: string | null;
    baseCommit?: string;
    /** A local repository holding `baseCommit` at its `HEAD` (the checkout's clone). */
    baseRepository?: string;
    /** The task branch's remote head before the first publication (a lost first push). */
    remoteHead?: string | null;
  },
): Promise<{ commit: string; tree: string; reused: boolean }> {
  const { identity, stagingDir, snapshot, message, taskBranch } = options;
  assertDestination(identity, taskBranch);
  fs.mkdirSync(stagingDir, { recursive: true });
  if (fs.readdirSync(stagingDir).length)
    throw new PublisherError('staging directory must be empty', true);
  const env = trustedGitEnv(null);
  const remote = gitRemote(identity, options.broker);
  await git(['init', '-q'], stagingDir, env);
  /** `source`: the project behind the broker, or a local repository (no pins). */
  const fetch = async (source: 'remote' | string, ref: string, depth: number) => {
    await gitRead(
      [
        'fetch',
        '--depth',
        String(depth),
        '--no-tags',
        source === 'remote' ? remote.url : source,
        ref,
      ],
      stagingDir,
      source === 'remote' ? remote.env : env,
      options.commandTimeoutMs ?? 120_000,
      options.signal,
    );
    return await git(['rev-parse', 'FETCH_HEAD'], stagingDir, env);
  };
  // Depth 2 on the task branch: a head past the parent comes with its parent.
  const taskHead = () => fetch('remote', `refs/heads/${taskBranch}`, 2);
  let parent: string;
  let moved: string | null = null;
  if (options.parentCommit) {
    parent = options.parentCommit;
    const fetched = await taskHead();
    if (fetched !== parent) moved = fetched;
  } else {
    const fetched =
      options.baseRepository !== undefined
        ? await fetch(options.baseRepository, 'HEAD', 1)
        : await fetch('remote', `refs/heads/${identity.targetBranch}`, 1);
    parent = options.baseCommit ?? fetched;
    if (fetched !== parent)
      throw new PublisherError('remote base changed; explicit recovery required', true);
    if (options.remoteHead) moved = await taskHead();
  }
  const changedExternally = () =>
    new PublisherError('remote task branch changed externally; explicit recovery required', true);
  if (
    moved !== null &&
    (await git(['rev-parse', '--verify', '-q', `${moved}^1`], stagingDir, env).catch(() => '')) !==
      parent
  )
    throw changedExternally();
  const gitlinks = await gitlinksOf(stagingDir, parent);
  assertSubmodulesUntouched(snapshot.manifest, gitlinks);
  await git(['read-tree', '--empty'], stagingDir, env);
  const entries: string[] = [];
  const expected = new Set<string>();
  const seen = new Set<string>();
  for (const file of snapshot.manifest.files) {
    if (file.path.length > 1024 || seen.has(file.path))
      throw new PublisherError('unsupported snapshot path', true);
    try {
      validateRelativePath(file.path);
    } catch {
      throw new PublisherError('unsupported snapshot path', true);
    }
    seen.add(file.path);
    const blob = await streamBlob(
      stagingDir,
      file.kind === 'symlink'
        ? Readable.from([Buffer.from(file.target, 'utf8')])
        : snapshot.read(file.path),
      file.sha256,
    );
    entries.push(`${file.mode} ${blob}\t${file.path}\0`);
    expected.add(`${file.mode} blob ${blob}\t${file.path}`);
  }
  for (const [gitlink, commit] of gitlinks) {
    entries.push(`160000 ${commit}\t${gitlink}\0`);
    expected.add(`160000 commit ${commit}\t${gitlink}`);
  }
  await git(['update-index', '-z', '--index-info'], stagingDir, env, 30_000, entries.join(''));
  const tree = await git(['write-tree'], stagingDir, env);
  // Every listed entry is an expected one, once, and none is missing.
  let differs = false;
  await gitRecords(['ls-tree', '-rz', tree], stagingDir, env, (record) => {
    if (record !== '' && !expected.delete(record)) differs = true;
  });
  if (differs || expected.size > 0)
    throw new PublisherError('staged tree differs from tested snapshot', true);
  const head = async (commit: string, reused: boolean) => {
    await git(['update-ref', `refs/heads/${taskBranch}`, commit], stagingDir, env);
    await git(['symbolic-ref', 'HEAD', `refs/heads/${taskBranch}`], stagingDir, env);
    return { commit, tree, reused };
  };
  if (moved !== null) {
    if ((await git(['rev-parse', `${moved}^{tree}`], stagingDir, env)) !== tree)
      throw changedExternally();
    return head(moved, true);
  }
  if (tree === (await git(['rev-parse', `${parent}^{tree}`], stagingDir, env))) {
    if (!options.parentCommit)
      throw new PublisherError('snapshot is unchanged; no commit to publish', true);
    return head(parent, true);
  }
  const authorEnv = {
    ...env,
    GIT_AUTHOR_NAME: options.author.name,
    GIT_AUTHOR_EMAIL: options.author.email,
    GIT_COMMITTER_NAME: options.author.name,
    GIT_COMMITTER_EMAIL: options.author.email,
  };
  const commit = await git(
    ['commit-tree', tree, '-p', parent],
    stagingDir,
    authorEnv,
    30_000,
    message.slice(0, 2000),
  );
  return head(commit, false);
}

/** The head of `branch` on the pinned project (through the broker), or null. */
export async function lsRemoteHead(
  identity: GitLabProjectIdentity,
  branch: string,
  broker: GitBrokerTarget,
  timeoutMs = 30_000,
  signal?: AbortSignal,
): Promise<string | null> {
  const remote = gitRemote(identity, broker);
  const result = await gitRead(
    ['ls-remote', remote.url, `refs/heads/${branch}`],
    os.tmpdir(),
    remote.env,
    timeoutMs,
    signal,
  );
  // A pattern matches every ref that ends in it at a slash
  // (`refs/heads/foo/refs/heads/v1` for `v1`): only the exact ref counts.
  const ref = `refs/heads/${branch}`;
  for (const line of result.split('\n')) {
    const [sha, name] = line.trim().split(/\s+/);
    if (name === ref && sha) return sha;
  }
  return null;
}

/**
 * Pushes the staged head to the task branch: `ls-remote` first (a head
 * already there counts as pushed), the ancestry of the expected head, then
 * `--force-with-lease` against it, and `ls-remote` again to confirm. A
 * failure after the push started is the caller's uncertain outcome.
 */
export async function pushTaskBranch(
  options: PublisherOptions & {
    stagingDir: string;
    taskBranch: string;
    /** The coding workspace the task branch belongs to: the broker derives the branch from it. */
    workspaceId: string;
    expectedRemoteHead: string | null;
    beforePush?(): void;
    refusedPush?(): void;
  },
): Promise<{ remoteHead: string; alreadyPresent: boolean }> {
  const { identity, broker, stagingDir, taskBranch, expectedRemoteHead } = options;
  assertDestination(identity, taskBranch);
  let derived: string | null = null;
  try {
    derived = taskBranchName(options.workspaceId);
  } catch {
    // Refused below.
  }
  if (derived !== taskBranch) throw new PublisherError('unapproved task branch', true);
  const localHead = await git(['rev-parse', 'HEAD'], stagingDir, trustedGitEnv(null));
  const remoteHead = await lsRemoteHead(identity, taskBranch, broker, undefined, options.signal);
  if (remoteHead === localHead) return { remoteHead, alreadyPresent: true };
  if (remoteHead !== expectedRemoteHead)
    throw new PublisherError(
      'remote task branch changed externally; explicit recovery required',
      true,
    );
  if (expectedRemoteHead)
    await git(
      ['merge-base', '--is-ancestor', expectedRemoteHead, localHead],
      stagingDir,
      trustedGitEnv(null),
    );
  // The ancestry check forbids rewriting history; the lease closes the race
  // between inspection and push, including branch creation by another writer.
  // From here on a failure the remote did not state (a transport error, a
  // timeout, a lost confirmation) may have moved the branch: uncertain.
  const uncertain = (error: unknown) =>
    new PublisherError(
      `push outcome uncertain: commit ${localHead} (${error instanceof Error ? error.message.slice(0, 300) : 'interrupted'})`,
      false,
      error instanceof PublisherError ? error.detail : null,
      true,
    );
  // Only the push names the workspace: the broker lets it update that task branch alone.
  const remote = gitRemote(identity, broker, options.workspaceId);
  options.beforePush?.();
  try {
    await git(
      [
        'push',
        `--force-with-lease=refs/heads/${taskBranch}:${expectedRemoteHead ?? ''}`,
        remote.url,
        `${localHead}:refs/heads/${taskBranch}`,
      ],
      stagingDir,
      remote.env,
      options.commandTimeoutMs ?? 120_000,
      undefined,
      options.signal,
    );
  } catch (err) {
    // Refused by GitLab, or by the broker at the advertisement, before any
    // receive-pack request (`notSent`, a retry is safe): nothing changed,
    // never uncertain. Any other failure, also a 503 on the receive-pack
    // request (the mesh answers one when the runtime went away after
    // forwarding it), is uncertain.
    if (err instanceof PublisherError && (err.terminal || err.notSent)) {
      options.refusedPush?.();
      throw err;
    }
    throw uncertain(err);
  }
  let confirmed: string | null;
  try {
    confirmed = await lsRemoteHead(identity, taskBranch, broker, undefined, options.signal);
  } catch (err) {
    throw uncertain(err);
  }
  if (confirmed !== localHead) throw uncertain(new Error('unexpected remote head'));
  return { remoteHead: confirmed, alreadyPresent: false };
}

// --- Publication intent journal (local durability, fsynced) ---

/** One intent file per (workspace, project): `publication/<project-slug>.json`. */
function intentFileFor(storageDir: string, workspaceId: string, slug: string): string {
  if (!/^[A-Za-z0-9_][A-Za-z0-9_.-]{0,254}$/.test(slug) || slug.includes('..')) {
    throw new PublisherError('invalid publication slug', true);
  }
  return path.join(storageDir, 'workspaces', workspaceId, 'publication', `${slug}.json`);
}

export function readIntent(
  storageDir: string,
  workspaceId: string,
  slug: string,
  options: { strict?: boolean } = {},
): PublicationIntent | null {
  let raw: string;
  try {
    raw = fs.readFileSync(intentFileFor(storageDir, workspaceId, slug), 'utf8');
  } catch (error) {
    // `strict` (the pipeline watch): only absence is null; an I/O
    // error throws, so it never passes for a journal without the publication.
    if (options.strict && (error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    return null;
  }
  try {
    const parsed = JSON.parse(raw) as Partial<PublicationIntent>;
    if (
      parsed.version !== 1 ||
      typeof parsed.taskBranch !== 'string' ||
      typeof parsed.state !== 'string'
    ) {
      return null;
    }
    return { mrTitle: null, ...parsed } as PublicationIntent;
  } catch {
    return null;
  }
}

/**
 * Every publication intent of the workspace, by slug (`null`: the file
 * exists but can't be read as an intent). Staging directories and files
 * being written are not intents.
 */
export function listIntents(
  storageDir: string,
  workspaceId: string,
): Array<{ slug: string; intent: PublicationIntent | null }> {
  let names: string[];
  try {
    names = fs.readdirSync(path.join(storageDir, 'workspaces', workspaceId, 'publication'));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [];
    throw error;
  }
  return names
    .filter((name) => name.endsWith('.json'))
    .map((name) => name.slice(0, -'.json'.length))
    .sort()
    .map((slug) => ({ slug, intent: readIntent(storageDir, workspaceId, slug) }));
}

export function writeIntent(
  storageDir: string,
  workspaceId: string,
  slug: string,
  intent: PublicationIntent,
): void {
  const file = intentFileFor(storageDir, workspaceId, slug);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.writing`;
  const fd = fs.openSync(tmp, 'w', 0o600);
  try {
    fs.writeFileSync(fd, JSON.stringify({ ...intent, updatedAtMs: Date.now() }));
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
  fs.renameSync(tmp, file);
  const dir = fs.openSync(path.dirname(file), 'r');
  try {
    fs.fsyncSync(dir);
  } finally {
    fs.closeSync(dir);
  }
}
