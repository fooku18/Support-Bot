import { outputBudget } from './output-budget.js';
import { providerSearchEnabled } from '../mastra/tools/provider-search.js';
import { createStudioDiagnostics } from '../mastra/studio-observability.js';
import { hasRemoteStudioAttachment } from '../mastra/studio-attachments.js';
import { createHash } from 'node:crypto';
import { Mastra } from '@mastra/core/mastra';
import type { Middleware } from '@mastra/core/server';
import type { NativeAgentOptions } from './agent-options.js';
import {
  createNativeAgent,
  NATIVE_AGENT_ID,
  NATIVE_AGENT_VERSION,
} from '../mastra/agents/coding.js';
import { nativeCodeModeTools } from '../mastra/tools/code-mode.js';
import { channelToolGranted } from './tool-grant.js';
import { createReadServiceTools } from '../mastra/tools/read-services.js';
import { evaluateAuthorization, parseAuthorizationPolicy } from '../domain/authorization/policy.js';
import {
  coordinatorAdminSnapshot,
  type CoordinatorConfig,
  coordinatorRunConfiguration,
  resolveChannelModel,
} from './configuration/config.js';
import { acceptedOriginAllowed } from '../domain/authorization/trusted-intake.js';
import { composeInstructions } from './instruction-tiers.js';
import { nativeInstructions } from './instructions.js';
import type { IntakeRequest } from '../contracts/dto.js';

// Stock dashboard read queries use POST; mutations remain unavailable.
const observabilityReads = new Set(
  [
    'traces/query',
    'traces/aggregate',
    'threads/query',
    'spans/query',
    'spans/aggregate',
    'traces/query/fields',
    'traces/query/values',
    'metrics/aggregate',
    'metrics/breakdown',
    'metrics/timeseries',
    'metrics/percentiles',
  ].map((route) => `/api/observability/${route}`),
);

const agentRoute = `/api/agents/${NATIVE_AGENT_ID}/`;

const hash = (s: string) => createHash('sha256').update(s).digest('hex');

export function studioAddress(port: number, publicOrigin?: string) {
  const origins = [`http://localhost:${port}`, `http://127.0.0.1:${port}`];
  if (!publicOrigin) return { studioHost: 'localhost', origins };
  const url = new URL(publicOrigin);
  if (
    url.protocol !== 'https:' ||
    url.username ||
    url.password ||
    url.pathname !== '/' ||
    url.search ||
    url.hash
  )
    throw new Error('Studio public origin must be an HTTPS origin without credentials or a path');
  return {
    studioHost: url.hostname,
    studioProtocol: 'https' as const,
    studioPort: Number(url.port || 443),
    origins: [...origins, url.origin],
  };
}

/** Studio is a local test ingress, not a Slack receiver. Browser context never
 * supplies identity, credentials, model selection or application instructions. */
export function studioRequestAllowed(
  method: string,
  route: string,
  body: unknown = {},
  defaults: { maxSteps?: number; modelSettings?: object } = {},
) {
  if (method === 'GET' || method === 'OPTIONS') return true;
  if (method !== 'POST') return false;
  if (observabilityReads.has(route)) return true;
  if (route === '/api/memory/threads') return true;
  if (
    !route.startsWith(agentRoute) ||
    !/^(stream(?:\/ui)?|stream-until-idle|resume-stream(?:-until-idle)?|send-message|send-tool-approval|runs\/[^/]+\/abort|threads\/(abort|subscribe))$/.test(
      route.slice(agentRoute.length),
    )
  )
    return false;
  if (!body || typeof body !== 'object' || Array.isArray(body)) return false;
  const allowed = new Set([
    'messages',
    'memory',
    'threadId',
    'resourceId',
    'runId',
    'resumeData',
    'toolCallId',
    'requestContext',
    'withInitialHistory',
    'withRunStatus',
    'clearPendingSignals',
    'expectedRunId',
    'format',
    'untilIdle',
    'modelSettings',
    'clientTools',
    'tracingOptions',
    'message',
    'ifIdle',
    'maxSteps',
    'approved',
    'streamOptions',
  ]);
  if (Object.keys(body).some((k) => !allowed.has(k))) return false;
  const b = body as Record<string, unknown>;
  if (hasRemoteStudioAttachment(b.messages) || hasRemoteStudioAttachment(b.message)) return false;
  const approval = route.endsWith('/send-tool-approval');
  if (approval && typeof b.approved !== 'boolean') return false;
  if (!approval && ('approved' in b || 'streamOptions' in b)) return false;
  if (
    'streamOptions' in b &&
    !studioRequestAllowed('POST', `${agentRoute}stream`, b.streamOptions, defaults)
  )
    return false;
  for (const field of ['requestContext', 'clientTools'])
    if (b[field] && (typeof b[field] !== 'object' || Object.keys(b[field]).length)) return false;
  if ('maxSteps' in b && b.maxSteps !== defaults.maxSteps) return false;
  if ('modelSettings' in b) {
    if (!b.modelSettings || typeof b.modelSettings !== 'object' || Array.isArray(b.modelSettings))
      return false;
    const pinned = defaults.modelSettings as Record<string, unknown> | undefined;
    if (
      Object.entries(b.modelSettings).some(
        ([key, value]) => !pinned || !Object.hasOwn(pinned, key) || value !== pinned[key],
      )
    )
      return false;
  }
  if (b.ifIdle) {
    if (typeof b.ifIdle !== 'object' || Object.keys(b.ifIdle).some((k) => k !== 'streamOptions'))
      return false;
    const nested = (b.ifIdle as { streamOptions?: unknown }).streamOptions ?? {};
    if (!studioRequestAllowed('POST', route, nested, defaults)) return false;
  }
  if (
    b.memory &&
    (typeof b.memory !== 'object' ||
      Object.keys(b.memory).some((k) => !['thread', 'resource'].includes(k)))
  )
    return false;
  return true;
}

