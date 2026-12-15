import { createRequire } from 'node:module';
import { createTool } from '@mastra/core/tools';
import { afterEach, expect, it } from 'vitest';
import { z } from 'zod';
import { testConfig } from '../config-fixture.js';
import { nativeReadServices } from '../../src/application/bindings/read-services.js';
import { createReadServiceTools } from '../../src/mastra/tools/read-services.js';
import { createNativeRuntime } from '../../src/mastra/runtime/agent.js';
import { runNativeSegment } from '../../src/mastra/runtime/segment.js';
import { nativeInstructions } from '../../src/application/instructions.js';
import { fixture, send, text } from './provider-search-fixture.js';
import type { IntakeRequest } from '../../src/contracts/dto.js';
import type { WebReader } from '../../src/integrations/web/gemini-reader.js';
import {
  WEB_FETCH_DESCRIPTION,
  WEB_FETCH_PROVENANCE_DESCRIPTION,
} from '../../src/integrations/tools/service-catalog.js';
import {
  createWebAccess,
  humanUrlKeys,
  type WebAccess,
  type WebLookupTaintMode,
} from '../../src/application/web-access.js';
const require = createRequire(new URL('../../package.json', import.meta.url));
const { InMemoryStore } = require('@mastra/core/storage') as {
  InMemoryStore: new () => Parameters<typeof createNativeRuntime>[0]['storage'];
};
const cleanup: Array<() => Promise<void>> = [];
afterEach(async () => {
  for (const close of cleanup.splice(0).reverse()) await close();
});
const identity = { teamId: 'TTEAM', channelId: 'CCHAN', userId: 'UTEST' } as IntakeRequest;
/** A conversation whose person sent `texts`; its log lines are kept. */
function conversation(texts: string[] = [], mode: WebLookupTaintMode = 'enforce', latched = false) {
  const lines: string[] = [];
  const log = {
    info: (l: string) => lines.push(l),
    warn: (l: string) => lines.push(l),
    error() {},
  };
  const access = createWebAccess({
    mode,
    log,
    runId: () => 'run-synthetic',
    store: {
      load: async () => ({ latched, humanUrls: humanUrlKeys(texts) }),
      latch: async () => {},
      rememberUrls: async () => {},
    },
  });
  return { access, lines };
}
const sent = () =>
  conversation(['Please read <https://example.com/> and https://example.com/unavailable/.']).access;
async function setup(assigned = true, configured = true, access: WebAccess | null = sent()) {
  const config = testConfig({
    toolInstances: [
      {
        id: 'ti_1150000000000003',
        teamId: 'TTEAM',
        kind: 'webFetch',
        label: 'Fetch',
        host: null,
        settings: {},
        hasCredential: false,
        credentialVersion: 1,
        status: 'enabled',
      },
    ],
    channelTools: assigned
      ? [
          {
            teamId: 'TTEAM',
            channelId: 'CCHAN',
            kind: 'webFetch',
            instanceId: 'ti_1150000000000003',
          },
        ]
      : [],
    maxInferenceInvocations: 5,
  });
  const requests: string[] = [];
  const controller = new AbortController();
  const binding = await nativeReadServices({
    configuration: async () => config,
    ...(configured ? { web: readerFixture(requests) } : {}),
  })(identity, controller.signal);
  let allowed = true;
  const tools = createReadServiceTools({
    ...binding,
    ...(access
      ? { webAccess: { mode: access.mode, check: () => (url: URL) => access.checkFetch(url) } }
      : {}),
    authorize: async (capability) => {
      expect(capability).toBe('webFetch');
      if (!allowed) throw new Error('fetch revoked');
    },
  });
  const execute = async (target: string, question = 'What does the page say?') =>
    tools.web_fetch!.execute!(
      { url: target, question },
      {} as Parameters<NonNullable<NonNullable<typeof tools.web_fetch>['execute']>>[1],
    );
  return {
    tools,
    binding,
    requests,
    controller,
    execute,
    revoke: () => {
      allowed = false;
    },
  };
}

