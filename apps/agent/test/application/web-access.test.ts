import { createTool } from '@mastra/core/tools';
import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import {
  closedWebAccess,
  createWebAccess,
  humanUrlKeys,
  linkedUrls,
  privateTool,
  searchResultUrls,
  WEB_FETCH_REFUSAL,
  webUrlKey,
} from '../../src/application/web-access.js';
import { agentStartupSettings } from '../../src/bootstrap/configuration.js';
import { RuntimeConfigurationError } from '../../src/infrastructure/configuration-error.js';
import { codeModeReads, nativeCodeModeTools } from '../../src/mastra/tools/code-mode.js';

describe('links a person sent', () => {
  it('reads Slack link forms and plain URLs, one URL per occurrence', () => {
    expect(
      linkedUrls(
        'See <https://example.com/a?b=1&c=2|the page>, <https://www.example.org/x> and https://example.net/path/(v2). Also http://example.com/plain.',
      ),
    ).toEqual([
      'https://example.com/a?b=1&c=2',
      'https://www.example.org/x',
      'https://example.net/path/(v2)',
      'http://example.com/plain',
    ]);
    expect(linkedUrls('no links, only example.com and ftp://example.com/')).toEqual([]);
  });

  it('ends a plain URL by one rule and never authorizes a shorter or longer variant', () => {
    const keys = (text: string) => humanUrlKeys([text]);
    // Trailing punctuation ends a plain URL; only that one form counts.
    expect(linkedUrls('Read https://example.com/?q=value!')).toEqual([
      'https://example.com/?q=value',
    ]);
    expect(linkedUrls('Is it https://example.com/a?b=1, or not?')).toEqual([
      'https://example.com/a?b=1',
    ]);
    // A closing bracket stays when the URL opened it, and ends the URL otherwise.
    expect(linkedUrls('(see https://example.com/a_(b)).')).toEqual(['https://example.com/a_(b)']);
    expect(linkedUrls('(see https://example.com/a)')).toEqual(['https://example.com/a']);
    expect(linkedUrls('[https://example.com/x]')).toEqual(['https://example.com/x']);
    // Slack's forms count exactly as given, trailing marks included.
    expect(linkedUrls('<https://example.com/?q=value!>')).toEqual([
      'https://example.com/?q=value!',
    ]);
    expect(keys('<https://example.com/?q=value!>')).not.toContain(
      webUrlKey('https://example.com/?q=value'),
    );
    expect(keys('<https://example.com/a_(b)|label>')).not.toContain(
      webUrlKey('https://example.com/a_(b'),
    );
    // A plain URL authorizes no shortened variant of itself.
    for (const shorter of [
      'https://example.net/path/(v2',
      'https://example.net/path/',
      'https://example.com/a?b=',
    ])
      expect(
        keys('https://example.net/path/(v2). and https://example.com/a?b=1.'),
        shorter,
      ).not.toContain(webUrlKey(shorter));
  });

  it('reads text literally: Slack text arrives decoded once, Studio text as typed', () => {
    // Slack's `&amp;` is decoded at the Slack ingress; a person who typed
    // `&amp;` themselves arrives as `&amp;` and is not decoded a second time.
    expect(
      linkedUrls('<https://example.com/a?b=1&amp;c=2|x> https://example.com/d?e=1&amp;f=2'),
    ).toEqual(['https://example.com/a?b=1&amp;c=2', 'https://example.com/d?e=1&amp;f=2']);
    // A Studio link with `&amp;` authorizes exactly that URL, not the decoded one.
    const studio = humanUrlKeys(['Read https://example.com/q?x=1&amp;y=2']);
    expect(studio).toEqual([webUrlKey('https://example.com/q?x=1&amp;y=2')]);
    expect(studio).not.toContain(webUrlKey('https://example.com/q?x=1&y=2'));
  });

  it('keys a URL by its normalized public form and drops private ones', () => {
    expect(webUrlKey('https://EXAMPLE.com:443/a?q=1#frag')).toBe(
      webUrlKey('https://example.com/a?q=1'),
    );
    expect(webUrlKey('https://example.com/a?q=1')).not.toBe(webUrlKey('https://example.com/a?q=2'));
    expect(webUrlKey('https://example.com/a')).not.toBe(webUrlKey('https://example.com/a/'));
    for (const url of ['http://localhost/x', 'http://10.0.0.1/', 'https://u:p@example.com/'])
      expect(webUrlKey(url)).toBeNull();
    expect(humanUrlKeys(['<http://localhost/x>', '<https://example.com/>'])).toEqual([
      webUrlKey('https://example.com/'),
    ]);
  });
});

