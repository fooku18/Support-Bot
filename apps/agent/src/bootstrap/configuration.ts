/**
 * The agent's startup configuration rules. Startup runs them before it
 * connects to anything, and `admin-cli config-check --role agent` runs exactly
 * the same function (`agentStartupSettings`), so a configuration the check
 * accepts is one startup accepts. They need no database or network; secret
 * files are read to validate them, and no value is ever printed.
 *
 * Coding has its own switches, all off by default. An enabling value without
 * its prerequisite is a configuration error. Plain coding settings are ignored while coding is off.
 */
import fs from 'node:fs';
import { configuredOutputCaps, lengthRetries } from '../application/output-budget.js';
import path from 'node:path';
import { RuntimeConfigurationError } from '../infrastructure/configuration-error.js';
import { parseReanswerLadder } from '../application/reanswer.js';
import { readSecret } from '../infrastructure/secret.js';
import { egressProxyUrlProblem, modelFetch } from '../infrastructure/outbound.js';
import { postgresTransport } from '../infrastructure/storage/postgres-connection.js';
import { telemetryPoolConfig } from '../infrastructure/storage/telemetry-store.js';
import { loadModelProviders } from '../integrations/providers/access.js';
import { webReaderFromEnv } from '../integrations/web/gemini-reader.js';
import { replyDeciderFromEnv } from '../integrations/providers/reply-decider.js';
import {
  DEFAULT_WEB_LOOKUP_TAINT_MODE,
  WEB_LOOKUP_TAINT_MODES,
} from '../application/web-access.js';
import {
  choice,
  DEFAULT_WORKSPACE_TTL_DAYS,
  integer,
  PLACEHOLDER,
  required,
  serviceUrl,
  setting,
} from './settings.js';
import { sandboxConfiguration, type SandboxConfiguration } from './sandbox-configuration.js';
import { MAX_MR_REVIEWERS, parseReviewers } from '../integrations/gitlab/gitlab-operations.js';

export const CODING_MODES = ['off', 'sandbox'] as const;

export type CodingConfiguration =
  | { mode: 'off' }
  | {
      mode: 'sandbox';
      /** Absolute directory on a persistent volume (`NATIVE_CODING_STORE`). */
      storageDir: string;
      workspaceTtlDays: number;
      /** The validated `SANDBOX_*` settings and template files. */
      sandbox: SandboxConfiguration;
      /** `CODING_PUBLISH=on`: the `publish` tool and the GitLab writes. */
      publish: boolean;
      /**
       * `CI_FIX_MAX_ATTEMPTS` (0–10): the repair budget, fix runs per
       * pipeline watch. The watch itself runs whenever `publish` is on; with
       * 0 it reports a failed pipeline as a blocker without a fix run.
       */
      ciFixMaxAttempts: number;
      mrDraft: boolean;
      mrReviewers: string[];
      review: boolean;
      /**
       * `CODING_MR_STATUS=on`: the agent remembers the task merge requests it
       * opened (`native_agents.merge_requests`) and keeps one status message
       * per task merge request in the thread.
       */
      mrStatus: boolean;
      /**
       * `CODING_MR_MENTIONS=on`: a `@<bot>` comment by a project developer on a
       * task merge request starts a run that changes it and replies there.
       */
      mrMentions: boolean;
      /**
       * `CODING_MR_DIGESTS=on`: the requester can opt in to digests of new
       * comments on a task merge request, posted in the thread.
       */
      mrDigests: boolean;
      /**
       * `GITLAB_REVIEW_COMMENTS=on`: a review a person confirmed in Slack posts
       * its points as comments on the merge request.
       */
      reviewComments: boolean;
    };

export interface AgentConfiguration {
  /** CLI runtime service, required for coding; both or neither. */
  cli: { url: string; token: string } | undefined;
  coding: CodingConfiguration;
  /** Settings the agent ignores, by name (startup logs them, `config-check` prints them). */
  warnings: string[];
}

/** `NATIVE_CODING_STORE`: absolute; online also an existing, writable, real directory. */
function codingStore(env: NodeJS.ProcessEnv, offline: boolean): string {
  const dir = setting(env, 'NATIVE_CODING_STORE');
  if (dir === undefined)
    throw new RuntimeConfigurationError('CODING_MODE=sandbox requires NATIVE_CODING_STORE');
  if (!path.isAbsolute(dir))
    throw new RuntimeConfigurationError('NATIVE_CODING_STORE must be an absolute path');
  if (offline) return dir;
  let stat: fs.Stats;
  try {
    stat = fs.lstatSync(dir);
    fs.accessSync(dir, fs.constants.R_OK | fs.constants.W_OK | fs.constants.X_OK);
  } catch {
    throw new RuntimeConfigurationError('NATIVE_CODING_STORE must be a writable directory');
  }
  if (!stat.isDirectory())
    throw new RuntimeConfigurationError('NATIVE_CODING_STORE must be a writable directory');
  return dir;
}