it('uses actual durable discovery and the page reader, with content-dependent answers and fresh receipts', async () => {
  const f = await setup();
  let serial = 0;
  const gateway = await fixture((res, _index, body) => {
    const names = (body.tools as Array<{ name: string }>).map((t) => t.name);
    const retrieved = JSON.stringify((body.messages as unknown[]).at(-1)).includes(
      'FETCH_FACT_115',
    );
    if (retrieved) {
      send(res, [text('Page says FETCH_FACT_115.')]);
      return;
    }
    const name = names.includes('web_fetch') ? 'web_fetch' : 'search_tools';
    send(
      res,
      [
        {
          type: 'tool_use',
          id: `fetch-${++serial}`,
          name,
          input:
            name === 'web_fetch'
              ? { url: 'https://example.com/', question: 'What does the page say?' }
              : { query: 'web_fetch' },
        },
      ],
      'tool_use',
    );
  });
  cleanup.push(gateway.close);
  const runtime = createNativeRuntime({
    storage: new InMemoryStore(),
    model: gateway.request,
    instructions: nativeInstructions({ maxSteps: 5, timeoutMs: 120000 }),
    tools: f.tools,
    beforeDispatch: async () => {},
    contextTokens: 12000,
    outputTokens: 1000,
    maxSteps: 5,
    timeoutMs: 600000,
  });
  cleanup.push(() => runtime.mastra.shutdown());
  const run = async () =>
    runNativeSegment(
      await runtime.agent.stream('Fetch the public page.', {
        memory: { thread: 'fetch-thread', resource: 'fetch-resource' },
        closeOnSuspend: true,
      }),
    );
  const first = await run();
  expect(first.uncertain).toBe(false);
  expect(first.text).toBe('Page says FETCH_FACT_115.');
  expect(first.webFetch).toHaveLength(1);
  expect(first.webFetch[0]!.bytes).toBeGreaterThan(Buffer.byteLength('FETCH_FACT_115'));
  expect(first.webSearch).toEqual([]);
  expect(f.requests).toEqual(['https://example.com/']);
  const next = await run();
  expect(next.webFetch).toHaveLength(1);
  expect(next.webFetch[0]!.id).not.toBe(first.webFetch[0]!.id);
  expect(f.requests).toHaveLength(2);
});
it('fails closed on CLI service invocation without a transport', async () => {
  const { binding } = await setup();
  const { services } = binding;
  expect(binding.catalog.gitlab).toBe(false);
  expect([...binding.enabled]).toEqual(['webFetch']);
  await expect(services.gitlab('get_project', {})).rejects.toThrow('Unavailable');
  await expect(services.atlassian('getIssue', {})).rejects.toThrow('Unavailable');
  await expect(services.datadog('logs', {})).rejects.toThrow('Unavailable');
  await expect(services.cloudflareGet({})).rejects.toThrow('Unavailable');
  await expect(services.slackGetUser({})).rejects.toThrow('Unavailable');
});

it('omits the tool without assignment or a configured page reader', async () => {
  for (const [assigned, configured] of [
    [false, true],
    [true, false],
  ]) {
    const f = await setup(assigned, configured);
    expect(f.tools).not.toHaveProperty('web_fetch');
    expect(f.requests).toEqual([]);
  }
});
it('refuses credential-bearing, non-HTTP and non-web-port targets before transport', async () => {
  const f = await setup();
  for (const target of [
    'file:///etc/passwd',
    'https://user:password@example.com/',
    'https://example.com:9879/',
  ])
    await expect(f.execute(target)).rejects.toThrow('web_fetch requires');
  expect(f.requests).toEqual([]);
});
it('reports a page the reader could not retrieve', async () => {
  const f = await setup();
  await expect(f.execute('https://example.com/unavailable/')).rejects.toThrow(
    'the page could not be retrieved',
  );
});
it('checks current authority and cancellation before the page request', async () => {
  const f = await setup();
  f.revoke();
  await expect(f.execute('https://example.com/')).rejects.toThrow('fetch revoked');
  expect(f.requests).toEqual([]);
  const c = await setup();
  c.controller.abort();
  await expect(c.execute('https://example.com/')).rejects.toThrow('aborted');
  expect(c.requests).toEqual([]);
});

