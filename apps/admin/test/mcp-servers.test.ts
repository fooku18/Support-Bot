import { afterEach, beforeEach, expect, it } from 'vitest';
import { parseCoordinatorAdminDocument } from '../../agent/src/contracts/admin-document.js';
import { AdminStore, sanitizeDetail } from '../src/store.js';
import { enabledMcpTools, toolChanges } from '../src/views/mcp.js';
import { verifyMcpRelations } from './helpers/mcp-relations.js';

const team = 'T1',
  channel = 'C1',
  actor = 'fixture',
  token = 'synthetic-bearer';
let db: AdminStore;
beforeEach(async () => {
  db = await AdminStore.open({ path: ':memory:' }, Buffer.alloc(32, 7));
  await db.saveInstallation(actor, {
    teamId: team,
    teamName: 'Workspace',
    botId: 'B1',
    botUserId: 'U1',
    scopes: '',
    botToken: 'fixture',
  });
  await db.setChannel(actor, {
    teamId: team,
    channelId: channel,
    name: 'test',
    enabled: true,
    isPrivate: false,
    botMember: true,
  });
});
const assign = async (channelId: string, ids: string[]) =>
  db.mcp.assign(
    actor,
    team,
    channelId,
    ids,
    (await db.mcp.assignmentView(team, channelId)).fingerprint,
  );
afterEach(async () => db.close());
const create = (slug = 'example') =>
  db.mcp.create(actor, team, {
    slug,
    label: 'Example',
    endpoint: 'https://mcp.example.org/mcp',
    token,
  });
const inventory = (name: string, schemaHash = 'a'.repeat(64), inputSchemaBytes = 32) => ({
  name,
  classification: 'unannotated',
  schemaHash,
  inputSchemaBytes,
});
const report = (configRevision: number, tools: ReturnType<typeof inventory>[]) => ({
  configRevision,
  ready: true,
  detail: null,
  checks: { auth: 'passed', initialize: 'passed' },
  inventory: tools,
});

it('preserves the published legacy bytes and adds one role per server only while enabled', async () => {
  const legacy = JSON.stringify(await db.currentDocument());
  const s = await create();
  expect(await db.mcp.enabled()).toBe(false);
  await db.mcp.switch(actor, true);
  expect(JSON.stringify(await db.currentDocument())).toBe(legacy);
  await db.mcp.switch(actor, false);
  await assign(channel, [s.id]);
  expect(JSON.stringify(await db.currentDocument())).toBe(legacy);
  const doc = await db.mcp.switch(actor, true);
  expect(parseCoordinatorAdminDocument(doc).document).toEqual(doc);
  expect(doc.toolAssignments[0]?.mcpServers).toMatchObject([
    { id: s.id, slug: 'example', ready: false, endpointRevision: 1, grantGeneration: 1 },
  ]);
  expect(doc.authorizationPolicy.bindings).toEqual([
    { workspace: team, channels: [channel], roles: ['user', `mcp-${s.id}`] },
  ]);
  expect(doc.authorizationPolicy.roles).toMatchObject({
    [`mcp-${s.id}`]: { grants: [{ actions: ['mcp.use'], resourceType: 'mcp', resources: [s.id] }] },
  });
  await db.mcp.report(s.id, report(1, [inventory('get_org_chart')]));
  const ready = await db.currentDocument();
  await db.mcp.report(s.id, report(1, [inventory('get_org_chart'), inventory('lookup_person')]));
  expect(await db.currentDocument()).toEqual(ready);
  const off = await db.mcp.switch(actor, false);
  expect(off.toolAssignments).toEqual(JSON.parse(legacy).toolAssignments);
  expect(off.authorizationPolicy.bindings).toEqual(JSON.parse(legacy).authorizationPolicy.bindings);
  expect(
    (await db.listAudit(25)).filter((a) => a.action === 'mcp.switch').map((a) => a.detail),
  ).toEqual([{ enabled: false }, { enabled: true }, { enabled: false }, { enabled: true }]);
  expect(await db.mcp.assignments(team, channel)).toEqual([s.id]);
});

