import { afterEach, expect, it } from 'vitest';
import { startNativeAgentServer } from '../../src/application/server.js';
import type { NativeAgentService } from '../../src/application/agent-service.js';
import { ReplyDecisionError } from '../../src/integrations/providers/reply-decider.js';

const servers: Array<{ close(): Promise<void> }> = [];
afterEach(async () => {
  while (servers.length > 0) await servers.pop()?.close();
});

async function serve(thread: () => Promise<unknown>) {
  const errors: string[] = [];
  const app = startNativeAgentServer({
    agents: {
      thread,
      preempt: async () => undefined,
      close: async () => undefined,
    } as unknown as NativeAgentService,
    host: '127.0.0.1',
    port: 0,
    token: 'synthetic',
    send: async () => ({}),
    log: { info: () => undefined, warn: () => undefined, error: (m) => errors.push(m) },
  });
  servers.push(app);
  await app.ready;
  const post = (body: string) =>
    fetch(`http://127.0.0.1:${app.port}/agents/thread`, {
      method: 'POST',
      headers: { authorization: 'Bearer synthetic', 'content-type': 'application/json' },
      body,
    });
  return { post, errors };
}

it('logs the route and error class of an unexpected failure, never its message', async () => {
  const { post, errors } = await serve(async () => {
    throw new TypeError('failed for https://private.example.test/secret');
  });
  const response = await post('{}');
  expect(response.status).toBe(503);
  expect(await response.json()).toEqual({ error: 'native_agent_unavailable' });
  expect(errors).toEqual(['native ingress failed route=/agents/thread reason=TypeError']);
});

it('logs the failing readiness stage and the cause code, never a message', async () => {
  const errors: string[] = [];
  const app = startNativeAgentServer({
    agents: {
      operations: async () => ({}),
      preempt: async () => undefined,
      close: async () => undefined,
    } as unknown as NativeAgentService,
    host: '127.0.0.1',
    port: 0,
    token: 'synthetic',
    readiness: async () => {
      throw Object.assign(
        new Error('readiness failed', {
          cause: Object.assign(new Error('current admin configuration unavailable'), {
            code: 'CONFIG_TIMEOUT',
          }),
        }),
        { name: 'ReadinessError', stage: 'readiness-configuration' },
      );
    },
    send: async () => ({}),
    log: { info: () => undefined, warn: () => undefined, error: (m) => errors.push(m) },
  });
  servers.push(app);
  await app.ready;
  const response = await fetch(`http://127.0.0.1:${app.port}/readyz`, {
    headers: { authorization: 'Bearer synthetic' },
  });
  expect(response.status).toBe(503);
  expect(errors).toEqual([
    'native ingress failed route=/readyz reason=stage=readiness-configuration ReadinessError cause=Error:CONFIG_TIMEOUT',
  ]);
});

it('passes how a resumed answer came (button or reply) and nothing else', async () => {
  const resumed: unknown[][] = [];
  const app = startNativeAgentServer({
    agents: {
      resume: async (...args: unknown[]) => {
        resumed.push(args);
        return { runId: 'r' };
      },
      preempt: async () => undefined,
      close: async () => undefined,
    } as unknown as NativeAgentService,
    host: '127.0.0.1',
    port: 0,
    token: 'synthetic',
    send: async () => ({}),
    log: { info: () => undefined, warn: () => undefined, error: () => undefined },
  });
  servers.push(app);
  await app.ready;
  for (const via of ['button', 'reply', 'other', undefined])
    await fetch(`http://127.0.0.1:${app.port}/agents/resume`, {
      method: 'POST',
      headers: { authorization: 'Bearer synthetic', 'content-type': 'application/json' },
      body: JSON.stringify({
        runId: 'r',
        actor: 'U1',
        owner: 'o',
        toolCallId: 't',
        answer: 'a',
        via,
      }),
    });
  expect(resumed.map((args) => args[5])).toEqual(['button', 'reply', undefined, undefined]);
});

it('answers a malformed body with 400 invalid_body', async () => {
  const { post, errors } = await serve(async () => ({}));
  const response = await post('{"runId":');
  expect(response.status).toBe(400);
  expect(await response.json()).toEqual({ error: 'invalid_body' });
  expect(errors).toEqual([]);
});

it('answers /livez without the token, readiness or operations', async () => {
  let checked = 0;
  const app = startNativeAgentServer({
    agents: {
      operations: async () => {
        checked++;
        return {};
      },
      preempt: async () => undefined,
      close: async () => undefined,
    } as unknown as NativeAgentService,
    host: '127.0.0.1',
    port: 0,
    token: 'synthetic',
    readiness: async () => {
      checked++;
    },
    send: async () => ({}),
    log: { info: () => undefined, warn: () => undefined, error: () => undefined },
  });
  servers.push(app);
  await app.ready;
  const response = await fetch(`http://127.0.0.1:${app.port}/livez`);
  expect(response.status).toBe(200);
  expect(await response.text()).toBe('');
  expect(checked).toBe(0);
});

