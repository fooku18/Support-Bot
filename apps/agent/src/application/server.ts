import http from 'node:http';
import { z } from 'zod';
import { timingSafeEqual } from 'node:crypto';
import { CoordinatorError } from './errors.js';
import { reason } from './agent-support.js';
import type { StageLogger } from '../infrastructure/logger.js';
import type { NativeAgentService } from './agent-service.js';
import type { NativeAgentInput } from './agent-options.js';
import { ReplyDecisionError } from '../integrations/providers/reply-decider.js';

const ownerRequest = z.strictObject({ owner: z.string().regex(/\S/) });
const renewalRequest = ownerRequest.extend({ epoch: z.string().min(1) });
const releaseRequest = z.union([ownerRequest, z.strictObject({ force: z.literal(true) })]);
const pressedCard = z.object({
  runId: z.string().regex(/^[0-9a-f-]{36}$/),
  toolCallId: z.string().min(1).max(256),
});
const channelSelection = z.array(z.string().regex(/^C[A-Z0-9]{2,}$/)).max(100);
const replyDecisionRequest = z.strictObject({
  thread: z.string().min(1).max(20_000),
  newIn: z.strictObject({ teamId: z.string().min(1), channelId: z.string().min(1) }).optional(),
});

function parseRequest<T>(schema: z.ZodType<T>, body: unknown) {
  const request = schema.safeParse(body);
  if (!request.success) throw new CoordinatorError(400, 'invalid_body');
  return request.data;
}

/** Private, service-authenticated ingress. Actor/installation are supplied only
 * by the authenticated Slack adapter, never from a model or a public webhook.
 * Deliberately no old claims, leases, controls, context or recovery routes. */