it.each([
  ['Give to new channels', 'giveToNewChannels'],
  ['Channel members can add this server', 'membersCanAssign'],
] as const)('changes %s without a new check or a change of permissions', async (_label, name) => {
  const s = await create();
  expect(s[name]).toBe(false);
  await db.mcp.switch(actor, true);
  await assign(channel, [s.id]);
  await db.mcp.report(s.id, report(1, [inventory('get_org_chart')]));
  await db.mcp.update(actor, team, s.id, {
    expectedConfigRevision: 1,
    expectedEndpointRevision: 1,
    mode: 'custom',
    allowed: [{ name: 'get_org_chart', schemaHash: 'a'.repeat(64) }],
  });
  await db.mcp.report(s.id, report(2, [inventory('get_org_chart')]));
  const before = await db.mcp.detail(team, s.id),
    document = await db.currentDocument();
  expect(document!.toolAssignments[0]?.mcpServers).toMatchObject([{ ready: true }]);
  for (const on of [true, false, true]) {
    await db.mcp.update(actor, team, s.id, { expectedConfigRevision: 2, [name]: on });
    expect(await db.mcp.detail(team, s.id)).toEqual({
      ...before,
      server: { ...before.server, [name]: on },
    });
    expect(await db.currentDocument()).toEqual(document);
  }
  expect((await db.listAudit(1))[0]).toMatchObject({
    actor,
    action: 'mcp.update',
    target: s.id,
    detail: { teamId: team, fields: ['expectedConfigRevision', name] },
  });
  // Together with another setting the revision advances as before, and the switch stays.
  await db.mcp.update(actor, team, s.id, {
    expectedConfigRevision: 2,
    [name]: false,
    label: 'Renamed',
  });
  expect(
    await db.mcp.update(actor, team, s.id, { expectedConfigRevision: 3, label: 'Again' }),
  ).toMatchObject({ configRevision: 4, [name]: false });
  for (const value of ['on', 1, null])
    await expect(
      db.mcp.update(actor, team, s.id, { expectedConfigRevision: 4, [name]: value }),
    ).rejects.toThrow(`${name} must be a boolean`);
  await expect(
    db.mcp.update(actor, team, s.id, { expectedConfigRevision: 3, [name]: true }),
  ).rejects.toMatchObject({ status: 409 });
});

it('saves "When to use" texts without a new check and clears them with a new endpoint', async () => {
  const s = await create();
  expect(s.whenToUse).toEqual({});
  await db.mcp.switch(actor, true);
  await assign(channel, [s.id]);
  await db.mcp.report(s.id, report(1, [inventory('get_org_chart')]));
  const before = await db.mcp.detail(team, s.id),
    document = await db.currentDocument();
  const save = (whenToUse: unknown, more: object = {}) =>
    db.mcp.update(actor, team, s.id, { expectedConfigRevision: 1, whenToUse, ...more });
  await save({ get_org_chart: ' Find  a\nteam. ', gone_tool: 'Kept.' });
  const whenToUse = { get_org_chart: 'Find a team.', gone_tool: 'Kept.' };
  expect(await db.mcp.detail(team, s.id)).toEqual({
    ...before,
    server: { ...before.server, whenToUse },
  });
  expect((await db.mcp.list())[0]).toMatchObject({ whenToUse });
  expect(await db.currentDocument()).toEqual(document);
  await save(whenToUse, { giveToNewChannels: true });
  expect(await db.mcp.detail(team, s.id)).toMatchObject({
    server: { configRevision: 1, grantGeneration: 1, giveToNewChannels: true, whenToUse },
  });
  for (const invalid of [
    null,
    [],
    'text',
    { get_org_chart: '' },
    { get_org_chart: 1 },
    { get_org_chart: 'x'.repeat(301) },
    { get_org_chart: 'bell\u0007' },
    { 'not a name': 'Text.' },
  ])
    await expect(save(invalid)).rejects.toMatchObject({ status: 400 });
  expect(await save(whenToUse, { label: 'Renamed' })).toMatchObject({
    configRevision: 2,
    whenToUse,
  });
  expect(
    await db.mcp.update(actor, team, s.id, {
      expectedConfigRevision: 2,
      expectedEndpointRevision: 1,
      endpoint: 'https://other.example.org/mcp',
      token,
    }),
  ).toMatchObject({ endpointRevision: 2, whenToUse: {} });
});