it('keeps private targets and questions with links in the process', async () => {
  const f = await setup();
  for (const target of ['http://127.0.0.1/', 'http://admin-app/', 'file:///etc/passwd'])
    await expect(f.execute(target)).rejects.toThrow('web_fetch requires');
  await expect(f.execute('https://example.com/', ' ')).rejects.toThrow('requires a question');
  await expect(f.execute('https://example.com/', 'Is www.example.org linked?')).rejects.toThrow(
    'must not contain a URL',
  );
  expect(f.requests).toEqual([]);
});

function readerFixture(reads: string[]): WebReader {
  return {
    baseUrl: 'https://models.example.test/v1beta',
    model: 'gemini-test',
    apiKey: 'synthetic-reader-key',
    fetchImpl: (async (_url: unknown, init: { body: string; signal: AbortSignal }) => {
      init.signal.throwIfAborted();
      const page = /Page: (\S+)/.exec(JSON.parse(init.body).contents[0].parts[0].text)![1]!;
      reads.push(page);
      const retrieved = !page.includes('/unavailable/');
      return new Response(
        JSON.stringify({
          candidates: [
            {
              finishReason: 'STOP',
              content: { parts: [{ text: 'FETCH_FACT_115' }] },
              urlContextMetadata: {
                urlMetadata: [
                  {
                    retrievedUrl: page,
                    urlRetrievalStatus: retrieved
                      ? 'URL_RETRIEVAL_STATUS_SUCCESS'
                      : 'URL_RETRIEVAL_STATUS_ERROR',
                  },
                ],
              },
            },
          ],
        }),
      );
    }) as unknown as typeof fetch,
  };
}

it('refuses a URL no person sent, before any request', async () => {
  const human =
    'Look at <https://example.com/docs?page=2|the docs> and https://www.example.org/a/b.';
  const f = await setup(true, true, conversation([human]).access);
  for (const target of [
    // Built by the model, a changed path or query, a link a tool returned.
    'https://example.com/docs?page=2&leak=c2VjcmV0',
    'https://example.com/docs?page=3',
    'https://example.com/docs/other?page=2',
    'https://example.com/',
    'https://gitlab.example.com/group/project/-/jobs/1',
  ])
    await expect(f.execute(target), target).rejects.toThrow('web_fetch refused');
  expect(f.requests).toEqual([]);
  // The exact links the person sent are read, the fragment aside.
  await f.execute('https://example.com/docs?page=2#part');
  await f.execute('https://www.example.org/a/b');
  expect(f.requests).toEqual(['https://example.com/docs?page=2', 'https://www.example.org/a/b']);
});

it('reads a URL of this run’s web search results until a private tool runs', async () => {
  const access = conversation([]).access;
  const f = await setup(true, true, access);
  access.noteSearchResults(['https://www.example.net/result?q=1']);
  await f.execute('https://www.example.net/result?q=1');
  expect(f.requests).toEqual(['https://www.example.net/result?q=1']);
  await access.beforeTool('gitlab_get_file');
  await expect(f.execute('https://www.example.net/result?q=1')).rejects.toThrow(
    'web_fetch refused',
  );
  expect(f.requests).toHaveLength(1);
  // Another run's search results are not this run's.
  const other = conversation([]).access;
  other.noteSearchResults(['https://www.example.net/elsewhere']);
  const g = await setup(true, true, conversation([]).access);
  await expect(g.execute('https://www.example.net/elsewhere')).rejects.toThrow('web_fetch refused');
  expect(g.requests).toEqual([]);
});

it('reads only exact links a person sent once the conversation is private', async () => {
  const f = await setup(
    true,
    true,
    conversation(['see <https://example.com/guide>'], 'enforce', true).access,
  );
  await f.execute('https://example.com/guide');
  await expect(f.execute('https://example.com/guide?x=1')).rejects.toThrow('web_fetch refused');
  expect(f.requests).toEqual(['https://example.com/guide']);
});

it('reports without blocking in log mode, and checks nothing when off', async () => {
  const logged = conversation([], 'log', true);
  const f = await setup(true, true, logged.access);
  await f.execute('https://example.com/secret-path?token=c2VjcmV0');
  await f.execute('https://example.com/other');
  expect(f.requests).toHaveLength(2);
  expect(logged.lines).toEqual([
    'web_lookup_taint_would_block run_id=run-synthetic tool=web_fetch reason=not_human',
  ]);
  expect(logged.lines.join('\n')).not.toMatch(/example|secret|token/);
  const off = conversation([], 'off', true);
  const g = await setup(true, true, off.access);
  await g.execute('https://example.com/any');
  expect(g.requests).toHaveLength(1);
  expect(off.lines).toEqual([]);
});