// A readiness report republishes with a new version, document hash and policy ID.
function studioPolicyKey(config: CoordinatorConfig) {
  const { document } = coordinatorAdminSnapshot(config);
  if (!document.toolAssignments.some((channel) => channel.mcpServers?.length)) return config.hash;
  return hash(
    JSON.stringify({
      ...config,
      hash: undefined,
      version: undefined,
      sourceJson: {
        ...document,
        hash: undefined,
        version: undefined,
        authorizationPolicy: {
          ...document.authorizationPolicy,
          policyId:
            document.authorizationPolicy.policyId === `admin-v${document.version}`
              ? undefined
              : document.authorizationPolicy.policyId,
        },
        toolAssignments: document.toolAssignments.map((channel) => ({
          ...channel,
          mcpServers: channel.mcpServers?.map((server) => ({
            ...server,
            ready: undefined,
            detail: undefined,
          })),
        })),
      },
    }),
  );
}
export async function createNativeStudio(options: {
  service: NativeAgentOptions;
  identity: IntakeRequest;
  /** Live installation/channel membership check, without pretending a Studio
   * prompt originated from a Slack event. */
  authority(): Promise<void>;
  port: number;
  publicOrigin?: string;
}) {
  const { service, identity } = options;
  const { origins, ...address } = studioAddress(options.port, options.publicOrigin);
  const stop = new AbortController();
  const initial = await service.configuration();
  const policyKey = studioPolicyKey(initial);
  const instructions = await service.channelInstructions(identity);
  const current = coordinatorRunConfiguration(initial, identity.teamId, identity.channelId);
  const model = resolveChannelModel(initial, identity.teamId, identity.channelId);
  if (!model) throw new Error('studio model unavailable');
  const guard = async (capability?: string) => {
    stop.signal.throwIfAborted();
    const cfg = await service.configuration();
    const { document, policySource } = coordinatorAdminSnapshot(cfg);
    if (
      !acceptedOriginAllowed(
        document,
        {
          installation_id: identity.installationId,
          team_id: identity.teamId,
          channel_id: identity.channelId,
        },
        {
          authorKind: identity.authorBotId ? 'bot' : 'human',
          userId: identity.userId,
          botId: identity.authorBotId,
        },
      )
    )
      throw new Error('studio identity revoked');
    const decision = evaluateAuthorization(parseAuthorizationPolicy(policySource), {
      workspace: identity.teamId,
      channel: identity.channelId,
      action: capability && capability !== 'gitlab' ? 'tool.use' : 'task.start',
      ...(capability && capability !== 'gitlab'
        ? { resourceType: 'tool' as const, resourceId: capability }
        : {}),
    });
    if (!decision.allowed) throw new Error('studio authorization revoked');
    if (
      (cfg.hash !== initial.hash && studioPolicyKey(cfg) !== policyKey) ||
      (await service.channelInstructions(identity)) !== instructions
    )
      throw new Error('Studio test policy changed; restart Studio and start a fresh chat');
    await options.authority();
  };
  await guard();
  const binding = await service.services(identity, stop.signal);
  // Message reads act for a Slack thread's requester; Studio has no thread.
  const mcpPins = (await service.mcp?.accept(initial, identity, stop.signal)) ?? [];
  const reads = {
    ...service.mcp?.tools(initial, identity, mcpPins, stop.signal, guard),
    ...createReadServiceTools({
      ...binding,
      catalog: { ...binding.catalog, slackMessages: false },
      authorize: guard,
    }),
  };
  const codeMode =
    Object.keys(reads).length > 0 && channelToolGranted(initial, identity, 'codeMode')
      ? nativeCodeModeTools(reads, () => guard('codeMode'))
      : undefined;
  const modelBinding = service.bindModel(model, identity);
  const agent = createNativeAgent({
    storage: service.storage,
    model: modelBinding,
    stepEnded: (fields) => mastra.getLogger().info('native.step.ended', fields),
    modelForRun: (runId) => service.bindModel(model, identity, { runId, runSeq: 1, studio: true }),
    beforeDispatch: () => guard(),
    ...(providerSearchEnabled(initial, identity)
      ? { webSearch: { authorize: () => guard('webSearch') } }
      : {}),
    tools: reads,
    codeMode,
    instructions: [
      composeInstructions(nativeInstructions(service.limits), {
        workspace: current.channel.workspacePrompt,
        channel: current.channel.systemPrompt,
        memory: instructions,
      }),
      'This is a local Studio test session. Do not post or upload to Slack.',
    ].join('\n\n'),
    ...service.limits,
    outputTokens: outputBudget(service.limits, 'answer', modelBinding.selection).outputTokens,
    contextTokens: modelBinding.selection.contextTokens,
  });
  const resourceId = `studio:${hash(JSON.stringify([identity.teamId, identity.channelId, identity.userId, initial.hash, instructions, NATIVE_AGENT_VERSION, ...(mcpPins.length ? [mcpPins] : [])]))}`;
  const middleware: Middleware = async (c, next) => {
    // Native request context ownership checks also fence cold resumes from an
    // older trusted definition. UI-selected resource IDs never confer authority.
    c.get('requestContext').set('mastra__resourceId', resourceId);
    const origin = c.req.header('origin');
    if (origin && !origins.includes(origin)) return c.json({ error: 'studio_origin_refused' }, 403);
    let body: unknown = {};
    if (c.req.method === 'POST') {
      const contentType = c.req.header('content-type') ?? '';
      // Mastra also parses multipart bodies, which this JSON policy cannot inspect.
      if (contentType.includes('multipart/form-data'))
        return c.json({ error: 'studio_multipart_refused' }, 415);
      if (contentType.includes('application/json')) {
        try {
          body = await c.req.raw.clone().json();
        } catch {
          return c.json({ error: 'invalid_json' }, 400);
        }
      }
    }
    const defaults = c.req.path.startsWith(agentRoute) ? await agent.getDefaultOptions() : {};
    if (!studioRequestAllowed(c.req.method, c.req.path, body, defaults))
      return c.json({ error: 'test_configuration_is_fixed' }, 403);
    try {
      if (
        c.req.method !== 'GET' &&
        c.req.method !== 'OPTIONS' &&
        !c.req.path.endsWith('/abort') &&
        !observabilityReads.has(c.req.path)
      )
        await guard();
    } catch {
      return c.json({ error: 'test_authority_unavailable_restart_if_configuration_changed' }, 403);
    }
    const execution = c.req.method === 'POST' && !!agent;
    if (execution) mastra.getLogger().info('studio.request.started');
    try {
      await next();
      if (execution) mastra.getLogger().info('studio.request.completed');
    } catch (error) {
      if (execution) mastra.getLogger().error('studio.request.failed');
      throw error;
    }
  };
  const mastra = new Mastra({
    agents: { [NATIVE_AGENT_ID]: agent },
    storage: service.storage,
    ...createStudioDiagnostics([model.model], model.route),
    recovery: { durableAgents: 'off', workflows: 'off' },
    server: {
      host: '0.0.0.0',
      ...address,
      port: options.port,
      handleShutdownSignals: false,
      onError: (error, c) => {
        console.error(
          'Studio request failed',
          error.name,
          error.stack?.split('\n').slice(1, 5).join('\n'),
        );
        return c.json({ error: 'studio_request_failed' }, 500);
      },
      middleware,
      cors: {
        origin: origins,
        credentials: true,
      },
    },
  });
  return {
    mastra,
    async close() {
      stop.abort();
      await mastra.shutdown({ drainTimeout: 30000 });
    },
  };
}
