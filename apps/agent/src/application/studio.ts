import { outputBudget } from './output-budget.js';
import { providerSearchEnabled } from '../mastra/tools/provider-search.js';
import { createStudioDiagnostics } from '../mastra/studio-observability.js';
import { hasRemoteStudioAttachment } from '../mastra/studio-attachments.js';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { createServer, type Server } from 'node:http';
import { fileURLToPath } from 'node:url';
import { getRequestListener } from '@hono/node-server';
import { createHonoServer } from '@mastra/deployer/server';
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
import { effectiveSkillsDigest, skillContentDigest } from '../contracts/skills.js';
import { createLoadSkillTool } from '../mastra/tools/skills.js';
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
import {
  closedWebAccess,
  createWebAccess,
  DEFAULT_WEB_LOOKUP_TAINT_MODE,
  type WebAccess,
} from './web-access.js';
import type { WebAccessIdentity } from '../mastra/agents/shared.js';
import { studioWebAccessStore } from '../infrastructure/storage/studio-web-access.js';

/** Studio runs whose web access policy is held at once (`createNativeStudio`). */
const STUDIO_WEB_ACCESS_RUNS = 256;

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

// Preserve Mastra's default API limit, but enforce it before its context parser.
const studioBodyLimit = 4718592;

export async function listenForStudio(mastra: Mastra) {
  const config = mastra.getServer();
  process.env.MASTRA_STUDIO_PATH ??= fileURLToPath(
    new URL('./dist/studio', import.meta.resolve('mastra/package.json')),
  );
  const app = (await createHonoServer(mastra, { studio: true, isDev: true, tools: {} })) as Awaited<
    ReturnType<typeof createHonoServer>
  > & { injectWebSocket?: (server: Server) => void };
  const listener = getRequestListener(async (request, bindings) => {
    const tooLarge = () => {
      const headers = new Headers({ Connection: 'close', Vary: 'Origin' });
      const origin = request.headers.get('origin');
      const cors = config?.cors;
      if (origin && cors && Array.isArray(cors.origin) && cors.origin.includes(origin)) {
        headers.set('Access-Control-Allow-Origin', origin);
        headers.set('Access-Control-Allow-Credentials', 'true');
      }
      return Response.json({ error: 'Request body too large' }, { status: 413, headers });
    };
    if (Number(request.headers.get('content-length')) > studioBodyLimit) return tooLarge();
    if (!request.body) return app.fetch(request, bindings);

    let size = 0;
    let buffer = new Uint8Array(0);
    const reader = request.body.getReader();
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        const nextSize = size + value.byteLength;
        if (nextSize > studioBodyLimit) {
          // Node closes the connection after writing the 413. Do not wait for EOF.
          void reader.cancel().catch(() => {});
          return tooLarge();
        }
        if (nextSize > buffer.length) {
          const grown = new Uint8Array(
            Math.min(studioBodyLimit, Math.max(nextSize, buffer.length * 2)),
          );
          grown.set(buffer);
          buffer = grown;
        }
        buffer.set(value, size);
        size = nextSize;
      }
    } finally {
      reader.releaseLock();
    }

    const headers = new Headers(request.headers);
    headers.delete('transfer-encoding');
    headers.set('content-length', String(size));
    // Mastra takes its own clones for context and route parsing; all of them
    // now share the same bounded source instead of teeing the incoming stream.
    return app.fetch(
      new Request(request.url, {
        method: request.method,
        headers,
        body: buffer.subarray(0, size),
        signal: request.signal,
      }),
      bindings,
    );
  });
  const server = createServer(listener);
  app.injectWebSocket?.(server);
  await mastra.startWorkers();
  server.listen(config?.port ?? 4111, config?.host);
  await once(server, 'listening');
  return server;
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
  const skillsDigest = effectiveSkillsDigest(current.skills);
  const loadedSkills = new Map<string, string>();
  let skillRevoked = false;
  const model = resolveChannelModel(initial, identity);
  if (!model) throw new Error('studio model unavailable');
  const guard = async (capability?: string) => {
    stop.signal.throwIfAborted();
    if (skillRevoked) {
      throw new Error('Studio skill authorization revoked; restart Studio and start a fresh chat');
    }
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
    const policy = parseAuthorizationPolicy(policySource);
    const decision = evaluateAuthorization(policy, {
      workspace: identity.teamId,
      channel: identity.channelId,
      action: capability && capability !== 'gitlab' ? 'tool.use' : 'task.start',
      ...(capability && capability !== 'gitlab'
        ? { resourceType: 'tool' as const, resourceId: capability }
        : {}),
    });
    if (!decision.allowed) throw new Error('studio authorization revoked');
    if (loadedSkills.size > 0) {
      const freshSkills = new Map(
        coordinatorRunConfiguration(cfg, identity.teamId, identity.channelId).skills.map((s) => [
          s.id,
          skillContentDigest(s),
        ]),
      );
      for (const [skillId, expectedDigest] of loadedSkills) {
        const skillDecision = evaluateAuthorization(policy, {
          workspace: identity.teamId,
          channel: identity.channelId,
          action: 'skill.use',
          resourceType: 'skill',
          resourceId: skillId,
        });
        if (!skillDecision.allowed || freshSkills.get(skillId) !== expectedDigest) {
          throw new Error(
            'Studio skill authorization revoked; restart Studio and start a fresh chat',
          );
        }
      }
    }
    if (
      (cfg.hash !== initial.hash && studioPolicyKey(cfg) !== policyKey) ||
      (await service.channelInstructions(identity)) !== instructions
    )
      throw new Error('Studio test policy changed; restart Studio and start a fresh chat');
    await options.authority();
  };
  const guardSkill = async (skillId: string, expectedDigest: string) => {
    await guard();
    const cfg = await service.configuration();
    const { policySource } = coordinatorAdminSnapshot(cfg);
    const decision = evaluateAuthorization(parseAuthorizationPolicy(policySource), {
      workspace: identity.teamId,
      channel: identity.channelId,
      action: 'skill.use',
      resourceType: 'skill',
      resourceId: skillId,
    });
    const fresh = coordinatorRunConfiguration(cfg, identity.teamId, identity.channelId).skills.find(
      (s) => s.id === skillId,
    );
    if (!decision.allowed || !fresh || skillContentDigest(fresh) !== expectedDigest) {
      skillRevoked = true;
      throw new Error('Studio skill authorization revoked; restart Studio and start a fresh chat');
    }
  };
  await guard();
  const binding = await service.services(identity, stop.signal);
  // Message reads act for a Slack thread's requester; Studio has no thread.
  const mcpPins = (await service.mcp?.accept(initial, identity, stop.signal)) ?? [];
  const mcpInstructions = await service.mcp?.instructions(initial, identity, mcpPins, stop.signal);
  const resourceId = `studio:${hash(JSON.stringify([identity.teamId, identity.channelId, identity.userId, initial.hash, instructions, NATIVE_AGENT_VERSION, ...(mcpPins.length ? [mcpPins] : []), ...(skillsDigest ? [skillsDigest] : [])]))}`;
  // The web access policy per run: keyed by the framework run and the
  // Mastra thread its ownership check admitted, under the server-derived
  // resource. Each run loads the chat's stored state anew and shares one
  // policy between its processors, tools and model requests; it is released
  // when the run ends. A missing run or thread, or another resource, allows
  // no lookup.
  const webLookupTaint = service.webLookupTaint ?? DEFAULT_WEB_LOOKUP_TAINT_MODE;
  const runs = new Map<string, WebAccess>();
  const runKey = (chat: WebAccessIdentity) => JSON.stringify([chat.threadId, chat.runId]);
  const webAccess = (chat?: WebAccessIdentity): WebAccess => {
    if (!chat?.threadId || !chat.runId || chat.resourceId !== resourceId)
      return closedWebAccess(webLookupTaint, service.log, 'studio');
    const { threadId, runId } = chat;
    const key = runKey(chat);
    let access = runs.get(key);
    if (!access) {
      // A run that ended without a result (an error or an abort) leaves
      // oldest first; a later call of it loads the stored state anew.
      if (runs.size >= STUDIO_WEB_ACCESS_RUNS) runs.delete(runs.keys().next().value!);
      access = createWebAccess({
        mode: webLookupTaint,
        log: service.log,
        runId: () => runId,
        store: studioWebAccessStore(service.pool, resourceId, threadId, chat.remembered),
      });
      runs.set(key, access);
    }
    return access;
  };
  const releaseWebAccess = (chat: WebAccessIdentity) => {
    if (chat.threadId && chat.runId) runs.delete(runKey(chat));
  };
  const serviceReads = createReadServiceTools({
    ...binding,
    catalog: { ...binding.catalog, slackMessages: false },
    authorize: guard,
    webAccess: {
      mode: webLookupTaint,
      check: (chat) => (url) => webAccess(chat).checkFetch(url),
    },
  });
  const assignedReads = (codeMode: boolean) => ({
    ...service.mcp?.tools(initial, identity, mcpPins, stop.signal, guard, codeMode),
    ...serviceReads,
  });
  // Code Mode never gets `web_fetch`; without another read it is not offered.
  const codeMode = channelToolGranted(initial, identity, 'codeMode')
    ? nativeCodeModeTools(assignedReads(true), () => guard('codeMode'), service.codeMode)
    : undefined;
  const modelBinding = service.bindModel(model, identity);
  const outputTokens = outputBudget(service.limits, 'answer', modelBinding.selection).outputTokens;
  const agent = createNativeAgent({
    storage: service.storage,
    model: modelBinding,
    stepEnded: (fields) => mastra.getLogger().info('native.step.ended', fields),
    modelForRun: (runId) => service.bindModel(model, identity, { runId, runSeq: 1, studio: true }),
    beforeDispatch: () => guard(),
    ...(providerSearchEnabled(initial, identity)
      ? { webSearch: { authorize: () => guard('webSearch') } }
      : {}),
    tools: assignedReads(false),
    codeMode,
    webAccess,
    releaseWebAccess,
    webLinksFromUserMessages: true,
    ...(current.skills.length > 0
      ? {
          direct: {
            load_skill: createLoadSkillTool({
              skills: current.skills,
              beforeLookup: () => guard(),
              load: async (skill) => {
                const skillDigest = skillContentDigest(skill);
                await guardSkill(skill.id, skillDigest);
                loadedSkills.set(skill.id, skillDigest);
              },
            }),
          },
        }
      : {}),
    instructions: [
      composeInstructions(nativeInstructions(service.limits), {
        workspace: current.channel.workspacePrompt,
        channel: current.channel.systemPrompt,
        skills: current.skills,
        memory: instructions,
      }),
      ...(mcpInstructions ? [mcpInstructions] : []),
      'This is a local Studio test session. Do not post or upload to Slack.',
    ].join('\n\n'),
    ...service.limits,
    outputTokens,
    resolveOutputTokens: () => outputTokens,
    contextTokens: modelBinding.selection.contextTokens,
  });
  const middleware: Middleware = async (c, next) => {
    // Native request context ownership checks also fence cold resumes from an
    // older trusted definition. UI-selected resource IDs never confer authority.
    c.get('requestContext').set('mastra__resourceId', resourceId);
    const origin = c.req.header('origin');
    if (origin && !origins.includes(origin)) return c.json({ error: 'studio_origin_refused' }, 403);
    const agentPost = c.req.method === 'POST' && c.req.path.startsWith(agentRoute);
    const contentType = c.req.header('content-type') ?? '';
    // Mastra also parses multipart bodies, which this JSON policy cannot inspect.
    if (c.req.method === 'POST' && contentType.includes('multipart/form-data'))
      return c.json({ error: 'studio_multipart_refused' }, 415);
    if (agentPost) {
      // Mastra merges query parameters into agent options before dispatch.
      // Agent options must come only from the JSON body checked below.
      if (new URL(c.req.url).searchParams.size)
        return c.json({ error: 'test_configuration_is_fixed' }, 403);
      if (c.req.raw.body && contentType.split(';', 1)[0]?.trim() !== 'application/json')
        return c.json({ error: 'studio_requires_json' }, 415);
    }
    let body: unknown = {};
    if (c.req.method === 'POST' && contentType.includes('application/json')) {
      try {
        body = await c.req.raw.clone().json();
      } catch {
        return c.json({ error: 'invalid_json' }, 400);
      }
    }
    const defaults = agentPost ? await agent.getDefaultOptions() : {};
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
      bodySizeLimit: studioBodyLimit,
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
    /** The server-derived resource of every Studio chat. */
    resourceId,
    async close() {
      stop.abort();
      await mastra.shutdown({ drainTimeout: 30000 });
    },
  };
}
