import path from 'node:path';
import type { IntakeRequest } from '../../contracts/dto.js';
import { coordinatorRunConfiguration, type CoordinatorConfig } from '../configuration/config.js';
import { resolveChannelTools } from '../../integrations/tools/tool-profile.js';
import {
  gitlabViaRuntime,
  UncertainOutcomeError,
} from '../../integrations/tools/runtime-client.js';
import {
  isGitlabWriteOperation,
  operationScopeLabel,
  type ValidatedGitlabArgs,
} from '../../integrations/gitlab/gitlab-operations.js';
import {
  GitlabAnswerTooLarge,
  isGitlabRefusal,
  normalizeGitlabOutput,
} from '../../integrations/gitlab/gitlab-rest-adapter.js';
import { createStageLogger, type StageLogger } from '../../infrastructure/logger.js';
import type { TrustedGitlab } from '../../domain/publication/checkouts.js';
import type { GitBrokerTarget, PublicationAssignment } from '../../domain/publication/publisher.js';
import { GitlabNotSentError } from '../../domain/publication/publish-project.js';
import { checkGitlabRuntime, type GitlabRuntimeSource } from './gitlab-runtime.js';
import { sweepWorkspaces } from '../../infrastructure/storage/workspace-retention.js';
import type { EffectiveGitlab } from '../../integrations/tools/tool-profile.js';
import type { SandboxProvider } from '../../infrastructure/sandbox/provider.js';
import type { SandboxRuntime } from './sandbox-runtime.js';
import { TaskCompletionSweep, type AssignedGitlab } from './task-completion.js';
import { GitlabMentions } from './gitlab-mentions.js';
import { CiWatchPoller } from './ci-watch.js';
import { MergeRequestStatus } from './mr-status.js';
import { MergeRequestDigests, type GitlabAssignmentState } from './mr-digests.js';
import { readWatch } from '../../domain/publication/ci-watch.js';

/** What a run's coding tools get: process-local, never Workspace or framework state. */
export interface CodingContext {
  storageDir: string;
  gitlabHost: string;
  /**
   * Remote Git of the run: the CLI runtime's Git broker and the run's pins.
   * The GitLab credential stays in the CLI runtime.
   */
  gitBroker: GitBrokerTarget;
  /** Removes the CLI runtime's bearer (git's environment holds it) from text. */
  redact(text: string): string;
  log: StageLogger;
  gitlab: TrustedGitlab;
  /** The channel's GitLab assignment the run pinned (a publication records it). */
  gitlabAssignment: PublicationAssignment;
  draftMergeRequests?: { reviewers: string[] };
  /** Deterministic tests only (loopback GitLab host): local clone transport. */
  transportUrl?: (canonicalPath: string) => string;
}

/** A trusted GitLab call's bound; an upload sends up to 32 MiB and gets longer. */
const GITLAB_TIMEOUT_MS = 30_000;
const GITLAB_UPLOAD_TIMEOUT_MS = 180_000;

