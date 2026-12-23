import {
  telemetryPool,
  checkTelemetryStorage,
  withTelemetryStore,
} from '../infrastructure/storage/telemetry-store.js';
import { DEFAULT_LENGTH_RETRIES } from '../application/output-budget.js';
import { nativeInstructions } from '../application/instructions.js';
import { Pool, type PoolClient } from 'pg';
import { startNativeApplication } from '../application/server.js';
import { nativeConfiguration } from '../application/configuration/native-configuration.js';
import { nativeMcpBinding } from '../application/bindings/mcp.js';
import { nativeReadServices } from '../application/bindings/read-services.js';
import { channelRunClient } from '../application/channel-runs.js';
import { createBudgetCheck } from '../application/budget-check.js';
import { checkNativeStorage, nativeStore } from '../infrastructure/storage/native-store.js';
import { awaitNativeMigrations } from '../infrastructure/storage/native-migrations.js';
import {
  coordinatorAdminSnapshot,
  coordinatorRunConfiguration,
} from '../application/configuration/config.js';
import {
  createChannelMemoryTransport,
  startChannelMemoryProxy,
} from '../integrations/slack/channel-memory.js';
import { createNativeInputClient } from '../integrations/slack/input-client.js';
import { describeVideo } from '../integrations/web/gemini-reader.js';
import { decideNewThread, decideThreadReply } from '../integrations/providers/reply-decider.js';
import { createNativeMessageClient } from '../integrations/slack/message-client.js';
import { CostLedger } from '../integrations/providers/ledger.js';
import { createStageLogger, type StageLogger } from '../infrastructure/logger.js';
import { AuthorityDenied } from '../application/errors.js';
import { fail, reason } from '../application/agent-support.js';
import { configureOutbound } from '../infrastructure/outbound.js';

import { agentStartupSettings } from './configuration.js';
import { nativeCoding } from '../application/bindings/coding.js';
import { SandboxRuntime } from '../application/bindings/sandbox-runtime.js';
import { createSandboxProvider } from './sandbox-configuration.js';
import { setting } from './settings.js';
import type { CrossPostClient } from '../mastra/tools/slack-cross-post.js';

/** Connection failures before a request is sent: the adapter got nothing. */
const UNCONNECTED = new Set([
  'ECONNREFUSED',
  'ENOTFOUND',
  'EAI_AGAIN',
  'EHOSTUNREACH',
  'ENETUNREACH',
  // undici gave up on the TCP connect: no request was sent.
  'UND_ERR_CONNECT_TIMEOUT',
]);

/** Whether a failed fetch never connected (refused, or no address or route). */
function unconnected(error: unknown): boolean {
  const cause = (error as { cause?: { code?: unknown; errors?: Array<{ code?: unknown }> } })
    ?.cause;
  if (!cause) return false;
  if (UNCONNECTED.has(String(cause.code))) return true;
  return (
    Array.isArray(cause.errors) &&
    cause.errors.length > 0 &&
    cause.errors.every((inner) => UNCONNECTED.has(String(inner?.code)))
  );
}

/** How long the agent waits for the adapter on each route. */
export function adapterTimeoutMs(route: string): number {
  if (route === '/native-delivery') return 180000;
  if (route === '/native-status') return 10000;
  if (route === '/native-mr-status') return 30000;
  return 90000;
}

/**
 * Calls the Slack adapter. A failure that surely did not reach it (no
 * connection, or a refusal before any handling) carries `notSent: true`.
 */
export function nativeAdapterCall(adapterUrl: string, token: string) {
  return async (route: string, body?: unknown): Promise<unknown> => {
    let response: Response;
    try {
      response = await fetch(`${adapterUrl}${route}`, {
        method: body === undefined ? 'GET' : 'POST',
        redirect: 'error',
        headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
        signal: AbortSignal.timeout(adapterTimeoutMs(route)),
      });
    } catch (error) {
      if (unconnected(error)) Object.assign(error as object, { notSent: true });
      throw error;
    }
    if (!response.ok)
      throw Object.assign(new Error('native adapter authority unavailable'), {
        code: `HTTP_${response.status}`,
        // A wrong token or an unknown route: refused before any handling.
        ...(response.status === 401 || response.status === 404 ? { notSent: true } : {}),
      });
    return response.json();
  };
}