it('binds ciphertext to its owner and fences tokens, selection and readiness on endpoint change', async () => {
  const s = await create();
  await db.mcp.switch(actor, true);
  const second = await create('second');
  await db.run(
    'UPDATE mcp_server_credentials SET bearer_enc=(SELECT bearer_enc FROM mcp_server_credentials WHERE server_id=?) WHERE server_id=?',
    s.id,
    second.id,
  );
  await expect(db.mcp.accessToken(second.id, 1)).rejects.toThrow();
  await db.mcp.report(s.id, report(1, [inventory('get_org_chart')]));
  await expect(
    db.mcp.update(actor, team, s.id, {
      expectedConfigRevision: 1,
      expectedEndpointRevision: 1,
      mode: 'custom',
      allowed: [{ name: 'get_org_chart', schemaHash: 'b'.repeat(64) }],
    }),
  ).rejects.toThrow('review permissions again');
  const saved = await db.mcp.update(actor, team, s.id, {
    expectedConfigRevision: 1,
    expectedEndpointRevision: 1,
    mode: 'custom',
    allowed: [{ name: 'get_org_chart', schemaHash: 'a'.repeat(64) }],
  });
  expect(saved.allowed).toEqual([{ name: 'get_org_chart', schemaHash: 'a'.repeat(64) }]);
  await expect(db.mcp.report(s.id, report(1, []))).rejects.toThrow('stale');
  await expect(
    db.mcp.update(actor, team, s.id, {
      expectedConfigRevision: saved.configRevision,
      endpoint: 'https://other.example.org/path',
    }),
  ).rejects.toThrow('re-enter');
  const moved = await db.mcp.update(actor, team, s.id, {
    endpoint: 'https://other.example.org/path',
    expectedConfigRevision: saved.configRevision,
    expectedEndpointRevision: 1,
    token: 'rotated-fixture-token',
    mode: 'auto',
  });
  for (const patch of [
    { expectedConfigRevision: moved.configRevision, token: 'stale-fixture-token' },
    {
      expectedConfigRevision: moved.configRevision,
      token: 'stale-fixture-token',
      expectedEndpointRevision: 1,
    },
  ]) {
    await expect(db.mcp.update(actor, team, s.id, patch)).rejects.toMatchObject({ status: 409 });
  }
  await expect(
    db.mcp.update(actor, team, s.id, {
      mode: 'auto',
      expectedConfigRevision: moved.configRevision,
      expectedEndpointRevision: 1,
    }),
  ).rejects.toMatchObject({ status: 409 });
  expect((await db.mcp.detail(team, s.id)).server.mode).toBe('custom');
  expect(moved).toMatchObject({
    mode: 'custom',
    allowed: [],
    denied: [],
    endpointRevision: 2,
    configRevision: 3,
    grantGeneration: 3,
  });
  expect((await db.mcp.detail(team, s.id)).status).toBeNull();
  await expect(db.mcp.accessToken(s.id, 2)).rejects.toThrow('stale');
  expect((await db.mcp.accessToken(s.id, 3)).accessToken).toBe('rotated-fixture-token');
  expect(
    JSON.stringify([
      await db.listAudit(50),
      await db.mcp.list(),
      await db.currentDocument(),
      await db.all('SELECT bearer_enc FROM mcp_server_credentials'),
    ]),
  ).not.toContain('rotated-fixture-token');
});

const access = {
  tokenUrl: 'https://mcp.example.org/oauth/token',
  clientId: 'example-reader',
  clientSecret: 'synthetic-client-secret',
};
const createClient = (patch: Record<string, unknown> = {}) =>
  db.mcp.create(actor, team, {
    slug: 'client',
    label: 'Example',
    endpoint: 'https://mcp.example.org/mcp',
    authKind: 'client_credentials',
    ...access,
    ...patch,
  });