/**
 * Validates the coding switches and their prerequisites. `offline` skips only
 * the store's filesystem check and, without `SANDBOX_NAMESPACE`, the service
 * account's namespace file (for `config-check --offline`); the sandbox
 * template files are validated either way. The `SANDBOX_*` settings are read
 * only in sandbox mode.
 */
export function codingConfiguration(
  env: NodeJS.ProcessEnv,
  options: { offline?: boolean; cli?: boolean } = {},
): CodingConfiguration {
  const mode = choice(env, 'CODING_MODE', CODING_MODES, 'off');
  const publish = choice(env, 'CODING_PUBLISH', ['off', 'on'] as const, 'off');
  const ciFix = integer(env, 'CI_FIX_MAX_ATTEMPTS', 0, 10, 0);
  if (publish === 'on' && mode !== 'sandbox')
    throw new RuntimeConfigurationError('CODING_PUBLISH=on requires CODING_MODE=sandbox');
  if (ciFix > 0 && publish !== 'on')
    throw new RuntimeConfigurationError('CI_FIX_MAX_ATTEMPTS above 0 requires CODING_PUBLISH=on');
  const mrDraft = choice(env, 'CODING_MR_DRAFT', ['off', 'on'] as const, 'off');
  if (mrDraft === 'on' && publish !== 'on')
    throw new RuntimeConfigurationError('CODING_MR_DRAFT=on requires CODING_PUBLISH=on');
  const review = choice(env, 'CODING_REVIEW', ['off', 'advise'] as const, 'off');
  if (review === 'advise' && publish !== 'on')
    throw new RuntimeConfigurationError('CODING_REVIEW=advise requires CODING_PUBLISH=on');
  const mrStatus = choice(env, 'CODING_MR_STATUS', ['off', 'on'] as const, 'off');
  if (mrStatus === 'on' && publish !== 'on')
    throw new RuntimeConfigurationError('CODING_MR_STATUS=on requires CODING_PUBLISH=on');
  const mrMentions = choice(env, 'CODING_MR_MENTIONS', ['off', 'on'] as const, 'off');
  if (mrMentions === 'on' && mrStatus !== 'on')
    throw new RuntimeConfigurationError('CODING_MR_MENTIONS=on requires CODING_MR_STATUS=on');
  const mrDigests = choice(env, 'CODING_MR_DIGESTS', ['off', 'on'] as const, 'off');
  if (mrDigests === 'on' && mrStatus !== 'on')
    throw new RuntimeConfigurationError('CODING_MR_DIGESTS=on requires CODING_MR_STATUS=on');
  const reviewComments = choice(env, 'GITLAB_REVIEW_COMMENTS', ['off', 'on'] as const, 'off');
  if (reviewComments === 'on' && publish !== 'on')
    throw new RuntimeConfigurationError('GITLAB_REVIEW_COMMENTS=on requires CODING_PUBLISH=on');
  const mrReviewers = reviewers(env);
  if (mrReviewers.length > 0 && mrDraft !== 'on')
    throw new RuntimeConfigurationError('CODING_MR_REVIEWERS requires CODING_MR_DRAFT=on');
  if (mode === 'off') return { mode };
  if (!options.cli)
    throw new RuntimeConfigurationError(
      `CODING_MODE=${mode} requires CLI_RUNTIME_URL and CLI_RUNTIME_TOKEN`,
    );
  const storageDir = codingStore(env, options.offline === true);
  const workspaceTtlDays = integer(
    env,
    'CODING_WORKSPACE_TTL_DAYS',
    1,
    365,
    DEFAULT_WORKSPACE_TTL_DAYS,
  );
  return {
    mode,
    storageDir,
    workspaceTtlDays,
    sandbox: sandboxConfiguration(env, { offline: options.offline === true }),
    publish: publish === 'on',
    ciFixMaxAttempts: ciFix,
    mrDraft: mrDraft === 'on',
    mrReviewers,
    review: review === 'advise',
    mrStatus: mrStatus === 'on',
    mrMentions: mrMentions === 'on',
    mrDigests: mrDigests === 'on',
    reviewComments: reviewComments === 'on',
  };
}

function reviewers(env: NodeJS.ProcessEnv): string[] {
  const raw = setting(env, 'CODING_MR_REVIEWERS');
  if (raw === undefined) return [];
  const names = parseReviewers(
    raw
      .split(',')
      .map((name) => name.trim())
      .filter((name) => name !== ''),
  );
  if (names === null)
    throw new RuntimeConfigurationError(
      `CODING_MR_REVIEWERS must be a comma list of at most ${MAX_MR_REVIEWERS} distinct GitLab usernames (without @)`,
    );
  return names;
}

/**
 * `CODE_MODE_URL`: the `code-mode` worker's http(s) origin, for example
 * `http://code-mode:9885`. Unset, Code Mode is not offered.
 */
function codeModeWorker(env: NodeJS.ProcessEnv): { url: string } | undefined {
  const url = setting(env, 'CODE_MODE_URL');
  if (url === undefined) return undefined;
  if (PLACEHOLDER.test(url)) throw new RuntimeConfigurationError('CODE_MODE_URL required');
  return { url: serviceUrl(url, 'CODE_MODE_URL') };
}

