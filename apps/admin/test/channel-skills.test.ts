import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createApp } from '../src/app.js';
import { hashPassword, Sessions } from '../src/auth.js';
import type { AdminConfig } from '../src/config.js';
import { SlackApi } from '../src/slack.js';
import { AdminStore } from '../src/store.js';

const INTERNAL = 'internal-token-internal-token-internal-token';
const BOT_TOKEN = 'xoxb-fake-team-token';
const TEAM = 'T0123456789';
const CHANNEL = 'C0123456781';
const OTHER = 'C0123456782';
const MEMBER = 'U0123456789';
const SKILLS = `/workspaces/${TEAM}/skills`;
const TOOLS = `/workspaces/${TEAM}/channels/${CHANNEL}/tools`;

async function listen(handler: http.RequestListener) {
  const server = http.createServer(handler);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  return { url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, server };
}

describe('channel skills', () => {
  let store: AdminStore;
  let config: AdminConfig;
  let base: string;
  let servers: http.Server[];
  let members: Set<string>;

  beforeEach(async () => {
    servers = [];
    members = new Set([MEMBER]);
    const slack = await listen(async (req, res) => {
      const method = (req.url ?? '').split('/').pop() ?? '';
      let raw = '';
      for await (const chunk of req) raw += String(chunk);
      const params = new URLSearchParams(raw);
      const reply = (body: unknown) => {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify(body));
      };
      if (req.headers.authorization !== `Bearer ${BOT_TOKEN}`)
        return reply({ ok: false, error: 'invalid_auth' });
      if (method === 'users.lookupByEmail')
        return reply(
          params.get('email') === 'jane@example.com'
            ? { ok: true, user: { id: MEMBER } }
            : { ok: false, error: 'users_not_found' },
        );
      if (method === 'conversations.members')
        return reply({
          ok: true,
          members: params.get('channel') === CHANNEL ? [...members] : [],
          response_metadata: {},
        });
      reply({ ok: false, error: 'unknown_method' });
    });
    servers.push(slack.server);
    config = {
      publicUrl: 'https://admin.example.com',
      uiLoginRequired: true,
      passwordLogin: true,
      oidc: {
        issuer: 'https://accounts.example.com',
        clientId: 'client',
        clientSecret: 'secret',
        emailDomains: ['example.com'],
      },
      internalToken: INTERNAL,
      adapterToken: 'a'.repeat(32),
      secretToken: null,
      storeKey: Buffer.alloc(32, 1),
      sessionKey: Buffer.alloc(32, 2),
      slackClientId: 'client-id',
      slackClientSecret: 'client-secret',
      slackApiUrl: `${slack.url}/api/`,
      egressProxyUrl: undefined,
      port: 0,
      host: '127.0.0.1',
      database: { path: ':memory:' },
      models: null,
      studioUrl: null,
      costRetentionDays: 400,
    };
    store = await AdminStore.open({ path: ':memory:' }, config.storeKey);
    await store.saveInstallation('test', {
      teamId: TEAM,
      teamName: 'Example',
      botUserId: 'U0BOT',
      botId: 'B0BOT',
      botToken: BOT_TOKEN,
      scopes: '',
    });
    for (const [channelId, name] of [
      [CHANNEL, 'support'],
      [OTHER, 'alerts'],
    ] as const) {
      await store.setChannel('test', {
        teamId: TEAM,
        channelId,
        name,
        isPrivate: false,
        botMember: true,
        enabled: true,
      });
    }
    const app = createApp({ config, store, slack: new SlackApi({ apiUrl: `${slack.url}/api/` }) });
    const started = await listen(app);
    servers.push(started.server);
    base = started.url;
  });

  afterEach(async () => {
    for (const server of servers) {
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
    await store.close();
  });

  const get = (path: string, cookie: string) =>
    fetch(`${base}${path}`, {
      redirect: 'manual',
      headers: { 'x-forwarded-proto': 'https', cookie },
    });
  const form = (path: string, body: Record<string, string>, cookie: string) =>
    fetch(`${base}${path}`, {
      method: 'POST',
      redirect: 'manual',
      headers: { 'x-forwarded-proto': 'https', cookie },
      body: new URLSearchParams(body),
    });
  const member = async (email: string) =>
    `__Host-support_agent_session=${await new Sessions(store, config.sessionKey).create(await store.ssoAccount(email))}`;
  const csrfOf = async (cookie: string) =>
    /name="csrf" value="([^"]+)"/.exec(await (await get(TOOLS, cookie)).text())![1]!;
  const skillForm = (slug: string) => ({
    slug,
    description: 'How this team triages',
    instructions: '1. Check the dashboard.',
    enabled: 'true',
  });
  const compiledSkillIds = async (channelId: string) =>
    (await store.currentDocument())!.toolAssignments.find((row) => row.channelId === channelId)
      ?.skillIds ?? [];

  it('lets a member of the channel create, edit, turn off and delete its skill', async () => {
    const cookie = await member('jane@example.com');
    const csrf = await csrfOf(cookie);
    expect(await (await get(TOOLS, cookie)).text()).toContain(`${SKILLS}/new?channel=${CHANNEL}`);
    expect((await get(`${SKILLS}/new?channel=${CHANNEL}`, cookie)).status).toBe(200);

    const created = await form(
      SKILLS,
      { csrf, channelId: CHANNEL, scope: 'all_channels', ...skillForm('team-triage') },
      cookie,
    );
    expect(created.status).toBe(303);
    const [skill] = await store.skills.list(TEAM);
    expect(skill).toMatchObject({
      slug: 'team-triage',
      channelId: CHANNEL,
      scope: 'selected_channels',
      createdBy: 'sso:jane@example.com',
    });
    expect(await compiledSkillIds(CHANNEL)).toEqual([skill!.id]);
    expect(await compiledSkillIds(OTHER)).toEqual([]);

    const page = await (await get(`${SKILLS}/${skill!.id}`, cookie)).text();
    expect(page).toContain('Edit skill');
    expect(page).toContain('#support');
    expect(page).not.toContain('name="scope"');
    expect(await (await get(TOOLS, cookie)).text()).toContain('team-triage');

    const edited = await form(
      `${SKILLS}/${skill!.id}`,
      { csrf, expectedRevision: '1', ...skillForm('team-triage'), enabled: 'false' },
      cookie,
    );
    expect(edited.status).toBe(303);
    expect(await store.skills.get(TEAM, skill!.id)).toMatchObject({ enabled: false, revision: 2 });
    expect(await compiledSkillIds(CHANNEL)).toEqual([]);

    const deleted = await form(
      `${SKILLS}/${skill!.id}/delete`,
      { csrf, expectedRevision: '2' },
      cookie,
    );
    expect(deleted.headers.get('location')).toBe(TOOLS);
    expect(await store.skills.list(TEAM)).toEqual([]);
  });

  it('refuses people outside the channel and keeps workspace skills admin-only', async () => {
    const { skill: own } = await store.skills.create('test', TEAM, {
      channelId: CHANNEL,
      ...skillForm('team-triage'),
      enabled: true,
    });
    const { skill: workspace } = await store.skills.create('test', TEAM, {
      ...skillForm('shared'),
      enabled: true,
    });
    const cookie = await member('jane@example.com');
    const csrf = await csrfOf(cookie);

    expect(
      (await form(SKILLS, { csrf, channelId: OTHER, ...skillForm('elsewhere') }, cookie)).status,
    ).toBe(403);
    expect((await form(SKILLS, { csrf, ...skillForm('library') }, cookie)).status).toBe(403);
    expect(
      (
        await form(
          `${SKILLS}/${workspace.id}`,
          { csrf, expectedRevision: '1', ...skillForm('shared') },
          cookie,
        )
      ).status,
    ).toBe(403);

    members.delete(MEMBER);
    expect(await (await get(`${SKILLS}/${own.id}`, cookie)).text()).not.toContain('Edit skill');
    for (const write of [
      () =>
        form(
          `${SKILLS}/${own.id}`,
          { csrf, expectedRevision: '1', ...skillForm('renamed') },
          cookie,
        ),
      () => form(`${SKILLS}/${own.id}/delete`, { csrf, expectedRevision: '1' }, cookie),
    ]) {
      const response = await write();
      expect(response.status).toBe(403);
      expect(await response.text()).toContain(
        'Only members of this channel can change its skills.',
      );
    }
    expect(await store.skills.get(TEAM, own.id)).toMatchObject({
      slug: 'team-triage',
      revision: 1,
    });
  });

  it('keeps a channel skill in its channel and deletes it with the channel', async () => {
    const { skill } = await store.skills.create('test', TEAM, {
      channelId: CHANNEL,
      ...skillForm('team-triage'),
      enabled: true,
    });
    await expect(
      store.skills.update('test', TEAM, skill.id, { scope: 'all_channels', expectedRevision: 1 }),
    ).rejects.toThrow('a channel skill applies only to its own channel');
    await expect(
      store.skills.create('test', TEAM, {
        channelId: CHANNEL,
        scope: 'all_channels',
        ...skillForm('everywhere'),
      }),
    ).rejects.toThrow('a channel skill applies only to its own channel');
    await expect(
      store.skills.create('test', TEAM, {
        channelId: 'C0UNKNOWN',
        ...skillForm('ghost'),
        enabled: true,
      }),
    ).rejects.toThrow('channel not found');

    const other = await store.skills.assignmentView(TEAM, OTHER);
    expect(other.selectable).toEqual([]);
    await expect(
      store.skills.assign('test', TEAM, OTHER, [skill.id], other.fingerprint),
    ).rejects.toThrow('belongs to one channel');
    const own = await store.skills.assignmentView(TEAM, CHANNEL);
    expect(own.owned.map((row) => row.id)).toEqual([skill.id]);
    expect(own.selectable).toEqual([]);

    await store.createAdmin('cli', 'alice', await hashPassword('correct horse battery'));
    const login = await form('/login', { name: 'alice', password: 'correct horse battery' }, '');
    const cookie = (login.headers.get('set-cookie') ?? '').split(';')[0]!;
    expect(await (await get(SKILLS, cookie)).text()).toContain('#support only');

    await store.run(
      'INSERT INTO channel_skills (team_id, channel_id, skill_id) VALUES (?, ?, ?)',
      TEAM,
      OTHER,
      skill.id,
    );
    expect(await store.skills.listChannelMappings(TEAM)).toEqual([
      { teamId: TEAM, channelId: CHANNEL, skillId: skill.id },
    ]);
    expect((await store.skills.assignmentView(TEAM, OTHER)).skillIds).toEqual([]);

    for (let index = 0; index < 16; index++)
      await store.skills.create('test', TEAM, { ...skillForm(`shared-${index}`), enabled: true });
    const view = await store.skills.assignmentView(TEAM, CHANNEL);
    await expect(
      store.skills.assign(
        'test',
        TEAM,
        CHANNEL,
        view.selectable.map((row) => row.id),
        view.fingerprint,
      ),
    ).rejects.toThrow('channel would have 17 active skills');

    await store.deleteChannel('test', TEAM, CHANNEL);
    expect((await store.skills.list(TEAM)).filter((row) => row.channelId !== null)).toEqual([]);
  });
});