it('runs readiness but not operations on /healthz and /readyz', async () => {
  let readiness = 0;
  let operations = 0;
  const app = startNativeAgentServer({
    agents: {
      operations: async () => {
        operations++;
        return { accepting: true };
      },
      preempt: async () => undefined,
      close: async () => undefined,
    } as unknown as NativeAgentService,
    host: '127.0.0.1',
    port: 0,
    token: 'synthetic',
    readiness: async () => {
      readiness++;
    },
    send: async () => ({}),
    log: { info: () => undefined, warn: () => undefined, error: () => undefined },
  });
  servers.push(app);
  await app.ready;
  const get = (route: string, authorization = 'Bearer synthetic') =>
    fetch(`http://127.0.0.1:${app.port}${route}`, { headers: { authorization } });
  for (const route of ['/healthz', '/readyz']) {
    const response = await get(route);
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ ok: true, runtime: 'native-answer' });
  }
  expect(readiness).toBe(2);
  expect(operations).toBe(0);
  expect((await get('/healthz', 'Bearer wrong')).status).toBe(401);
  expect((await get('/native/status')).status).toBe(200);
  expect(operations).toBe(1);
  expect(readiness).toBe(2);
});

it('answers a digest command with its fixed reply and starts any other request', async () => {
  const started: unknown[] = [];
  let reply: { reply: string } | null = { reply: 'fixed answer' };
  const app = startNativeAgentServer({
    agents: {
      digestCommand: async () => reply,
      start: async (accepted: unknown, newThread: boolean) => {
        started.push([accepted, newThread]);
        return { runId: 'run', owner: 'owner' };
      },
      preempt: async () => undefined,
      close: async () => undefined,
    } as unknown as NativeAgentService,
    host: '127.0.0.1',
    port: 0,
    token: 'synthetic',
    send: async () => ({}),
    log: { info: () => undefined, warn: () => undefined, error: () => undefined },
  });
  servers.push(app);
  await app.ready;
  const start = async () =>
    (
      await fetch(`http://127.0.0.1:${app.port}/agents/start`, {
        method: 'POST',
        headers: { authorization: 'Bearer synthetic', 'content-type': 'application/json' },
        body: '{"text":"<@UBOT> watch !7"}',
      })
    ).json();
  expect(await start()).toEqual({ reply: 'fixed answer' });
  expect(started).toEqual([]);
  reply = null;
  expect(await start()).toEqual({ runId: 'run', owner: 'owner' });
  expect(started).toEqual([[{ text: '<@UBOT> watch !7' }, false]]);
});

it('takes a Create MR click only with the answer run it names', async () => {
  const clicked: unknown[][] = [];
  const app = startNativeAgentServer({
    agents: {
      createChange: async (...args: unknown[]) => {
        clicked.push(args);
        return { runId: 'r', owner: 'o' };
      },
      preempt: async () => undefined,
      close: async () => undefined,
    } as unknown as NativeAgentService,
    host: '127.0.0.1',
    port: 0,
    token: 'synthetic',
    send: async () => ({}),
    log: { info: () => undefined, warn: () => undefined, error: () => undefined },
  });
  servers.push(app);
  await app.ready;
  const answerRunId = '0b6f4c1e-8d2a-4c39-9b8e-2f7d1a5c3e90';
  const click = (body: object) =>
    fetch(`http://127.0.0.1:${app.port}/agents/create-change`, {
      method: 'POST',
      headers: { authorization: 'Bearer synthetic', 'content-type': 'application/json' },
      body: JSON.stringify(body),
    });
  for (const bad of [undefined, 7, 'run', `${answerRunId}0`])
    expect((await click({ userId: 'U1', answerRunId: bad })).status).toBe(400);
  expect(clicked).toEqual([]);
  const response = await click({ userId: 'U1', answerRunId });
  expect(await response.json()).toEqual({ runId: 'r', owner: 'o' });
  expect(clicked).toEqual([[{ userId: 'U1', answerRunId }, answerRunId]]);
});

it('takes a thread command only for mute, unmute or restart', async () => {
  const commands: unknown[][] = [];
  const app = startNativeAgentServer({
    agents: {
      threadCommand: async (...args: unknown[]) => {
        commands.push(args);
        return { outcome: 'muted' };
      },
      preempt: async () => undefined,
      close: async () => undefined,
    } as unknown as NativeAgentService,
    host: '127.0.0.1',
    port: 0,
    token: 'synthetic',
    send: async () => ({}),
    log: { info: () => undefined, warn: () => undefined, error: () => undefined },
  });
  servers.push(app);
  await app.ready;
  const send = (body: object) =>
    fetch(`http://127.0.0.1:${app.port}/agents/thread-command`, {
      method: 'POST',
      headers: { authorization: 'Bearer synthetic', 'content-type': 'application/json' },
      body: JSON.stringify(body),
    });
  for (const bad of [undefined, 'config', 'MUTE', 7])
    expect((await send({ userId: 'U1', command: bad })).status).toBe(400);
  expect(commands).toEqual([]);
  const response = await send({ userId: 'U1', command: 'mute' });
  expect(await response.json()).toEqual({ outcome: 'muted' });
  expect(commands).toEqual([[{ userId: 'U1', command: 'mute' }, 'mute']]);
});

