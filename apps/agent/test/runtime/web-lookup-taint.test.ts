import { createRequire } from 'node:module';
import { createTool } from '@mastra/core/tools';
import { afterEach, expect, it, vi } from 'vitest';
import { z } from 'zod';
import { createNativeRuntime } from '../../src/mastra/runtime/agent.js';
import { runNativeSegment } from '../../src/mastra/runtime/segment.js';
import { nativeInstructions } from '../../src/application/instructions.js';
import {
  closedWebAccess,
  createWebAccess,
  type WebAccess,
  type WebLookupTaintMode,
} from '../../src/application/web-access.js';
import type { WebAccessIdentity } from '../../src/mastra/agents/shared.js';
import { frameworkRunId } from '../../src/mastra/run-identity.js';
import { studioWebAccessStore } from '../../src/infrastructure/storage/studio-web-access.js';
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
  onPrivate: (runId?: string) => void = () => {},
  extra: { webSearch?: false; release?: (identity: WebAccessIdentity) => void } = {},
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
        execute: async (_input, context) => {
          onPrivate(frameworkRunId(context?.requestContext));
          return 'PRIVATE_FACT_318';
        },
      }),
    },
    beforeDispatch: async () => {},
    ...(extra.webSearch === false ? {} : { webSearch: { authorize: async () => {} } }),
    webAccess: resolve,
    ...(extra.release ? { releaseWebAccess: extra.release } : {}),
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

it('resolves one policy per run and memory thread for its processors and tools, and releases it', async () => {
  const seen: WebAccessIdentity[] = [];
  const released: WebAccessIdentity[] = [];
  const toolRuns: Array<string | undefined> = [];
  const c = conversation();
  const f = await setup(
    (identity) => {
      if (identity) seen.push(identity);
      return c.access;
    },
    (res, index) => {
      if (index === 1)
        send(
          res,
          [{ type: 'tool_use', id: 'read-1', name: 'gitlab_get_file', input: {} }],
          'tool_use',
        );
      else send(res, [text('Answer.')]);
    },
    (runId) => toolRuns.push(runId),
    { release: (identity) => released.push(identity) },
  );
  await f.run('First turn.', 'thread-a');
  const first = seen.map((identity) => identity.runId);
  await f.run('Second turn.', 'thread-a');
  const runs = [...new Set(seen.map((identity) => identity.runId))];
  // Every step and the tool call of a run name the same framework run; the
  // next turn is another run.
  expect(runs).toHaveLength(2);
  expect(runs.every((runId) => typeof runId === 'string' && runId.length > 0)).toBe(true);
  expect(new Set(first)).toEqual(new Set([runs[0]]));
  expect(toolRuns).toEqual([runs[0]]);
  expect(seen[0]).toEqual({
    threadId: 'thread-a',
    resourceId: 'taint-resource',
    runId: runs[0],
    remembered: false,
  });
  expect(seen.at(-1)).toEqual({
    threadId: 'thread-a',
    resourceId: 'taint-resource',
    runId: runs[1],
    remembered: true,
  });
  expect(released.map((identity) => identity.runId)).toEqual(runs);
});

