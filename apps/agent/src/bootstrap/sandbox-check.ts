/**
 * `admin-cli sandbox-check [--develop]`: the deployment's self-test of the
 * sandbox path, run from the runtime image as a Job with the agent's service
 * account. The base level is the post-deploy canary; `--develop` adds the
 * develop steps. It needs the `SANDBOX_*` settings, not `CODING_MODE`, and runs
 * under its own owner (`SANDBOX_CHECK_OWNER`, default
 * `<SUPPORT_AGENT_INSTANCE>-check-<random>`) with a temp record store, so it
 * never touches the agent's sandboxes.
 *
 * stdout carries only the JSON report (`formatReport`); progress and the
 * provider's log lines go to stderr. Exit 0 only if every step passed (a
 * skipped optional step counts as passed); 1 otherwise, also for refused
 * settings; 64 for a usage error. SIGTERM or SIGINT ends the steps early,
 * the close still runs; a second signal exits at once.
 */
import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { parseArgs } from 'node:util';
import { RuntimeConfigurationError } from '../infrastructure/configuration-error.js';
import type { StageLogger } from '../infrastructure/logger.js';
import {
  formatReport,
  runSandboxCheck,
  type CheckOptions,
  type CheckProvider,
  type CheckReport,
  type CheckSettings,
} from '../infrastructure/sandbox/self-check.js';
import { choice, required, setting } from './settings.js';
import {
  createSandboxProvider,
  sandboxConfiguration,
  type SandboxConfiguration,
} from './sandbox-configuration.js';

const USAGE = 'sandbox-check: usage: admin-cli sandbox-check [--develop]';
const IMAGE_REFERENCE = /^[A-Za-z0-9][A-Za-z0-9._/:@-]{0,254}$/;

function url(name: string, value: string, schemes: string[]): URL {
  let parsed: URL;
  try {
    parsed = new URL(value);
  } catch {
    throw new RuntimeConfigurationError(`${name} must be a URL`);
  }
  if (!schemes.includes(parsed.protocol.slice(0, -1)))
    throw new RuntimeConfigurationError(
      `${name} must be ${schemes.map((s) => `${s}://`).join(' or ')}`,
    );
  if (parsed.username || parsed.password)
    throw new RuntimeConfigurationError(`${name} must not carry credentials`);
  if (parsed.hostname === '') throw new RuntimeConfigurationError(`${name} needs a host`);
  if (parsed.protocol === 'tcp:' && (parsed.port === '' || !['', '/'].includes(parsed.pathname)))
    throw new RuntimeConfigurationError(`${name}: a tcp:// entry is tcp://host:port`);
  return parsed;
}

/** The check's owner: `SANDBOX_CHECK_OWNER`, or the instance plus `-check-<random>` (a label value). */
function checkOwner(env: NodeJS.ProcessEnv): string {
  const explicit = setting(env, 'SANDBOX_CHECK_OWNER');
  if (explicit !== undefined) return explicit;
  const instance = setting(env, 'SUPPORT_AGENT_INSTANCE');
  if (instance === undefined)
    throw new RuntimeConfigurationError('SANDBOX_CHECK_OWNER or SUPPORT_AGENT_INSTANCE required');
  // 63 characters at most: 49 of the instance, `-check-` and 6 hex.
  const stem = instance.slice(0, 49).replace(/[^A-Za-z0-9]+$/, '');
  return `${stem}-check-${randomBytes(3).toString('hex')}`;
}

/** Validates every setting the check reads; names and reasons only, never a value. */
export function sandboxCheckSettings(
  env: NodeJS.ProcessEnv,
  options: { serviceAccountDir?: string } = {},
): { config: SandboxConfiguration; check: CheckSettings } {
  if (required(env, 'SANDBOX_PROVIDER') === 'static')
    throw new RuntimeConfigurationError('sandbox-check needs SANDBOX_PROVIDER=kubernetes-pods');
  const config = sandboxConfiguration(env, { owner: checkOwner(env), ...options });
  if (config.provider !== 'kubernetes-pods')
    throw new RuntimeConfigurationError('sandbox-check needs SANDBOX_PROVIDER=kubernetes-pods');
  const optional = (name: string, schemes: string[]) => {
    const value = setting(env, name);
    return value === undefined ? null : url(name, value, schemes);
  };
  const denied = (setting(env, 'SANDBOX_CHECK_DENIED_URLS') ?? '')
    .split(',')
    .map((entry) => entry.trim())
    .filter(Boolean)
    .map((entry, i) =>
      url(`SANDBOX_CHECK_DENIED_URLS entry ${i + 1}`, entry, ['http', 'https', 'tcp']),
    );
  if (denied.length === 0)
    throw new RuntimeConfigurationError('SANDBOX_CHECK_DENIED_URLS required');
  const registryImage = setting(env, 'SANDBOX_CHECK_REGISTRY_IMAGE') ?? null;
  if (registryImage !== null && !IMAGE_REFERENCE.test(registryImage))
    throw new RuntimeConfigurationError('SANDBOX_CHECK_REGISTRY_IMAGE must be an image reference');
  return {
    config,
    check: {
      owner: config.owner,
      allowedUrl: url('SANDBOX_CHECK_ALLOWED_URL', required(env, 'SANDBOX_CHECK_ALLOWED_URL'), [
        'https',
      ]),
      blockedUrl: url('SANDBOX_CHECK_BLOCKED_URL', required(env, 'SANDBOX_CHECK_BLOCKED_URL'), [
        'https',
      ]),
      runtimeUrl: optional('SANDBOX_CHECK_RUNTIME_URL', ['https']),
      deniedUrls: denied,
      clusterUrl: optional('SANDBOX_CHECK_CLUSTER_URL', ['http', 'https', 'tcp']),
      registryImage,
      readyTimeoutSeconds: config.limits.readyTimeoutSeconds,
      commandTimeoutMs: config.limits.commandTimeoutMs,
      agentRevision: setting(env, 'SUPPORT_AGENT_REVISION') ?? 'unknown',
      npmRegistry: optional('SANDBOX_CHECK_NPM_REGISTRY', ['https']),
      // Off until the cluster enforces the sandbox shape: in audit mode step 0 fails.
      admission: choice(env, 'SANDBOX_CHECK_ADMISSION', ['off', 'on'] as const, 'off') === 'on',
    },
  };
}