it('takes a fork operation only with a known op and an identity object', async () => {
  const calls: unknown[][] = [];
  const app = startNativeAgentServer({
    agents: {
      fork: async (...args: unknown[]) => {
        calls.push(args);
        return { forkId: 'f', existing: false };
      },
      preempt: async () => undefined,
      close: async () => undefined,
    } as unknown as NativeAgentService,
    host: '127.0.0.1',
    port: 0,
    token: 'synthetic',
    send: async () => ({}),
    log: { info: () => undefined, warn: () => undefined, error: () => undefined },
  });
  servers.push(app);
  await app.ready;
  const send = (body: object) =>
    fetch(`http://127.0.0.1:${app.port}/agents/fork`, {
      method: 'POST',
      headers: { authorization: 'Bearer synthetic', 'content-type': 'application/json' },
      body: JSON.stringify(body),
    });
  const identity = { userId: 'U1' };
  for (const bad of [
    { op: 'delete', identity },
    { op: 'RECORD', identity },
    { identity },
    { op: 'record' },
    { op: 'record', identity: 'U1' },
    { op: 'record', identity: [identity] },
  ])
    expect((await send(bad)).status, JSON.stringify(bad)).toBe(400);
  expect(calls).toEqual([]);
  const body = { op: 'record', identity, text: '<@UBOT> !fork x', hasFiles: false };
  const response = await send(body);
  expect(await response.json()).toEqual({ forkId: 'f', existing: false });
  expect(calls).toEqual([['record', identity, body]]);
});

it('cuts preemptable runs before it waits for an open presentation', async () => {
  let cut!: () => void;
  const running = new Promise<void>((resolve) => {
    cut = resolve;
  });
  const order: string[] = [];
  const app = startNativeAgentServer({
    agents: {
      present: async () => {
        await running;
        return { preempted: true };
      },
      preempt: async () => {
        order.push('preempt');
        cut();
      },
      close: async () => {
        order.push('close');
      },
    } as unknown as NativeAgentService,
    host: '127.0.0.1',
    port: 0,
    token: 'synthetic',
    send: async () => ({}),
    log: { info: () => undefined, warn: () => undefined, error: () => undefined },
  });
  await app.ready;
  const presented = fetch(`http://127.0.0.1:${app.port}/agents/present`, {
    method: 'POST',
    headers: { authorization: 'Bearer synthetic', 'content-type': 'application/json' },
    body: JSON.stringify({ runId: 'run', actor: 'U1', owner: 'owner' }),
  });
  await new Promise((resolve) => setTimeout(resolve, 50));
  await app.close();
  expect(await (await presented).json()).toEqual({ preempted: true });
  expect(order).toEqual(['preempt', 'close']);
});

async function serveDecider(decideReply?: (thread: string) => Promise<'reply' | 'silent'>) {
  const warnings: string[] = [];
  const errors: string[] = [];
  const app = startNativeAgentServer({
    agents: {
      preempt: async () => undefined,
      close: async () => undefined,
    } as unknown as NativeAgentService,
    host: '127.0.0.1',
    port: 0,
    token: 'synthetic',
    send: async () => ({}),
    ...(decideReply ? { decideReply } : {}),
    log: {
      info: () => undefined,
      warn: (m) => warnings.push(m),
      error: (m) => errors.push(m),
    },
  });
  servers.push(app);
  await app.ready;
  const post = (body: unknown) =>
    fetch(`http://127.0.0.1:${app.port}/agents/decide-reply`, {
      method: 'POST',
      headers: { authorization: 'Bearer synthetic', 'content-type': 'application/json' },
      body: JSON.stringify(body),
    });
  return { post, warnings, errors };
}

it('answers a reply decision with the verdict for the given thread', async () => {
  const threads: string[] = [];
  const { post } = await serveDecider(async (thread) => {
    threads.push(thread);
    return 'silent';
  });
  const response = await post({ thread: '[Writer] thanks' });
  expect(response.status).toBe(200);
  expect(await response.json()).toEqual({ verdict: 'silent' });
  expect(threads).toEqual(['[Writer] thanks']);
  expect((await post({ thread: '' })).status).toBe(400);
  expect((await post({ thread: 'x', model: 'other' })).status).toBe(400);
});

it('refuses a reply decision without a decider', async () => {
  const { post } = await serveDecider();
  const response = await post({ thread: '[Writer] thanks' });
  expect(response.status).toBe(404);
  expect(await response.json()).toEqual({ error: 'reply_decider_off' });
});

it('answers a failed reply decision with 503 and logs only its reason', async () => {
  const { post, warnings, errors } = await serveDecider(async () => {
    throw new ReplyDecisionError('http_503');
  });
  const response = await post({ thread: '[Writer] thanks' });
  expect(response.status).toBe(503);
  expect(await response.json()).toEqual({ error: 'reply_decider_unavailable' });
  expect(warnings).toEqual(['reply decision failed reason=http_503']);
  expect(errors).toEqual([]);
});
