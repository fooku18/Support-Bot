import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createApp } from '../src/app.js';
import { hashPassword, SESSION_COOKIE, Sessions, tokenHash } from '../src/auth.js';
import {
  CompileError,
  CompiledDocumentSizeError,
  compileDocument,
  contentHash,
  type SkillRow,
} from '../src/compile.js';
import type { AdminConfig } from '../src/config.js';
import {
  evaluateAuthorization,
  parseAuthorizationPolicy,
} from '../src/generated/authorization-policy.js';
import { SKILL_ID, skillRoleName } from '../src/generated/skills.js';
import { SlackApi } from '../src/slack.js';
import { AdminStore } from '../src/store.js';

const TEAM = 'T0123456789';
const CHANNEL_A = 'C0123456781';
const CHANNEL_B = 'C0123456782';
const INTERNAL = 'internal-token-internal-token-internal-token';

async function listen(handler: http.RequestListener) {
  const server = http.createServer(handler);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  return { url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, server };
}

function makeSkill(index: number, overrides: Partial<SkillRow> = {}): SkillRow {
  const hex = index.toString(16).padStart(16, '0');
  return {
    id: `sk-${hex}`,
    teamId: TEAM,
    slug: `skill-${index}`,
    description: `Procedure ${index}`,
    instructions: `# Skill ${index}\nFollow steps for case ${index}.`,
    scope: 'selected_channels',
    enabled: true,
    ...overrides,
  };
}

