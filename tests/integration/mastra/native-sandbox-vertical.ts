/* eslint-disable @typescript-eslint/no-explicit-any -- synthetic wire fixture asserts real framework payloads at runtime */
/**
 * The T3 `sandbox` suite (tests/integration/run-native.mjs), run in
 * containers of the runtime image. Two roles:
 *
 * - `upstream`: the fake GitLab (`native-sandbox-gitlab.ts`) on 443 with the
 *   run's certificate, seeded from `tests/fixtures/repository`.
 * - `client`: the agent in sandbox mode. The real agent service, its
 *   sandbox tools and the `static` provider (built from `SANDBOX_*` settings
 *   by the production factory) against a sandbox container of the sandbox
 *   image; a scripted Messages API stub plays the model, so every tool runs
 *   through the real binding exactly as a model's call would. PostgreSQL is
 *   real; the GitLab API reads are a synthetic binding (as in the
 *   application suite's explore phase), the clone is real HTTPS Git.
 *
 * One thread, three runs: the plan run (clone, a refused command, a read of
 * the mirror, `propose_plan`; then the confirming reply and the work), a
 * run that is cancelled (the lifecycle suspends the sandbox: every process
 * stops, the volume stays), and a follow-up that resumes it.
 */
import assert from 'node:assert/strict';
import { createHash, randomBytes } from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import path from 'node:path';
import { createRequire } from 'node:module';
import { testModel, testSelection } from '../../../apps/agent/test/model-fixture.js';
import { compileDocument } from '../../../apps/admin/src/compile.js';
import { createNativeAgentService } from '../../../apps/agent/src/application/agent-service.js';
import { SandboxRuntime } from '../../../apps/agent/src/application/bindings/sandbox-runtime.js';
import type { CodingBinding } from '../../../apps/agent/src/application/bindings/coding.js';
import { deriveCoordinatorConfig } from '../../../apps/agent/src/application/configuration/config.js';
import { nativeInstructions } from '../../../apps/agent/src/application/instructions.js';
import {
  createSandboxProvider,
  sandboxConfiguration,
} from '../../../apps/agent/src/bootstrap/sandbox-configuration.js';
import { DaemonClient } from '../../../apps/agent/src/infrastructure/sandbox/daemon-client.js';
import type { SandboxProvider } from '../../../apps/agent/src/infrastructure/sandbox/provider.js';
import { migrateNative } from '../../../apps/agent/src/infrastructure/storage/native-migrations.js';
import {
  BACKEND_FACT,
  PROBE_ANSWER,
  SANDBOX_PROJECT,
  STACK_FACT,
  T3_IMAGE,
  sandboxFixtureFiles,
  seedRepository,
  serveGitlab,
} from './native-sandbox-gitlab.js';

const root = process.env.NATIVE_TEST_ROOT;
if (!root || !path.isAbsolute(root)) throw new Error('Explicit owned native fixture required');
const role = process.argv[2];
const credential = process.env.NATIVE_TEST_GIT_CREDENTIAL ?? '';
if (credential.length < 32) throw new Error('synthetic Git credential required');

if (role === 'upstream') {
  const dir = path.join(root, 'gitlab');
  const files = sandboxFixtureFiles(fs.readFileSync(process.env.NATIVE_TEST_CA!, 'utf8'));
  const seeded = seedRepository(dir, process.env.NATIVE_TEST_FIXTURE!, files);
  fs.writeFileSync(path.join(root, 'gitlab-seed.json'), JSON.stringify(seeded));
  const log = path.join(root, 'gitlab-requests.jsonl');
  serveGitlab({
    dir,
    key: fs.readFileSync(process.env.NATIVE_TEST_TLS_KEY!),
    cert: fs.readFileSync(process.env.NATIVE_TEST_TLS_CERT!),
    credential,
    record: (entry) => fs.appendFileSync(log, `${JSON.stringify(entry)}\n`),
  }).listen(443, () => console.log('fake GitLab listening on 443'));
} else if (role === 'client') {
  await client();
} else throw new Error('role must be upstream or client');