/**
 * The Slack adapter's authority check. Its 403 (Slack verified that the
 * requester has no authority any more) is `AuthorityDenied`; any other
 * failure stays as it is, tried again by callers that retry.
 */
export function adapterAuthority(adapter: (route: string, body?: unknown) => Promise<unknown>) {
  return async (identity: object, step = false): Promise<void> => {
    try {
      await adapter('/native-authority/check', step ? { ...identity, step: true } : identity);
    } catch (error) {
      if ((error as { code?: unknown }).code === 'HTTP_403') throw new AuthorityDenied();
      throw error;
    }
  };
}

/**
 * The adapter's check of a fork's root before the agent freezes it. Its 403
 * (Slack shows another message there) refuses the transition with
 * `fork_root_unconfirmed`; any other failure stays as it is, transient.
 */
export function adapterForkRoot(adapter: (route: string, body?: unknown) => Promise<unknown>) {
  return async (identity: object, destinationRootTs: string, forkId: string): Promise<void> => {
    try {
      await adapter('/native-authority/fork-root', { identity, destinationRootTs, forkId });
    } catch (error) {
      if ((error as { code?: unknown }).code === 'HTTP_403') fail('fork_root_unconfirmed');
      throw error;
    }
  };
}

/** The adapter's cross-post routes: the bot token stays in the adapter. */
export function adapterCrossPosts(
  adapter: (route: string, body?: unknown) => Promise<unknown>,
): CrossPostClient {
  return {
    channels: async (value) =>
      (await adapter('/native-cross-post/channels', value)) as Awaited<
        ReturnType<CrossPostClient['channels']>
      >,
    destinations: async (value) =>
      (await adapter('/native-cross-post/destinations', value)) as Awaited<
        ReturnType<CrossPostClient['destinations']>
      >,
    prepare: async (value) =>
      (await adapter('/native-cross-post/prepare', value)) as Awaited<
        ReturnType<CrossPostClient['prepare']>
      >,
    send: async (value) =>
      (await adapter('/native-cross-post/send', value)) as Awaited<
        ReturnType<CrossPostClient['send']>
      >,
    sendListed: async (value) =>
      (await adapter('/native-cross-post/send-listed', value)) as Awaited<
        ReturnType<CrossPostClient['sendListed']>
      >,
  };
}

export function watchIdleConnections(pool: Pool, log: StageLogger) {
  pool.on('error', (error) => log.error(`idle database connection failed reason=${reason(error)}`));
}
export function holdExecutionLease(
  lease: PoolClient,
  log: StageLogger,
  closing: () => boolean,
  exit: (code: number) => void = (code) => process.exit(code),
) {
  lease.on('error', (error) => {
    if (closing()) return;
    log.error(`execution lease lost reason=${reason(error)}`);
    exit(1);
  });
}
/** Concrete executable native application. All credentials are process/secret
 * owned closures. No generic coordinator, runner claims or automatic recovery. */