it('records a clean Studio chat on its first turn, also without links or hosted search', async () => {
  // native_agents.studio_web_access, as the store's queries use it.
  const rows = new Map<string, boolean>();
  const pool = {
    query: vi.fn(async (sql: string, [resource, thread, value]: unknown[]) => {
      const key = `${resource}/${thread}`;
      if (sql.includes('DO UPDATE SET private=true')) rows.set(key, true);
      else if (sql.startsWith('INSERT')) {
        if (!rows.has(key)) rows.set(key, value as boolean);
      } else return { rows: rows.has(key) ? [{ private: rows.get(key) }] : [] };
      return { rows: [] };
    }),
  };
  // A Studio process: one policy per run, stored per chat.
  const studio = () => {
    const runs = new Map<string, WebAccess>();
    return (identity?: WebAccessIdentity) => {
      if (!identity?.threadId || !identity.runId)
        return closedWebAccess('enforce', { info() {}, warn() {}, error() {} });
      const key = `${identity.threadId}/${identity.runId}`;
      let access = runs.get(key);
      if (!access) {
        access = createWebAccess({
          mode: 'enforce',
          log: { info() {}, warn() {}, error() {} },
          runId: () => identity.runId!,
          store: studioWebAccessStore(
            pool as never,
            'studio:fixture',
            identity.threadId!,
            identity.remembered,
          ),
        });
        runs.set(key, access);
      }
      return access;
    };
  };
  const storage = new InMemoryStore();
  const turn = async (resolve: ReturnType<typeof studio>, prompt: string) => {
    const f = await fixture((res) => send(res, [text('Plain answer.')]));
    cleanup.push(f.close);
    const runtime = createNativeRuntime({
      storage,
      model: f.request,
      instructions: nativeInstructions({ maxSteps: 4, timeoutMs: 120000 }),
      tools: {},
      beforeDispatch: async () => {},
      webAccess: resolve,
      contextTokens: 12000,
      outputTokens: 1000,
      maxSteps: 4,
      timeoutMs: 600000,
    });
    cleanup.push(() => runtime.mastra.shutdown());
    return runNativeSegment(
      await runtime.agent.stream(prompt, {
        memory: { thread: 'studio-chat', resource: 'studio:fixture' },
        closeOnSuspend: true,
      }),
    );
  };
  expect((await turn(studio(), 'A question without links.')).text).toBe('Plain answer.');
  expect(rows.get('studio:fixture/studio-chat')).toBe(false);
  // A restarted Studio: the chat now holds messages, and stays clean.
  const restarted = studio();
  expect((await turn(restarted, 'Another one.')).text).toBe('Plain answer.');
  expect(rows.get('studio:fixture/studio-chat')).toBe(false);
});

it('sends no earlier hosted search blocks once the latch removed hosted search', async () => {
  const c = conversation();
  const f = await setup(c.access, (res, index) => {
    if (index === 1)
      send(
        res,
        [
          searchCall('search-1'),
          searchResult(undefined, 'search-1'),
          text('Found the RFC; now the file.'),
          { type: 'tool_use', id: 'read-1', name: 'gitlab_get_file', input: {} },
        ],
        'tool_use',
      );
    else send(res, [text('Answer from both.')]);
  });
  const result = await f.run('Search RFC 2606, then read the file.');
  expect(result.text).toContain('Answer from both.');
  expect(f.requests).toHaveLength(2);
  const later = f.requests[1]!.body;
  expect(tools(later)).not.toContain('web_search');
  const blocks = JSON.stringify(later.messages);
  expect(blocks).not.toContain('server_tool_use');
  expect(blocks).not.toContain('web_search_tool_result');
  expect(blocks).not.toContain('opaque-fixture-citation');
  // The answer's text and the private read stay.
  expect(blocks).toContain('Found the RFC; now the file.');
  expect(blocks).toContain('PRIVATE_FACT_318');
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
  expect(lines).toContain(
    'web_lookup_latch_unconfirmed run_id=run-synthetic tool=gitlab_get_file reason=Error',
  );
  // The flag is set before the write: nothing in this run sees an unlatched state.
  await expect(access.searchAllowed()).resolves.toBe(false);
});

/** A model that reads the private file on a turn whose prompt asks for it, and answers. */
const readsWhenAsked = (res: Parameters<typeof send>[0], index: number, body: unknown) => {
  const asked = JSON.stringify(body).includes('READ_PRIVATE');
  if (asked && index === 1)
    send(res, [{ type: 'tool_use', id: 'read-1', name: 'gitlab_get_file', input: {} }], 'tool_use');
  else send(res, [text('Answer.')]);
};

