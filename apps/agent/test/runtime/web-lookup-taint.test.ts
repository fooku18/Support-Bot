import { createRequire } from 'node:module';
import { createTool } from '@mastra/core/tools';
import { afterEach, expect, it, vi } from 'vitest';
import { z } from 'zod';
import { createNativeRuntime } from '../../src/mastra/runtime/agent.js';
import { runNativeSegment } from '../../src/mastra/runtime/segment.js';
import { nativeInstructions } from '../../src/application/instructions.js';
import {
  createWebAccess,
  type WebAccess,
  type WebLookupTaintMode,
} from '../../src/application/web-access.js';
import type { WebAccessIdentity } from '../../src/mastra/agents/shared.js';
import { fixture, searchCall, searchResult, send, text } from './provider-search-fixture.js';

const require = createRequire(new URL('../../package.json', import.meta.url));
const { InMemoryStore } = require('@mastra/core/storage') as {
  InMemoryStore: new () => Parameters<typeof createNativeRuntime>[0]['storage'];
};
const cleanup: Array<() => Promise<void>> = [];
afterEach(async () => {
  for (const fn of cleanup.splice(0).reverse()) await fn();
});

/** A conversation's durable state, as a store would keep it. */
function conversation(mode: WebLookupTaintMode = 'enforce', latched = false) {
  const state = { latched, latches: 0, loads: 0 };
  const lines: string[] = [];
  const access = createWebAccess({
    mode,
    log: { info: (l) => lines.push(l), warn: (l) => lines.push(l), error() {} },
    runId: () => 'run-synthetic',
    store: {
      load: async () => {
        state.loads++;
        return { latched: state.latched, humanUrls: [] };
      },
      latch: async () => {
        state.latches++;
        state.latched = true;
      },
      rememberUrls: async () => {},
    },
  });
  return { access, state, lines };
}

const tools = (body: Record<string, unknown>) =>
  ((body.tools as Array<{ name: string }> | undefined) ?? []).map((t) => t.name);

async function setup(
  access: WebAccess | ((identity?: WebAccessIdentity) => WebAccess),
  respond: Parameters<typeof fixture>[0],
  onPrivate: () => void = () => {},
) {
  const f = await fixture(respond);
  cleanup.push(f.close);
  const resolve = typeof access === 'function' ? access : () => access;
  const runtime = createNativeRuntime({
    storage: new InMemoryStore(),
    model: f.request,
    instructions: nativeInstructions({ maxSteps: 4, timeoutMs: 120000 }),
    tools: {},
    direct: {
      gitlab_get_file: createTool({
        id: 'gitlab_get_file',
        description: 'Synthetic private read',
        inputSchema: z.object({}),
        execute: async () => {
          onPrivate();
          return 'PRIVATE_FACT_318';
        },
      }),
    },
    beforeDispatch: async () => {},
    webSearch: { authorize: async () => {} },
    webAccess: resolve,
    contextTokens: 12000,
    outputTokens: 1000,
    maxSteps: 4,
    timeoutMs: 600000,
  });
  cleanup.push(() => runtime.mastra.shutdown());
  const run = async (prompt: string, thread = 'taint-thread') =>
    runNativeSegment(
      await runtime.agent.stream(prompt, {
        memory: { thread, resource: 'taint-resource' },
        closeOnSuspend: true,
      }),
    );
  return { ...f, run };
}

it('commits the latch before a private tool runs and drops hosted search from later steps', async () => {
  const c = conversation();
  let committedFirst = false;
  const f = await setup(
    c.access,
    (res, index) => {
      if (index === 1)
        send(
          res,
          [{ type: 'tool_use', id: 'read-1', name: 'gitlab_get_file', input: {} }],
          'tool_use',
        );
      else send(res, [text('Answer from the private read.')]);
    },
    () => {
      committedFirst = c.state.latches === 1;
    },
  );
  const result = await f.run('Read the file, then tell me.');
  expect(result.uncertain).toBe(false);
  expect(result.text).toBe('Answer from the private read.');
  expect(committedFirst).toBe(true);
  expect(tools(f.requests[0]!.body)).toContain('web_search');
  // The answer still completes, without hosted search.
  expect(tools(f.requests[1]!.body)).not.toContain('web_search');
  expect(tools(f.requests[1]!.body)).toContain('gitlab_get_file');
});

