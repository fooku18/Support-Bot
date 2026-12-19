import { expect, vi } from 'vitest';
import type { AdminStore } from '../../src/store.js';

const TEAM = 'TMCPLIMIT';
const ONE = 'CMCPONE';
const TWO = 'CMCPTWO';
const TOOL = 'execute_query';
const actor = 'fixture';
const DAY = '2026-12-30';
const RESET = { day: DAY, resetsAt: '2026-12-31T00:00:00Z' };

/** The limits and counts on either backend; `peer` is a second connection to the same store. */
export async function verifyMcpLimits(db: AdminStore, peer = db) {
  let now = Date.parse(`${DAY}T23:59:30Z`);
  const clock = vi.spyOn(Date, 'now').mockImplementation(() => now);
  try {
    await db.saveInstallation(actor, {
      teamId: TEAM,
      teamName: TEAM,
      botId: 'B1',
      botUserId: 'U1',
      scopes: '',
      botToken: 'synthetic',
    });
    const save = (channelId: string) =>
      db.setChannel(actor, {
        teamId: TEAM,
        channelId,
        name: 'test',
        enabled: true,
        isPrivate: false,
        botMember: true,
      });
    await save(ONE);
    await save(TWO);
    const add = (slug: string) =>
      db.mcp.create(actor, TEAM, {
        slug,
        label: 'Test',
        endpoint: 'https://mcp.example.org/test',
        token: 'synthetic-bearer',
      });
    const { id } = await add('limited');
    const other = await add('other');
    const wasEnabled = await db.mcp.enabled();
    await db.mcp.switch(actor, true);
    for (const server of [id, other.id])
      await db.mcp.report(server, {
        configRevision: 1,
        ready: true,
        detail: null,
        checks: {},
        inventory: [
          {
            name: TOOL,
            classification: 'name_blocked',
            schemaHash: 'a'.repeat(64),
            inputSchemaBytes: 32,
          },
          { name: '!drop', classification: 'blocked', schemaHash: null, inputSchemaBytes: 0 },
        ],
      });
    const limits = db.mcpLimits;
    const set = (channelId: string | null, calls: number | null) =>
      limits.set(actor, TEAM, id, channelId, TOOL, calls);
    const body = (channelId: string) => ({ teamId: TEAM, channelId, tool: TOOL });
    const reserve = (channelId: string, store = db) => store.mcpLimits.reserve(id, body(channelId));
    const calls = async (channelId: string | null) =>
      (await limits.view(TEAM, id, channelId)).tools.find((row) => row.tool === TOOL)?.calls ?? 0;
    const before = {
      document: await db.currentDocument(),
      detail: await db.mcp.detail(TEAM, id),
    };

    // No limit: nothing is refused, and the calls are counted.
    expect(await limits.view(TEAM, id, null)).toEqual({ ...RESET, tools: [] });
    for (const channelId of [ONE, ONE, TWO])
      expect(await reserve(channelId)).toEqual({ refused: null, ...RESET });
    expect([await calls(ONE), await calls(TWO), await calls(null)]).toEqual([2, 1, 3]);

    // A limit set during the day applies to the calls already made.
    await set(ONE, 2);
    expect(await reserve(ONE)).toEqual({ refused: 'limit_channel', dailyCalls: 2, ...RESET });
    expect(await reserve(TWO)).toMatchObject({ refused: null });
    await set(null, 4);
    expect(await reserve(TWO)).toEqual({ refused: 'limit_workspace', dailyCalls: 4, ...RESET });
    // Both are used up: the channel is named.
    expect(await reserve(ONE)).toMatchObject({ refused: 'limit_channel' });
    // The channel has room, the workspace does not.
    await set(ONE, 10);
    expect(await reserve(ONE)).toMatchObject({ refused: 'limit_workspace' });
    // Another server has its own count.
    expect(await limits.reserve(other.id, body(ONE))).toMatchObject({ refused: null });

    // With one call left, one of many parallel calls gets it.
    await set(null, 5);
    const answers = await Promise.all(
      Array.from({ length: 12 }, (_, i) => reserve(i % 2 ? ONE : TWO, i % 3 ? db : peer)),
    );
    expect(answers.filter((answer) => answer.refused === null)).toHaveLength(1);
    expect(await calls(null)).toBe(5);

    await set(null, 0);
    expect(await reserve(TWO)).toMatchObject({ refused: 'limit_workspace', dailyCalls: 0 });
    await set(null, null);
    await set(ONE, 0);
    expect(await reserve(ONE)).toMatchObject({ refused: 'limit_channel', dailyCalls: 0 });
    expect(await reserve(TWO)).toMatchObject({ refused: null });
    expect(await calls(null)).toBe(6);

    // A new day starts at zero; a call is given back on the day of its reservation.
    now += 60_000;
    await set(ONE, 1);
    expect(await reserve(ONE)).toMatchObject({ refused: null, day: '2026-12-31' });
    await limits.release(id, { ...body(TWO), day: DAY });
    expect([await calls(null), await calls(TWO)]).toEqual([1, 0]);
    now -= 60_000;
    expect(await calls(null)).toBe(5);
    now += 60_000;
    await limits.release(id, { ...body(ONE), day: '2026-12-31' });
    // Never below zero.
    await limits.release(id, { ...body(ONE), day: '2026-12-31' });
    expect(await calls(ONE)).toBe(0);
    expect(await reserve(ONE)).toMatchObject({ refused: null });
    expect(await reserve(ONE)).toMatchObject({ refused: 'limit_channel' });

    // Audited, and neither a configuration change nor one the runtime would notice.
    await set(ONE, 1);
    expect(
      (await db.listAudit(30))
        .filter((entry) => entry.action.endsWith('.mcpLimit'))
        .slice(0, 3)
        .map((entry) => [entry.action, entry.target, entry.detail, entry.configVersion]),
    ).toEqual([
      [
        'channel.mcpLimit',
        `${TEAM}/${ONE}`,
        { serverId: id, tool: TOOL, previousCalls: 0, dailyCalls: 1 },
        null,
      ],
      [
        'channel.mcpLimit',
        `${TEAM}/${ONE}`,
        { serverId: id, tool: TOOL, previousCalls: 10, dailyCalls: 0 },
        null,
      ],
      [
        'workspace.mcpLimit',
        TEAM,
        { serverId: id, tool: TOOL, previousCalls: 0, dailyCalls: null },
        null,
      ],
    ]);
    expect(await db.currentDocument()).toEqual(before.document);
    expect(await db.mcp.detail(TEAM, id)).toEqual(before.detail);

    for (const [tool, message] of [
      ['missing_tool', 'does not offer'],
      ['!drop', 'invalid tool name'],
      [undefined, 'invalid tool name'],
    ] as const)
      await expect(limits.set(actor, TEAM, id, null, tool, 1)).rejects.toThrow(message);
    await expect(limits.set(actor, 'TOTHER', id, null, TOOL, 1)).rejects.toThrow('not found');
    await expect(limits.set(actor, TEAM, id, 'CMISSING', TOOL, 1)).rejects.toThrow('not found');
    await expect(limits.reserve('f'.repeat(24), body(ONE))).rejects.toThrow('not found');
    await expect(limits.reserve(id, { teamId: TEAM, tool: TOOL })).rejects.toThrow('expected');
    await expect(limits.release(id, body(ONE))).rejects.toThrow('day');

    // Resetting a channel drops its limits and keeps the workspace's count.
    await db.deleteChannel(actor, TEAM, ONE);
    expect(await calls(null)).toBe(1);
    await save(ONE);
    expect((await limits.view(TEAM, id, ONE)).tools).toEqual([
      { tool: TOOL, dailyCalls: null, calls: 1 },
    ]);

    // 30 days are kept.
    const days = async () =>
      (await db.all('SELECT DISTINCT day FROM mcp_usage ORDER BY day')).map((row) => row.day);
    await limits.prune(Date.parse('2027-01-29T12:00:00Z'));
    expect(await days()).toEqual([DAY, '2026-12-31']);
    await limits.prune(Date.parse('2027-01-30T12:00:00Z'));
    expect(await days()).toEqual(['2026-12-31']);

    await set(null, 5);
    await set(ONE, 5);
    await db.mcp.remove(actor, TEAM, id, 1);
    for (const table of ['workspace_mcp_limits', 'channel_mcp_limits', 'mcp_usage'])
      expect(await db.all(`SELECT tool FROM ${table} WHERE server_id = ?`, id)).toEqual([]);
    await db.deleteInstallation(actor, TEAM);
    await db.mcp.switch(actor, wasEnabled);
  } finally {
    clock.mockRestore();
  }
}