export async function startNativeAnswerProcess(
  env: NodeJS.ProcessEnv,
  serve: (
    options: Parameters<typeof startNativeApplication>[0],
  ) => Promise<{ server: { close(): Promise<void> } }> = startNativeApplication,
) {
  // Exactly the rules `admin-cli config-check --role agent` runs, before anything connects.
  const settings = agentStartupSettings(env);
  const { cli, coding, token, adminUrl, adminToken, adapterUrl } = settings;
  const { providers, webReader, replyDecider, instance } = settings;
  const admission = { global: 8, perThread: 1 };
  const pool = new Pool({
    ...settings.postgres,
    database: 'native_answer',
    user: 'native_answer',
    // One singleton lease, bounded task leases, and two connections for native
    // storage/authority work. Task admission reserves this headroom too.
    max: admission.global + 3,
    connectionTimeoutMillis: 5000,
    keepAlive: true,
  });
  const log = createStageLogger('native-answer');
  for (const warning of settings.warnings) log.warn(`configuration: ${warning}`);
  watchIdleConnections(pool, log);
  let telemetry: Pool | undefined;
  let lease: PoolClient | undefined;
  const ledger = new CostLedger({
    adminUrl,
    adminToken,
    log: createStageLogger('model-providers'),
  });
  let memoryProxy: ReturnType<typeof startChannelMemoryProxy> | undefined;
  let memory: ReturnType<typeof createChannelMemoryTransport> | undefined;
  let application: Awaited<ReturnType<typeof serve>> | undefined;
  let closing: Promise<void> | undefined;
  const close = () =>
    (closing ??= (async () => {
      try {
        await application?.server.close();
      } finally {
        await memory?.close();
        await memoryProxy?.close();
        await ledger.close();
        if (lease) {
          await lease.query('SELECT pg_advisory_unlock(115,11513)');
          lease.release();
        }
        await telemetry?.end();
        await pool.end();
      }
    })());
  let stage = 'storage';
  try {
    await awaitNativeMigrations(pool, 90_000, (line) => log.info(line));
    await checkNativeStorage(pool);
    telemetry = telemetryPool(env, settings.telemetry);
    if (telemetry) await checkTelemetryStorage(telemetry);
    stage = 'execution-lease';
    lease = await pool.connect();
    holdExecutionLease(lease, log, () => closing !== undefined);
    if (!(await lease.query('SELECT pg_try_advisory_lock(115,11513) AS held')).rows[0].held)
      throw new Error('native execution authority already active');
    stage = 'configuration';
    const configuration = nativeConfiguration({
      adminUrl,
      adminToken,
      deployment: {
        modelPolicy: providers.modelPolicy,
        admission,
        execution: { maxInferenceInvocations: 1 },
      },
    });
    const adapter = nativeAdapterCall(adapterUrl, token);
    // Reuse the existing authenticated memory transport. The validated admin
    // snapshot is process-owned here, so its proxy can stay on loopback too.
    stage = 'channel-memory';
    memoryProxy = startChannelMemoryProxy({
      host: '127.0.0.1',
      port: 0,
      token,
      adminUrl,
      adminToken,
      ready: () => true,
    });
    await memoryProxy.ready;
    memory = createChannelMemoryTransport({
      baseUrl: `http://127.0.0.1:${memoryProxy.port}`,
      token,
    });
    configureOutbound(settings.egressProxyUrl);
    ledger.start();
    const readiness = async () => {
      try {
        await readinessChecks();
      } catch (error) {
        throw Object.assign(new Error('readiness failed', { cause: error }), {
          name: 'ReadinessError',
          stage,
        });
      }
    };
    const readinessChecks = async () => {
      stage = 'readiness-storage';
      await checkNativeStorage(pool);
      stage = 'readiness-configuration';
      const cfg = await configuration();
      const document = coordinatorAdminSnapshot(cfg).document;
      for (const channel of document.toolAssignments) {
        for (const key of [channel.modelKey, channel.planningModelKey, channel.codingModelKey])
          if (key && !cfg.modelPolicy.models.some((model) => model.key === key))
            throw new Error('an assigned model key is missing from MODEL_CATALOG');
      }
      stage = 'readiness-memory';
      for (const channel of document.toolAssignments)
        await memory!.snapshot({ teamId: channel.teamId, channelId: channel.channelId });
      stage = 'readiness-adapter';
      await adapter('/native-authority/ready');
    };
    // Sandbox runs build and test in the sandbox: an ideal end-to-end run
    // needed about 1600 s before model time, hence the hour.
    const { outputCaps, lengthRetries } = settings;
    const limits = {
      outputTokens: outputCaps.answer,
      ...(Object.values(outputCaps).some((cap) => cap !== outputCaps.answer) ? { outputCaps } : {}),
      ...(coding.mode === 'sandbox'
        ? { maxSteps: 150, timeoutMs: 3_600_000 }
        : { maxSteps: 25, timeoutMs: 300000 }),
    };
    // Sandbox mode: one provider for the process, reconciled before coding
    // runs use it. A failure leaves the sandbox tools refusing, never a crash.
    let sandbox: SandboxRuntime | undefined;
    if (coding.mode === 'sandbox') {
      stage = 'sandbox';
      const config = coding.sandbox;
      const sandboxLog = createStageLogger('sandbox');
      sandbox = new SandboxRuntime({
        provider: () =>
          createSandboxProvider(config, {
            storageDir: coding.storageDir,
            log: sandboxLog,
            env,
            agentRevision: setting(env, 'SUPPORT_AGENT_REVISION') ?? null,
          }),
        commandTimeoutMs: config.limits.commandTimeoutMs,
        log: sandboxLog,
      });
      await sandbox.start();
    }
    const messages = createNativeMessageClient({ baseUrl: adapterUrl, token });
    stage = 'dependency-readiness';
    application = await serve({
      service: {
        pool,
        log,
        storage: telemetry
          ? withTelemetryStore(nativeStore(pool), pool, telemetry)
          : nativeStore(pool),
        observability: !!telemetry,
        configuration,
        budget: createBudgetCheck({ adminUrl, adminToken }),
        limits: lengthRetries === DEFAULT_LENGTH_RETRIES ? limits : { ...limits, lengthRetries },
        bindModel: (model, identity, attribution) =>
          providers.bind(
            model,
            attribution && {
              sink: ledger,
              run: {
                instance,
                teamId: identity.teamId,
                channelId: identity.channelId,
                rootTs: identity.rootTs || null,
                requesterUserId: identity.userId,
                runId: attribution.runId,
                runSeq: attribution.runSeq,
                attempt: 1,
                model,
                mode: attribution.studio ? 'studio' : 'answer',
              },
            },
          ),
        instructions: nativeInstructions(limits, {
          ...(coding.mode === 'sandbox' ? { coding: coding.mode } : {}),
          ...(coding.mode === 'sandbox' && coding.publish ? { publish: true } : {}),
          ...(coding.mode === 'sandbox' && coding.mrDraft ? { draft: true } : {}),
        }),
        ...(coding.mode === 'sandbox' && sandbox && cli
          ? {
              coding: nativeCoding({
                configuration,
                storageDir: coding.storageDir,
                workspaceTtlDays: coding.workspaceTtlDays,
                ...cli,
                sandbox,
                ...(coding.publish
                  ? {
                      publish: true,
                      ciFixMaxAttempts: coding.ciFixMaxAttempts,
                      mrDraft: coding.mrDraft,
                      mrReviewers: coding.mrReviewers,
                      review: coding.review,
                      mrStatus: coding.mrStatus,
                      mrMentions: coding.mrMentions,
                      mrDigests: coding.mrDigests,
                    }
                  : {}),
              }),
            }
          : {}),
        inputs: createNativeInputClient({ baseUrl: adapterUrl, token }),
        ...(webReader
          ? {
              videoReader: (video, mimeType, signal) =>
                describeVideo(webReader, video, mimeType, signal),
            }
          : {}),
        ...(settings.followups ? { followups: true as const } : {}),
        reanswerLadder: settings.reanswerLadder,
        channelRuns: channelRunClient({ adminUrl, adminToken, adapter, messages }),
        crossPosts: adapterCrossPosts(adapter),
        ...(coding.mode === 'sandbox' && coding.reviewComments && cli
          ? { reviewComments: cli }
          : {}),
        ...(settings.webhooks ? { webhooks: true as const } : {}),
        webLookupTaint: settings.webLookupTaint,
        ...(settings.codeMode
          ? {
              codeMode: {
                url: settings.codeMode.url,
                log: (line: string) => log.warn(line),
              },
            }
          : {}),
        messages,
        status: (value) => adapter('/native-status', value),
        mergeRequestStatus: async (value) =>
          (await adapter('/native-mr-status', value)) as { ts?: string },
        send: async (value) => (await adapter('/native-delivery', value)) as { ts?: string },
        ...(cli ? { mcp: nativeMcpBinding(cli, configuration) } : {}),
        services: nativeReadServices({
          configuration,
          cli,
          messages,
          web: webReader,
        }),
        authority: adapterAuthority(adapter),
        forkRoot: adapterForkRoot(adapter),
        requestText: async (identity) => {
          const result = (await adapter('/native-authority/request-text', identity)) as {
            text?: unknown;
          };
          return typeof result?.text === 'string' ? result.text : null;
        },
        channelInstructions: async (identity) =>
          (await memory!.snapshot({ teamId: identity.teamId, channelId: identity.channelId }))
            .rendered,
      },
      transport: {
        host: settings.bindHost,
        port: settings.port,
        token,
        readiness,
        send: async (value) => (await adapter('/native-delivery', value)) as { ts?: string },
        decideReply:
          replyDecider &&
          (async (thread, newIn) =>
            newIn
              ? decideNewThread(
                  replyDecider,
                  thread,
                  coordinatorRunConfiguration(await configuration(), newIn.teamId, newIn.channelId)
                    .channel,
                )
              : decideThreadReply(replyDecider, thread)),
      },
    });
    return { ...application, close };
  } catch (error) {
    console.error(`native startup dependency refused: ${stage}`);
    await close();
    throw error;
  }
}