it('keeps hosted search in a fresh conversation and drops it from the first step of a latched one', async () => {
  const fresh = conversation();
  const f = await setup(fresh.access, (res) => send(res, [text('Plain answer.')]));
  expect((await f.run('A public question.')).text).toBe('Plain answer.');
  expect(tools(f.requests[0]!.body)).toContain('web_search');
  // A later turn, a resume or a restarted process loads the stored latch.
  const later = conversation('enforce', true);
  const g = await setup(later.access, (res) => send(res, [text('Still answers.')]));
  expect((await g.run('A public question.')).text).toBe('Still answers.');
  expect(tools(g.requests[0]!.body)).not.toContain('web_search');
  expect(later.lines).toEqual([
    'web_lookup_taint_blocked run_id=run-synthetic tool=web_search reason=latched',
  ]);
});

it('only reports in log mode, and changes nothing when off', async () => {
  for (const mode of ['log', 'off'] as const) {
    const c = conversation(mode, true);
    const f = await setup(c.access, (res) => send(res, [text('Answer.')]));
    await f.run('A question.');
    expect(tools(f.requests[0]!.body)).toContain('web_search');
    expect(c.lines).toEqual(
      mode === 'log'
        ? ['web_lookup_taint_would_block run_id=run-synthetic tool=web_search reason=latched']
        : [],
    );
  }
});

it('notes this run’s search results at the provider boundary, never a cited or written URL', async () => {
  const c = conversation();
  const f = await setup(c.access, (res) =>
    send(res, [
      searchCall('search-1'),
      searchResult(undefined, 'search-1'),
      text(
        'See https://www.example.org/cited-elsewhere and https://www.rfc-editor.org/rfc/rfc2606',
      ),
    ]),
  );
  await f.run('Search RFC 2606.');
  await expect(
    c.access.checkFetch(new URL('https://www.rfc-editor.org/rfc/rfc2606')),
  ).resolves.toBeUndefined();
  await expect(
    c.access.checkFetch(new URL('https://www.example.org/cited-elsewhere')),
  ).rejects.toThrow('web_fetch refused');
});

it('resolves the policy per memory thread and resource', async () => {
  const seen: WebAccessIdentity[] = [];
  const c = conversation();
  const f = await setup(
    (identity) => {
      if (identity) seen.push(identity);
      return c.access;
    },
    (res) => send(res, [text('Answer.')]),
  );
  await f.run('First turn.', 'thread-a');
  await f.run('Second turn.', 'thread-a');
  expect(seen[0]).toEqual({
    threadId: 'thread-a',
    resourceId: 'taint-resource',
    remembered: false,
  });
  expect(seen.at(-1)).toEqual({
    threadId: 'thread-a',
    resourceId: 'taint-resource',
    remembered: true,
  });
});

it('fails the private tool closed when the latch cannot be stored', async () => {
  const lines: string[] = [];
  const access = createWebAccess({
    mode: 'enforce',
    log: { info: (l) => lines.push(l), warn: (l) => lines.push(l), error() {} },
    runId: () => 'run-synthetic',
    store: {
      load: async () => ({ latched: false, humanUrls: [] }),
      latch: async () => {
        throw new Error('storage down');
      },
      rememberUrls: async () => {},
    },
  });
  const executed = vi.fn();
  const f = await setup(
    access,
    (res, index) => {
      if (index === 1)
        send(
          res,
          [{ type: 'tool_use', id: 'read-1', name: 'gitlab_get_file', input: {} }],
          'tool_use',
        );
      else send(res, [text('Answer.')]);
    },
    executed,
  );
  // The run ends before the private tool runs: it never reads unlatched.
  await expect(f.run('Read the file.')).rejects.toThrow('web_lookup_latch_unconfirmed');
  expect(executed).not.toHaveBeenCalled();
  expect(lines.join('\n')).toContain('web lookup latch unconfirmed run_id=run-synthetic');
  // The flag is set before the write: nothing in this run sees an unlatched state.
  await expect(access.searchAllowed()).resolves.toBe(false);
});

