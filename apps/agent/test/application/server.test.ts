import { afterEach, expect, it } from 'vitest';
import { startNativeAgentServer } from '../../src/application/server.js';
import { CoordinatorError } from '../../src/application/errors.js';
import type { NativeAgentService } from '../../src/application/agent-service.js';
import { ReplyDecisionError } from '../../src/integrations/providers/reply-decider.js';

const servers: Array<{ close(): Promise<void> }> = [];
afterEach(async () => {
  while (servers.length > 0) await servers.pop()?.close();
});

async function serve(
  thread: () => Promise<unknown>,
  decideReply?: Parameters<typeof startNativeAgentServer>[0]['decideReply'],
) {
  const errors: string[] = [];
  const warnings: string[] = [];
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
    decideReply,
    log: { info: () => undefined, warn: (m) => warnings.push(m), error: (m) => errors.push(m) },
  });
  servers.push(app);
  await app.ready;
  const post = (body: string, path = '/agents/thread') =>
    fetch(`http://127.0.0.1:${app.port}${path}`, {
      method: 'POST',
      headers: { authorization: 'Bearer synthetic', 'content-type': 'application/json' },
      body,
    });
  const decide = (body: unknown) => post(JSON.stringify(body), '/agents/decide-reply');
  return { post, decide, errors, warnings };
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

it('says of a refusal that nothing was sent only when the agent marked it', async () => {
  const refusal = new CoordinatorError(409, 'authorization_revoked');
  const { post } = await serve(async () => {
    throw refusal;
  });
  expect(await (await post('{}')).json()).toEqual({ error: 'authorization_revoked' });
  refusal.unsent = true;
  const response = await post('{}');
  expect(response.status).toBe(409);
  expect(await response.json()).toEqual({ error: 'authorization_revoked', unsent: true });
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

it('drops who wrote a message from every body, at any depth', async () => {
  // Only the agent says it (`MessageAuthor`): a caller could otherwise start
  // or control a run on another person's message.
  const seen: Record<string, unknown> = {};
  const record =
    (name: string, result: unknown = {}) =>
    async (...args: unknown[]) => {
      seen[name] = args;
      return result;
    };
  const app = startNativeAgentServer({
    agents: {
      digestCommand: record('digestCommand', null),
      start: record('start'),
      stopThread: record('stopThread'),
      thread: record('thread'),
      acceptItem: record('acceptItem'),
      createChange: record('createChange'),
      resumeStop: record('resumeStop'),
      fork: record('fork'),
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
  const messageAuthor = { messageTs: '1794740012.100003', userId: 'U1', pressedBy: 'U2' };
  const forged = { userId: 'U2', messageTs: '1794740012.100003', messageAuthor };
  const run = '0b6f4c1e-8d2a-4c39-9b8e-2f7d1a5c3e90';
  for (const [route, body] of [
    ['start', forged],
    ['stop', forged],
    ['thread', { ...forged, anyParticipant: true, control: 'task.read' }],
    ['accept', { ...forged, accept: '!7' }],
    ['create-change', { ...forged, answerRunId: run }],
    ['resume-stop', { ...forged, stoppedRunId: run }],
    ['fork', { op: 'record', identity: { ...forged, files: [{ deep: forged }] }, messageAuthor }],
  ] as const) {
    const response = await fetch(`http://127.0.0.1:${app.port}/agents/${route}`, {
      method: 'POST',
      headers: { authorization: 'Bearer synthetic', 'content-type': 'application/json' },
      body: JSON.stringify(body),
    });
    expect([route, response.status]).toEqual([route, 200]);
  }
  expect(Object.keys(seen)).toHaveLength(8);
  expect(JSON.stringify(seen)).not.toContain('messageAuthor');
  expect(JSON.stringify(seen)).not.toContain('pressedBy');
  expect((seen.stopThread as unknown[])[0]).toMatchObject({ userId: 'U2' });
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

it('answers a reply decision with the verdict for the given thread', async () => {
  const threads: unknown[] = [];
  const { decide } = await serve(
    async () => ({}),
    async (...asked) => {
      threads.push(asked);
      return 'silent';
    },
  );
  const response = await decide({ thread: '[Writer] thanks' });
  expect(response.status).toBe(200);
  expect(await response.json()).toEqual({ verdict: 'silent' });
  const newIn = { teamId: 'T1', channelId: 'C1' };
  await decide({ thread: 'checkout is down', newIn });
  expect(threads).toEqual([
    ['[Writer] thanks', undefined],
    ['checkout is down', newIn],
  ]);
  expect((await decide({ thread: '' })).status).toBe(400);
  expect((await decide({ thread: 'x', model: 'other' })).status).toBe(400);
});

it('refuses a reply decision without a decider', async () => {
  const { decide } = await serve(async () => ({}));
  const response = await decide({ thread: '[Writer] thanks' });
  expect(response.status).toBe(404);
  expect(await response.json()).toEqual({ error: 'reply_decider_off' });
});

it('answers a failed reply decision with 503 and logs only its reason', async () => {
  const { decide, warnings, errors } = await serve(
    async () => ({}),
    async () => {
      throw new ReplyDecisionError('http_503');
    },
  );
  const response = await decide({ thread: '[Writer] thanks' });
  expect(response.status).toBe(503);
  expect(await response.json()).toEqual({ error: 'reply_decider_unavailable' });
  expect(warnings).toEqual(['reply decision failed reason=http_503']);
  expect(errors).toEqual([]);
});

it('passes a pressed card, its digest and the saved channels on, and refuses malformed ones', async () => {
  const seen: unknown[][] = [];
  const record =
    (name: string) =>
    async (...args: unknown[]) => {
      seen.push([name, ...args]);
      return {};
    };
  const app = startNativeAgentServer({
    agents: {
      thread: record('thread'),
      resume: record('resume'),
      crossPostChannels: record('channels'),
      saveCrossPostChannels: record('save'),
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
  const post = async (path: string, body: object) =>
    (
      await fetch(`http://127.0.0.1:${app.port}/agents/${path}`, {
        method: 'POST',
        headers: { authorization: 'Bearer synthetic', 'content-type': 'application/json' },
        body: JSON.stringify(body),
      })
    ).status;
  const pressed = { runId: '00000000-0000-4000-8000-000000000435', toolCallId: 'call-1' };
  const selected = ['C0TARGET01', 'C0TARGET02'];
  expect(await post('thread', { pressed })).toBe(200);
  expect(await post('cross-post/channels', { pressed })).toBe(200);
  expect(await post('cross-post/save', { pressed, selected })).toBe(200);
  expect(seen).toEqual([
    ['thread', { pressed }, false, undefined, pressed],
    ['channels', { pressed }, pressed],
    ['save', { pressed, selected }, pressed, selected],
  ]);
  seen.length = 0;
  await post('resume', { answer: 'Post', via: 'button', channels: '0123456789abcdef' });
  expect(seen[0]!.at(-1)).toBe('0123456789abcdef');
  seen.length = 0;
  for (const [path, body] of [
    ['thread', { pressed: { runId: 'x' } }],
    ['cross-post/channels', {}],
    ['cross-post/save', { pressed }],
    ['cross-post/save', { pressed, selected: 'C0TARGET01' }],
    ['cross-post/save', { pressed, selected: ['#alerts'] }],
  ] as const)
    expect(await post(path, body)).toBe(400);
  expect(seen).toEqual([]);
});
