/**
 * The `SANDBOX_*` settings (handover section 8, "Sandbox settings"): startup
 * and `admin-cli config-check` with `CODING_MODE=sandbox`, and
 * `admin-cli sandbox-check`, which works without `CODING_MODE`. Like every configuration rule they need no network; the template
 * files are read and validated here, and no value is ever printed.
 */
import fs from 'node:fs';
import path from 'node:path';
import { RuntimeConfigurationError } from '../infrastructure/configuration-error.js';
import { readSecret } from '../infrastructure/secret.js';
import {
  parseClaimTemplate,
  parsePodTemplate,
  TemplateError,
  type SandboxTemplates,
} from '../infrastructure/sandbox/templates.js';
import type { SandboxLimits } from '../infrastructure/sandbox/provider.js';
import type { StageLogger } from '../infrastructure/logger.js';
import {
  inClusterConnection,
  KubeClient,
  type KubeConnection,
} from '../infrastructure/sandbox/kube-client.js';
import { hasLiveWatch } from '../domain/publication/ci-watch.js';
import { KubernetesPodsProvider } from '../infrastructure/sandbox/kubernetes-pods.js';
import { workspacePaths } from '../infrastructure/storage/workspace-paths.js';
import { SandboxRecordStore } from '../infrastructure/sandbox/records.js';
import { StaticSandboxProvider } from '../infrastructure/sandbox/static-provider.js';
import {
  choice,
  DEFAULT_WORKSPACE_TTL_DAYS,
  integer,
  required,
  serviceUrl,
  setting,
} from './settings.js';

/** `kubernetes-claims` (v2) is not implemented; the in-process fake is test code. */
export const SANDBOX_PROVIDERS = ['kubernetes-pods', 'static'] as const;

/** Where Kubernetes mounts the pod's service account. */
export const SERVICE_ACCOUNT_DIR = '/var/run/secrets/kubernetes.io/serviceaccount';

export type SandboxConfiguration = {
  /** Value of the `support-agent/sandbox-owner` label. */
  owner: string;
  limits: SandboxLimits;
} & (
  | {
      provider: 'kubernetes-pods';
      namespace: string;
      image: string;
      templates: SandboxTemplates;
    }
  | {
      /** One fixed daemon (the Compose test instance, T3). */
      provider: 'static';
      url: string;
      token: string;
    }
);

const LABEL_VALUE = /^[A-Za-z0-9]([-A-Za-z0-9_.]{0,61}[A-Za-z0-9])?$/;
const NAMESPACE = /^[a-z0-9]([-a-z0-9]{0,61}[a-z0-9])?$/;

function template(env: NodeJS.ProcessEnv, name: string, parse: (text: string) => object) {
  const file = required(env, name);
  let text: string;
  try {
    text = fs.readFileSync(file, 'utf8');
  } catch {
    throw new RuntimeConfigurationError(`${name} unreadable`);
  }
  try {
    return parse(text) as Record<string, unknown>;
  } catch (error) {
    if (error instanceof TemplateError)
      throw new RuntimeConfigurationError(`${name} ${error.message}`);
    throw error;
  }
}

function namespace(env: NodeJS.ProcessEnv, serviceAccountDir: string, offline: boolean): string {
  let value = setting(env, 'SANDBOX_NAMESPACE');
  // Offline (config-check outside the pod) the pod's own namespace is unknown.
  if (value === undefined && offline) return '';
  if (value === undefined) {
    try {
      value = fs.readFileSync(path.join(serviceAccountDir, 'namespace'), 'utf8').trim();
    } catch {
      throw new RuntimeConfigurationError(
        'SANDBOX_NAMESPACE required outside a pod with a service account',
      );
    }
  }
  if (!NAMESPACE.test(value))
    throw new RuntimeConfigurationError('SANDBOX_NAMESPACE must be a Kubernetes namespace name');
  return value;
}

/**
 * Validates the sandbox settings. `owner` overrides `SUPPORT_AGENT_INSTANCE`
 * (sandbox-check runs under its own owner); `serviceAccountDir` is for tests;
 * `offline` leaves an unset `SANDBOX_NAMESPACE` unresolved (empty).
 */