describe('private tools (D5)', () => {
  it('counts every tool private unless it is known to return no private data', () => {
    for (const tool of [
      'get_file',
      'list_merge_requests',
      'jira_search',
      'datadog_call',
      'cloudflare_get',
      'slack_search_messages',
      'slack_member_channels',
      'optimizely_get_flag',
      'opsgenie_list_alerts',
      'mcp_call',
      'mcp_describe_tools',
      'load_skill',
      'execute_typescript',
      'clone_repository',
      'exec',
      'mastra_workspace_read_file',
      'channel_webhooks',
      'channel_schedules',
      'some_future_tool',
    ])
      expect(privateTool(tool), tool).toBe(true);
    for (const tool of [
      'web_fetch',
      'web_search',
      'ask_user',
      'update_steps',
      'chart',
      'offer_change',
      'schedule_followup',
      'stay_silent',
      'propose_plan',
      'route_to_coding',
      'search_tools',
      'load_tool',
    ])
      expect(privateTool(tool), tool).toBe(false);
  });
});

it('reads the URLs of both routes’ hosted search results', () => {
  expect(
    searchResultUrls([
      { type: 'web_search_result', url: 'https://example.com/a', title: 'A' },
      { type: 'web_search_result', url: 'https://example.com/b' },
    ]),
  ).toEqual(['https://example.com/a', 'https://example.com/b']);
  expect(
    searchResultUrls({
      action: { type: 'search', query: 'q' },
      sources: [{ type: 'url', url: 'https://example.org/c' }, { type: 'api' }],
    }),
  ).toEqual(['https://example.org/c']);
  expect(searchResultUrls({ text: 'https://example.com/written' })).toEqual([]);
});

describe('the latch', () => {
  it('fails closed without identity or state', async () => {
    const lines: string[] = [];
    const log = {
      info: (l: string) => lines.push(l),
      warn: (l: string) => lines.push(l),
      error() {},
    };
    const closed = closedWebAccess('enforce', log);
    await expect(closed.searchAllowed()).resolves.toBe(false);
    await expect(closed.checkFetch(new URL('https://example.com/'))).rejects.toThrow(
      WEB_FETCH_REFUSAL,
    );
    const broken = createWebAccess({
      mode: 'enforce',
      log,
      runId: () => 'run-synthetic',
      store: {
        load: async () => {
          throw new Error('storage down at https://db.example.com');
        },
        latch: async () => {},
        rememberUrls: async () => {},
      },
    });
    await expect(broken.searchAllowed()).resolves.toBe(false);
    expect(lines).toContain('web lookup state unavailable run_id=run-synthetic error=Error');
    expect(lines.join('\n')).not.toContain('example.com');
  });

  it('commits once and ignores tools that are not private', async () => {
    let latches = 0;
    const access = createWebAccess({
      mode: 'enforce',
      log: { info() {}, warn() {}, error() {} },
      runId: () => 'run-synthetic',
      store: {
        load: async () => ({ latched: false, humanUrls: [] }),
        latch: async () => {
          latches++;
        },
        rememberUrls: async () => {},
      },
    });
    await access.beforeTool('ask_user');
    await access.beforeTool('web_fetch');
    expect(latches).toBe(0);
    await expect(access.searchAllowed()).resolves.toBe(true);
    // Concurrent private calls: one commit, and neither returns before it.
    let commit!: () => void;
    const stored = new Promise<void>((resolve) => (commit = resolve));
    const slow = createWebAccess({
      mode: 'enforce',
      log: { info() {}, warn() {}, error() {} },
      runId: () => 'run-synthetic',
      store: {
        load: async () => ({ latched: false, humanUrls: [] }),
        latch: async () => {
          latches++;
          await stored;
        },
        rememberUrls: async () => {},
      },
    });
    let returned = 0;
    const calls = [slow.beforeTool('get_file'), slow.beforeTool('mcp_call')].map((p) =>
      p.then(() => returned++),
    );
    await new Promise((resolve) => setTimeout(resolve, 5));
    expect(returned).toBe(0);
    await expect(slow.searchAllowed()).resolves.toBe(false);
    commit();
    await Promise.all(calls);
    expect(returned).toBe(2);
    expect(latches).toBe(1);
    await access.beforeTool('get_file');
    await access.beforeTool('mcp_call');
    expect(latches).toBe(2);
    await expect(access.searchAllowed()).resolves.toBe(false);
  });
});

describe('every mode keeps the state', () => {
  it('loads, latches and keeps links in off and log mode too', async () => {
    for (const mode of ['off', 'log'] as const) {
      const store = { loads: 0, latches: 0, urls: [] as string[] };
      const access = createWebAccess({
        mode,
        log: { info() {}, warn() {}, error() {} },
        runId: () => 'run-synthetic',
        store: {
          load: async () => {
            store.loads++;
            return { latched: false, humanUrls: [] };
          },
          latch: async () => {
            store.latches++;
          },
          rememberUrls: async (keys) => {
            store.urls.push(...keys);
          },
        },
      });
      await access.load();
      await access.noteHuman(['Read <https://example.com/guide>']);
      await access.beforeTool('get_file');
      expect(store, mode).toEqual({
        loads: 1,
        latches: 1,
        urls: [webUrlKey('https://example.com/guide')],
      });
      // Neither mode refuses a lookup.
      await expect(access.searchAllowed()).resolves.toBe(true);
      await expect(
        access.checkFetch(new URL('https://example.com/other')),
      ).resolves.toBeUndefined();
    }
  });
});