export interface SandboxCheckIo {
  /** The report (stdout). */
  out(text: string): void;
  /** Progress and log lines (stderr). */
  err(line: string): void;
}

export async function runSandboxCheckCli(
  argv: string[],
  env: NodeJS.ProcessEnv,
  io: SandboxCheckIo,
  deps: {
    signal?: AbortSignal;
    serviceAccountDir?: string;
    /** The provider for a validated configuration (tests); default: the real one. */
    provider?: (config: SandboxConfiguration, storageDir: string) => CheckProvider;
    options?: Omit<CheckOptions, 'signal' | 'progress' | 'develop'>;
  } = {},
): Promise<number> {
  let develop: boolean;
  try {
    const { values } = parseArgs({
      args: argv,
      options: { develop: { type: 'boolean', default: false } },
      strict: true,
      allowPositionals: false,
    });
    develop = values.develop;
  } catch {
    io.err(USAGE);
    return 64;
  }
  const refuse = (reason: string, step: string) => {
    io.err(`sandbox-check: refused: ${reason}`);
    const refused: CheckReport = {
      owner: null,
      podName: null,
      claimName: null,
      nodeName: null,
      agentRevision: setting(env, 'SUPPORT_AGENT_REVISION') ?? 'unknown',
      sandboxRevision: null,
      steps: [{ step, name: step, status: 'fail', ms: 0, detail: reason }],
      result: 'fail',
    };
    io.out(formatReport(refused));
    return 1;
  };
  let settings: ReturnType<typeof sandboxCheckSettings>;
  try {
    settings = sandboxCheckSettings(env, { serviceAccountDir: deps.serviceAccountDir });
  } catch (error) {
    return refuse(
      error instanceof RuntimeConfigurationError ? error.message : 'the settings are invalid',
      'settings',
    );
  }
  const storageDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sandbox-check-'));
  try {
    const log: StageLogger = {
      info: (line) => io.err(`info  [sandbox] ${line}`),
      warn: (line) => io.err(`warn  [sandbox] ${line}`),
      error: (line) => io.err(`error [sandbox] ${line}`),
    };
    let provider: CheckProvider;
    try {
      const created =
        deps.provider?.(settings.config, storageDir) ??
        createSandboxProvider(settings.config, {
          storageDir,
          log,
          env,
          serviceAccountDir: deps.serviceAccountDir,
          agentRevision: settings.check.agentRevision,
        });
      // The settings refused every other provider; describe() needs the Kubernetes one.
      if (!('describe' in created)) throw new Error('needs the kubernetes-pods provider');
      provider = created;
    } catch (error) {
      return refuse(`no Kubernetes connection: ${(error as Error).message}`, 'connection');
    }
    io.err(`sandbox-check: owner ${settings.check.owner}${develop ? ', develop level' : ''}`);
    const report = await runSandboxCheck(provider, settings.check, {
      ...deps.options,
      develop,
      signal: deps.signal,
      progress: io.err,
    });
    io.out(formatReport(report));
    return report.result === 'pass' ? 0 : 1;
  } finally {
    // The record holds the daemon token; the sandbox is closed by now.
    fs.rmSync(storageDir, { recursive: true, force: true });
  }
}

const invokedAsMain = process.argv[1]?.endsWith('sandbox-check.mjs') === true;
if (invokedAsMain) {
  const controller = new AbortController();
  let signals = 0;
  for (const name of ['SIGTERM', 'SIGINT'] as const)
    process.on(name, () => {
      signals += 1;
      if (signals > 1) {
        console.error(`sandbox-check: ${name} again; exiting without waiting for the close`);
        process.exit(1);
      }
      console.error(`sandbox-check: ${name}; stopping the steps and closing the sandbox`);
      controller.abort(new Error(`interrupted by ${name}`));
    });
  const code = await runSandboxCheckCli(
    process.argv.slice(2),
    process.env,
    { out: (text) => process.stdout.write(`${text}\n`), err: (line) => console.error(line) },
    { signal: controller.signal },
  ).catch((error: unknown) => {
    console.error(`sandbox-check: failed: ${(error as Error).message}`);
    return 1;
  });
  // The Kubernetes client keeps connections alive; nothing else is pending.
  process.stdout.write('', () => process.exit(code));
}