it('releases client credentials to the runtime only and keeps the secret out of every view', async () => {
  const s = await createClient();
  await db.mcp.switch(actor, true);
  expect((await db.mcp.detail(team, s.id)).auth).toEqual({
    kind: 'client_credentials',
    tokenUrl: access.tokenUrl,
    clientId: access.clientId,
  });
  expect(await db.mcp.accessToken(s.id, 1)).toEqual({
    id: s.id,
    endpoint: s.endpoint,
    configRevision: 1,
    clientCredentials: access,
  });
  await db.mcp.report(s.id, {
    ...report(1, []),
    ready: false,
    detail: 'token_unavailable',
    checks: { auth: 'failed' },
  });
  expect((await db.mcp.detail(team, s.id)).status).toMatchObject({ detail: 'token_unavailable' });
  expect(
    JSON.stringify([
      await db.listAudit(50),
      await db.mcp.list(),
      await db.mcp.detail(team, s.id),
      await db.currentDocument(),
      await db.all('SELECT * FROM mcp_server_credentials'),
    ]),
  ).not.toContain(access.clientSecret);
  // The secret is sealed for its kind: relabelled as a Bearer it does not open.
  await db.run("UPDATE mcp_server_credentials SET auth_kind='bearer' WHERE server_id=?", s.id);
  await expect(db.mcp.accessToken(s.id, 1)).rejects.toThrow();
});

it.each([
  ['a token URL on another origin', { tokenUrl: 'https://login.example.org/oauth/token' }],
  ['a token URL without TLS', { tokenUrl: 'http://mcp.example.org/oauth/token' }],
  ['a token URL with credentials', { tokenUrl: 'https://a:b@mcp.example.org/oauth/token' }],
  ['no token URL', { tokenUrl: '' }],
  ['a client ID with a space', { clientId: 'example reader' }],
  ['a short secret', { clientSecret: 'short' }],
  ['a Bearer token as well', { token }],
  ['an unknown kind', { authKind: 'basic' }],
])('refuses a client-credentials server with %s', async (_name, patch) => {
  await expect(createClient(patch)).rejects.toMatchObject({ status: 400 });
  expect(await db.mcp.list()).toEqual([]);
});

it('needs the client secret again for a new endpoint, token URL or client ID', async () => {
  let s = await createClient();
  await db.mcp.switch(actor, true);
  const update = async (patch: Record<string, unknown>) =>
    (s = await db.mcp.update(actor, team, s.id, {
      expectedConfigRevision: s.configRevision,
      expectedEndpointRevision: s.endpointRevision,
      ...patch,
    }));
  const tokenUrl = 'https://mcp.example.org/oauth2/token';
  const moved = {
    endpoint: 'https://other.example.org/mcp',
    tokenUrl: 'https://other.example.org/oauth/token',
  };
  for (const patch of [{ tokenUrl }, { clientId: 'second-reader' }, moved])
    await expect(update(patch)).rejects.toThrow('re-enter the client secret');
  const clientSecret = 'rotated-client-secret';
  // The stored token URL is checked against the new endpoint too.
  await expect(update({ endpoint: moved.endpoint, clientSecret })).rejects.toThrow('token URL');
  await expect(update({ token })).rejects.toThrow('client credentials');
  await update({ label: 'Renamed', tokenUrl: access.tokenUrl, clientId: access.clientId });
  expect(s).toMatchObject({ label: 'Renamed', grantGeneration: 1 });
  let grant = 1;
  for (const patch of [{}, { tokenUrl }, { clientId: 'second-reader' }, moved]) {
    await db.mcp.report(s.id, report(s.configRevision, []));
    const { configRevision } = s;
    await update({ ...patch, clientSecret });
    expect(s.configRevision).toBe(configRevision + 1);
    expect(s.grantGeneration).toBe(++grant);
    expect((await db.mcp.detail(team, s.id)).status).toBeNull();
  }
  expect((await db.mcp.accessToken(s.id, s.configRevision)).clientCredentials).toEqual({
    tokenUrl: moved.tokenUrl,
    clientId: 'second-reader',
    clientSecret,
  });
  const bearer = await create('bearer');
  await expect(
    db.mcp.update(actor, team, bearer.id, { expectedConfigRevision: 1, ...access }),
  ).rejects.toThrow('a Bearer token');
});

it('preserves a newer Auto denial when an older editor saves the same endpoint', async () => {
  const server = await create();
  const previous = {
    mode: 'auto',
    expectedEndpointRevision: server.endpointRevision,
    expectedConfigRevision: server.configRevision,
  };
  const newer = await db.mcp.update(actor, team, server.id, {
    ...previous,
    denied: ['read_sensitive'],
  });
  await expect(
    db.mcp.update(actor, team, server.id, { ...previous, denied: [] }),
  ).rejects.toMatchObject({ status: 409 });
  await expect(
    db.mcp.update(actor, team, server.id, { label: 'without revision' }),
  ).rejects.toMatchObject({ status: 409 });
  expect((await db.mcp.detail(team, server.id)).server).toMatchObject({
    denied: ['read_sensitive'],
    configRevision: server.configRevision + 1,
  });
  const repeated = await db.mcp.update(actor, team, server.id, {
    expectedConfigRevision: newer.configRevision,
    label: newer.label,
  });
  expect(repeated.configRevision).toBe(newer.configRevision + 1);
});