export function sandboxConfiguration(
  env: NodeJS.ProcessEnv,
  options: { owner?: string; serviceAccountDir?: string; offline?: boolean } = {},
): SandboxConfiguration {
  const provider = setting(env, 'SANDBOX_PROVIDER');
  if (provider === undefined) throw new RuntimeConfigurationError('SANDBOX_PROVIDER required');
  const kind = choice(env, 'SANDBOX_PROVIDER', SANDBOX_PROVIDERS, 'kubernetes-pods');
  const owner = options.owner ?? required(env, 'SUPPORT_AGENT_INSTANCE');
  if (!LABEL_VALUE.test(owner))
    throw new RuntimeConfigurationError(
      options.owner === undefined
        ? 'SUPPORT_AGENT_INSTANCE must be a valid Kubernetes label value for the sandbox owner'
        : 'the sandbox owner must be a valid Kubernetes label value',
    );
  const workspaceTtlDays = integer(
    env,
    'CODING_WORKSPACE_TTL_DAYS',
    1,
    365,
    DEFAULT_WORKSPACE_TTL_DAYS,
  );
  const limits: SandboxLimits = {
    max: integer(env, 'SANDBOX_MAX', 1, 100, 5),
    maxParked: integer(env, 'SANDBOX_MAX_PARKED', 1, 100, 5),
    idleTtlSeconds: integer(env, 'SANDBOX_IDLE_TTL_SECONDS', 60, 86_400, 1800),
    parkTtlDays: integer(env, 'SANDBOX_PARK_TTL_DAYS', 1, 365, 2),
    readyTimeoutSeconds: integer(env, 'SANDBOX_READY_TIMEOUT_SECONDS', 30, 3600, 300),
    commandTimeoutMs: integer(env, 'SANDBOX_COMMAND_TIMEOUT_MS', 1000, 3_600_000, 600_000),
  };
  // A parked claim never outlives the workspace that would resume it.
  if (limits.parkTtlDays > workspaceTtlDays)
    throw new RuntimeConfigurationError(
      'SANDBOX_PARK_TTL_DAYS must not exceed CODING_WORKSPACE_TTL_DAYS',
    );
  if (kind === 'static')
    return {
      provider: kind,
      owner,
      limits,
      url: serviceUrl(required(env, 'SANDBOX_STATIC_URL'), 'SANDBOX_STATIC_URL'),
      token: readSecret(env, 'SANDBOX_STATIC_TOKEN'),
    };
  const image = required(env, 'SANDBOX_IMAGE');
  const pod = template(env, 'SANDBOX_TEMPLATE_FILE', parsePodTemplate);
  const claim = template(env, 'SANDBOX_CLAIM_TEMPLATE_FILE', parseClaimTemplate);
  return {
    provider: kind,
    owner,
    limits,
    namespace: namespace(
      env,
      options.serviceAccountDir ?? SERVICE_ACCOUNT_DIR,
      options.offline === true,
    ),
    image,
    templates: { pod, claim },
  };
}

/**
 * The provider for a validated configuration. The Kubernetes provider talks
 * to the API with the pod's service account unless `connection` is given
 * (tests); `storageDir` holds the lease records (a temp dir for sandbox-check).
 */
export function createSandboxProvider(
  config: SandboxConfiguration,
  deps: {
    storageDir: string;
    log: StageLogger;
    env?: NodeJS.ProcessEnv;
    serviceAccountDir?: string;
    connection?: KubeConnection;
    agentRevision?: string | null;
  },
): KubernetesPodsProvider | StaticSandboxProvider {
  if (config.provider === 'static')
    return new StaticSandboxProvider({
      url: config.url,
      token: config.token,
      readyTimeoutSeconds: config.limits.readyTimeoutSeconds,
      log: deps.log,
    });
  const connection =
    deps.connection ??
    inClusterConnection(deps.env ?? process.env, deps.serviceAccountDir ?? SERVICE_ACCOUNT_DIR);
  return new KubernetesPodsProvider({
    owner: config.owner,
    image: config.image,
    templates: config.templates,
    limits: config.limits,
    kube: new KubeClient(connection, config.namespace),
    records: new SandboxRecordStore(deps.storageDir),
    log: deps.log,
    agentRevision: deps.agentRevision ?? null,
    // The idle sweep keeps a watched sandbox hot; the park TTL and the
    // parked limit keep it.
    watched: pipelineWatched(deps.storageDir),
  });
}

/**
 * Whether a live pipeline watch (or a publication's pending watch) holds the
 * workspace, read from its records in the coding store, so it holds across a
 * restart: the Kubernetes provider's idle sweep doesn't suspend its sandbox,
 * and its park TTL and parked limit never close it. A record unchanged for
 * 24 hours no longer counts (a watch ends by then; one the poller can't
 * end, after a rollback to `CODING_PUBLISH=off`, must not keep a pod).
 */
export const pipelineWatched =
  (storageDir: string) =>
  (workspaceId: string): boolean =>
    hasLiveWatch(workspacePaths(storageDir, workspaceId).root, Date.now());