describe('skills compiler & authorization policy', () => {
  const installation = {
    teamId: TEAM,
    teamName: 'Example',
    botUserId: 'U0BOT',
    botId: 'B0BOT',
    trustedBotSenders: [],
  };

  it('deduplicates referenced skills, enforces exact skill.use grants and rejects unassigned skills', () => {
    const shared = makeSkill(1, { scope: 'all_channels' });
    const chanAOnly = makeSkill(2);
    const disabled = makeSkill(3, { enabled: false });
    const unassigned = makeSkill(4);

    const doc = compileDocument(1, {
      installations: [installation],
      channels: [
        { teamId: TEAM, channelId: CHANNEL_A, enabled: true },
        { teamId: TEAM, channelId: CHANNEL_B, enabled: true },
      ],
      skills: [shared, chanAOnly, disabled, unassigned],
      channelSkills: [
        { teamId: TEAM, channelId: CHANNEL_A, skillId: chanAOnly.id },
        { teamId: TEAM, channelId: CHANNEL_A, skillId: disabled.id },
      ],
    });

    // Only enabled referenced skills appear, stored once.
    expect(doc.skills.map((s) => s.id)).toEqual([shared.id, chanAOnly.id]);
    expect(doc.toolAssignments.find((c) => c.channelId === CHANNEL_A)?.skillIds).toEqual([
      shared.id,
      chanAOnly.id,
    ]);
    expect(doc.toolAssignments.find((c) => c.channelId === CHANNEL_B)?.skillIds).toEqual([
      shared.id,
    ]);

    const policy = parseAuthorizationPolicy(JSON.stringify(doc.authorizationPolicy));
    const roleA = skillRoleName([shared.id, chanAOnly.id]);
    const roleB = skillRoleName([shared.id]);
    expect(Object.keys(policy.roles)).toContain(roleA);
    expect(Object.keys(policy.roles)).toContain(roleB);

    expect(
      evaluateAuthorization(policy, {
        workspace: TEAM,
        channel: CHANNEL_A,
        action: 'skill.use',
        resourceType: 'skill',
        resourceId: chanAOnly.id,
      }).allowed,
    ).toBe(true);
    expect(
      evaluateAuthorization(policy, {
        workspace: TEAM,
        channel: CHANNEL_B,
        action: 'skill.use',
        resourceType: 'skill',
        resourceId: chanAOnly.id,
      }).allowed,
    ).toBe(false);
    expect(
      evaluateAuthorization(policy, {
        workspace: TEAM,
        channel: CHANNEL_B,
        action: 'skill.use',
        resourceType: 'skill',
        resourceId: shared.id,
      }).allowed,
    ).toBe(true);
  });

  it('changes contentHash and documentHash when only a skill body changes', () => {
    const s1 = makeSkill(1, { scope: 'all_channels', instructions: 'Body v1' });
    const s2 = makeSkill(1, { scope: 'all_channels', instructions: 'Body v2' });
    const base = {
      installations: [installation],
      channels: [{ teamId: TEAM, channelId: CHANNEL_A, enabled: true }],
    };
    const d1 = compileDocument(1, { ...base, skills: [s1] });
    const d2 = compileDocument(2, { ...base, skills: [s2] });
    expect(contentHash(d1)).not.toBe(contentHash(d2));
    expect(d1.hash).not.toBe(d2.hash);
  });

  it('enforces the 16-skill per-channel cap and 6,000-char catalog cap in compileDocument', () => {
    const seventeen = Array.from({ length: 17 }, (_, i) =>
      makeSkill(i + 1, { scope: 'all_channels' }),
    );
    expect(() =>
      compileDocument(1, {
        installations: [installation],
        channels: [{ teamId: TEAM, channelId: CHANNEL_A, enabled: true }],
        skills: seventeen,
      }),
    ).toThrow(/at most 16/);

    // 16 skills with long escaped descriptions exceeding 6,000 rendered chars
    const heavyCatalog = Array.from({ length: 16 }, (_, i) =>
      makeSkill(i + 1, {
        scope: 'all_channels',
        slug: `s-${i.toString().padStart(2, '0')}-${'a'.repeat(55)}`,
        description: '<'.repeat(250), // '&lt;' expands 250 -> 1000 chars each
      }),
    );
    expect(() =>
      compileDocument(1, {
        installations: [installation],
        channels: [{ teamId: TEAM, channelId: CHANNEL_A, enabled: true }],
        skills: heavyCatalog,
      }),
    ).toThrow(/at most 6000/);
  });

  it('enforces the shared 64-role cap across distinct skill sets', () => {
    const skills = Array.from({ length: 7 }, (_, i) => makeSkill(i + 1));
    const channels = Array.from({ length: 64 }, (_, i) => ({
      teamId: TEAM,
      channelId: `C${(i + 1).toString(36).toUpperCase().padStart(8, '0')}`,
      enabled: true,
    }));
    const rows = (count: number) => ({
      installations: [installation],
      channels: channels.slice(0, count),
      skills,
      channelSkills: channels
        .slice(0, count)
        .flatMap((ch, idx) =>
          skills
            .filter((_, bit) => ((idx + 1) >> bit) & 1)
            .map((skill) => ({ teamId: TEAM, channelId: ch.channelId, skillId: skill.id })),
        ),
    });
    // base `user` + 63 distinct non-empty skill sets = 64 roles fits
    expect(
      Object.keys(compileDocument(1, rows(63)).authorizationPolicy.roles as object),
    ).toHaveLength(64);
    expect(() => compileDocument(2, rows(64))).toThrow(CompileError);
  });

  it('enforces the 1 MiB compiled document cap for skills even without MCP servers', () => {
    const teams = Array.from({ length: 4 }, (_, t) => ({
      ...installation,
      teamId: `T000000000${t}`,
    }));
    const channels = teams.map((t, i) => ({
      teamId: t.teamId,
      channelId: `C000000000${i}`,
      enabled: true,
    }));
    // 140 skills * 8,000 chars = 1.12 MB > 1 MiB
    const skills: SkillRow[] = [];
    const channelSkills: Array<{ teamId: string; channelId: string; skillId: string }> = [];
    for (let t = 0; t < teams.length; t++) {
      for (let i = 0; i < 36; i++) {
        // Assign across multiple enabled channels so each channel stays <= 16
        const chId = `C000000${t}${Math.floor(i / 10)
          .toString()
          .padStart(2, '0')}`;
        if (!channels.some((c) => c.teamId === teams[t]!.teamId && c.channelId === chId)) {
          channels.push({ teamId: teams[t]!.teamId, channelId: chId, enabled: true });
        }
        const skill = makeSkill(t * 100 + i + 1, {
          teamId: teams[t]!.teamId,
          instructions: 'x'.repeat(7990),
        });
        skills.push(skill);
        channelSkills.push({ teamId: teams[t]!.teamId, channelId: chId, skillId: skill.id });
      }
    }
    expect(() =>
      compileDocument(1, { installations: teams, channels, skills, channelSkills }),
    ).toThrow(CompiledDocumentSizeError);
  });

  it('enforces unconditional worst-case 1 MiB admission even with zero skills and zero MCP servers', () => {
    const teams = Array.from({ length: 8 }, (_, t) => ({
      teamId: `T000000000${t}`,
      teamName: `Team ${t}`,
      botUserId: `U0BOT${t}`,
      botId: `B0BOT${t}`,
      trustedBotSenders: [],
    }));
    const channels: Array<{ teamId: string; channelId: string; enabled: boolean }> = [];
    const promptAssignments: Array<{ teamId: string; channelId: string; text: string }> = [];
    const toolInstances: Array<{
      id: string;
      teamId: string;
      kind: 'gitlab';
      label: string;
      status: 'enabled';
      credentialVersion: number;
      host: string;
      settings: Record<string, never>;
      hasCredential: boolean;
    }> = [];
    const channelTools: Array<{
      teamId: string;
      channelId: string;
      kind: 'gitlab';
      instanceId: string;
    }> = [];
    for (let t = 0; t < teams.length; t++) {
      const teamId = teams[t]!.teamId;
      const instId = `ti_${t.toString().padStart(16, '0')}`;
      toolInstances.push({
        id: instId,
        teamId,
        kind: 'gitlab',
        label: 'GitLab',
        status: 'enabled',
        credentialVersion: 1,
        host: 'gitlab.example.com',
        settings: {},
        hasCredential: true,
      });
      for (let c = 0; c < 32; c++) {
        const channelId = `C0000${t}${c.toString().padStart(4, '0')}`;
        channels.push({ teamId, channelId, enabled: true });
        promptAssignments.push({ teamId, channelId, text: 'p'.repeat(3900) });
        channelTools.push({ teamId, channelId, kind: 'gitlab', instanceId: instId });
      }
    }
    // 256 channels * ~4,000 bytes (prompt + probe worst-case detail) > 1 MiB, with 0 skills & 0 MCP.
    expect(() =>
      compileDocument(1, {
        installations: teams,
        channels,
        promptAssignments,
        toolInstances,
        channelTools,
        skills: [],
        channelSkills: [],
      }),
    ).toThrow(CompiledDocumentSizeError);
  });
});