async function client() {
  const SLUG = SANDBOX_PROJECT.path.split('/').join('__');
  const requireAgent = createRequire(
    path.join(process.env.NATIVE_TEST_REPO ?? process.cwd(), 'apps/agent/package.json'),
  );
  const { Pool } = requireAgent('pg');
  const { PostgresStore } = requireAgent('@mastra/pg');
  const pool = new Pool({
    host: process.env.NATIVE_TEST_PG_HOST,
    port: 5432,
    user: 'postgres',
    password: process.env.NATIVE_TEST_PG_PASSWORD,
    database: 'postgres',
    max: 8,
  });
  const store = new PostgresStore({ id: 'sandbox-suite', pool, schemaName: 'framework' });
  store.__setLogger({
    debug() {},
    info() {},
    warn() {},
    error() {},
    trackException() {},
    getTransports: () => new Map(),
  } as never);
  await store.init();
  await migrateNative(pool);

  const tests: Array<{ name: string; status: string; detail?: unknown }> = [];
  async function check(name: string, work: () => Promise<unknown>) {
    const started = Date.now();
    try {
      tests.push({
        name,
        status: 'pass',
        detail: { ...((await work()) ?? {}), ms: Date.now() - started },
      });
    } catch (error) {
      tests.push({
        name,
        status: 'fail',
        detail: error instanceof Error ? error.stack : String(error),
      });
    }
    fs.writeFileSync(
      path.join(root!, 'sandbox-client.json'),
      JSON.stringify({ suite: 'sandbox', tests }, null, 2),
    );
    console.log(JSON.stringify(tests.at(-1)));
    if (tests.at(-1)?.status === 'fail') throw new Error(`Qualification failed: ${name}`);
  }

  // ---- the scripted model ---------------------------------------------------
  const recorded: any[] = [];
  /** Every tool call the stub made, in order. */
  const emitted: Array<{ marker: string; name: string }> = [];
  let heldModel: (() => void) | undefined;
  const textOf = (content: unknown): string =>
    typeof content === 'string'
      ? content
      : Array.isArray(content)
        ? content.map((p: any) => (p.type === 'text' ? p.text : '')).join('')
        : '';
  /** The run's marker: the last user text naming one. */
  const markerOf = (messages: any[]) => {
    let marker: string | undefined;
    for (const m of messages) {
      if (m.role !== 'user') continue;
      const parts = typeof m.content === 'string' ? [{ type: 'text', text: m.content }] : m.content;
      for (const p of parts)
        if (p.type === 'text') marker = /SANDBOX_T3_(PLAN|HOLD|RESUME)/.exec(p.text)?.[1] ?? marker;
    }
    return marker;
  };
  type Result = { text: string; error: boolean };
  /** This run's tool calls so far, with their results, in order. */
  const historyOf = (messages: any[], marker: string) => {
    const results = new Map<string, Result>();
    for (const m of messages)
      if (m.role === 'user' && Array.isArray(m.content))
        for (const p of m.content)
          if (p.type === 'tool_result')
            results.set(p.tool_use_id, { text: textOf(p.content), error: p.is_error === true });
    const calls: Array<{ id: string; name: string; result: Result | undefined }> = [];
    for (const m of messages)
      if (m.role === 'assistant' && Array.isArray(m.content))
        for (const p of m.content)
          if (p.type === 'tool_use' && p.id.startsWith(`t3${marker}-`))
            calls.push({ id: p.id, name: p.name, result: results.get(p.id) });
    return calls;
  };
  const processId = (result: Result | undefined) => {
    const id = /Started process (\S+) in/.exec(result?.text ?? '')?.[1];
    assert(id, `no process ID in ${result?.text}`);
    return id;
  };
  const fetchCommand = (url: string) =>
    `node -e "fetch('${url}').then((r) => r.text()).then((t) => console.log('GOT ' + t), (e) => console.log('DOWN ' + (e.cause?.code || e.message)))"`;
  const PLAN = [
    () => ({ name: 'clone_repository', input: { project: SANDBOX_PROJECT.path } }),
    () => ({ name: 'exec', input: { command: 'echo the gate let this through' } }),
    () => ({ name: 'mastra_workspace_read_file', input: { path: `${SLUG}/AGENTS.md` } }),
    () => ({
      name: 'propose_plan',
      input: { plan: 'Implement greet(name) in greet.js and run the tests in the sandbox.' },
    }),
    () => ({ name: 'exec', input: { command: 'node --version && git status --short && ls' } }),
    () => ({
      name: 'mastra_workspace_edit_file',
      input: {
        path: `${SLUG}/greet.js`,
        old_string: "  void name;\n  return 'hi';",
        new_string: "  return name ? `Hello, ${name}!` : 'Hello, stranger!';",
      },
    }),
    () => ({
      name: 'mastra_workspace_write_file',
      input: { path: `${SLUG}/notes/t3.txt`, content: 'NOTE_FACT_t3\n' },
    }),
    () => ({ name: 'verify', input: { command: 'npm test --silent' } }),
    () => ({ name: 'exec', input: { command: 'echo MADE_FACT_t3 > made-in-sandbox.txt' } }),
    () => ({ name: 'start_process', input: { command: 'PORT=3101 node t3/backend.cjs' } }),
    (c: any[]) => ({
      name: 'wait_for_port',
      input: { port: 3101, timeoutSeconds: 60, process: processId(c[9]?.result) },
    }),
    () => ({
      name: 'start_process',
      input: { command: 'BACKEND_URL=http://127.0.0.1:3101/ node t3/caller.cjs' },
    }),
    (c: any[]) => ({
      name: 'wait_for_port',
      input: { port: 3100, timeoutSeconds: 60, process: processId(c[11]?.result) },
    }),
    () => ({ name: 'exec', input: { command: fetchCommand('http://127.0.0.1:3100/') } }),
    (c: any[]) => ({ name: 'process_logs', input: { id: processId(c[9]?.result) } }),
    () => ({ name: 'screenshot', input: { url: 'http://127.0.0.1:3100/' } }),
    () => ({
      name: 'exec',
      input: {
        command: `CHECK_ID=t3 CHECK_IMAGE=${T3_IMAGE} bash t3/image.sh && docker image ls --format '{{.Repository}}:{{.Tag}}' ${T3_IMAGE}`,
        timeoutSeconds: 300,
      },
    }),
    () => ({ name: 'compose_up', input: { directory: 'stack' } }),
    () => ({ name: 'wait_for_port', input: { port: 3300, timeoutSeconds: 120 } }),
    () => ({ name: 'exec', input: { command: fetchCommand('http://127.0.0.1:3300/') } }),
    () => ({ name: 'compose_down', input: { directory: 'stack' } }),
    () => ({
      name: 'exec',
      input: {
        command: `docker run --rm -v "$PWD/t3:/t3:ro" -e NODE_USE_ENV_PROXY=1 -e NODE_EXTRA_CA_CERTS=/t3/ca.pem ${T3_IMAGE} node /t3/probe.cjs`,
        timeoutSeconds: 120,
      },
    }),
    (c: any[]) => ({ name: 'stop_process', input: { id: processId(c[11]?.result) } }),
  ];
  const RESUME = [
    () => ({
      name: 'exec',
      input: {
        command: `cat made-in-sandbox.txt && ${fetchCommand('http://127.0.0.1:3101/')} && docker ps --format '{{.Names}}'`,
      },
    }),
  ];
  const scripts: Record<string, Array<(calls: any[]) => { name: string; input: unknown }>> = {
    PLAN,
    RESUME,
  };

  const model = http.createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(chunk as Buffer);
    const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    recorded.push(body);
    const marker = markerOf(body.messages);
    if (marker === 'HOLD') {
      // Held until the run is cancelled (the client aborts the request).
      heldModel?.();
      return;
    }
    const calls = historyOf(body.messages, marker ?? 'NONE');
    const script = scripts[marker ?? ''] ?? [];
    let content: any[];
    let reason = 'tool_use';
    if (calls.length < script.length) {
      const next = script[calls.length]!(calls);
      emitted.push({ marker: marker!, name: next.name });
      content = [
        { type: 'tool_use', id: `t3${marker}-${calls.length}`, name: next.name, input: next.input },
      ];
    } else {
      content = [{ type: 'text', text: `SANDBOX_T3_${marker}_DONE` }];
      reason = 'end_turn';
    }
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    const send = (type: string, data: object) =>
      res.write(`event: ${type}\ndata: ${JSON.stringify({ type, ...data })}\n\n`);
    send('message_start', {
      message: {
        id: `msg_t3_${recorded.length}`,
        type: 'message',
        role: 'assistant',
        model: 'synthetic',
        content: [],
        stop_reason: null,
        usage: { input_tokens: 13, output_tokens: 0 },
      },
    });
    content.forEach((part, index) => {
      send('content_block_start', {
        index,
        content_block: part.type === 'text' ? { type: 'text', text: '' } : { ...part, input: {} },
      });
      send('content_block_delta', {
        index,
        delta:
          part.type === 'text'
            ? { type: 'text_delta', text: part.text }
            : { type: 'input_json_delta', partial_json: JSON.stringify(part.input) },
      });
      send('content_block_stop', { index });
    });
    send('message_delta', {
      delta: { stop_reason: reason, stop_sequence: null },
      usage: { output_tokens: 7 },
    });
    send('message_stop', {});
    res.end();
  });
  await new Promise<void>((resolve) => model.listen(0, '127.0.0.1', resolve));
  const modelPort = (model.address() as net.AddressInfo).port;

  // ---- the agent in sandbox mode ---------------------------------------------
  const TEAM = 'TSANDBOX';
  const CHANNEL = 'CSANDBOX';
  const INSTANCE = 'ti_4242000000000001';
  const configuration = async () =>
    deriveCoordinatorConfig(
      compileDocument(1, {
        installations: [
          {
            teamId: TEAM,
            teamName: 'Synthetic',
            botUserId: 'UBOT',
            botId: 'BBOT',
            trustedBotSenders: [],
          },
        ],
        channels: [{ teamId: TEAM, channelId: CHANNEL, enabled: true }],
        toolInstances: [
          {
            id: INSTANCE,
            teamId: TEAM,
            kind: 'gitlab',
            label: 'Synthetic GitLab',
            status: 'enabled',
            credentialVersion: 1,
            host: 'gitlab.example.com',
            settings: {},
            hasCredential: true,
          },
        ],
        toolStatuses: [
          {
            instanceId: INSTANCE,
            state: 'ready',
            detail: 'synthetic',
            credentialVersion: 1,
            reporter: 'fixture',
            toolsCount: 24,
            reportedAt: Date.now(),
          },
        ],
        channelTools: [{ teamId: TEAM, channelId: CHANNEL, kind: 'gitlab', instanceId: INSTANCE }],
      } as never),
      {
        modelPolicy: { defaultKey: 'test', models: [testSelection('test', 'synthetic')] },
        admission: { global: 5, perThread: 1 },
        execution: { maxInferenceInvocations: 1 },
      },
    );
  const logs: string[] = [];
  const log = {
    info: (m: string) => logs.push(`info ${m}`),
    warn: (m: string) => logs.push(`warn ${m}`),
    error: (m: string) => logs.push(`error ${m}`),
  };
  // The production factory from the `SANDBOX_*` settings; the wrapper only counts calls.
  const config = sandboxConfiguration(process.env);
  assert.equal(config.provider, 'static');
  const providerCalls: string[] = [];
  const counted = (provider: SandboxProvider): SandboxProvider =>
    new Proxy(provider, {
      get(target, property, receiver) {
        const value = Reflect.get(target, property, receiver);
        if (typeof value !== 'function') return value;
        return (...args: unknown[]) => {
          providerCalls.push(String(property));
          return value.apply(target, args);
        };
      },
    });
  const sandbox = new SandboxRuntime({
    provider: () =>
      counted(createSandboxProvider(config, { storageDir: path.join(root!, 'coding-store'), log })),
    commandTimeoutMs: config.limits.commandTimeoutMs,
    log,
  });
  await sandbox.start();
  assert.equal(sandbox.unavailable(), null, 'the static sandbox lifecycle is ready');
  const storageDir = path.join(root!, 'coding-store');
  const gitlabReads: unknown[] = [];
  const coding: CodingBinding = {
    mode: 'sandbox',
    version: 'sandbox-1',
    publish: false,
    sandbox,
    async prepare({ authorize }) {
      await authorize();
      return {
        storageDir,
        gitlabHost: 'gitlab.example.com',
        gitlabToken: credential,
        gitlabAssignment: { teamId: 'TTEAM', channelId: 'CCHAN', instanceId: 'ti_1' },
        redact: (text: string) => text.replaceAll(credential, '[redacted]'),
        log,
        // The typed API read (T3 `tools` covers the CLI runtime); the clone is real HTTPS Git.
        gitlab: async (operation: any) => {
          gitlabReads.push(operation);
          return {
            ok: true,
            operation: operation.kind,
            project: SANDBOX_PROJECT.path,
            data: {
              id: SANDBOX_PROJECT.id,
              path_with_namespace: SANDBOX_PROJECT.path,
              default_branch: SANDBOX_PROJECT.branch,
              web_url: null,
            },
            pagination: {},
            truncated: false,
            warnings: [],
          } as never;
        },
      };
    },
  };
  const unavailable = async () => {
    throw new Error('Unavailable scoped service');
  };
  const limits = { outputTokens: 6000, maxSteps: 80, timeoutMs: 3_600_000 };
  const service = createNativeAgentService({
    pool,
    log,
    storage: store,
    configuration,
    bindModel: (selection) =>
      testModel(`http://127.0.0.1:${modelPort}`, randomBytes(12).toString('hex'), selection),
    instructions: nativeInstructions(limits, { coding: 'sandbox' }),
    coding,
    channelInstructions: async () => 'TRUSTED_CHANNEL_T3.',
    services: async () => ({
      unavailable: [],
      enabled: new Set(),
      catalog: { gitlab: false, slackSearch: false },
      services: {
        gitlab: unavailable,
        atlassian: unavailable,
        datadog: unavailable,
        datadogDescribe: unavailable,
        cloudflareGet: unavailable,
        cloudflareGraphql: unavailable,
        slackGetUser: unavailable,
        slackLookupUserByEmail: unavailable,
        slackSearchMessages: unavailable,
      },
    }),
    limits,
  });

  const baseTs = String(Math.floor(Date.now() / 1000));
  const rootTs = `${baseTs}.100001`;
  const input = (text: string, micros: string) => ({
    installationId: 'UBOT',
    teamId: TEAM,
    channelId: CHANNEL,
    rootTs,
    messageTs: `${baseTs}.${micros}`,
    userId: 'UOWNER',
    eventId: `Ev${micros}-${baseTs}`,
    text,
    canonicalText: text,
    authorBotId: null,
  });
  const daemon = new DaemonClient(config.url, config.token, { pollMs: 200 });
  const workspaceDir = () => {
    const ids = fs
      .readdirSync(path.join(storageDir, 'workspaces'))
      .filter((n) => !n.startsWith('.'));
    assert.equal(ids.length, 1, JSON.stringify(ids));
    return path.join(storageDir, 'workspaces', ids[0]!);
  };
  /** Each call of a run's script with its result, from the last model request of that run. */
  const callsOf = (marker: string) => {
    const body = [...recorded].reverse().find((b) => markerOf(b.messages) === marker);
    return historyOf(body.messages, marker);
  };
  const resultOf = (marker: string, index: number) => {
    const call = callsOf(marker)[index];
    assert(call?.result, `no result for ${marker} step ${index}`);
    return call.result;
  };
  const codingReceipts = async (runId: string) =>
    (
      await pool.query(
        "SELECT action FROM native_agents.actions WHERE run_id=$1 AND action LIKE 'coding:%'",
        [runId],
      )
    ).rows.map((row: { action: string }) => row.action.split(':')[1]);

  let plan: any;
  await check('plan-gate-before-confirmation-nothing-reaches-the-sandbox', async () => {
    const started = await service.start(input('SANDBOX_T3_PLAN fix greet and test it', '100001'));
    plan = await service.result(started.runId, 'UOWNER', started.owner);
    assert(plan.suspended?.toolCallId, JSON.stringify(plan));
    // The last call (propose_plan) suspended the run, so no request carries its result.
    assert.deepEqual(
      emitted.map((c) => c.name),
      ['clone_repository', 'exec', 'mastra_workspace_read_file', 'propose_plan'],
    );
    const calls = callsOf('PLAN');
    // The clone went into the mirror only; the command was refused; the read read the mirror.
    assert.match(calls[0]!.result!.text, /cloned|t3__sandbox-fixture/);
    assert.equal(calls[1]!.result!.error, true, JSON.stringify(calls[1]));
    assert.match(calls[1]!.result!.text, /plan is not confirmed/);
    assert.match(calls[2]!.result!.text, /Fixture repository instructions/);
    // The lifecycle's start pass (reconcile) and sweeps are not the run's.
    assert.deepEqual(
      providerCalls.filter((call) => !['reconcile', 'sweep', 'kind'].includes(call)),
      [],
      'no acquire, lease, suspend or close before the confirmation',
    );
    const report = await daemon.workspace();
    assert.deepEqual(report.checkouts, {}, 'the sandbox holds no checkout');
    assert(fs.existsSync(path.join(workspaceDir(), 'checkouts', SLUG, 'greet.js')), 'mirror clone');
    assert(!fs.existsSync(path.join(workspaceDir(), 'plan.json')), 'no confirmation yet');
    return { runId: started.runId, question: plan.suspended.toolCallId };
  });

  await check('a-confirming-thread-reply-opens-the-sandbox-and-every-tool-works', async () => {
    await service.resume(
      plan.runId,
      'UOWNER',
      plan.owner,
      plan.suspended.toolCallId,
      'Confirm plan',
      'reply',
    );
    const done: any = await service.result(plan.runId, 'UOWNER', plan.owner);
    assert.equal(done.uncertain, false, JSON.stringify(done));
    assert.equal(done.text, 'SANDBOX_T3_PLAN_DONE', JSON.stringify(done));
    const confirmation = JSON.parse(
      fs.readFileSync(path.join(workspaceDir(), 'plan.json'), 'utf8'),
    );
    assert.equal(confirmation.via, 'reply');
    assert.equal(confirmation.confirmedBy, 'UOWNER');
    const calls = callsOf('PLAN');
    assert.equal(calls.length, PLAN.length, JSON.stringify(calls.map((c) => c.name)));
    const failed = calls.slice(3).filter((c) => c.result?.error);
    assert.deepEqual(failed, [], 'no tool failed after the confirmation');
    assert.match(resultOf('PLAN', 3).text, /confirmed the plan/);
    assert(
      providerCalls.includes('lease') || providerCalls.includes('acquire'),
      JSON.stringify(providerCalls),
    );
    return { runId: plan.runId, steps: calls.length, providerCalls: [...new Set(providerCalls)] };
  });

  await check('clone-upload-and-exec-in-the-sandbox', async () => {
    const text = resultOf('PLAN', 4).text;
    assert.match(text, /The command succeeded/);
    assert.match(text, /v26\./);
    assert.match(text, /greet\.js/);
    const report = await daemon.workspace();
    assert.deepEqual(Object.keys(report.checkouts), [SLUG], 'the clone was uploaded');
    return { node: /v26\.\S+/.exec(text)?.[0] };
  });

  await check('edit-write-and-verify-record-against-the-tree', async () => {
    assert.equal(resultOf('PLAN', 5).error, false);
    assert.equal(resultOf('PLAN', 6).error, false);
    const verified = resultOf('PLAN', 7).text;
    assert.match(verified, /The check succeeded/, verified);
    const records = JSON.parse(
      fs.readFileSync(path.join(workspaceDir(), 'checkouts.json'), 'utf8'),
    ).checkouts;
    const record = records.find((c: any) => c.slug === SLUG);
    assert(record?.verifications?.length >= 1, JSON.stringify(record));
    assert(JSON.stringify(record.verifications).includes('npm test --silent'));
    return { verifications: record.verifications.length };
  });

  await check('mirror-holds-the-sandbox-edits-and-command-output', async () => {
    const mirror = path.join(workspaceDir(), 'checkouts', SLUG);
    assert.match(fs.readFileSync(path.join(mirror, 'greet.js'), 'utf8'), /Hello, \$\{name\}!/);
    assert.equal(fs.readFileSync(path.join(mirror, 'notes/t3.txt'), 'utf8'), 'NOTE_FACT_t3\n');
    assert.equal(
      fs.readFileSync(path.join(mirror, 'made-in-sandbox.txt'), 'utf8'),
      'MADE_FACT_t3\n',
    );
    return {};
  });

  await check(
    'two-apps-on-one-default-port-moved-by-their-env-reach-the-intended-backend',
    async () => {
      assert.match(resultOf('PLAN', 10).text, /Port 3101 is open/);
      assert.match(resultOf('PLAN', 12).text, /Port 3100 is open/);
      const answer = resultOf('PLAN', 13).text;
      assert.match(
        answer,
        new RegExp(
          `GOT .*caller on 3100.*"service":"backend","port":3101,"fact":"${BACKEND_FACT}"`,
        ),
      );
      assert.match(resultOf('PLAN', 14).text, /running[\s\S]*backend listening on 3101/);
      return {};
    },
  );

  await check('screenshot-of-the-callers-page', async () => {
    const text = resultOf('PLAN', 15).text;
    assert.match(
      text,
      /Screenshot of http:\/\/127\.0\.0\.1:3100\/ \(\S+ in \/workspace\/\.media\)/,
    );
    const name = /\((\S+) in \/workspace\/\.media\)/.exec(text)![1]!;
    const png = await daemon.media(name);
    assert.equal(png.contentType, 'image/png');
    assert(png.content.subarray(0, 8).equals(Buffer.from('89504e470d0a1a0a', 'hex')), 'a PNG');
    return { name, bytes: png.content.length };
  });

  await check('a-tiny-compose-stack-up-reached-and-down', async () => {
    assert.match(resultOf('PLAN', 16).text, new RegExp(T3_IMAGE.replace('/', '\\/')));
    const up = resultOf('PLAN', 17).text;
    assert.match(up, /docker compose up \(project \S+\) succeeded/, up);
    // Stored by the daemon outside the checkout (B2-R4-01), and shown to the model.
    assert.match(
      up,
      /Override \/workspace\/\.sandbox\/compose-overrides\/\S+\.yml \(generated;/,
      up,
    );
    assert.match(resultOf('PLAN', 18).text, /Port 3300 is open/);
    assert.match(resultOf('PLAN', 19).text, new RegExp(`GOT web saw .*${STACK_FACT}`));
    assert.match(resultOf('PLAN', 20).text, /docker compose down \(project \S+\) succeeded/);
    return {};
  });

  await check(
    'a-plain-docker-run-through-the-shim-reaches-the-proxy-and-only-allowed-hosts',
    async () => {
      const text = resultOf('PLAN', 21).text;
      assert.match(text, /container proxy set/, text);
      assert.match(
        text,
        new RegExp(`https://gitlab\\.example\\.com/-/t3-probe 200 ${PROBE_ANSWER}`),
        text,
      );
      assert.match(text, /https:\/\/example\.org\/ failed/, text);
      assert.match(resultOf('PLAN', 22).text, /killed by SIGTERM|exited/);
      return {};
    },
  );

  await check('the-run-records-its-sandbox-calls-as-receipts', async () => {
    const receipts = await codingReceipts(plan.runId);
    for (const tool of [
      'clone_repository',
      'exec',
      'verify',
      'start_process',
      'compose_up',
      'screenshot',
      'mastra_workspace_edit_file',
    ])
      assert(receipts.includes(tool), `${tool} missing from ${JSON.stringify(receipts)}`);
    const inspected: any = await service.inspect(plan.runId, 'UOWNER', plan.owner);
    assert(inspected.coding.some((c: any) => c.tool === 'verify'));
    return { receipts: receipts.length };
  });

  let suspendedAt = 0;
  await check(
    'a-cancel-suspends-the-static-sandbox-every-process-stops-the-volume-stays',
    async () => {
      const held = new Promise<void>((resolve) => (heldModel = resolve));
      const started = await service.start(input('SANDBOX_T3_HOLD wait here', '100002'));
      await held;
      await service.cancel(started.runId, 'UOWNER', started.owner);
      const deadline = Date.now() + 120_000;
      while (!logs.some((l) => l.includes('static sandbox suspended'))) {
        assert(Date.now() < deadline, `no suspend: ${logs.slice(-5).join(' | ')}`);
        await new Promise((resolve) => setTimeout(resolve, 200));
      }
      suspendedAt = Date.now();
      const line = logs.find((l) => l.includes('static sandbox suspended'))!;
      // The backend from the plan run was still running; Compose was already down.
      assert.match(line, /processes=1 containers=0/, line);
      const backend = processId(resultOf('PLAN', 9));
      assert.equal((await daemon.processStatus(backend)).running, false);
      const report = await daemon.workspace();
      assert.deepEqual(Object.keys(report.checkouts), [SLUG], 'the checkout stays');
      return { line, runId: started.runId };
    },
  );

  await check('a-follow-up-in-the-same-thread-resumes-without-an-upload', async () => {
    const started = await service.start(input('SANDBOX_T3_RESUME is it still there?', '100003'));
    const done: any = await service.result(started.runId, 'UOWNER', started.owner);
    assert.equal(done.text, 'SANDBOX_T3_RESUME_DONE', JSON.stringify(done));
    const text = resultOf('RESUME', 0).text;
    assert.match(text, /^The sandbox was resumed/, text);
    assert.match(text, /MADE_FACT_t3/);
    assert.match(text, /DOWN ECONNREFUSED/, 'the backend did not survive the suspend');
    const ready = logs.filter((l) => l.includes('sandbox ready'));
    assert.match(ready.at(-1) ?? '', /resumed=true .*uploaded=0\/1/, ready.join(' | '));
    return { suspendedAt, ready: ready.at(-1) };
  });

  fs.writeFileSync(
    path.join(root!, 'sandbox-client-evidence.json'),
    JSON.stringify(
      {
        providerCalls,
        gitlabReads,
        logs: logs.map((l) => l.replaceAll(credential, '[redacted]')),
        modelRequests: recorded.length,
        promptSha256: createHash('sha256').update(JSON.stringify(recorded)).digest('hex'),
      },
      null,
      2,
    ),
  );
  await service.close();
  model.close();
  await pool.end();
}
