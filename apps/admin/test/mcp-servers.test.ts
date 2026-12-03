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
      mode: 'custom',
      allowed: [{ name: 'get_org_chart', schemaHash: 'b'.repeat(64) }],
    }),
  ).rejects.toThrow('review permissions again');
  const saved = await db.mcp.update(actor, team, s.id, {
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
    token: 'rotated-fixture',
    mode: 'auto',
  });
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
  expect((await db.mcp.accessToken(s.id, 3)).accessToken).toBe('rotated-fixture');
  expect(
    JSON.stringify([
      await db.listAudit(50),
      await db.mcp.list(),
      await db.currentDocument(),
      await db.all('SELECT bearer_enc FROM mcp_server_credentials'),
    ]),
  ).not.toContain('rotated-fixture');
});

it('enforces count, input schema byte and policy role limits before committing assignments while off', async () => {
  const s = await create();
  const tools = Array.from({ length: 9 }, (_, i) => inventory('read_' + i, 'a'.repeat(64), 16384));
  await db.mcp.report(s.id, report(1, tools));
  await db.mcp.update(actor, team, s.id, {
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