export interface CodingBinding {
  /** `explore` reads clones on the agent; `sandbox` develops in the thread's sandbox. */
  mode: 'explore' | 'sandbox';
  /** `CODING_PUBLISH=on` (sandbox mode only): the `publish` tool and its receipts. */
  publish: boolean;
  review?: boolean;
  /** Part of the execution policy hash of a coding run. */
  version: string;
  /** The coding store (workspaces, routes, watches); tests' bindings may have none. */
  storageDir?: string;
  /** Sandbox mode: the process's sandbox lifecycle (provider, sweeps, cancel). */
  sandbox?: SandboxRuntime;
  /** One retention pass over the coding store; `active` reports a running thread. */
  sweep?(active: (workspaceId: string) => boolean): Promise<string[]>;
  /**
   * `CODING_PUBLISH=on`: the task-completion sweep, run by the sandbox
   * lifecycle's pass with its ready provider; `active` reports a running
   * thread.
   */
  completeTasks?(
    provider: SandboxProvider,
    active: (workspaceId: string) => boolean,
  ): Promise<void>;
  /**
   * `CODING_PUBLISH=on`: the pipeline watch, with `CI_FIX_MAX_ATTEMPTS` as
   * its repair budget (0: it reports, with no fix run). The agent service
   * runs its pass before the task-completion sweep and gives it the
   * admission and the report; `recheck` is the task-completion check at a
   * watch's end.
   */
  watch?: {
    poller: CiWatchPoller;
    maxAttempts: number;
    recheck(workspaceId: string): void;
    /**
     * Whether the channel still holds the GitLab assignment the checkout's
     * watch read its job logs through: a fix run's prompt carries them, so
     * its admission and every authority check of its run require it. `cfg`
     * is the configuration an authority check just read: the assignment is
     * judged in that same configuration.
     */
    assigned(workspaceId: string, slug: string, cfg?: CoordinatorConfig): Promise<boolean>;
    /** `CODING_MR_STATUS=on`: the task merge requests and their status messages. */
    status?: MergeRequestStatus;
    /** `CODING_MR_MENTIONS=on`: the mention pass and a mention run's reply. */
    mentions?: GitlabMentions;
    /** `CODING_MR_DIGESTS=on`: the comment digests of task merge requests. */
    digests?: MergeRequestDigests;
    /**
     * With `digests`: whether the channel's settings still assign `instanceId`
     * on `host`, and whether it is ready now.
     */
    assignment?(
      teamId: string,
      channelId: string,
      instanceId: string,
      host: string,
    ): Promise<GitlabAssignmentState>;
    /** With `mentions`: whether the channel holds `instanceId` on `host` in `cfg` (a mention run's). */
    holds?(
      teamId: string,
      channelId: string,
      instanceId: string,
      host: string,
      cfg?: CoordinatorConfig,
    ): Promise<boolean>;
  };
  /** The run's context, or undefined when the channel has no ready GitLab. */
  prepare(input: {
    identity: IntakeRequest;
    signal: AbortSignal;
    authorize(): Promise<void>;
  }): Promise<CodingContext | undefined>;
}

/** The channel's ready GitLab assignment in this configuration, or null. */
function channelGitlab(
  cfg: CoordinatorConfig,
  teamId: string,
  channelId: string,
): EffectiveGitlab | null {
  const current = coordinatorRunConfiguration(cfg, teamId, channelId);
  return resolveChannelTools(
    {
      teamId,
      channelId,
      tools: current.tools,
      configVersion: cfg.version,
      modelKey: current.channel.modelKey,
      systemPrompt: current.channel.systemPrompt,
    },
    { gitlab: true },
  ).gitlab;
}

/**
 * One typed GitLab operation through the CLI runtime, which owns the
 * credential, for the pinned instance. `check` runs before a read is sent
 * again after a lost connection; `redact` cleans the output.
 */