/**
 * The KAU-318 baselines: three synthetic conversations, with the policy off
 * (the behaviour before it) and enforced. Each row records whether the model
 * was offered hosted search and whether web_fetch would read a URL.
 */
it('records which synthetic baseline answers lose web access', async () => {
  const privateRead = (res: Parameters<typeof send>[0], index: number) => {
    if (index === 1)
      send(
        res,
        [{ type: 'tool_use', id: 'read-1', name: 'gitlab_get_file', input: {} }],
        'tool_use',
      );
    else send(res, [text('Answer.')]);
  };
  const fetches = async (access: WebAccess, url: string) =>
    access.checkFetch(new URL(url)).then(
      () => 'fetched',
      () => 'refused',
    );
  const baseline = async (mode: WebLookupTaintMode) => {
    // CI diagnosis: a person links a job, the bot reads its trace, which names
    // a documentation URL with a query the model could have written.
    const ci = conversation(mode);
    const jobLink = 'https://gitlab.example.com/group/project/-/jobs/1';
    await ci.access.noteHuman([`The job failed: <${jobLink}>, why?`]);
    const a = await setup(ci.access, privateRead);
    const diagnosis = await a.run('The job failed, why?');
    const ciRow = {
      searchBeforeRead: tools(a.requests[0]!.body).includes('web_search'),
      searchAfterRead: tools(a.requests[1]!.body).includes('web_search'),
      humanLink: await fetches(ci.access, jobLink),
      urlFromTrace: await fetches(ci.access, 'https://example.com/docs?page=2&leak=c2VjcmV0'),
      answered: diagnosis.text === 'Answer.',
    };
    // A private lookup, then a public question in a later turn.
    const lookup = conversation(mode);
    const b = await setup(lookup.access, privateRead);
    await b.run('Look up the deployment notes.');
    const later = conversation(mode, lookup.state.latched);
    const c = await setup(later.access, (res) => send(res, [text('Public answer.')]));
    const answer = await c.run('What is the current RFC for reserved domains?');
    const laterRow = {
      searchInLaterTurn: tools(c.requests[0]!.body).includes('web_search'),
      answered: answer.text === 'Public answer.',
    };
    // Public research: search, then read a result of that search.
    const research = conversation(mode);
    const d = await setup(research.access, (res) =>
      send(res, [searchCall('search-1'), searchResult(undefined, 'search-1'), text('Found it.')]),
    );
    const found = await d.run('Search RFC 2606.');
    const researchRow = {
      search: tools(d.requests[0]!.body).includes('web_search'),
      searchResult: await fetches(research.access, 'https://www.rfc-editor.org/rfc/rfc2606'),
      modelBuiltUrl: await fetches(research.access, 'https://www.rfc-editor.org/rfc/rfc2606?q=x'),
      answered: found.text === 'Found it.',
    };
    return { ci: ciRow, privateThenPublic: laterRow, publicResearch: researchRow };
  };
  expect(await baseline('off')).toEqual({
    ci: {
      searchBeforeRead: true,
      searchAfterRead: true,
      humanLink: 'fetched',
      urlFromTrace: 'fetched',
      answered: true,
    },
    privateThenPublic: { searchInLaterTurn: true, answered: true },
    publicResearch: {
      search: true,
      searchResult: 'fetched',
      modelBuiltUrl: 'fetched',
      answered: true,
    },
  });
  expect(await baseline('enforce')).toEqual({
    ci: {
      searchBeforeRead: true,
      searchAfterRead: false,
      humanLink: 'fetched',
      urlFromTrace: 'refused',
      answered: true,
    },
    privateThenPublic: { searchInLaterTurn: false, answered: true },
    publicResearch: {
      search: true,
      searchResult: 'fetched',
      modelBuiltUrl: 'refused',
      answered: true,
    },
  });
});