function tcpPort(env: NodeJS.ProcessEnv, name: string): number {
  const raw = required(env, name);
  const port = /^\d{1,5}$/.test(raw) ? Number(raw) : NaN;
  if (!(port >= 1 && port <= 65535))
    throw new RuntimeConfigurationError(`${name} must be a TCP port from 1 to 65535`);
  return port;
}

/** The configuration rules startup and `config-check --role agent` share. */
export function agentConfiguration(
  env: NodeJS.ProcessEnv,
  options: { offline?: boolean } = {},
): AgentConfiguration {
  const url = setting(env, 'CLI_RUNTIME_URL');
  const token = setting(env, 'CLI_RUNTIME_TOKEN');
  if (Boolean(url) !== Boolean(token))
    throw new RuntimeConfigurationError(
      'CLI_RUNTIME_URL and CLI_RUNTIME_TOKEN must be configured together',
    );
  // Same placeholder rule as every other required startup value.
  for (const [name, value] of [
    ['CLI_RUNTIME_URL', url],
    ['CLI_RUNTIME_TOKEN', token],
  ] as const)
    if (value !== undefined && PLACEHOLDER.test(value))
      throw new RuntimeConfigurationError(`${name} required`);
  const cli = url && token ? { url: serviceUrl(url), token } : undefined;
  const coding = codingConfiguration(env, { ...options, cli: cli !== undefined });
  // ADMIN_SECRET_TOKEN unlocks every tool credential; it stays with the CLI
  // runtime. The agent's Git goes through the runtime's broker.
  if (setting(env, 'ADMIN_SECRET_TOKEN') !== undefined)
    throw new RuntimeConfigurationError(
      'ADMIN_SECRET_TOKEN must not be set for the agent; tool credentials stay with the CLI runtime',
    );
  const warnings: string[] = [];
  // The agent reads no tool credential any more: the old coding read token is never used.
  if (setting(env, 'ADMIN_CODING_SECRET_TOKEN') !== undefined)
    warnings.push(
      'ADMIN_CODING_SECRET_TOKEN is set but ignored: the agent reads no GitLab credential (its Git goes through the CLI runtime); remove it',
    );
  return { cli, coding, warnings };
}

/** Every setting the agent process validates before it connects to anything. */
export function agentStartupSettings(env: NodeJS.ProcessEnv, options: { offline?: boolean } = {}) {
  const base = agentConfiguration(env, options);
  const token = required(env, 'SERVICE_TOKEN');
  const adminUrl = serviceUrl(required(env, 'ADMIN_URL'), 'ADMIN_URL');
  const adminToken = required(env, 'ADMIN_INTERNAL_TOKEN');
  const adapterUrl = serviceUrl(required(env, 'NATIVE_ADAPTER_URL'), 'NATIVE_ADAPTER_URL');
  const providers = loadModelProviders(env);
  let reanswerLadder;
  try {
    reanswerLadder = parseReanswerLadder(
      env.REANSWER_LADDER,
      providers.modelPolicy.models.map((model) => model.key),
    );
  } catch (error) {
    throw new RuntimeConfigurationError((error as Error).message);
  }
  const webReader = webReaderFromEnv(env, modelFetch);
  const replyDecider = replyDeciderFromEnv(env, providers);
  const instance = required(env, 'SUPPORT_AGENT_INSTANCE');
  const pgHost = required(env, 'NATIVE_PG_HOST');
  const postgres = {
    host: pgHost,
    ...postgresTransport(env, pgHost),
    password: readSecret(env, 'NATIVE_PG_PASSWORD'),
  };
  const telemetry = telemetryPoolConfig(env);
  const proxy = (env.EGRESS_PROXY_URL ?? '').trim();
  const proxyProblem = egressProxyUrlProblem(proxy);
  if (proxyProblem !== null)
    throw new RuntimeConfigurationError(`EGRESS_PROXY_URL ${proxyProblem}`);
  return {
    ...base,
    outputCaps: configuredOutputCaps(env),
    lengthRetries: lengthRetries(env.NATIVE_LENGTH_RETRIES),
    token,
    adminUrl,
    adminToken,
    adapterUrl,
    providers,
    webReader,
    replyDecider,
    instance,
    postgres,
    telemetry,
    egressProxyUrl: proxy || undefined,
    followups: choice(env, 'FOLLOWUPS', ['off', 'on'] as const, 'off') === 'on',
    webhooks: choice(env, 'WEBHOOKS', ['off', 'on'] as const, 'off') === 'on',
    webLookupTaint: choice(
      env,
      'WEB_LOOKUP_TAINT_MODE',
      WEB_LOOKUP_TAINT_MODES,
      DEFAULT_WEB_LOOKUP_TAINT_MODE,
    ),
    reanswerLadder,
    codeMode: codeModeWorker(env),
    bindHost: env.NATIVE_BIND_HOST ?? '0.0.0.0',
    port: tcpPort(env, 'NATIVE_APPLICATION_PORT'),
  };
}
