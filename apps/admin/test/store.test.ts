import { mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { AdminStore } from '../src/store.js';

const KEY = Buffer.alloc(32, 7);

describe('admin store startup', () => {
  const dirs: string[] = [];
  afterEach(() => {
    for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
  });

  it('recompiles a stored document the current code compiles differently, once', async () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), 'admin-store-'));
    dirs.push(dir);
    const file = path.join(dir, 'admin.sqlite');
    const first = await AdminStore.open({ path: file }, KEY);
    const initial = (await first.currentDocument())!;
    // Simulate a document compiled by an older admin version (a grant the
    // current compiler no longer emits).
    const stale = structuredClone(initial);
    stale.authorizationPolicy = { ...stale.authorizationPolicy, legacyField: 'older admin' };
    await first.run(
      'UPDATE config_versions SET compiled_json = ? WHERE version = ?',
      JSON.stringify(stale),
      initial.version,
    );
    await first.close();

    const second = await AdminStore.open({ path: file }, KEY);
    const recompiled = (await second.currentDocument())!;
    expect(recompiled.version).toBe(initial.version + 1);
    expect(recompiled.authorizationPolicy).not.toHaveProperty('legacyField');
    expect((await second.listAudit(10)).map((row) => row.action)).toContain('config.recompile');
    await second.close();

    // An unchanged compilation adds no version on the next start.
    const third = await AdminStore.open({ path: file }, KEY);
    expect((await third.currentDocument())!.version).toBe(recompiled.version);
    await third.close();
  });
  it('recompiles a stored document carrying a section the current code removed', async () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), 'admin-store-'));
    dirs.push(dir);
    const file = path.join(dir, 'admin.sqlite');
    const first = await AdminStore.open({ path: file }, KEY);
    const initial = (await first.currentDocument())!;
    // An older admin compiled a section (here the retired feedbackIssues)
    // that the content hash of the current code does not cover.
    await first.run(
      'UPDATE config_versions SET compiled_json = ? WHERE version = ?',
      JSON.stringify({ ...initial, feedbackIssues: null }),
      initial.version,
    );
    await first.close();

    const second = await AdminStore.open({ path: file }, KEY);
    const recompiled = (await second.currentDocument())!;
    expect(recompiled.version).toBe(initial.version + 1);
    expect(recompiled).not.toHaveProperty('feedbackIssues');
    await second.close();
  });
});

const configure = async (store: AdminStore): Promise<void> => {
  await store.saveInstallation('test', {
    teamId: 'T0TEAM1',
    teamName: 'Team',
    botUserId: 'U0BOT',
    botId: 'B0BOT',
    botToken: 'xoxb-test',
    scopes: '',
  });
  await store.setChannel('test', {
    teamId: 'T0TEAM1',
    channelId: 'C0CHAN1',
    name: 'general',
    isPrivate: false,
    botMember: true,
    enabled: true,
  });
};

