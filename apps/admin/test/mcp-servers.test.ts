import { afterEach, beforeEach, expect, it } from 'vitest';
import { parseCoordinatorAdminDocument } from '../../agent/src/application/configuration/admin-document.js';
import { AdminStore } from '../src/store.js';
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
  await db.mcp.assign(actor, team, channel, [s.id]);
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
      expectedEndpointRevision: 1,
      mode: 'custom',
      allowed: [{ name: 'get_org_chart', schemaHash: 'b'.repeat(64) }],
    }),
  ).rejects.toThrow('review permissions again');
  const saved = await db.mcp.update(actor, team, s.id, {
    expectedEndpointRevision: 1,
    mode: 'custom',
    allowed: [{ name: 'get_org_chart', schemaHash: 'a'.repeat(64) }],
  });
  expect(saved.allowed).toEqual([{ name: 'get_org_chart', schemaHash: 'a'.repeat(64) }]);
  await expect(db.mcp.report(s.id, report(1, []))).rejects.toThrow('stale');
  await expect(
    db.mcp.update(actor, team, s.id, { endpoint: 'https://other.example.org/path' }),
  ).rejects.toThrow('re-enter');
  const moved = await db.mcp.update(actor, team, s.id, {
    endpoint: 'https://other.example.org/path',
    expectedEndpointRevision: 1,
    token: 'rotated-fixture-token',
    mode: 'auto',
  });
  for (const patch of [
    { token: 'stale-fixture-token' },
    { token: 'stale-fixture-token', expectedEndpointRevision: 1 },
  ]) {
    await expect(db.mcp.update(actor, team, s.id, patch)).rejects.toMatchObject({ status: 409 });
  }
  await expect(
    db.mcp.update(actor, team, s.id, { mode: 'auto', expectedEndpointRevision: 1 }),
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

it('enforces count, input schema byte and policy role limits before committing assignments while off', async () => {
  const s = await create();
  const tools = Array.from({ length: 9 }, (_, i) => inventory('read_' + i, 'a'.repeat(64), 16384));
  await db.mcp.switch(actor, true);
  await db.mcp.report(s.id, report(1, tools));
  await db.mcp.switch(actor, false);
  await db.mcp.update(actor, team, s.id, {
    expectedEndpointRevision: 1,
    mode: 'custom',
    allowed: tools.map(({ name, schemaHash }) => ({ name, schemaHash })),
  });
  await expect(db.mcp.assign(actor, team, channel, [s.id])).rejects.toThrow('131072');
  expect(await db.mcp.assignments(team, channel)).toEqual([]);
  const ids: string[] = [];
  for (let i = 0; i < 64; i++) ids.push((await create('server-' + i)).id);
  await expect(db.mcp.assign(actor, team, channel, ids.slice(0, 17))).rejects.toThrow('16');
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
    const save = db.mcp.assign(actor, team, channelId, ids.slice(i * 16, (i + 1) * 16));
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
      await db.mcp.assign(actor, team, channelId, ids);
    } catch (error) {
      expect(error).toBeInstanceOf(Error);
      expect((error as Error).message).toContain('65536 bytes');
      expect(await db.mcp.assignments(team, channelId)).toEqual([]);
      return;
    }
  }
  throw new Error('policy byte limit was not enforced');
}, 15_000);

it('retains the ninth discovered schema and disables only its over-budget channel binding', async () => {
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
    await db.mcp.update(actor, team, s.id, { expectedEndpointRevision: 1, mode: 'auto' });
  const tools = Array.from({ length: 9 }, (_, i) => ({
    ...inventory('read_' + i, 'a'.repeat(64), 15000),
    classification: 'read_only',
  }));
  await db.mcp.assign(actor, team, channel, [growing.id, sibling.id]);
  await db.mcp.assign(actor, team, 'C2', [growing.id]);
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
  await db.mcp.assign(actor, team, channel, [growing.id]);
  expect((await db.currentDocument())!.toolAssignments[0]!.mcpServers![0]!.ready).toBe(true);
  await db.mcp.update(actor, team, growing.id, {
    expectedEndpointRevision: 1,
    mode: 'auto',
    denied: ['read_8'],
  });
  await db.mcp.report(growing.id, report(3, tools));
  expect((await db.currentDocument())!.toolAssignments[0]!.mcpServers!.every((b) => b.ready)).toBe(
    true,
  );
});

it('scrubs reported text and publishes only admin-authored reasons', async () => {
  const s = await create();
  await db.mcp.assign(actor, team, channel, [s.id]);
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
    await expect(db.mcp.assign(actor, team, channel, [s.id])).rejects.toThrow('1048576');
    expect(await db.currentDocument()).toEqual(previous);
    expect(await db.mcp.assignments(team, channel)).toEqual([]);
  },
);

it('reserves space during configuration admission for all healthy bindings to fail', async () => {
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
  const base = await db.setWorkspacePrompt(actor, team, 'a');
  const byteBudget = Math.floor((2 ** 20 - Buffer.byteLength(JSON.stringify(base))) / 100);
  const prompt = (bytes: number) => '界'.repeat(Math.floor(bytes / 3)) + 'x'.repeat(bytes % 3);
  // One byte short of the actual ready document limit gives no room for failure details.
  await expect(db.setWorkspacePrompt(actor, team, prompt(byteBudget))).rejects.toThrow('1048576');
  await db.setWorkspacePrompt(actor, team, prompt(byteBudget - 50));
  await db.mcp.report(server.id, { ...report(1, []), ready: false, detail: 'invalid_auth' });
  const failed = (await db.currentDocument())!;
  expect(
    failed.toolAssignments.every((c) => c.mcpServers?.[0]?.detail === 'Authentication failed'),
  ).toBe(true);
  expect(parseCoordinatorAdminDocument(failed).document).toEqual(failed);
});