export function startNativeAgentServer(options: {
  agents: NativeAgentService;
  token: string;
  host: string;
  port: number;
  readiness?: () => Promise<void>;
  send: Parameters<NativeAgentService['deliver']>[3];
  decideReply?: (
    thread: string,
    newIn?: { teamId: string; channelId: string },
  ) => Promise<'reply' | 'silent'>;
  log: StageLogger;
}) {
  if (!options.token) throw new Error('native answer ingress requires authentication');
  const expected = Buffer.from(`Bearer ${options.token}`);
  const handlers = new Set<Promise<void>>();
  const server = http.createServer((req, res) => {
    const handler = handle(req, res);
    handlers.add(handler);
    void handler.finally(() => handlers.delete(handler));
  });
  async function handle(req: http.IncomingMessage, res: http.ServerResponse) {
    try {
      if (req.method === 'GET' && req.url === '/livez') {
        res.writeHead(200).end();
        return;
      }
      const token = Buffer.from(req.headers.authorization ?? '');
      if (token.length !== expected.length || !timingSafeEqual(token, expected)) {
        res.writeHead(401).end();
        return;
      }
      if (req.method === 'GET' && (req.url === '/healthz' || req.url === '/readyz')) {
        await options.readiness?.();
        res
          .writeHead(200, { 'content-type': 'application/json' })
          .end(JSON.stringify({ ok: true, runtime: 'native-answer' }));
        return;
      }
      if (req.method === 'GET' && req.url === '/native/status') {
        // Intake is stopped before draining. Its upstream readiness must not
        // hide the local execution/delivery state needed to complete shutdown.
        const status = await options.agents.operations();
        res
          .writeHead(200, { 'content-type': 'application/json' })
          .end(JSON.stringify({ ok: status.accepting, ...status }));
        return;
      }
      if (req.method !== 'POST') {
        res.writeHead(405).end();
        return;
      }
      const chunks: Buffer[] = [];
      let bytes = 0;
      for await (const chunk of req) {
        bytes += chunk.length;
        if (bytes > 256000) throw new CoordinatorError(413, 'body_too_large');
        chunks.push(Buffer.from(chunk));
      }
      let b;
      try {
        // Only this service says who wrote a request's message (`MessageAuthor`).
        b = JSON.parse(Buffer.concat(chunks).toString(), (key, value: unknown) =>
          key === 'messageAuthor' ? undefined : value,
        );
      } catch {
        throw new CoordinatorError(400, 'invalid_body');
      }
      if (!b || typeof b !== 'object' || Array.isArray(b))
        throw new CoordinatorError(400, 'invalid_body');
      let result: unknown;
      switch (req.url) {
        case '/native/fence':
          result = options.agents.fence(parseRequest(ownerRequest, b).owner);
          break;
        case '/native/fence/renew': {
          const { owner, epoch } = parseRequest(renewalRequest, b);
          result = options.agents.renewFence(owner, epoch);
          break;
        }
        case '/native/unfence':
          result = options.agents.unfence(parseRequest(releaseRequest, b));
          break;
        case '/agents/delivery-authority':
          result = await options.agents.deliveryAuthority(b.runId, b.actor, b.owner, b.operationId);
          break;
        case '/agents/model':
          result = await options.agents.selectedModel(b.teamId, b.channelId);
          break;
        case '/agents/decide-reply': {
          if (!options.decideReply) throw new CoordinatorError(404, 'reply_decider_off');
          const { thread, newIn } = parseRequest(replyDecisionRequest, b);
          try {
            result = { verdict: await options.decideReply(thread, newIn) };
          } catch (error) {
            options.log.warn(
              `reply decision failed reason=${error instanceof ReplyDecisionError ? error.message : reason(error)}`,
            );
            throw new CoordinatorError(503, 'reply_decider_unavailable');
          }
          break;
        }
        case '/agents/thread':
          result = await options.agents.thread(
            b as NativeAgentInput,
            b.anyParticipant === true,
            ['task.cancel', 'task.steer', 'task.read'].includes(b.control) ? b.control : undefined,
            b.pressed === undefined ? undefined : parseRequest(pressedCard, b.pressed),
          );
          break;
        case '/agents/cross-post/channels':
          result = await options.agents.crossPostChannels(
            b as NativeAgentInput,
            parseRequest(pressedCard, b.pressed),
          );
          break;
        case '/agents/cross-post/save':
          result = await options.agents.saveCrossPostChannels(
            b as NativeAgentInput,
            parseRequest(pressedCard, b.pressed),
            parseRequest(channelSelection, b.selected),
          );
          break;
        case '/agents/present':
          result = await options.agents.present(b.runId, b.actor, b.owner, options.send);
          break;
        case '/agents/followup':
          result = await options.agents.followup(
            b as NativeAgentInput,
            b.expectedOwner,
            b.anyParticipant === true,
          );
          break;
        case '/agents/cancel-stop':
          result = await options.agents.cancelStop(b as NativeAgentInput, b.stoppedRunId);
          break;
        case '/agents/resume-stop':
          if (
            b.stoppedRunId !== undefined &&
            (typeof b.stoppedRunId !== 'string' || !/^[0-9a-f-]{36}$/.test(b.stoppedRunId))
          )
            throw new CoordinatorError(400, 'invalid_body');
          result = await options.agents.resumeStop(b as NativeAgentInput, b.stoppedRunId);
          break;
        case '/agents/create-change':
          if (typeof b.answerRunId !== 'string' || !/^[0-9a-f-]{36}$/.test(b.answerRunId))
            throw new CoordinatorError(400, 'invalid_body');
          result = await options.agents.createChange(b as NativeAgentInput, b.answerRunId);
          break;
        case '/agents/reanswer-offer':
          if (typeof b.answerRunId !== 'string' || !/^[0-9a-f-]{36}$/.test(b.answerRunId))
            throw new CoordinatorError(400, 'invalid_body');
          result = await options.agents.reanswerOffer(b as NativeAgentInput, b.answerRunId);
          break;
        case '/agents/reanswer':
          if (typeof b.answerRunId !== 'string' || !/^[0-9a-f-]{36}$/.test(b.answerRunId))
            throw new CoordinatorError(400, 'invalid_body');
          result = await options.agents.reanswer(
            b as NativeAgentInput,
            b.answerRunId,
            b.option,
            b.reason,
            b.note,
          );
          break;
        case '/agents/start':
          result =
            (await options.agents.digestCommand(b as NativeAgentInput, b.newThread === true)) ??
            (await options.agents.start(b as NativeAgentInput, b.newThread === true));
          break;
        case '/agents/resume':
          result = await options.agents.resume(
            b.runId,
            b.actor,
            b.owner,
            b.toolCallId,
            b.answer,
            b.via === 'button' || b.via === 'reply' ? b.via : undefined,
            b.unprompted === true,
            typeof b.channels === 'string' ? b.channels : undefined,
          );
          break;
        case '/agents/result':
          result = await options.agents.result(b.runId, b.actor, b.owner);
          break;
        case '/agents/accept':
          if (typeof b.accept !== 'string' || b.accept.length > 200)
            throw new CoordinatorError(400, 'invalid_body');
          result = await options.agents.acceptItem(b as NativeAgentInput, b.accept);
          break;
        case '/agents/stop':
          if (
            (b.close !== undefined && b.close !== 'all' && b.close !== 'one') ||
            (b.project !== undefined &&
              (b.close !== 'one' ||
                typeof b.project !== 'string' ||
                !b.project.length ||
                b.project.length > 255))
          )
            throw new CoordinatorError(400, 'invalid_body');
          result = await options.agents.stopThread(b as NativeAgentInput, b.close, b.project);
          break;
        case '/agents/thread-command':
          if (!['mute', 'unmute', 'restart'].includes(b.command))
            throw new CoordinatorError(400, 'invalid_body');
          result = await options.agents.threadCommand(b as NativeAgentInput, b.command);
          break;
        case '/agents/fork':
          if (
            !['record', 'root', 'admit', 'link', 'fail'].includes(b.op) ||
            !b.identity ||
            typeof b.identity !== 'object' ||
            Array.isArray(b.identity)
          )
            throw new CoordinatorError(400, 'invalid_body');
          result = await options.agents.fork(b.op, b.identity as NativeAgentInput, b);
          break;
        case '/agents/cancel':
          result = await options.agents.cancel(b.runId, b.actor, b.owner);
          break;
        case '/agents/inspect':
          result = await options.agents.inspect(b.runId, b.actor, b.owner);
          break;
        case '/agents/deliver':
          result = await options.agents.deliver(b.runId, b.actor, b.owner, options.send);
          break;
        default:
          res.writeHead(404).end();
          return;
      }
      res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(result));
    } catch (error) {
      const known = error instanceof CoordinatorError;
      if (!known)
        options.log.error(
          `native ingress failed route=${(req.url ?? '').split('?')[0]} reason=${reason(error)}`,
        );
      res.writeHead(known ? error.status : 503, { 'content-type': 'application/json' }).end(
        JSON.stringify({
          error: known ? error.code : 'native_agent_unavailable',
          ...(known && error.unsent ? { unsent: true } : {}),
        }),
      );
    }
  }
  server.requestTimeout = 15000;
  const ready = new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(options.port, options.host, resolve);
  });
  let closing: Promise<void> | undefined;
  return {
    ready,
    get port() {
      const a = server.address();
      if (!a || typeof a === 'string') throw new Error('not listening');
      return a.port;
    },
    close() {
      return (closing ??= (async () => {
        await ready;
        void options.agents.preempt();
        await new Promise<void>((resolve, reject) =>
          server.close((e) => (e ? reject(e) : resolve())),
        );
        await Promise.allSettled([...handlers]);
        await options.agents.close();
      })());
    },
  };
}

/** Composition entry: compose the native agent on this ingress.
 * The native receiver transport points here; it must not enqueue old claims.
 * Infrastructure/credential clients are supplied by the application, not env
 * discovery inside the agent or a second coordinator execution owner. */
export async function startNativeApplication(options: {
  service: import('./agent-options.js').NativeAgentOptions;
  transport: Omit<Parameters<typeof startNativeAgentServer>[0], 'agents' | 'log'>;
}) {
  const { createNativeAgentService } = await import('./agent-service.js');
  await options.transport.readiness?.();
  const agents = createNativeAgentService(options.service);
  const server = startNativeAgentServer({ ...options.transport, agents, log: options.service.log });
  try {
    await server.ready;
  } catch (error) {
    await agents.close();
    throw error;
  }
  void agents.recoverInterrupted();
  setTimeout(() => void agents.recoverInterrupted(), 300_000).unref();
  return { agents, server };
}