describe('admin store channel settings', () => {
  const fingerprint = async (store: AdminStore): Promise<string> =>
    (await store.channelSettings('T0TEAM1', 'C0CHAN1')).fingerprint;

  it('keeps the last loadable document when a prompt save exceeds the byte limit without MCP', async () => {
    const store = await AdminStore.open({ path: ':memory:' }, KEY);
    try {
      await configure(store);
      const channelCount = 100;
      for (let i = 1; i < channelCount; i++)
        await store.run(
          'INSERT INTO channels (team_id, channel_id, enabled, updated_at) VALUES (?, ?, 1, 0)',
          'T0TEAM1',
          `CX${i}`,
        );
      const limit = 1024 * 1024;
      const base = await store.setWorkspacePrompt('test', 'T0TEAM1', 'a');
      const workspaceBytes =
        1 + Math.floor((limit - Buffer.byteLength(JSON.stringify(base)) - 1000) / channelCount);
      const workspacePrompt =
        '界'.repeat(Math.floor(workspaceBytes / 3)) + 'a'.repeat(workspaceBytes % 3);
      const nearLimit = await store.setWorkspacePrompt('test', 'T0TEAM1', workspacePrompt);
      expect(nearLimit.toolAssignments.every((channel) => channel.mcpServers === undefined)).toBe(
        true,
      );

      const save = async (prompt: string) =>
        store.setChannelSettings(
          'test',
          'T0TEAM1',
          'C0CHAN1',
          await fingerprint(store),
          { prompt },
          null,
        );
      // Replacing JSON null with a quoted string frees two bytes for its contents;
      // unconditional worst-case admission reserves headroom for MAX_SAFE_INTEGER in version & policyId.
      const versionHeadroom =
        2 * (String(Number.MAX_SAFE_INTEGER).length - String(nearLimit.version).length);
      const fittingPrompt = 'a'.repeat(
        limit - Buffer.byteLength(JSON.stringify(nearLimit)) - versionHeadroom + 2,
      );
      const { document } = await save(fittingPrompt);
      expect(Buffer.byteLength(JSON.stringify(document)) + versionHeadroom).toBe(limit);
      const audit = await store.listAudit(10);

      await expect(save('é' + fittingPrompt.slice(1))).rejects.toThrow('1048576 bytes');
      expect(await store.promptAssignment('T0TEAM1', 'C0CHAN1')).toBe(fittingPrompt);
      expect(await store.currentDocument()).toEqual(document);
      expect(await store.listAudit(10)).toEqual(audit);
    } finally {
      await store.close();
    }
  });

  it('saves other settings while the stored model key is no longer in the catalog', async () => {
    const store = await AdminStore.open({ path: ':memory:' }, KEY);
    await configure(store);
    await store.setChannelSettings(
      'test',
      'T0TEAM1',
      'C0CHAN1',
      await fingerprint(store),
      { model: 'retired' },
      ['retired'],
    );
    for (const allowed of [['opus'], null]) {
      const result = await store.setChannelSettings(
        'test',
        'T0TEAM1',
        'C0CHAN1',
        await fingerprint(store),
        {
          autoReplies: !(await store.channelSettings('T0TEAM1', 'C0CHAN1')).autoReplies,
          model: 'retired',
        },
        allowed,
      );
      expect(result.changed).toBe(true);
    }
    await store.setChannelSettings(
      'test',
      'T0TEAM1',
      'C0CHAN1',
      await fingerprint(store),
      { prompt: 'Be brief.' },
      ['opus'],
    );
    expect(await store.channelSettings('T0TEAM1', 'C0CHAN1')).toMatchObject({
      model: 'retired',
      prompt: 'Be brief.',
    });
    await expect(
      store.setChannelSettings(
        'test',
        'T0TEAM1',
        'C0CHAN1',
        await fingerprint(store),
        { model: 'sonnet' },
        ['opus'],
      ),
    ).rejects.toThrow(/unknown model sonnet/);
    await store.close();
  });

  it('refuses a sender scope the runtime could not load, and keeps an all channels sender', async () => {
    const store = await AdminStore.open({ path: ':memory:' }, KEY);
    await configure(store);
    const everywhere = { botId: 'B0FEED', channelIds: [], allChannels: true as const };
    for (const scope of [
      { allChannels: undefined },
      { allChannels: false },
      { channelIds: ['C0CHAN1'] },
    ]) {
      await expect(
        store.setTrustedBotSenders('test', 'T0TEAM1', [{ ...everywhere, ...scope }] as never),
      ).rejects.toThrow(/trusted bot sender/);
    }
    await store.setTrustedBotSenders('test', 'T0TEAM1', [everywhere]);
    expect(
      (await store.currentDocument())!.installations.map((row) => row.trustedBotSenders),
    ).toEqual([[{ botId: 'B0FEED', channelIds: [], allChannels: true }]]);
    await store.close();
  });

  it('forgets the automatic reply choice when the workspace is removed', async () => {
    const store = await AdminStore.open({ path: ':memory:' }, KEY);
    await configure(store);
    await store.setChannelSettings(
      'test',
      'T0TEAM1',
      'C0CHAN1',
      await fingerprint(store),
      { autoReplies: false },
      null,
    );
    await store.deleteInstallation('test', 'T0TEAM1');
    expect(await store.all('SELECT * FROM channel_reply_settings')).toEqual([]);
    await configure(store);
    expect((await store.channelSettings('T0TEAM1', 'C0CHAN1')).autoReplies).toBe(true);
    await store.close();
  });
});