it('enforces count, input schema byte and policy role limits before committing assignments while off', async () => {
  const s = await create();
  const tools = Array.from({ length: 9 }, (_, i) => inventory('read_' + i, 'a'.repeat(64), 16384));
  await db.mcp.switch(actor, true);
  await db.mcp.report(s.id, report(1, tools));
  await db.mcp.switch(actor, false);
  await db.mcp.update(actor, team, s.id, {
    expectedConfigRevision: 1,
    expectedEndpointRevision: 1,
    mode: 'custom',
    allowed: tools.map(({ name, schemaHash }) => ({ name, schemaHash })),
  });
  await expect(assign(channel, [s.id])).rejects.toThrow('131072');
  expect(await db.mcp.assignments(team, channel)).toEqual([]);
  const ids: string[] = [];
  for (let i = 0; i < 64; i++) ids.push((await create('server-' + i)).id);
  await expect(assign(channel, ids.slice(0, 17))).rejects.toThrow('16');
  for (let i = 0; i < 4; i++) {
    const channelId = 'C' + (i + 1);
    await db.setChannel(actor, {
      teamId: team,
      channelId,
      name: 'capacity',
      enabled: true,
      isPrivate: false,
      botMember: true,
    });
    const save = assign(channelId, ids.slice(i * 16, (i + 1) * 16));
    if (i === 3) {
      await expect(save).rejects.toThrow('64');
      expect(await db.mcp.assignments(team, channelId)).toEqual([]);
    } else await save;
  }
});
it('enforces SQL workspace and deletion boundaries on SQLite', async () => verifyMcpRelations(db));

it('rolls back the assignment that would take a many-channel policy over 65536 bytes', async () => {
  const ids = [];
  for (let i = 0; i < 16; i++) ids.push((await create('shared-' + i)).id);
  // All channels share these same roles, so policy bytes are the first limit hit.
  for (let i = 1; i <= 128; i++) {
    const channelId = 'CB' + i;
    await db.setChannel(actor, {
      teamId: team,
      channelId,
      name: 'capacity',
      enabled: true,
      isPrivate: false,
      botMember: true,
    });
    try {
      await assign(channelId, ids);
    } catch (error) {
      expect(error).toBeInstanceOf(Error);
      expect((error as Error).message).toContain('65536 bytes');
      expect(await db.mcp.assignments(team, channelId)).toEqual([]);
      return;
    }
  }
  throw new Error('policy byte limit was not enforced');
}, 15_000);

it('reserves policy ID digits before a readiness report rolls version 999 to 1000', async () => {
  const server = await create();
  await assign(channel, [server.id]);
  const initial = await db.mcp.switch(actor, true);
  await db.run(
    'UPDATE config_versions SET compiled_json=? WHERE version=?',
    JSON.stringify({ ...initial, version: 997 }),
    initial.version,
  );
  const baseBytes = Buffer.byteLength(
    JSON.stringify({ ...initial.authorizationPolicy, policyId: 'admin-v999' }),
  );
  const binding = { workspace: team, channels: ['CX'], roles: ['user'] };
  const perBinding = Buffer.byteLength(JSON.stringify(binding)) + 1;
  // Spread the remaining policy bytes over valid, distinct channel IDs.
  const padBytes = 65536 - baseBytes - perBinding * 200;
  for (let i = 0; i < 200; i++) {
    const length = Math.floor(padBytes / 200) + Number(i < padBytes % 200) + 2;
    await db.run(
      'INSERT INTO channels(team_id,channel_id,enabled,updated_at) VALUES (?,?,1,0)',
      team,
      ('CX' + i).padEnd(length, 'A'),
    );
  }
  await expect(db.setWorkspacePrompt(actor, team, 'edge')).rejects.toThrow('65536');
  await db.run("DELETE FROM channels WHERE team_id=? AND channel_id LIKE 'CX0%'", team);
  await db.setWorkspacePrompt(actor, team, 'admitted');
  await db.mcp.report(server.id, report(1, []));
  expect((await db.currentDocument())?.version).toBe(999);
  await db.mcp.report(server.id, { ...report(1, []), ready: false, detail: 'invalid_auth' });
  const doc = await db.currentDocument();
  expect(doc?.authorizationPolicy.policyId).toBe('admin-v1000');
  expect(doc?.toolAssignments[0]?.mcpServers?.[0]?.ready).toBe(false);
});

