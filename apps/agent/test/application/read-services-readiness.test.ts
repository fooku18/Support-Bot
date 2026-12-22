import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, describe, expect, it } from 'vitest';
import { testConfig } from '../config-fixture.js';
import { nativeReadServices } from '../../src/application/bindings/read-services.js';
import type { SearchRun } from '../../src/application/agent-options.js';
import type { NativeMessageClient } from '../../src/integrations/slack/message-client.js';
import { GITLAB_CONTRACT_VERSION } from '../../src/integrations/gitlab/gitlab-operations.js';
import {
  SLACK_ADAPTER,
  SLACK_CONTRACT_VERSION,
  SLACK_ENDPOINT,
  SLACK_SEARCH_SCOPE,
} from '../../src/integrations/slack/slack-api-adapter.js';
import { ACTION_TOKEN } from '../integrations/helpers/slack-api.js';

const TEAM = 'T0TEAM1';
const GITLAB_ID = 'ti_0000000000000001';
const SLACK_ID = 'ti_0000000000000002';
const HOST = 'gitlab.example.test';
const cleanup: Array<() => Promise<void>> = [];
afterEach(async () => {
  for (const close of cleanup.splice(0)) await close();
});

async function cliRuntime(readyz: (res: http.ServerResponse) => void) {
  let calls = 0;
  const server = http.createServer((_req, res) => {
    calls++;
    readyz(res);
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  cleanup.push(async () => {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });
  return {
    url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
    calls: () => calls,
  };
}

const report = (body: { instances: unknown[]; syncError?: string }) => (res: http.ServerResponse) =>
  res
    .writeHead(200, { 'content-type': 'application/json' })
    .end(JSON.stringify({ service: 'cli-runtime', configVersion: 1, syncError: null, ...body }));

const gitlabReady = () => ({
  instanceId: GITLAB_ID,
  teamId: TEAM,
  kind: 'gitlab',
  label: 'GitLab (test)',
  credentialVersion: 1,
  state: 'ready',
  detail: 'authenticated against the instance host',
  gitlab: {
    ready: true,
    status: 'ready',
    detail: 'authenticated against the instance host',
    host: HOST,
    contractVersion: GITLAB_CONTRACT_VERSION,
  },
});

const instance = (id: string, kind: 'gitlab' | 'slack') => ({
  id,
  teamId: TEAM,
  kind,
  label: `${kind} (test)`,
  host: kind === 'gitlab' ? HOST : null,
  settings: {},
  credentialVersion: 1,
  hasCredential: true,
  status: 'enabled' as const,
});

function config(kinds: Array<'gitlab' | 'slack'>) {
  const ids = { gitlab: GITLAB_ID, slack: SLACK_ID };
  return testConfig({
    teamId: TEAM,
    toolInstances: kinds.map((kind) => instance(ids[kind], kind)),
    toolStatuses: kinds.map((kind) => ({
      instanceId: ids[kind],
      state: 'ready',
      detail: '',
      toolsCount: null,
      credentialVersion: 1,
      reporter: 'cli-runtime',
      reportedAt: Date.now(),
    })),
    channelTools: kinds.map((kind) => ({
      teamId: TEAM,
      channelId: 'CCHAN',
      kind,
      instanceId: ids[kind],
    })),
  });
}

async function bind(
  kinds: Array<'gitlab' | 'slack'>,
  url: string,
  run?: SearchRun,
  messages?: NativeMessageClient,
) {
  const cfg = config(kinds);
  return nativeReadServices({
    configuration: async () => cfg,
    cli: { url, token: 'synthetic-cli', readinessRetryMs: 0 },
    ...(messages ? { messages } : {}),
  })({ teamId: TEAM, channelId: 'CCHAN' } as never, new AbortController().signal, run);
}

describe('native read binding under tool runtime readiness', () => {
  it('binds a channel without tools without asking the tool runtime', async () => {
    const runtime = await cliRuntime((res) => res.writeHead(503).end());
    const binding = await bind([], runtime.url);
    expect(binding.enabled).toEqual(new Set());
    expect(binding.catalog.gitlab).toBe(false);
    expect(runtime.calls()).toBe(0);
  });

  it('answers without the runtime tools while the tool runtime is unavailable', async () => {
    const runtime = await cliRuntime((res) => res.writeHead(503).end());
    const binding = await bind(['gitlab', 'slack'], runtime.url);
    expect(binding.enabled).toEqual(new Set());
    expect(binding.catalog.gitlab).toBe(false);
    expect(binding.unavailable.map((u) => u.tool)).toEqual(['gitlab', 'slack']);
    expect(binding.unavailable[0]!.reason).toMatch(/503/);
    await expect(binding.services.gitlab('get_project', { project: 'a/b' })).rejects.toThrow(
      /Unavailable/,
    );
  });

  it('answers without a tool whose runtime check fails and keeps the others', async () => {
    const runtime = await cliRuntime(report({ instances: [gitlabReady()] }));
    const binding = await bind(['gitlab', 'slack'], runtime.url);
    expect(binding.catalog.gitlab).toBe(true);
    expect(binding.enabled.has('slack')).toBe(false);
    expect(binding.unavailable).toEqual([
      { tool: 'slack', reason: expect.stringMatching(/does not serve/) },
    ]);
  });

  it('continues a partial MR page after the unread MR moves ahead of the returned rows', async () => {
    const rows = ['A', 'B', 'C'].map((title, index) => ({
      title,
      iid: index + 1,
      project_id: 7,
      labels: ['x'.repeat(4500)],
    }));
    let page = rows;
    let reads = 0;
    let denied = false;
    const runtime = await cliRuntime((res) => {
      if (reads++ === 0) return report({ instances: [gitlabReady()] })(res);
      res.end(
        JSON.stringify(
          denied
            ? { status: 'failed', httpStatus: 403, output: '{"message":"403 Forbidden"}' }
            : { status: 'completed', httpStatus: 200, output: JSON.stringify(page) },
        ),
      );
    });
    const binding = await bind(['gitlab'], runtime.url);
    const list = (args: Record<string, unknown>) =>
      binding.services.gitlab('list_merge_requests', { project: 'g/p', per_page: 20, ...args });
    const first = await list({});
    expect(first.data).toMatchObject([{ title: 'A' }, { title: 'B' }]);
    page = [rows[2]!, rows[0]!, rows[1]!];
    const page_token = /page_token ([\w-]+)/.exec(first.output)?.[1];
    const continuation = { page_offset: 2, page_token };
    const next = await list(continuation);
    expect(next.data).toMatchObject([{ title: 'C' }]);
    expect(next.output).not.toContain('more may exist');
    // A concurrent fresh read of the same query sees the reordered page.
    expect((await list({})).data).toMatchObject([{ title: 'C' }, { title: 'A' }]);
    expect((await list(continuation)).data).toEqual(next.data);
    await expect(list({ ...continuation, page: 2 })).rejects.toThrow(/Restart the page/);
    await expect(list({ page_offset: 2 })).rejects.toThrow(/Restart the page/);
    // Every read reaches GitLab: readiness, two first reads, two continuations.
    expect(reads).toBe(5);
    // A fresh page without C's project (GitLab filters by access) releases no C.
    page = [rows[0]!, rows[1]!];
    const filtered = await list(continuation);
    expect(filtered.data).toEqual([]);
    expect(filtered.output).not.toContain('"C"');
    // Withdrawn GitLab access refuses the continuation.
    denied = true;
    const refused = await list(continuation);
    expect(refused.ok).toBe(false);
    expect(refused).not.toHaveProperty('data');
    expect(refused.output).not.toContain('"C"');
  });

  it('keeps an issued MR continuation valid after an earlier offset is replayed', async () => {
    const rows = ['A', 'B', 'C', 'D', 'E'].map((title, index) => ({
      title,
      iid: index + 1,
      project_id: 7,
      labels: ['x'.repeat(4500)],
    }));
    let page = rows;
    let reads = 0;
    const runtime = await cliRuntime((res) => {
      if (reads++ === 0) return report({ instances: [gitlabReady()] })(res);
      res.end(
        JSON.stringify({ status: 'completed', httpStatus: 200, output: JSON.stringify(page) }),
      );
    });
    const binding = await bind(['gitlab'], runtime.url);
    const list = (args: Record<string, unknown>) =>
      binding.services.gitlab('list_merge_requests', { project: 'g/p', per_page: 20, ...args });
    const token = (output: string) => /page_token ([\w-]+)/.exec(output)?.[1];
    const first = await list({});
    expect(first.data).toMatchObject([{ title: 'A' }, { title: 'B' }]);
    const second = await list({ page_offset: 2, page_token: token(first.output) });
    expect(second.data).toMatchObject([{ title: 'C' }, { title: 'D' }]);
    expect(token(second.output)).not.toBe(token(first.output));
    // A replay of the first continuation on a changed page leaves the second token intact.
    page = [rows[0]!, rows[1]!, rows[3]!, rows[4]!];
    const replay = await list({ page_offset: 2, page_token: token(first.output) });
    expect(replay.data).toMatchObject([{ title: 'D' }, { title: 'E' }]);
    const third = { page_offset: 4, page_token: token(second.output) };
    expect((await list(third)).data).toMatchObject([{ title: 'E' }]);
    await expect(list({ ...third, page_offset: 3 })).rejects.toThrow(/Restart the page/);
  });

  it('answers without the runtime tools while the tool runtime reports a sync error', async () => {
    const runtime = await cliRuntime(
      report({ instances: [gitlabReady()], syncError: 'admin unreachable' }),
    );
    const binding = await bind(['gitlab'], runtime.url);
    expect(binding.catalog.gitlab).toBe(false);
    expect(binding.unavailable).toEqual([
      { tool: 'gitlab', reason: 'tool configuration unavailable' },
    ]);
  });
});

const slackReady = (searchScope: boolean) => ({
  instanceId: SLACK_ID,
  teamId: TEAM,
  kind: 'slack',
  label: 'Slack (test)',
  credentialVersion: 1,
  state: 'ready',
  detail: 'ready',
  slack: {
    tool: 'slack',
    enabled: true,
    ready: true,
    status: 'ready',
    detail: 'ready',
    endpoint: SLACK_ENDPOINT,
    adapter: SLACK_ADAPTER,
    contractVersion: SLACK_CONTRACT_VERSION,
    teamId: TEAM,
    botUserId: 'UBOT',
    scopes: searchScope ? ['users:read', SLACK_SEARCH_SCOPE] : ['users:read'],
    searchScope,
    credentialFingerprint: '0123456789abcdef',
    checkedAt: null,
  },
});

async function slackRuntime(
  searchScope: boolean,
  answer: Record<string, unknown> = { status: 'completed', output: '{"messages":[]}' },
) {
  const searches: Array<Record<string, unknown>> = [];
  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (chunk: Buffer) => chunks.push(chunk));
    req.on('end', () => {
      if (req.url?.startsWith('/slack')) {
        searches.push(JSON.parse(Buffer.concat(chunks).toString()));
        res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(answer));
        return;
      }
      report({ instances: [slackReady(searchScope)] })(res);
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  cleanup.push(async () => {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });
  return { url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, searches };
}

describe('Slack message search binding', () => {
  it('offers search with the run action token and passes the token to the tool runtime', async () => {
    const runtime = await slackRuntime(true);
    const binding = await bind(['slack'], runtime.url, {
      actionToken: ACTION_TOKEN,
      searched() {},
    });
    expect(binding.enabled.has('slack')).toBe(true);
    expect(binding.catalog.slackSearch).toBe(true);
    const result = await binding.services.slackSearchMessages({ query: 'checkout outage' });
    expect(result.ok).toBe(true);
    expect(runtime.searches).toHaveLength(1);
    expect(runtime.searches[0]).toMatchObject({
      operation: 'searchMessages',
      arguments: { query: 'checkout outage', page: 1 },
      actionToken: ACTION_TOKEN,
      instanceId: SLACK_ID,
      teamId: TEAM,
    });
  });

  it('reports each search outcome to the run', async () => {
    const outcomes: string[] = [];
    const searched = (outcome: string) => void outcomes.push(outcome);
    const ok = await slackRuntime(true);
    await (
      await bind(['slack'], ok.url, { actionToken: ACTION_TOKEN, searched })
    ).services.slackSearchMessages({ query: 'x' });
    const rejected = await slackRuntime(true, {
      status: 'failed',
      errorCategory: 'action_token_invalid',
      output: 'slack_search_messages: action_token_invalid: expired',
    });
    const result = await (
      await bind(['slack'], rejected.url, { actionToken: ACTION_TOKEN, searched })
    ).services.slackSearchMessages({ query: 'x' });
    expect(result.ok).toBe(false);
    expect(outcomes).toEqual(['completed', 'action_token_invalid']);
  });

  it('points a link into a channel the bot is not in to search only while search is offered', async () => {
    const notMember = {
      linked: async () => ({ refused: 'bot_not_member' }),
    } as unknown as NativeMessageClient;
    const permalink = 'https://example.slack.com/archives/C0OTHER1/p1792930000100001';
    const runtime = await slackRuntime(true);
    const searching = await bind(
      ['slack'],
      runtime.url,
      { actionToken: ACTION_TOKEN, searched() {} },
      notMember,
    );
    expect((await searching.services.slackReadMessage!({ permalink })).output).toContain(
      'slack_search_messages',
    );
    const without = await bind(['slack'], runtime.url, undefined, notMember);
    expect((await without.services.slackReadMessage!({ permalink })).output).not.toContain(
      'slack_search_messages',
    );
  });

  it('leaves search off without an action token', async () => {
    const runtime = await slackRuntime(true);
    const binding = await bind(['slack'], runtime.url);
    expect(binding.enabled.has('slack')).toBe(true);
    expect(binding.catalog.slackSearch).toBe(false);
    await expect(binding.services.slackSearchMessages({ query: 'x' })).rejects.toThrow(
      /Unavailable/,
    );
    expect(runtime.searches).toHaveLength(0);
  });

  it('leaves search off while the bot token lacks the search scope', async () => {
    const runtime = await slackRuntime(false);
    const binding = await bind(['slack'], runtime.url, {
      actionToken: ACTION_TOKEN,
      searched() {},
    });
    expect(binding.enabled.has('slack')).toBe(true);
    expect(binding.catalog.slackSearch).toBe(false);
    await expect(binding.services.slackSearchMessages({ query: 'x' })).rejects.toThrow(
      /Unavailable/,
    );
    expect(runtime.searches).toHaveLength(0);
  });

  it('finds channel IDs with the run action token and reports the outcome', async () => {
    const outcomes: string[] = [];
    const run = { actionToken: ACTION_TOKEN, searched: (o: string) => void outcomes.push(o) };
    const runtime = await slackRuntime(true, {
      status: 'completed',
      output: '{"channels":["C0FOUND001","C0FOUND002"]}',
    });
    const binding = await bind(['slack'], runtime.url, run);
    expect(await binding.searchChannels!('incident updates')).toEqual(['C0FOUND001', 'C0FOUND002']);
    expect(runtime.searches).toHaveLength(1);
    expect(runtime.searches[0]).toMatchObject({
      operation: 'searchChannels',
      arguments: { query: 'incident updates' },
      actionToken: ACTION_TOKEN,
      instanceId: SLACK_ID,
      teamId: TEAM,
    });
    const rejected = await slackRuntime(true, {
      status: 'failed',
      errorCategory: 'action_token_invalid',
      output: 'channel search: action_token_invalid: expired',
    });
    const expired = await bind(['slack'], rejected.url, run);
    expect(await expired.searchChannels!('incident')).toEqual([]);
    expect(outcomes).toEqual(['completed', 'action_token_invalid']);
  });

  it('has no channel search without a Slack instance, an action token or the search scope', async () => {
    const run = { actionToken: ACTION_TOKEN, searched() {} };
    const runtime = await slackRuntime(true);
    expect((await bind([], runtime.url, run)).searchChannels).toBeUndefined();
    expect((await bind(['slack'], runtime.url)).searchChannels).toBeUndefined();
    const unscoped = await slackRuntime(false);
    expect((await bind(['slack'], unscoped.url, run)).searchChannels).toBeUndefined();
  });
});
