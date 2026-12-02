import path from 'node:path';
import type { IntakeRequest } from '../../contracts/dto.js';
import { coordinatorRunConfiguration, type CoordinatorConfig } from '../configuration/config.js';
import { resolveChannelTools } from '../../integrations/tools/tool-profile.js';
import { gitlabViaRuntime } from '../../integrations/tools/runtime-client.js';
import { operationScopeLabel } from '../../integrations/gitlab/gitlab-operations.js';
import { normalizeGitlabOutput } from '../../integrations/gitlab/gitlab-rest-adapter.js';
import { createStageLogger, type StageLogger } from '../../infrastructure/logger.js';
import type { TrustedGitlab } from '../../domain/publication/checkouts.js';
import { checkGitlabRuntime, resolveGitlabCredential } from './gitlab-credential.js';
import { sweepWorkspaces } from '../../infrastructure/storage/workspace-retention.js';
import type { SandboxRuntime } from './sandbox-runtime.js';

/** What a run's coding tools get: process-local, never Workspace or framework state. */
export interface CodingContext {
  storageDir: string;
  gitlabHost: string;
  /** Only the Git transport reads it. */
  gitlabToken: string;
  redact(text: string): string;
  log: StageLogger;
  gitlab: TrustedGitlab;
  /** Deterministic tests only (loopback GitLab host): local clone transport. */
  transportUrl?: (canonicalPath: string) => string;
}

export interface CodingBinding {
  /** `explore` reads clones on the agent; `sandbox` develops in the thread's sandbox. */
  mode: 'explore' | 'sandbox';
  /** Part of the execution policy hash of a coding run. */
  version: string;
  /** Sandbox mode: the process's sandbox lifecycle (provider, sweeps, cancel). */
  sandbox?: SandboxRuntime;
  /** One retention pass over the coding store; `active` reports a running thread. */
  sweep?(active: (workspaceId: string) => boolean): Promise<string[]>;
  /** The run's context, or undefined when the channel has no ready GitLab. */
  prepare(input: {
    identity: IntakeRequest;
    signal: AbortSignal;
    authorize(): Promise<void>;
  }): Promise<CodingContext | undefined>;
}

/**
 * Trusted deployment binding for the coding tools (explore, and sandbox with
 * `sandbox`), restored from 79f4c4a (bindings/coding.ts). The channel's GitLab instance is pinned at the start
 * of a run and re-checked around every GitLab call; the Git credential stays
 * in this closure. Typed API operations still use the credential-owning
 * runtime. Adaptations: the credential resolution moved to
 * `gitlab-credential.ts` (shared with `admin-cli gitlab-probe`), and the
 * context carries no command or transfer settings (explore runs none).
 */
export function nativeCoding(options: {
  configuration(): Promise<CoordinatorConfig>;
  storageDir: string;
  adminUrl: string;
  adminToken: string;
  url: string;
  token: string;
  /** `ADMIN_CODING_SECRET_TOKEN`, for the GitLab credential read. */
  codingToken?: string;
  /** `CODING_WORKSPACE_TTL_DAYS`. */
  workspaceTtlDays: number;
  /** Sandbox mode's lifecycle; absent in explore. */
  sandbox?: SandboxRuntime;
}): CodingBinding {
  if (!path.isAbsolute(options.storageDir)) throw new Error('absolute coding store required');
  const retentionLog = createStageLogger('coding-retention');
  const logger = createStageLogger('native-coding');
  const sandbox = options.sandbox;
  return {
    ...(sandbox
      ? { mode: 'sandbox' as const, version: 'sandbox-1', sandbox }
      : { mode: 'explore' as const, version: 'explore-1' }),
    sweep: (active) =>
      sweepWorkspaces({
        storageDir: options.storageDir,
        ttlDays: options.workspaceTtlDays,
        active,
        ...(sandbox ? { closeSandbox: (id: string) => sandbox.closeForRetention(id) } : {}),
        log: retentionLog,
      }),
    async prepare({ identity, signal, authorize }) {
      const assigned = async () => {
        const cfg = await options.configuration();
        const current = coordinatorRunConfiguration(cfg, identity.teamId, identity.channelId);
        const profile = resolveChannelTools(
          {
            teamId: identity.teamId,
            channelId: identity.channelId,
            tools: current.tools,
            configVersion: cfg.version,
            modelKey: current.channel.modelKey,
            systemPrompt: current.channel.systemPrompt,
          },
          { gitlab: true },
        );
        return profile.gitlab;
      };
      const pinned = await assigned();
      if (!pinned) return;
      const checkBinding = async () => {
        signal.throwIfAborted();
        await authorize();
        if (JSON.stringify(await assigned()) !== JSON.stringify(pinned))
          throw new Error('coding GitLab binding changed');
      };
      const check = async () => {
        await checkBinding();
        await checkGitlabRuntime(options, pinned, identity.teamId);
      };
      let secret;
      try {
        secret = await resolveGitlabCredential(options, pinned, identity.teamId, checkBinding);
      } catch (error) {
        // Not ready (or another credential version): no coding tools this run.
        // The reason names an instance, a status or an HTTP code, never a value.
        logger.warn(
          `coding tools unavailable instance=${pinned.instanceId} reason=${error instanceof Error ? error.message.slice(0, 200) : 'error'}`,
        );
        await checkBinding();
        return;
      }
      const { redact } = secret;
      return {
        storageDir: options.storageDir,
        gitlabHost: pinned.host,
        gitlabToken: secret.credential,
        redact,
        log: {
          info: (s) => logger.info(redact(s)),
          warn: (s) => logger.warn(redact(s)),
          error: (s) => logger.error(redact(s)),
        },
        async gitlab(operation) {
          await check();
          const response = await gitlabViaRuntime(
            {
              instanceId: pinned.instanceId,
              teamId: identity.teamId,
              credentialVersion: pinned.credentialVersion,
              operation: operation.kind,
              operationArgs: operation,
              timeoutMs: 30000,
              maxOutputBytes: 200000,
            },
            options.url,
            options.token,
            40000,
            signal,
            check,
          );
          await check();
          if (response.status === 'not_run') throw new Error('GitLab operation refused');
          if (response.truncated) throw new Error('GitLab evidence incomplete');
          return normalizeGitlabOutput({
            operation: operation.kind,
            project: operationScopeLabel(operation),
            status: response.status,
            httpStatus: response.httpStatus,
            output: redact(response.output),
            error: response.error,
            ...('page' in operation ? { page: operation.page } : {}),
            ...('per_page' in operation ? { per_page: operation.per_page } : {}),
            ...(operation.kind === 'search' ? { scope: operation.scope } : {}),
            textMeta: response.textMeta,
          });
        },
      };
    },
  };
}