async function gitlabCall(
  source: GitlabRuntimeSource,
  pinned: EffectiveGitlab,
  teamId: string,
  operation: ValidatedGitlabArgs,
  call: { signal?: AbortSignal; check: () => Promise<void>; redact: (text: string) => string },
) {
  const timeoutMs =
    operation.kind === 'upload_project_file' ? GITLAB_UPLOAD_TIMEOUT_MS : GITLAB_TIMEOUT_MS;
  const response = await gitlabViaRuntime(
    {
      instanceId: pinned.instanceId,
      teamId,
      credentialVersion: pinned.credentialVersion,
      operation: operation.kind,
      operationArgs: operation,
      timeoutMs,
      maxOutputBytes: 200000,
    },
    source.url,
    source.token,
    timeoutMs + 10_000,
    call.signal,
    call.check,
  );
  try {
    await call.check();
  } catch (error) {
    if (!isGitlabWriteOperation(operation.kind) || response.status === 'not_run') throw error;
    if (!isGitlabRefusal(response))
      throw new UncertainOutcomeError(
        `GitLab ${operation.kind} was sent, but the GitLab check after it failed (${error instanceof Error ? error.message : String(error)}); its outcome is unconfirmed`,
      );
  }
  // Refused before it was sent: a write changed nothing.
  if (response.status === 'not_run')
    throw new GitlabNotSentError(
      // The runtime's refusal is a fixed sentence (never upstream text).
      typeof response.refused === 'string' && response.refused !== ''
        ? response.refused.slice(0, 300)
        : 'GitLab operation refused',
      response.final === true,
    );
  // A job trace keeps its first or last part by design; its retention
  // report says how much (the normalized trace carries it, as for the model).
  const retainedTrace =
    operation.kind === 'get_job_trace' &&
    response.status === 'completed' &&
    response.textMeta !== undefined;
  if (response.truncated && !retainedTrace && response.status === 'completed') {
    if (isGitlabWriteOperation(operation.kind))
      throw new UncertainOutcomeError(
        `GitLab ${operation.kind} was sent, but its answer is incomplete; its outcome is unconfirmed`,
      );
    throw new GitlabAnswerTooLarge();
  }
  return normalizeGitlabOutput({
    operation: operation.kind,
    project: operationScopeLabel(operation),
    status: response.status,
    httpStatus: response.httpStatus,
    output: call.redact(response.output),
    error: response.error,
    ...('page' in operation ? { page: operation.page } : {}),
    ...('per_page' in operation ? { per_page: operation.per_page } : {}),
    ...(operation.kind === 'search' ? { scope: operation.scope } : {}),
    // A trusted read: the pipeline watch and the status message read the head
    // pipeline; the mention pass reads whole discussions.
    headPipeline: true,
    trusted: true,
    textMeta: response.textMeta,
  });
}

/**
 * A trusted read through the GitLab assignment a publication recorded;
 * `writes` are the writes this caller may also send (the pipeline watch
 * marks a draft ready, the mention pass replies and marks To-Dos done).
 */
export function assignedGitlab(
  options: GitlabRuntimeSource & { configuration(): Promise<CoordinatorConfig> },
  writes: readonly string[] = [],
): AssignedGitlab {
  return async (assignment, host, operation, beforeSend) => {
    if (isGitlabWriteOperation(operation.kind) && !writes.includes(operation.kind))
      throw new Error(
        writes.length ? `this caller only sends ${writes.join(', ')}` : 'the sweeps only read',
      );
    const pinned = channelGitlab(
      await options.configuration(),
      assignment.teamId,
      assignment.channelId,
    );
    if (pinned === null) throw new Error('the channel has no ready GitLab assignment');
    if (pinned.instanceId !== assignment.instanceId || pinned.host.trim().toLowerCase() !== host)
      throw new Error("the channel's GitLab assignment changed since the publication");
    const check = () => checkGitlabRuntime(options, pinned, assignment.teamId);
    await check();
    beforeSend?.();
    // The CLI runtime redacts every credential it holds from what it answers.
    return gitlabCall(options, pinned, assignment.teamId, operation, {
      check,
      redact: (text) => text,
    });
  };
}

function sandboxVersion(publish: boolean, draft: boolean): string {
  if (!publish) return 'sandbox-4';
  return draft ? 'sandbox-publish-draft-4' : 'sandbox-publish-8';
}

/**
 * Trusted deployment binding for the coding tools (explore, and sandbox with
 * `sandbox`), restored from 79f4c4a (bindings/coding.ts). The channel's GitLab instance is pinned at the start
 * of a run and re-checked around every GitLab call. The agent holds no
 * GitLab credential: typed API operations and Git (through its broker) both
 * go through the credential-owning CLI runtime. Adaptations: the runtime
 * check is in `gitlab-runtime.ts`, and the context carries no command or
 * transfer settings (explore runs none).
 */