describe('admin store channel access', () => {
  const dirs: string[] = [];
  afterEach(() => {
    for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
  });

  it('rolls back a mutation the agent could not load', async () => {
    const store = await AdminStore.open({ path: ':memory:' }, KEY);
    await configure(store);
    // Fill synthetic rows directly to reach the parser's binding boundary.
    for (let i = 2; i <= 256; i++)
      await store.run(
        'INSERT INTO channels (team_id, channel_id, name, is_private, enabled, bot_member, updated_at) VALUES (?, ?, ?, 0, 1, 1, 0)',
        'T0TEAM1',
        `C${String(i).padStart(6, '0')}`,
        `c${i}`,
      );
    const before = (await store.currentDocument())!.version;
    await expect(
      store.setChannel('test', {
        teamId: 'T0TEAM1',
        channelId: 'C0EXTRA',
        name: 'extra',
        isPrivate: false,
        botMember: true,
        enabled: true,
      }),
    ).rejects.toThrow();
    expect(await store.channel('T0TEAM1', 'C0EXTRA')).toBeNull();
    expect((await store.currentDocument())!.version).toBe(before);
    await store.close();
  });
});

/** the realtime hooks fire after the change, for the right scope. */
describe('admin store realtime hooks', () => {
  it('reports committed topics and session revocations after the change', async () => {
    const store = await AdminStore.open({ path: ':memory:' }, Buffer.alloc(32, 7));
    const topics: string[][] = [];
    const revoked: Array<{ sessionId?: string; adminId?: number }> = [];
    store.onCommitted = (t) => topics.push(t);
    store.onSessionsRevoked = (scope) => revoked.push(scope);
    await store.createAdmin('cli', 'alice', 'hash');
    const admin = (await store.adminByName('alice'))!;
    await store.createSession('sess-1', admin.id, 'csrf', Date.now() + 60_000);
    topics.length = 0;
    await store.transaction(async () => {
      await store.audit('alice', 'admin.login', 'alice');
      expect(topics).toEqual([]);
    });
    expect(topics).toEqual([['audit']]);
    await store.deleteSession('sess-1');
    await store.setAdminPassword('cli', 'alice', 'new-hash');
    await store.setAdminDisabled('cli', admin.id, true);
    await Promise.resolve();
    expect(revoked).toEqual([
      { sessionId: 'sess-1' },
      { adminId: admin.id },
      { adminId: admin.id },
    ]);
    await store.close();
  });
});