it.each(['unassign', 'permissions', 'endpoint', 'credential'])(
  'retains inventory and restores sibling capacity on %s',
  async (change) => {
    const growing = await create(),
      sibling = await create('sibling');
    await db.setChannel(actor, {
      teamId: team,
      channelId: 'C2',
      name: 'other',
      enabled: true,
      isPrivate: false,
      botMember: true,
    });
    for (const s of [growing, sibling])
      await db.mcp.update(actor, team, s.id, {
        expectedConfigRevision: 1,
        expectedEndpointRevision: 1,
        mode: 'auto',
      });
    const tools = Array.from({ length: 9 }, (_, i) => ({
      ...inventory('read_' + i, 'a'.repeat(64), 15000),
      classification: 'read_only',
    }));
    await assign(channel, [growing.id, sibling.id]);
    await assign('C2', [growing.id]);
    await db.mcp.switch(actor, true);
    await db.mcp.report(sibling.id, report(2, [{ ...tools[0]!, inputSchemaBytes: 8000 }]));
    tools[8]!.inputSchemaBytes = 8000;
    await db.mcp.report(growing.id, report(2, tools.slice(0, 8)));
    await db.mcp.switch(actor, true);
    await db.mcp.report(growing.id, report(2, tools));
    expect((await db.mcp.detail(team, growing.id)).status?.inventory).toHaveLength(9);
    const bindings = (await db.currentDocument())!.toolAssignments;
    expect(bindings[0]!.mcpServers).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          id: growing.id,
          ready: false,
          detail: expect.stringContaining('131072'),
        }),
        expect.objectContaining({ id: sibling.id, ready: true }),
      ]),
    );
    expect(bindings[1]!.mcpServers![0]!.ready).toBe(true);
    await db.mcp.report(sibling.id, report(2, []));
    expect(
      (await db.currentDocument())!.toolAssignments[0]!.mcpServers!.every((b) => b.ready),
    ).toBe(true);
    await db.mcp.report(sibling.id, report(2, [{ ...tools[0]!, inputSchemaBytes: 8000 }]));
    if (change !== 'unassign') {
      const patch =
        change === 'permissions'
          ? { mode: 'custom', allowed: [] }
          : change === 'endpoint'
            ? {
                endpoint: 'https://replacement.example.org/mcp',
                token: 'synthetic-next-credential',
              }
            : { token: 'synthetic-next-credential' };
      await db.mcp.update(actor, team, growing.id, {
        expectedConfigRevision: 2,
        expectedEndpointRevision: 1,
        ...patch,
      });
      expect(
        (await db.currentDocument())!.toolAssignments[0]!.mcpServers!.find(
          (b) => b.id === sibling.id,
        )?.ready,
      ).toBe(true);
      return;
    }
    await assign(channel, [sibling.id]);
    expect((await db.currentDocument())!.toolAssignments[0]!.mcpServers![0]!.ready).toBe(true);
    await assign(channel, [growing.id]);
    expect((await db.currentDocument())!.toolAssignments[0]!.mcpServers![0]!.ready).toBe(true);
    await db.mcp.update(actor, team, growing.id, {
      expectedConfigRevision: 2,
      expectedEndpointRevision: 1,
      mode: 'auto',
      denied: ['read_8'],
    });
    await db.mcp.report(growing.id, report(3, tools));
    expect(
      (await db.currentDocument())!.toolAssignments[0]!.mcpServers!.every((b) => b.ready),
    ).toBe(true);
  },
);