export function nativeCoding(options: {
  configuration(): Promise<CoordinatorConfig>;
  storageDir: string;
  /** The CLI runtime (`CLI_RUNTIME_URL`, `CLI_RUNTIME_TOKEN`): GitLab calls and Git. */
  url: string;
  token: string;
  /** `CODING_WORKSPACE_TTL_DAYS`. */
  workspaceTtlDays: number;
  /** Sandbox mode's lifecycle; absent in explore. */
  sandbox?: SandboxRuntime;
  /** `CODING_PUBLISH=on`; only with `sandbox`. */
  publish?: boolean;
  /** `CI_FIX_MAX_ATTEMPTS`: the pipeline watch's repair budget; above 0 only with `publish`. */
  ciFixMaxAttempts?: number;
  mrDraft?: boolean;
  mrReviewers?: string[];
  review?: boolean;
  /** `CODING_MR_STATUS=on`; only with `publish`. */
  mrStatus?: boolean;
  /** `CODING_MR_MENTIONS=on`; only with `mrStatus`. */
  mrMentions?: boolean;
  /** `CODING_MR_DIGESTS=on`; only with `mrStatus`. */
  mrDigests?: boolean;
}): CodingBinding {
  if (!path.isAbsolute(options.storageDir)) throw new Error('absolute coding store required');
  const retentionLog = createStageLogger('coding-retention');
  const logger = createStageLogger('native-coding');
  const sandbox = options.sandbox;
  const publish = sandbox !== undefined && options.publish === true;
  // The task-completion sweep reads a task MR through the assignment its
  // publication recorded, while the channel still has it. The read goes
  // through the CLI runtime, which holds the credential: the agent never
  // fetches it (its Git goes through the runtime's broker too).
  const tasks = publish
    ? new TaskCompletionSweep({
        storageDir: options.storageDir,
        log: createStageLogger('task-completion'),
        gitlab: assignedGitlab(options),
      })
    : null;
  const ciFix = publish ? (options.ciFixMaxAttempts ?? 0) : 0;
  const draft =
    publish && options.mrDraft === true ? { reviewers: options.mrReviewers ?? [] } : undefined;
  /** Whether the channel holds the GitLab instance `instanceId` on `host` in `cfg`. */
  const holds = async (
    teamId: string,
    channelId: string,
    instanceId: string,
    host: string,
    cfg?: CoordinatorConfig,
  ) => {
    const pinned = channelGitlab(cfg ?? (await options.configuration()), teamId, channelId);
    return (
      pinned !== null &&
      pinned.instanceId === instanceId &&
      pinned.host.trim().toLowerCase() === host
    );
  };
  /** The same assignment as configured: an instance that is not ready keeps it. */
  const assignment = async (
    teamId: string,
    channelId: string,
    instanceId: string,
    host: string,
  ): Promise<GitlabAssignmentState> => {
    const { tools } = coordinatorRunConfiguration(await options.configuration(), teamId, channelId);
    const assigned = tools.find(
      (tool) =>
        tool.kind === 'gitlab' &&
        tool.instanceId === instanceId &&
        tool.host?.trim().toLowerCase() === host,
    );
    return assigned ? (assigned.ready ? 'ready' : 'unready') : 'lost';
  };
  const digests =
    tasks && options.mrStatus === true && options.mrDigests === true
      ? new MergeRequestDigests({
          gitlab: assignedGitlab(options),
          mentions: options.mrMentions === true,
          log: createStageLogger('mr-digests'),
        })
      : undefined;
  // Publication always watches its pipelines; the budget only allows fix runs.
  const watch = tasks
    ? {
        poller: new CiWatchPoller({
          storageDir: options.storageDir,
          maxAttempts: ciFix,
          gitlab: assignedGitlab(options, ['mark_merge_request_ready']),
          log: createStageLogger('ci-watch'),
          ready: draft ?? { reviewers: [] },
        }),
        maxAttempts: ciFix,
        ...(options.mrStatus === true
          ? {
              status: new MergeRequestStatus({
                storageDir: options.storageDir,
                gitlab: assignedGitlab(options),
                log: createStageLogger('mr-status'),
                ...(digests ? { digests } : {}),
              }),
            }
          : {}),
        ...(digests ? { digests, assignment } : {}),
        ...(options.mrStatus === true && options.mrMentions === true
          ? {
              mentions: new GitlabMentions({
                storageDir: options.storageDir,
                gitlab: assignedGitlab(options, [
                  'reply_to_merge_request_discussion',
                  'mark_todo_done',
                ]),
                holds,
                log: createStageLogger('gitlab-mentions'),
              }),
              holds,
            }
          : {}),
        recheck: (workspaceId: string) => tasks.recheck(workspaceId),
        assigned: async (workspaceId: string, slug: string, cfg?: CoordinatorConfig) => {
          const watched = readWatch(options.storageDir, workspaceId, slug);
          // A watch whose end is saved serves no fix run any more.
          if (!watched || watched.ended) return false;
          const { teamId, channelId, instanceId } = watched.assignment;
          const pinned = channelGitlab(cfg ?? (await options.configuration()), teamId, channelId);
          return (
            pinned !== null &&
            pinned.instanceId === instanceId &&
            pinned.host.trim().toLowerCase() === watched.host
          );
        },
      }
    : undefined;
  return {
    // Publication changes the tool list and the instructions: its own version.
    ...(sandbox
      ? {
          mode: 'sandbox' as const,
          // Publication and draft merge requests change what publish answers.
          version: sandboxVersion(publish, draft !== undefined),
          sandbox,
        }
      : { mode: 'explore' as const, version: 'explore-1' }),
    publish,
    review: publish && options.review === true,
    storageDir: options.storageDir,
    sweep: (active) =>
      sweepWorkspaces({
        storageDir: options.storageDir,
        ttlDays: options.workspaceTtlDays,
        active,
        ...(sandbox
          ? { closeSandbox: (id: string) => sandbox.closeForRetention(id, () => active(id)) }
          : {}),
        // Only the poller removes a watch's record, after its end's report;
        // retention's 7-day backstop aside.
        ...(watch ? { watchPolled: true } : {}),
        log: retentionLog,
      }),
    ...(tasks
      ? {
          completeTasks: (provider, active) =>
            tasks.pass(provider, active, watch ? (id) => watch.poller.watched(id) : undefined),
        }
      : {}),
    ...(watch ? { watch } : {}),
    async prepare({ identity, signal, authorize }) {
      const assigned = async () =>
        channelGitlab(await options.configuration(), identity.teamId, identity.channelId);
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
        // The assignment may have changed while the runtime answered.
        await checkBinding();
      };
      try {
        await check();
      } catch (error) {
        // Not ready (or another credential version): no coding tools this run.
        // The reason names an instance, a status or an HTTP code, never a value.
        logger.warn(
          `coding tools unavailable instance=${pinned.instanceId} reason=${error instanceof Error ? error.message.slice(0, 200) : 'error'}`,
        );
        await checkBinding();
        return;
      }
      // Git's environment carries the runtime bearer: never in a log or GitLab text.
      const redact = (text: string) =>
        options.token.length >= 8 ? text.replaceAll(options.token, '[redacted]') : text;
      return {
        storageDir: options.storageDir,
        gitlabHost: pinned.host,
        gitBroker: {
          url: options.url,
          token: options.token,
          instanceId: pinned.instanceId,
          teamId: identity.teamId,
          credentialVersion: pinned.credentialVersion,
        },
        redact,
        log: {
          info: (s) => logger.info(redact(s)),
          warn: (s) => logger.warn(redact(s)),
          error: (s) => logger.error(redact(s)),
        },
        gitlabAssignment: {
          teamId: identity.teamId,
          channelId: identity.channelId,
          instanceId: pinned.instanceId,
        },
        draftMergeRequests: draft,
        async gitlab(operation) {
          await check();
          return gitlabCall(options, pinned, identity.teamId, operation, { signal, check, redact });
        },
      };
    },
  };
}