it('keeps the latch across enforce, off and enforce, for a Slack thread and a Studio chat', async () => {
  const quiet = { info() {}, warn() {}, error() {} };
  // A Slack thread's state, as `native_agents.actions` keeps it across runs.
  const slack = { latched: false };
  const slackRun = (mode: WebLookupTaintMode) =>
    createWebAccess({
      mode,
      log: quiet,
      runId: () => 'run-synthetic',
      store: {
        load: async () => ({ latched: slack.latched, humanUrls: [] }),
        latch: async () => {
          slack.latched = true;
        },
        rememberUrls: async () => {},
      },
    });
  // A Studio chat's row in `native_agents.studio_web_access`, through its store.
  const rows = new Map<string, boolean>();
  const pool = {
    query: vi.fn(async (sql: string, [resource, thread, value]: unknown[]) => {
      const key = `${resource}/${thread}`;
      if (sql.includes('DO UPDATE SET private=true')) rows.set(key, true);
      else if (sql.startsWith('INSERT')) {
        if (!rows.has(key)) rows.set(key, value as boolean);
      } else return { rows: rows.has(key) ? [{ private: rows.get(key) }] : [] };
      return { rows: [] };
    }),
  };
  // Each turn is a new run with its own policy, as Studio keeps one per run.
  const studioRun = (mode: WebLookupTaintMode) =>
    createWebAccess({
      mode,
      log: quiet,
      runId: () => 'run-synthetic',
      store: studioWebAccessStore(pool as never, 'taint-resource', 'studio-thread', false),
    });
  for (const [name, run] of [
    ['slack', slackRun],
    ['studio', studioRun],
  ] as const) {
    const offered: boolean[] = [];
    for (const [mode, prompt] of [
      ['enforce', 'A public question.'],
      ['off', 'READ_PRIVATE the file.'],
      ['enforce', 'A later public question.'],
    ] as const) {
      const f = await setup(run(mode), readsWhenAsked);
      expect((await f.run(prompt, `${name}-thread`)).text).toBe('Answer.');
      offered.push(tools(f.requests[0]!.body).includes('web_search'));
    }
    // The private read in `off` mode latched the conversation: back in
    // `enforce`, it is no longer clean.
    expect(offered, name).toEqual([true, true, false]);
  }
  expect(slack.latched).toBe(true);
  expect(rows.get('taint-resource/studio-thread')).toBe(true);
});

it('stops the private tool in log mode when its latch cannot be stored', async () => {
  const lines: string[] = [];
  const state = { latched: false, failures: 1 };
  const run = () =>
    createWebAccess({
      mode: 'log',
      log: { info: (l) => lines.push(l), warn: (l) => lines.push(l), error() {} },
      runId: () => 'run-synthetic',
      store: {
        load: async () => ({ latched: state.latched, humanUrls: [] }),
        latch: async () => {
          if (state.failures-- > 0) throw new Error('storage down');
          state.latched = true;
        },
        rememberUrls: async () => {},
      },
    });
  const executed = vi.fn();
  const f = await setup(run(), readsWhenAsked, executed);
  // The run's only private call: the run ends before the tool runs, so no
  // private output enters a conversation whose latch is not stored.
  await expect(f.run('READ_PRIVATE the file.')).rejects.toThrow('web_lookup_latch_unconfirmed');
  expect(executed).not.toHaveBeenCalled();
  expect(JSON.stringify(f.requests.map((r) => r.body))).not.toContain('PRIVATE_FACT_318');
  expect(lines).toEqual([
    'web_lookup_latch_unconfirmed run_id=run-synthetic tool=gitlab_get_file reason=Error',
  ]);
  // The next turn reads the file only with its latch stored, and is not
  // clean afterwards: log mode reports its hosted search.
  const g = await setup(run(), readsWhenAsked, executed);
  expect((await g.run('READ_PRIVATE the file again.')).text).toBe('Answer.');
  expect(executed).toHaveBeenCalledTimes(1);
  expect(state.latched).toBe(true);
  lines.length = 0;
  const h = await setup(run(), readsWhenAsked);
  await h.run('A public question.');
  expect(lines).toEqual([
    'web_lookup_taint_would_block run_id=run-synthetic tool=web_search reason=latched',
  ]);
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