describe('admin store GitLab hosts', () => {
  it('accepts a bare host and refuses a port, which the egress proxy cannot reach', async () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), 'admin-store-'));
    try {
      const store = await AdminStore.open({ path: path.join(dir, 'admin.sqlite') }, KEY);
      await store.saveInstallation('test', {
        teamId: 'T0TEAM1',
        teamName: 'Team',
        botUserId: 'U0BOT',
        botId: 'B0BOT',
        botToken: 'xoxb-test',
        scopes: '',
      });
      const { instance } = await store.createToolInstance('test', 'T0TEAM1', {
        kind: 'gitlab',
        label: 'GitLab',
        host: 'gitlab.example.com',
      });
      expect(instance.host).toBe('gitlab.example.com');
      for (const host of ['gitlab.example.com:8443', 'https://gitlab.example.com'])
        await expect(
          store.createToolInstance('test', 'T0TEAM1', { kind: 'gitlab', label: 'GitLab', host }),
        ).rejects.toThrow('host must be');
      await expect(
        store.updateToolInstance('test', instance.id, { host: 'gitlab.example.com:8443' }),
      ).rejects.toThrow('no port');
      await store.close();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('admin store tool notes', () => {
  it('sets, keeps and clears a note and compiles it only when set', async () => {
    const store = await AdminStore.open({ path: ':memory:' }, KEY);
    await configure(store);
    const { instance } = await store.createToolInstance('test', 'T0TEAM1', {
      kind: 'opsgenie',
      label: 'Opsgenie',
      credential: 'opsgenie-test-key-0001',
    });
    expect(instance.note).toBeNull();
    await store.assignTool('test', 'T0TEAM1', 'C0CHAN1', 'opsgenie', instance.id);
    await store.recordToolStatus('cli-runtime', [
      { instanceId: instance.id, state: 'ready', detail: '', credentialVersion: 1 },
    ]);
    const compiled = async () =>
      (await store.currentDocument())!.toolAssignments[0]!.tools.find(
        (tool) => tool.instanceId === instance.id,
      )!;
    expect(Object.hasOwn(await compiled(), 'note')).toBe(false);
    const { instance: noted } = await store.updateToolInstance('test', instance.id, {
      note: ' Team names\nwork directly. ',
    });
    expect(noted.note).toBe('Team names work directly.');
    expect(await compiled()).toMatchObject({ note: 'Team names work directly.', ready: true });
    expect((await store.listAudit(1))[0]).toMatchObject({ action: 'tool.update' });
    expect(JSON.stringify(await store.listAudit(1))).not.toContain('Team names');
    await store.updateToolInstance('test', instance.id, { label: 'Paging' });
    expect((await compiled()).note).toBe('Team names work directly.');
    await store.updateToolInstance('test', instance.id, { note: '' });
    expect(Object.hasOwn(await compiled(), 'note')).toBe(false);
    expect((await compiled()).ready).toBe(true);
    await expect(
      store.updateToolInstance('test', instance.id, { note: 'x'.repeat(501) }),
    ).rejects.toThrow('at most 500');
    await store.close();
  });
});

describe('admin store channel form', () => {
  const team = 'T0TEAM1',
    channel = 'C0CHAN1';
  const stores: AdminStore[] = [];
  afterEach(async () => {
    await Promise.all(stores.splice(0).map((store) => store.close()));
  });
  const open = async () => {
    const store = await AdminStore.open({ path: ':memory:' }, KEY);
    stores.push(store);
    await configure(store);
    return store;
  };
  const tool = async (store: AdminStore, kind: string, label = kind) =>
    (await store.createToolInstance('test', team, { kind, label })).instance.id;
  const server = async (store: AdminStore, slug: string) => {
    await store.mcp.switch('test', true);
    return (
      await store.mcp.create('test', team, {
        slug,
        label: slug,
        endpoint: 'https://example.invalid/mcp',
        token: 'synthetic-fixture-token',
      })
    ).id;
  };
  const fingerprints = async (store: AdminStore) => ({
    fingerprint: (await store.channelSettings(team, channel)).fingerprint,
    mcp: (await store.mcp.assignmentView(team, channel)).fingerprint,
  });
  const snapshot = async (store: AdminStore) => ({
    version: (await store.currentDocument())!.version,
    audit: (await store.listAudit(1000)).length,
    prompt: await store.promptAssignment(team, channel),
    tools: await store.listChannelTools(team, channel),
    mcp: await store.mcp.assignments(team, channel),
  });

  it('saves instructions, a tool and an MCP server in one call as two config versions', async () => {
    const store = await open();
    const search = await tool(store, 'webSearch');
    const docs = await server(store, 'docs');
    const before = await snapshot(store);
    const { fingerprint, mcp } = await fingerprints(store);
    expect(
      await store.saveChannelForm(
        'test',
        team,
        channel,
        {
          fingerprint,
          settings: { prompt: 'Be brief.' },
          kinds: { webSearch: { wanted: search, shown: null } },
          mcp: { ids: [docs], fingerprint: mcp },
        },
        null,
      ),
    ).toBe(true);
    expect(await snapshot(store)).toMatchObject({
      version: before.version + 2,
      audit: before.audit + 2,
      prompt: 'Be brief.',
      tools: [{ kind: 'webSearch', instanceId: search }],
      mcp: [docs],
    });
  });

  it('refuses each stale fingerprint and writes nothing', async () => {
    const store = await open();
    const search = await tool(store, 'webSearch');
    const docs = await server(store, 'docs');
    const stale = await fingerprints(store);
    const save = (input: { fingerprint: string; mcp: string }) =>
      store.saveChannelForm(
        'test',
        team,
        channel,
        {
          fingerprint: input.fingerprint,
          settings: { prompt: 'Mine.' },
          kinds: { webSearch: { wanted: search, shown: null } },
          mcp: { ids: [docs], fingerprint: input.mcp },
        },
        null,
      );
    await store.setChannelSettings(
      'other',
      team,
      channel,
      stale.fingerprint,
      { newThreads: true },
      null,
    );
    let before = await snapshot(store);
    await expect(save({ ...stale, mcp: (await fingerprints(store)).mcp })).rejects.toMatchObject({
      status: 409,
      message: 'Someone changed this channel while you edited.',
    });
    expect(await snapshot(store)).toEqual(before);
    const current = await fingerprints(store);
    await store.mcp.assign('other', team, channel, [docs], current.mcp);
    before = await snapshot(store);
    await expect(save(current)).rejects.toMatchObject({ status: 409 });
    expect(await snapshot(store)).toEqual(before);
  });

  it('saves tools alone with a stale or missing settings fingerprint and leaves settings alone', async () => {
    const store = await open();
    const search = await tool(store, 'webSearch');
    const fetch = await tool(store, 'webFetch');
    const stale = await fingerprints(store);
    await store.setChannelSettings(
      'other',
      team,
      channel,
      stale.fingerprint,
      { prompt: 'Theirs.' },
      null,
    );
    for (const [kind, id, fingerprint] of [
      ['webSearch', search, stale.fingerprint],
      ['webFetch', fetch, undefined],
    ] as const) {
      const save = () =>
        store.saveChannelForm(
          'test',
          team,
          channel,
          { fingerprint, settings: {}, kinds: { [kind]: { wanted: id, shown: null } } },
          null,
        );
      const before = await snapshot(store);
      expect(await save()).toBe(true);
      const after = await snapshot(store);
      expect(after).toMatchObject({ version: before.version + 1, audit: before.audit + 1 });
      expect(await save()).toBe(false);
      expect(await snapshot(store)).toEqual(after);
    }
    expect(await snapshot(store)).toMatchObject({
      prompt: 'Theirs.',
      tools: [
        { kind: 'webFetch', instanceId: fetch },
        { kind: 'webSearch', instanceId: search },
      ],
    });
  });

  it('rolls back the instructions when the MCP selection is refused', async () => {
    const store = await open();
    await server(store, 'docs');
    const before = await snapshot(store);
    const { fingerprint, mcp } = await fingerprints(store);
    await expect(
      store.saveChannelForm(
        'test',
        team,
        channel,
        {
          fingerprint,
          settings: { prompt: 'Lost.' },
          kinds: {},
          mcp: { ids: ['nope'], fingerprint: mcp },
        },
        null,
      ),
    ).rejects.toThrow('invalid server selection');
    expect(await snapshot(store)).toEqual(before);
  });

  it('writes nothing for an unchanged save, and unticks the last MCP server', async () => {
    const store = await open();
    const search = await tool(store, 'webSearch');
    const docs = await server(store, 'docs');
    await store.assignTool('test', team, channel, 'webSearch', search);
    await store.mcp.assign('test', team, channel, [docs], (await fingerprints(store)).mcp);
    await store.setChannelSettings(
      'test',
      team,
      channel,
      (await fingerprints(store)).fingerprint,
      { prompt: 'Same.' },
      null,
    );
    const before = await snapshot(store);
    const unchanged = async (ids: string[]) => {
      const { fingerprint, mcp } = await fingerprints(store);
      return await store.saveChannelForm(
        'test',
        team,
        channel,
        {
          fingerprint,
          settings: { prompt: 'Same.', autoReplies: true, newThreads: false },
          kinds: { webSearch: { wanted: search, shown: search } },
          mcp: { ids, fingerprint: mcp },
        },
        null,
      );
    };
    expect(await unchanged([docs])).toBe(false);
    expect(await snapshot(store)).toEqual(before);
    expect(await unchanged([])).toBe(true);
    expect(await store.mcp.assignments(team, channel)).toEqual([]);
    expect(await store.listChannelTools(team, channel)).toEqual(before.tools);
  });

  it('keeps a turned-off assigned connection on an instructions-only save', async () => {
    const store = await open();
    const fetch = await tool(store, 'webFetch');
    await store.assignTool('test', team, channel, 'webFetch', fetch);
    await store.updateToolInstance('test', fetch, { status: 'disabled' });
    for (const kinds of [{}, { webFetch: { wanted: fetch, shown: null } }]) {
      await store.saveChannelForm(
        'test',
        team,
        channel,
        {
          fingerprint: (await fingerprints(store)).fingerprint,
          settings: { prompt: `Prompt ${Object.keys(kinds).length}.` },
          kinds,
        },
        null,
      );
      expect(await store.listChannelTools(team, channel)).toMatchObject([
        { kind: 'webFetch', instanceId: fetch },
      ]);
    }
  });

  it('does not revert a tool someone assigned after the page was shown', async () => {
    const store = await open();
    const first = await tool(store, 'webFetch', 'First');
    const second = await tool(store, 'webFetch', 'Second');
    const search = await tool(store, 'webSearch');
    const { fingerprint } = await fingerprints(store);
    await store.assignTool('other', team, channel, 'webFetch', first);
    await store.saveChannelForm(
      'test',
      team,
      channel,
      {
        fingerprint,
        settings: {},
        kinds: {
          webFetch: { wanted: null, shown: null },
          webSearch: { wanted: search, shown: null },
        },
      },
      null,
    );
    expect(await store.listChannelTools(team, channel)).toMatchObject([
      { kind: 'webFetch', instanceId: first },
      { kind: 'webSearch', instanceId: search },
    ]);
    await store.saveChannelForm(
      'test',
      team,
      channel,
      { fingerprint, settings: {}, kinds: { webFetch: { wanted: second, shown: null } } },
      null,
    );
    expect(await store.listChannelTools(team, channel)).toMatchObject([
      { kind: 'webFetch', instanceId: second },
      { kind: 'webSearch', instanceId: search },
    ]);
  });

  it('assigns the default tools: the oldest enabled connection of each kind and every MCP server', async () => {
    const store = await open();
    await tool(store, 'webFetch', 'Newer');
    const older = await tool(store, 'webFetch', 'Older');
    await store.run('UPDATE tool_instances SET created_at = 1 WHERE id = ?', older);
    const off = await tool(store, 'webSearch');
    await store.updateToolInstance('test', off, { status: 'disabled' });
    const code = await tool(store, 'codeMode');
    await store.saveInstallation('test', {
      teamId: 'T0OTHER',
      teamName: 'Other',
      botUserId: 'U0BOT',
      botId: 'B0BOT',
      botToken: 'xoxb-test',
      scopes: '',
    });
    await store.createToolInstance('test', 'T0OTHER', { kind: 'webSearch', label: 'Other' });
    const docs = await server(store, 'docs');
    const wiki = await server(store, 'wiki');
    const before = await snapshot(store);
    await store.assignDefaultTools('slack:T0TEAM1/U0ALICE', team, channel);
    expect(await snapshot(store)).toMatchObject({
      version: before.version + 1,
      audit: before.audit + 1,
      tools: [
        { kind: 'codeMode', instanceId: code },
        { kind: 'webFetch', instanceId: older },
      ],
      mcp: [docs, wiki].sort(),
    });
    expect((await store.listAudit(1))[0]).toMatchObject({
      actor: 'slack:T0TEAM1/U0ALICE',
      action: 'tool.assignments',
      target: `${team}/${channel}`,
    });
  });

  it('assigns no MCP server with the default tools while remote MCP servers are off, at most 16 while on, and writes nothing without connections', async () => {
    const store = await open();
    await server(store, 'docs');
    await store.mcp.switch('test', false);
    const before = await snapshot(store);
    await store.assignDefaultTools('test', team, channel);
    expect(await snapshot(store)).toEqual(before);
    const search = await tool(store, 'webSearch');
    await store.assignDefaultTools('test', team, channel);
    expect(await snapshot(store)).toMatchObject({
      tools: [{ kind: 'webSearch', instanceId: search }],
      mcp: [],
    });
    for (let n = 1; n <= 16; n += 1) await server(store, `more-${n}`);
    await store.assignDefaultTools('test', team, channel);
    expect(await store.mcp.assignments(team, channel)).toHaveLength(16);
  });
});

describe('admin store accounts', () => {
  it('creates a single sign-on member once, records sign-ins and changes only its role', async () => {
    const store = await AdminStore.open({ path: ':memory:' }, Buffer.alloc(32, 7));
    await store.createAdmin('cli', 'alice', 'hash');
    const first = await store.ssoAccount('jane@example.com');
    expect(first).toMatchObject({ admin: false, passwordHash: '', lastLoginAt: null });
    expect((await store.ssoAccount('jane@example.com')).id).toBe(first.id);
    expect(await store.adminCount()).toBe(1);
    await store.createSession('sess-1', first.id, 'csrf', Date.now() + 60_000);
    expect((await store.adminById(first.id))!.lastLoginAt).not.toBeNull();
    await store.setAdminRole('alice', first.id, true);
    expect(await store.adminCount()).toBe(2);
    expect((await store.listAdmins()).map((row) => row.name)).toEqual([
      'jane@example.com',
      'alice',
    ]);
    const alice = (await store.adminByName('alice'))!;
    await expect(store.setAdminRole('cli', alice.id, false)).rejects.toThrow(/single sign-on/);
    await store.close();
  });
});