describe('a latch write that fails', () => {
  const setup = (mode: 'enforce' | 'log' | 'off') => {
    const lines: string[] = [];
    const store = { failures: 1, writes: 0, latched: false };
    const access = createWebAccess({
      mode,
      log: { info: (l) => lines.push(l), warn: (l) => lines.push(l), error() {} },
      runId: () => 'run-synthetic',
      store: {
        load: async () => ({ latched: store.latched, humanUrls: [] }),
        latch: async () => {
          store.writes++;
          if (store.failures-- > 0) throw new Error('storage down at https://db.example.com');
          store.latched = true;
        },
        rememberUrls: async () => {},
      },
    });
    return { access, store, lines };
  };

  it('stops the private tool in enforce mode, keeps the latch in memory and retries the write', async () => {
    const { access, store, lines } = setup('enforce');
    await expect(access.beforeTool('get_file')).rejects.toThrow('web_lookup_latch_unconfirmed');
    expect(lines).toEqual([
      'web_lookup_latch_unconfirmed run_id=run-synthetic tool=get_file reason=Error',
    ]);
    await expect(access.searchAllowed()).resolves.toBe(false);
    // The next private call writes it again; once stored, no further write.
    await expect(access.beforeTool('mcp_call')).resolves.toBeUndefined();
    expect(store).toMatchObject({ writes: 2, latched: true });
    await access.beforeTool('get_file');
    expect(store.writes).toBe(2);
  });

  it('stops the private tool in log and off mode too, which never refuse a lookup', async () => {
    for (const mode of ['log', 'off'] as const) {
      const { access, store, lines } = setup(mode);
      await expect(access.beforeTool('get_file'), mode).rejects.toThrow(
        'web_lookup_latch_unconfirmed',
      );
      expect(store).toMatchObject({ writes: 1, latched: false });
      // The latch holds in memory; log mode reports the run's later search.
      await expect(access.searchAllowed()).resolves.toBe(true);
      await access.beforeTool('mcp_call');
      expect(store).toMatchObject({ writes: 2, latched: true });
      expect(lines, mode).toEqual([
        'web_lookup_latch_unconfirmed run_id=run-synthetic tool=get_file reason=Error',
        ...(mode === 'log'
          ? ['web_lookup_taint_would_block run_id=run-synthetic tool=web_search reason=latched']
          : []),
      ]);
      expect(lines.join('\n')).not.toContain('example.com');
    }
  });
});

describe('Code Mode', () => {
  const read = (id: string) =>
    createTool({ id, description: id, inputSchema: z.object({}), execute: async () => ({}) });

  it('never offers web_fetch to a script, and no script without another read', () => {
    const reads = { web_fetch: read('web_fetch'), get_project: read('get_project') };
    expect(Object.keys(codeModeReads(reads))).toEqual(['get_project']);
    const worker = { url: 'http://code-mode.invalid:9885' };
    const tool = nativeCodeModeTools(reads, async () => {}, worker)!.execute_typescript!;
    expect(tool.description).toContain('external_get_project');
    expect(tool.description).not.toContain('web_fetch');
    expect(
      nativeCodeModeTools({ web_fetch: read('web_fetch') }, async () => {}, worker),
    ).toBeUndefined();
    expect(nativeCodeModeTools({}, async () => {}, worker)).toBeUndefined();
    // Without a worker (no CODE_MODE_URL) Code Mode is never offered.
    expect(nativeCodeModeTools(reads, async () => {}, undefined)).toBeUndefined();
  });
});

it('validates WEB_LOOKUP_TAINT_MODE, enforce by default', () => {
  const env = {
    SERVICE_TOKEN: 'fixture-service-token',
    ADMIN_URL: 'http://admin:9883',
    ADMIN_INTERNAL_TOKEN: 'fixture-admin-token',
    NATIVE_ADAPTER_URL: 'http://adapter:9881',
    MODEL_CATALOG: JSON.stringify([{ key: 'primary', route: 'anthropic', model: 'fixture' }]),
    MODEL_DEFAULT_KEY: 'primary',
    NATIVE_ANTHROPIC_API_KEY: 'synthetic-key',
    SUPPORT_AGENT_INSTANCE: 'fixture',
    NATIVE_PG_HOST: '127.0.0.1',
    NATIVE_PG_PASSWORD: 'synthetic-password',
    NATIVE_APPLICATION_PORT: '9880',
  };
  expect(agentStartupSettings(env).webLookupTaint).toBe('enforce');
  for (const mode of ['off', 'log', 'enforce'])
    expect(agentStartupSettings({ ...env, WEB_LOOKUP_TAINT_MODE: mode }).webLookupTaint).toBe(mode);
  expect(() => agentStartupSettings({ ...env, WEB_LOOKUP_TAINT_MODE: 'strict' })).toThrow(
    RuntimeConfigurationError,
  );
});