it('scrubs reported text and publishes only admin-authored reasons', async () => {
  const s = await create();
  await assign(channel, [s.id]);
  await db.mcp.switch(actor, true);
  const secret = 'synthetic-echo-credential';
  const base = {
    ...report(1, []),
    ready: false,
    detail: 'upstream Authorization: Bearer ' + secret,
  };
  await db.mcp.report(s.id, {
    ...base,
    detail: 'echo ' + token,
    inventory: [
      { ...inventory(token), reason: token, classification: 'blocked' },
      inventory('read', token.padEnd(64, 'a')),
    ],
  });
  expect(JSON.stringify(await db.mcp.detail(team, s.id))).not.toContain(token);
  expect(
    (await db.get('SELECT report_json FROM mcp_server_status WHERE server_id=?', s.id))
      ?.report_json,
  ).not.toContain(token);
  await db.mcp.report(s.id, base);
  expect(JSON.stringify(await db.mcp.detail(team, s.id))).not.toContain(secret);
  expect(
    (await db.get('SELECT report_json FROM mcp_server_status WHERE server_id=?', s.id))
      ?.report_json,
  ).not.toContain(secret);
  expect((await db.currentDocument())!.toolAssignments[0]!.mcpServers![0]!.detail).toBe(
    'MCP server unavailable',
  );
  await expect(db.mcp.report(s.id, { ...base, checks: { auth: ['failed'] } })).rejects.toThrow(
    'check',
  );
  await expect(
    db.mcp.report(s.id, {
      ...base,
      inventory: [{ ...inventory('read'), classification: ['read_only'] }],
    }),
  ).rejects.toThrow('inventory');
});

it.each([false, true])(
  'rolls back a document above one MiB with the switch at %s',
  async (enabled) => {
    const s = await create();
    await db.mcp.switch(actor, enabled);
    // Tune a valid workspace prompt against the actual legacy wire size, leaving less
    // room than one server grant. The multi-byte prompt stays within the character limit.
    for (let i = 1; i < 100; i++)
      await db.run(
        'INSERT INTO channels(team_id,channel_id,enabled,updated_at) VALUES (?,?,1,0)',
        team,
        'CX' + i,
      );
    await db.setWorkspacePrompt(actor, team, 'x');
    const bytes = Buffer.byteLength(JSON.stringify(await db.currentDocument()));
    const length = Math.floor((1048576 - bytes) / 100) + 1;
    const prompt = '界'.repeat(Math.floor(length / 3)) + 'x'.repeat(length % 3);
    await db.setWorkspacePrompt(actor, team, prompt);
    const previous = await db.currentDocument();
    expect(parseCoordinatorAdminDocument(previous).document).toEqual(previous);
    await expect(assign(channel, [s.id])).rejects.toThrow('1048576');
    expect(await db.currentDocument()).toEqual(previous);
    expect(await db.mcp.assignments(team, channel)).toEqual([]);
  },
);

it.each([false, true])(
  'reserves readiness space for all bindings (with Datadog: %s)',
  async (mixed) => {
    const server = await create();
    await db.mcp.switch(actor, true);
    await db.mcp.report(server.id, report(1, []));
    for (let i = 1; i < 100; i++)
      await db.run(
        'INSERT INTO channels(team_id,channel_id,enabled,updated_at) VALUES (?,?,1,0)',
        team,
        'CX' + i,
      );
    await db.run(
      'INSERT INTO channel_mcp_servers(team_id,channel_id,server_id) SELECT team_id,channel_id,? FROM channels WHERE team_id=?',
      server.id,
      team,
    );
    const dd = mixed
      ? (
          await db.createToolInstance(actor, team, {
            kind: 'datadog',
            label: 'metrics',
            host: 'datadoghq.eu',
            settings: { toolsets: 'all', denyTools: [] },
            credential: 'synthetic-datadog-token',
          })
        ).instance
      : undefined;
    if (dd) {
      await db.run(
        "INSERT INTO channel_tools(team_id,channel_id,kind,instance_id,updated_at) SELECT team_id,channel_id,'datadog',?,0 FROM channels WHERE team_id=?",
        dd.id,
        team,
      );
      await db.recordToolStatus(actor, [
        { instanceId: dd.id, credentialVersion: 1, state: 'ready' },
      ]);
    }
    const base = await db.setWorkspacePrompt(actor, team, 'a');
    const byteBudget = Math.floor((2 ** 20 - Buffer.byteLength(JSON.stringify(base))) / 100);
    const prompt = (bytes: number) => '界'.repeat(Math.floor(bytes / 3)) + 'x'.repeat(bytes % 3);
    // One byte short of the actual ready document limit gives no room for failure details.
    await expect(db.setWorkspacePrompt(actor, team, prompt(byteBudget))).rejects.toThrow('1048576');
    if (dd)
      await expect(db.setWorkspacePrompt(actor, team, prompt(byteBudget - 600))).rejects.toThrow(
        '1048576',
      );
    await db.setWorkspacePrompt(actor, team, prompt(byteBudget - (dd ? 650 : 50)));
    if (dd) {
      const detail = '界'.repeat(199) + '😀';
      const normalized = '界'.repeat(199) + '\ufffd';
      expect(sanitizeDetail(detail)).toBe(normalized);
      await db.recordToolStatus(actor, [
        { instanceId: dd.id, credentialVersion: 1, state: 'error', detail },
      ]);
      expect((await db.toolStatus(dd.id))?.detail).toBe(normalized);
      expect(
        (await db.currentDocument())?.toolAssignments.every(
          (c) => c.tools[0]?.detail === normalized,
        ),
      ).toBe(true);
    }
    await db.mcp.report(server.id, { ...report(1, []), ready: false, detail: 'invalid_auth' });
    const failed = (await db.currentDocument())!;
    expect(
      failed.toolAssignments.every((c) => c.mcpServers?.[0]?.detail === 'Authentication failed'),
    ).toBe(true);
    expect(parseCoordinatorAdminDocument(failed).document).toEqual(failed);
  },
);