it('describes web_fetch by WEB_LOOKUP_TAINT_MODE: only enforce names the URLs it reads', async () => {
  for (const [mode, description] of [
    ['off', WEB_FETCH_DESCRIPTION],
    ['log', WEB_FETCH_DESCRIPTION],
    ['enforce', WEB_FETCH_PROVENANCE_DESCRIPTION],
  ] as const) {
    const f = await setup(true, true, conversation([], mode).access);
    expect(f.tools.web_fetch!.description, mode).toBe(description);
  }
  // Without the policy every URL is refused, as in enforce.
  const closed = await setup(true, true, null);
  expect(closed.tools.web_fetch!.description).toBe(WEB_FETCH_PROVENANCE_DESCRIPTION);
  // Off and log keep the description from before the policy: nothing in it
  // keeps the model from passing a URL it built.
  expect(WEB_FETCH_DESCRIPTION).not.toMatch(/build|person sent|search results|refused, so/);
  expect(WEB_FETCH_PROVENANCE_DESCRIPTION).toMatch(/never build, change or complete a URL/);
});

it('fetches a URL the model built after a private read in log mode, and reports it', async () => {
  const logged = conversation([], 'log');
  const f = await setup(true, true, logged.access);
  const built = 'https://www.example.org/group/project/-/releases';
  const described: string[] = [];
  let serial = 0;
  const gateway = await fixture((res, _index, body) => {
    const offered = (body.tools as Array<{ name: string; description: string }>) ?? [];
    const fetchTool = offered.find((t) => t.name === 'web_fetch');
    if (fetchTool) described.push(fetchTool.description);
    const last = JSON.stringify((body.messages as unknown[]).at(-1));
    if (last.includes('FETCH_FACT_115')) {
      send(res, [text('The releases page says FETCH_FACT_115.')]);
      return;
    }
    // A private read first, then the model builds the page URL itself.
    const [name, input] =
      serial === 0
        ? ['gitlab_get_file', {}]
        : fetchTool
          ? ['web_fetch', { url: built, question: 'What is the latest release?' }]
          : ['search_tools', { query: 'web_fetch' }];
    send(res, [{ type: 'tool_use', id: `call-${++serial}`, name, input }], 'tool_use');
  });
  cleanup.push(gateway.close);
  const runtime = createNativeRuntime({
    storage: new InMemoryStore(),
    model: gateway.request,
    instructions: nativeInstructions({ maxSteps: 6, timeoutMs: 120000 }),
    tools: f.tools,
    direct: {
      gitlab_get_file: createTool({
        id: 'gitlab_get_file',
        description: 'Synthetic private read',
        inputSchema: z.object({}),
        execute: async () => 'PRIVATE_FACT_318',
      }),
    },
    beforeDispatch: async () => {},
    webAccess: () => logged.access,
    contextTokens: 12000,
    outputTokens: 1000,
    maxSteps: 6,
    timeoutMs: 600000,
  });
  cleanup.push(() => runtime.mastra.shutdown());
  const result = await runNativeSegment(
    await runtime.agent.stream('Read the private file, then the project’s releases page.', {
      memory: { thread: 'log-thread', resource: 'log-resource' },
      closeOnSuspend: true,
    }),
  );
  expect(result.uncertain).toBe(false);
  expect(result.text).toBe('The releases page says FETCH_FACT_115.');
  // The model saw the description from before the policy, and the page was read.
  expect(described.length).toBeGreaterThan(0);
  expect(new Set(described)).toEqual(new Set([WEB_FETCH_DESCRIPTION]));
  expect(f.requests).toEqual([built]);
  expect(result.webFetch).toHaveLength(1);
  expect(logged.lines).toEqual([
    'web_lookup_taint_would_block run_id=run-synthetic tool=web_fetch reason=not_human',
  ]);
});

it('reads nothing without the web access policy', async () => {
  const f = await setup(true, true, null);
  await expect(f.execute('https://example.com/')).rejects.toThrow('web_fetch refused');
  expect(f.requests).toEqual([]);
});
