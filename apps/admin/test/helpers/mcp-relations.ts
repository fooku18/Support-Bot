import { expect } from 'vitest';
import type { AdminStore } from '../../src/store.js';

/** Exercise the actual constraints, including the DELETE order used by pre-MCP admins. */
export async function verifyMcpRelations(db: AdminStore) {
  for (const teamId of ['TMCPOWNER', 'TMCPOTHER']) {
    await db.saveInstallation('fixture', {
      teamId,
      teamName: teamId,
      botId: 'B1',
      botUserId: 'U1',
      scopes: '',
      botToken: 'synthetic',
    });
    await db.setChannel('fixture', {
      teamId,
      channelId: 'C1',
      name: 'test',
      enabled: true,
      isPrivate: false,
      botMember: true,
    });
  }
  const team = 'TMCPOWNER',
    other = 'TMCPOTHER';
  const s = await db.mcp.create('fixture', team, {
    slug: 'test',
    label: 'Test',
    endpoint: 'https://mcp.example.org/test',
    token: 'synthetic-bearer',
  });
  await expect(db.mcp.accessToken(s.id, 1)).rejects.toMatchObject({ status: 403 });
  await db.mcp.switch('fixture', true);
  await db.mcp.update('fixture', team, s.id, {
    expectedConfigRevision: 1,
    expectedEndpointRevision: 1,
    endpoint: 'https://replacement.example.org/mcp',
    token: 'replacement-fixture-token',
  });
  await expect(
    db.mcp.update('fixture', team, s.id, {
      expectedConfigRevision: 1,
      expectedEndpointRevision: 1,
      token: 'stale-fixture-token',
    }),
  ).rejects.toMatchObject({ status: 409 });
  expect((await db.mcp.accessToken(s.id, 2)).accessToken).toBe('replacement-fixture-token');
  await db.mcp.switch('fixture', false);
  await expect(db.mcp.accessToken(s.id, 2)).rejects.toMatchObject({ status: 403 });
  await expect(
    db.mcp.assign(
      'fixture',
      other,
      'C1',
      [s.id],
      (await db.mcp.assignmentView(other, 'C1')).fingerprint,
    ),
  ).rejects.toThrow('not found');
  await expect(
    db.run(
      'INSERT INTO channel_mcp_servers(team_id,channel_id,server_id) VALUES (?,?,?)',
      other,
      'C1',
      s.id,
    ),
  ).rejects.toThrow();
  const firstView = await db.mcp.assignmentView(team, 'C1');
  await db.mcp.assign('fixture', team, 'C1', [s.id], firstView.fingerprint);
  await expect(
    db.mcp.assign('fixture', team, 'C1', [], firstView.fingerprint),
  ).rejects.toMatchObject({ status: 409 });
  expect(await db.mcp.assignments(team, 'C1')).toEqual([s.id]);
  await expect(db.mcp.remove('fixture', team, s.id, 2)).rejects.toThrow('C1');
  await expect(db.run('DELETE FROM mcp_servers WHERE id=?', s.id)).rejects.toThrow();
  await db.mcp.switch('fixture', true);
  await db.mcp.report(s.id, {
    configRevision: 2,
    ready: true,
    detail: null,
    checks: { auth: 'passed' },
    inventory: [],
  });
  expect((await db.mcp.detail(team, s.id)).reviewedNames).toEqual([]);
  const compiled = JSON.stringify(await db.all('SELECT compiled_json FROM config_versions'));
  expect(compiled).toContain('mcpServers');
  expect(compiled).not.toContain('reviewedNames');
  expect(JSON.stringify(await db.mcp.list(team))).not.toContain('reviewedNames');
  await db.mcp.switch('fixture', false);
  await db.transaction(async () => {
    await db.run('DELETE FROM channels WHERE team_id=?', team);
    await db.run('DELETE FROM installations WHERE team_id=?', team);
  });
  for (const table of [
    'channel_mcp_servers',
    'mcp_server_credentials',
    'mcp_server_status',
    'mcp_reviewed_inventory',
  ])
    expect(await db.all(`SELECT server_id FROM ${table} WHERE server_id=?`, s.id)).toEqual([]);
  expect(await db.all('SELECT id FROM mcp_servers WHERE id=?', s.id)).toEqual([]);
  await db.deleteInstallation('fixture', other);
}