it('lets Custom select a tool blocked only by its name, records it and drops it on a change', async () => {
  const s = await create();
  await db.mcp.switch(actor, true);
  await assign(channel, [s.id]);
  const named = { ...inventory('execute_query'), classification: 'name_blocked' };
  const hard = {
    ...inventory('!execute_job'),
    classification: 'blocked',
    reason: 'mutating',
    schemaHash: null,
  };
  const send = (configRevision: number, tools: object[]) =>
    db.mcp.report(s.id, report(configRevision, tools as ReturnType<typeof inventory>[]));
  const select = (configRevision: number, patch: object) =>
    db.mcp.update(actor, team, s.id, {
      expectedConfigRevision: configRevision,
      expectedEndpointRevision: 1,
      ...patch,
    });
  await send(1, [named, inventory('lookup_person'), hard]);
  expect((await db.mcp.detail(team, s.id)).status?.inventory[0]).toEqual({
    ...named,
    reason: null,
  });
  const pin = { name: 'execute_query', schemaHash: named.schemaHash };
  await expect(select(1, { mode: 'auto', allowed: [pin] })).rejects.toThrow('does not match mode');
  for (const name of ['!execute_job', 'execute_job'])
    await expect(
      select(1, { mode: 'custom', allowed: [{ name, schemaHash: 'a'.repeat(64) }] }),
    ).rejects.toThrow('review permissions again');
  const other = { name: 'lookup_person', schemaHash: named.schemaHash };
  expect((await select(1, { mode: 'custom', allowed: [pin, other] })).allowed).toEqual([
    pin,
    other,
  ]);
  const details = async () =>
    (await db.listAudit(50)).filter((a) => a.action === 'mcp.update').map((a) => a.detail);
  expect((await details())[0]).toMatchObject({ nameBlockedAllowed: ['execute_query'] });

  await send(2, [named, inventory('lookup_person')]);
  expect(enabledMcpTools(await db.mcp.detail(team, s.id))).toEqual([
    'execute_query',
    'lookup_person',
  ]);
  await send(2, [{ ...named, schemaHash: 'b'.repeat(64) }, inventory('lookup_person')]);
  const drifted = await db.mcp.detail(team, s.id);
  expect(enabledMcpTools(drifted)).toEqual(['lookup_person']);
  expect(toolChanges(drifted)).toEqual(['execute_query changed, review before use']);

  expect((await select(2, { mode: 'custom', allowed: [other] })).allowed).toEqual([other]);
  expect((await details())[0]).not.toHaveProperty('nameBlockedAllowed');
  await send(3, [named]);
  expect((await select(3, { mode: 'custom', allowed: [pin] })).allowed).toEqual([pin]);
  expect((await select(4, { mode: 'auto' })).allowed).toEqual([]);
  await send(5, [named]);
  expect(enabledMcpTools(await db.mcp.detail(team, s.id))).toEqual([]);
});