describe('skills store, UI RBAC and REST API', () => {
  let store: AdminStore;
  let config: AdminConfig;
  let base: string;
  let server: http.Server;
  let apiToken: string;

  beforeEach(async () => {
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
      codingSecretToken: null,
      slackClientId: 'cid',
      slackClientSecret: 'csec',
      slackApiUrl: 'http://127.0.0.1:1/api/',
      egressProxyUrl: undefined,
      port: 0,
      host: '127.0.0.1',
      database: { path: ':memory:' },
      models: null,
      studioUrl: null,
      costRetentionDays: 400,
      storeKey: Buffer.alloc(32, 7),
      sessionKey: Buffer.alloc(32, 9),
    };
    store = await AdminStore.open({ path: ':memory:' }, config.storeKey);
    await store.saveInstallation('admin', {
      teamId: TEAM,
      teamName: 'Example',
      botUserId: 'U0BOT',
      botId: 'B0BOT',
      botToken: 'xoxb-fake',
      scopes: 'chat:write',
    });
    await store.setChannel('admin', {
      teamId: TEAM,
      channelId: CHANNEL_A,
      name: 'support',
      isPrivate: false,
      botMember: true,
      enabled: true,
    });
    await store.setChannel('admin', {
      teamId: TEAM,
      channelId: CHANNEL_B,
      name: 'alerts',
      isPrivate: false,
      botMember: true,
      enabled: true,
    });
    await store.createAdmin('system', 'owner', await hashPassword('secret-pass-123'));
    await store.ssoAccount('member@example.com');
    apiToken = 'sa_test_token_value';
    await store.createApiToken('owner', 'ci', tokenHash(apiToken));

    const app = createApp({
      config,
      store,
      slack: new SlackApi({ apiUrl: 'http://127.0.0.1:1/api/' }),
    });
    const started = await listen(app);
    base = started.url;
    server = started.server;
  });

  afterEach(async () => {
    if (server) {
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
    await store.close();
  });

  async function cookieFor(name: string): Promise<{ cookie: string; csrf: string }> {
    const account = (await store.adminByName(name))!;
    const sessions = new Sessions(store, config.sessionKey);
    const signed = (await sessions.create(account))!;
    const resolved = (await sessions.resolve(signed))!;
    return { cookie: `${SESSION_COOKIE}=${signed}`, csrf: resolved.csrf };
  }

  async function req(
    path: string,
    init: {
      method?: string;
      headers?: Record<string, string>;
      body?: string;
    } = {},
  ) {
    return fetch(`${base}${path}`, {
      method: init.method ?? 'GET',
      redirect: 'manual',
      headers: { 'x-forwarded-proto': 'https', ...init.headers },
      body: init.body,
    });
  }

  it('supports full REST API CRUD, lowercase sk-<hex> routing, concurrency, scope transitions and audit', async () => {
    const auth = {
      authorization: `Bearer ${apiToken}`,
      'content-type': 'application/json',
    };
    const createdRes = await req(`/api/installations/${TEAM}/skills`, {
      method: 'POST',
      headers: auth,
      body: JSON.stringify({
        slug: 'incident-triage',
        description: 'Triage alerts and check recent deploys',
        instructions: '1. Check logs\n2. Check deploys',
      }),
    });
    expect(createdRes.status).toBe(201);
    const created = (await createdRes.json()) as {
      skill: { id: string; revision: number; scope: string; enabled: boolean };
    };
    expect(SKILL_ID.test(created.skill.id)).toBe(true);
    expect(created.skill.scope).toBe('selected_channels');
    expect(created.skill.enabled).toBe(true);

    // Assign to CHANNEL_A via REST API
    const viewRes = await req(`/api/installations/${TEAM}/channels/${CHANNEL_A}/skills`, {
      headers: { authorization: `Bearer ${apiToken}` },
    });
    expect(viewRes.status).toBe(200);
    const view = (await viewRes.json()) as { fingerprint: string; skillIds: string[] };
    expect(view.skillIds).toEqual([]);

    const assignRes = await req(`/api/installations/${TEAM}/channels/${CHANNEL_A}/skills`, {
      method: 'PUT',
      headers: auth,
      body: JSON.stringify({ skillIds: [created.skill.id], fingerprint: view.fingerprint }),
    });
    expect(assignRes.status).toBe(200);

    // Body edit bumps revision and does NOT invalidate channel assignment fingerprint (revision omitted)
    const afterAssignView = (await (
      await req(`/api/installations/${TEAM}/channels/${CHANNEL_A}/skills`, {
        headers: { authorization: `Bearer ${apiToken}` },
      })
    ).json()) as { fingerprint: string };

    // Stale expectedRevision returns 409
    const stalePatch = await req(`/api/installations/${TEAM}/skills/${created.skill.id}`, {
      method: 'PATCH',
      headers: auth,
      body: JSON.stringify({ instructions: 'Updated body', expectedRevision: 99 }),
    });
    expect(stalePatch.status).toBe(409);

    const patchRes = await req(`/api/installations/${TEAM}/skills/${created.skill.id}`, {
      method: 'PATCH',
      headers: auth,
      body: JSON.stringify({ instructions: 'Updated body', expectedRevision: 1 }),
    });
    expect(patchRes.status).toBe(200);
    const patched = (await patchRes.json()) as { skill: { revision: number } };
    expect(patched.skill.revision).toBe(2);

    const afterBodyEditView = (await (
      await req(`/api/installations/${TEAM}/channels/${CHANNEL_A}/skills`, {
        headers: { authorization: `Bearer ${apiToken}` },
      })
    ).json()) as { fingerprint: string };
    expect(afterBodyEditView.fingerprint).toBe(afterAssignView.fingerprint);

    // Disabling preserves channel_skills rows and removes from compiled doc
    const disableRes = await req(`/api/installations/${TEAM}/skills/${created.skill.id}`, {
      method: 'PATCH',
      headers: auth,
      body: JSON.stringify({ enabled: false, expectedRevision: 2 }),
    });
    expect(disableRes.status).toBe(200);
    expect((await store.currentDocument())!.skills).toEqual([]);
    expect((await store.skills.assignmentView(TEAM, CHANNEL_A)).skillIds).toEqual([
      created.skill.id,
    ]);

    // Switching to all_channels clears explicit channel_skills rows
    const allChRes = await req(`/api/installations/${TEAM}/skills/${created.skill.id}`, {
      method: 'PATCH',
      headers: auth,
      body: JSON.stringify({ enabled: true, scope: 'all_channels', expectedRevision: 3 }),
    });
    expect(allChRes.status).toBe(200);
    expect(await store.skills.listChannelMappings(TEAM)).toEqual([]);
    const doc = (await store.currentDocument())!;
    expect(doc.skills.map((s) => s.id)).toEqual([created.skill.id]);
    expect(doc.toolAssignments.every((c) => c.skillIds?.includes(created.skill.id))).toBe(true);

    // Delete requires exact expectedRevision
    const delRes = await req(`/api/installations/${TEAM}/skills/${created.skill.id}`, {
      method: 'DELETE',
      headers: auth,
      body: JSON.stringify({ expectedRevision: 4 }),
    });
    expect(delRes.status).toBe(200);
    expect((await store.currentDocument())!.skills).toEqual([]);

    // Audit entries recorded with full detail
    const audits = await store.listAudit(50);
    expect(audits.some((a) => a.action === 'skill.create')).toBe(true);
    expect(audits.some((a) => a.action === 'skill.update')).toBe(true);
    expect(audits.some((a) => a.action === 'skill.assign')).toBe(true);
    expect(audits.some((a) => a.action === 'skill.delete')).toBe(true);
  });

  it('enforces UI RBAC (admin-only library, member channel assignment) and accepts max-Unicode 8,000-char form', async () => {
    const admin = await cookieFor('owner');
    const member = await cookieFor('member@example.com');

    // Member cannot open /new or POST create skill (403)
    const memberNew = await req(`/workspaces/${TEAM}/skills/new`, {
      headers: { cookie: member.cookie },
    });
    expect(memberNew.status).toBe(403);

    const memberPost = await req(`/workspaces/${TEAM}/skills`, {
      method: 'POST',
      headers: {
        cookie: member.cookie,
        'content-type': 'application/x-www-form-urlencoded',
      },
      body: new URLSearchParams({
        csrf: member.csrf,
        slug: 'nope',
        description: 'Blocked',
        instructions: 'Blocked',
        scope: 'selected_channels',
        enabled: 'true',
      }).toString(),
    });
    expect(memberPost.status).toBe(403);

    // Admin submits max 8,000-char Unicode URL-encoded form (> 64 KiB encoded, <= 128 KiB route cap)
    const unicodeBody = 'ä'.repeat(8000); // %C3%A4 -> 48,000+ bytes; use 3-byte UTF-8 '€' -> 9 bytes/char = 72,000 bytes > 64 KiB!
    const largeUnicode = '€'.repeat(8000);
    const adminCreate = await req(`/workspaces/${TEAM}/skills`, {
      method: 'POST',
      headers: {
        cookie: admin.cookie,
        'content-type': 'application/x-www-form-urlencoded',
      },
      body: new URLSearchParams({
        csrf: admin.csrf,
        slug: 'unicode-playbook',
        description: 'Handles UTF-8 playbooks',
        instructions: largeUnicode,
        scope: 'selected_channels',
        enabled: 'true',
      }).toString(),
    });
    expect(adminCreate.status).toBe(303);
    expect(unicodeBody.length).toBe(8000);

    const [created] = await store.skills.list(TEAM);
    expect(created!.instructions).toBe(largeUnicode);

    // Member sees read-only skills list
    const memberList = await req(`/workspaces/${TEAM}/skills`, {
      headers: { cookie: member.cookie },
    });
    expect(memberList.status).toBe(200);
    const listHtml = await memberList.text();
    expect(listHtml).toContain('unicode-playbook');
    expect(listHtml).not.toContain('New skill');

    // Member CAN assign selected_channels skill on channel Tools tab via saveChannelForm
    const view = await store.skills.assignmentView(TEAM, CHANNEL_A);
    const memberAssign = await req(`/workspaces/${TEAM}/channels/${CHANNEL_A}/tools`, {
      method: 'POST',
      headers: {
        cookie: member.cookie,
        'content-type': 'application/x-www-form-urlencoded',
      },
      body: new URLSearchParams({
        csrf: member.csrf,
        skillsFingerprint: view.fingerprint,
        [`skill_${created!.id}`]: 'on',
      }).toString(),
    });
    expect(memberAssign.status).toBe(303);
    expect((await store.skills.assignmentView(TEAM, CHANNEL_A)).skillIds).toEqual([created!.id]);

    // Explicit empty selection clears channel skills
    const view2 = await store.skills.assignmentView(TEAM, CHANNEL_A);
    const memberClear = await req(`/workspaces/${TEAM}/channels/${CHANNEL_A}/tools`, {
      method: 'POST',
      headers: {
        cookie: member.cookie,
        'content-type': 'application/x-www-form-urlencoded',
      },
      body: new URLSearchParams({
        csrf: member.csrf,
        skillsFingerprint: view2.fingerprint,
      }).toString(),
    });
    expect(memberClear.status).toBe(303);
    expect((await store.skills.assignmentView(TEAM, CHANNEL_A)).skillIds).toEqual([]);
  });

  it('cleans up channel_skills on deleteChannel and skills + channel_skills on deleteInstallation', async () => {
    const { skill } = await store.skills.create('owner', TEAM, {
      slug: 'cleanup-test',
      description: 'Cleanup check',
      instructions: 'Steps',
    });
    const view = await store.skills.assignmentView(TEAM, CHANNEL_A);
    await store.skills.assign('owner', TEAM, CHANNEL_A, [skill.id], view.fingerprint);
    expect(await store.skills.listChannelMappings(TEAM)).toHaveLength(1);

    await store.deleteChannel('owner', TEAM, CHANNEL_A);
    expect(await store.skills.listChannelMappings(TEAM)).toHaveLength(0);
    expect(await store.skills.list(TEAM)).toHaveLength(1);

    await store.deleteInstallation('owner', TEAM);
    expect(await store.skills.list(TEAM)).toHaveLength(0);
  });

  it('revalidates 16-skill cap when re-enabling a channel via setChannel', async () => {
    const allSkills = [];
    for (let i = 0; i < 16; i++) {
      const { skill } = await store.skills.create('owner', TEAM, {
        slug: `ws-skill-${i}`,
        description: `Workspace skill ${i}`,
        instructions: `Body ${i}`,
        scope: 'selected_channels',
      });
      allSkills.push(skill);
    }
    const { skill: extra } = await store.skills.create('owner', TEAM, {
      slug: 'extra-selected',
      description: 'Extra',
      instructions: 'Body extra',
      scope: 'selected_channels',
    });
    // Assign extra to CHANNEL_B, then disable CHANNEL_B, then switch all 16 to all_channels
    const viewB = await store.skills.assignmentView(TEAM, CHANNEL_B);
    await store.skills.assign('owner', TEAM, CHANNEL_B, [extra.id], viewB.fingerprint);
    await store.setChannel('owner', {
      teamId: TEAM,
      channelId: CHANNEL_B,
      name: 'alerts',
      isPrivate: false,
      botMember: true,
      enabled: false,
    });
    for (const s of allSkills) {
      await store.skills.update('owner', TEAM, s.id, {
        scope: 'all_channels',
        expectedRevision: s.revision,
      });
    }
    // Re-enabling CHANNEL_B would give it 17 active skills -> refused by compileDocument!
    await expect(
      store.setChannel('owner', {
        teamId: TEAM,
        channelId: CHANNEL_B,
        name: 'alerts',
        isPrivate: false,
        botMember: true,
        enabled: true,
      }),
    ).rejects.toThrow(/at most 16/);
  });

  it('refuses guest skill assignment and removal when ADMIN_UI_LOGIN_REQUIRED=false', async () => {
    const { skill } = await store.skills.create('owner', TEAM, {
      slug: 'guest-protected',
      description: 'Protected from guests',
      instructions: 'Only signed-in users may assign.',
    });
    config.uiLoginRequired = false;
    const getTools = await req(`/workspaces/${TEAM}/channels/${CHANNEL_A}/tools`);
    expect(getTools.status).toBe(200);
    const cookie = getTools.headers.get('set-cookie')?.split(';')[0] ?? '';
    const html = await getTools.text();
    const csrf = /name="csrf" value="([^"]+)"/.exec(html)?.[1] ?? '';
    expect(csrf.length).toBeGreaterThan(0);
    expect(html).not.toContain('name="skillsFingerprint"');
    expect(html).not.toContain(`name="skill_${skill.id}"`);
    expect(html).toContain('Sign in to assign skills.');

    // Guest attempting to assign a skill directly -> 403 and unchanged
    const view = await store.skills.assignmentView(TEAM, CHANNEL_A);
    const assignAttempt = await req(`/workspaces/${TEAM}/channels/${CHANNEL_A}/tools`, {
      method: 'POST',
      headers: { cookie, 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        csrf,
        skillsFingerprint: view.fingerprint,
        [`skill_${skill.id}`]: 'on',
      }).toString(),
    });
    expect(assignAttempt.status).toBe(403);
    expect((await store.skills.assignmentView(TEAM, CHANNEL_A)).skillIds).toEqual([]);

    // Admin assigns the skill; guest attempting to clear it -> 403 and unchanged
    await store.skills.assign('owner', TEAM, CHANNEL_A, [skill.id], view.fingerprint);
    const view2 = await store.skills.assignmentView(TEAM, CHANNEL_A);
    const removeAttempt = await req(`/workspaces/${TEAM}/channels/${CHANNEL_A}/tools`, {
      method: 'POST',
      headers: { cookie, 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        csrf,
        skillsFingerprint: view2.fingerprint,
      }).toString(),
    });
    expect(removeAttempt.status).toBe(403);
    expect((await store.skills.assignmentView(TEAM, CHANNEL_A)).skillIds).toEqual([skill.id]);
  });

  it('keeps revision and audit unchanged on a no-op PATCH and counts only enabled channels', async () => {
    const { skill } = await store.skills.create('owner', TEAM, {
      slug: 'noop-check',
      description: 'Original',
      instructions: 'Body',
    });
    const viewA = await store.skills.assignmentView(TEAM, CHANNEL_A);
    await store.skills.assign('owner', TEAM, CHANNEL_A, [skill.id], viewA.fingerprint);
    const viewB = await store.skills.assignmentView(TEAM, CHANNEL_B);
    await store.skills.assign('owner', TEAM, CHANNEL_B, [skill.id], viewB.fingerprint);
    await store.setChannel('owner', {
      teamId: TEAM,
      channelId: CHANNEL_B,
      name: 'alerts',
      isPrivate: false,
      botMember: true,
      enabled: false,
    });
    expect((await store.skills.channelCounts(TEAM)).get(skill.id)).toBe(1);

    const auditsBefore = (await store.listAudit(50)).length;
    const noop = await store.skills.update('owner', TEAM, skill.id, {
      slug: 'noop-check',
      description: 'Original',
      instructions: 'Body',
      expectedRevision: skill.revision,
    });
    expect(noop.skill.revision).toBe(skill.revision);
    expect((await store.listAudit(50)).length).toBe(auditsBefore);
  });

  it('preserves edit draft without advancing expectedRevision on validation/conflict failure and differentiates guest library copy', async () => {
    const admin = await cookieFor('owner');
    const { skill: first } = await store.skills.create('owner', TEAM, {
      slug: 'first-skill',
      description: 'First',
      instructions: 'Original first body',
    });
    await store.skills.create('owner', TEAM, {
      slug: 'taken-slug',
      description: 'Taken',
      instructions: 'Taken body',
    });

    // Submitting a duplicate slug on edit preserves the draft instructions and submitted expectedRevision
    const dupEdit = await req(`/workspaces/${TEAM}/skills/${first.id}`, {
      method: 'POST',
      headers: { cookie: admin.cookie, 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        csrf: admin.csrf,
        expectedRevision: String(first.revision),
        slug: 'taken-slug',
        description: 'Edited description',
        instructions: 'Rewritten instructions that must be preserved',
        scope: 'selected_channels',
        enabled: 'true',
      }).toString(),
    });
    expect(dupEdit.status).toBe(409);
    const dupHtml = await dupEdit.text();
    expect(dupHtml).toContain('Rewritten instructions that must be preserved');
    expect(dupHtml).toMatch(new RegExp(`name="expectedRevision"\\s+value="${first.revision}"`));

    // Bump revision, then submit stale revision -> preserves draft and keeps stale expectedRevision
    await store.skills.update('owner', TEAM, first.id, {
      description: 'Updated elsewhere',
      expectedRevision: first.revision,
    });
    const staleEdit = await req(`/workspaces/${TEAM}/skills/${first.id}`, {
      method: 'POST',
      headers: { cookie: admin.cookie, 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        csrf: admin.csrf,
        expectedRevision: '1',
        slug: 'first-skill',
        description: 'Stale draft description',
        instructions: 'Stale draft instructions',
        scope: 'selected_channels',
        enabled: 'true',
      }).toString(),
    });
    expect(staleEdit.status).toBe(409);
    const staleHtml = await staleEdit.text();
    expect(staleHtml).toContain('Stale draft instructions');
    expect(staleHtml).toMatch(/name="expectedRevision"\s+value="1"/);

    // Guest viewing workspace skills library is told to sign in before assigning
    config.uiLoginRequired = false;
    const guestLibrary = await req(`/workspaces/${TEAM}/skills`);
    expect(guestLibrary.status).toBe(200);
    const guestHtml = await guestLibrary.text();
    expect(guestHtml).toContain('Sign in to assign selected-channel skills');
  });
});
