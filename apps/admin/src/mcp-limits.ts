import { utcDay } from './costs.js';
import { MCP_TOOL_NAME, type McpReservation } from './generated/mcp-servers.js';
import { StoreError, type AdminStore } from './store.js';

/** Largest daily limit accepted. */
export const MAX_MCP_CALLS = 1_000_000;
const DAY_MS = 86_400_000;
/** UTC days the counts are kept. */
const USAGE_DAYS = 30;
const UTC_DAY = /^\d{4}-\d{2}-\d{2}$/;

/** A limit as typed in a form or sent to the API. Only null or a blank string removes it. */
export function parseCallLimit(value: unknown): number | null {
  if (value === null || (typeof value === 'string' && value.trim() === '')) return null;
  const calls =
    typeof value === 'string' && /^\d{1,7}$/.test(value.trim()) ? Number(value.trim()) : value;
  if (typeof calls !== 'number' || !Number.isInteger(calls) || calls < 0 || calls > MAX_MCP_CALLS)
    throw new StoreError(`dailyCalls must be a whole number from 0 to ${MAX_MCP_CALLS}, or empty`);
  return calls;
}

function resetsAt(now: number): string {
  return `${utcDay(now + DAY_MS)}T00:00:00Z`;
}

/** The limits of one server in a workspace or a channel, with the calls of the UTC day. */
export interface McpLimitView {
  day: string;
  resetsAt: string;
  /** Tools with a limit or a call today, by name. */
  tools: { tool: string; dailyCalls: number | null; calls: number }[];
}

/** Where a workspace (`channelId` null) or a channel keeps the limit of one tool. */
function limitRow(teamId: string, serverId: string, channelId: string | null, tool: string) {
  const key = {
    team_id: teamId,
    ...(channelId !== null && { channel_id: channelId }),
    server_id: serverId,
    tool,
  };
  const columns = Object.keys(key);
  return {
    table: channelId === null ? 'workspace_mcp_limits' : 'channel_mcp_limits',
    columns,
    values: Object.values(key),
    where: columns.map((column) => `${column} = ?`).join(' AND '),
  };
}
type LimitRow = ReturnType<typeof limitRow>;

/**
 * Daily call limits of the tools of remote MCP servers, and the calls they are
 * checked against. Like budgets they are not compiled: a change advances no
 * revision, so it keeps the server's session and every conversation.
 */
export class McpLimitStore {
  constructor(private readonly db: AdminStore) {}

  private async requireScope(teamId: string, serverId: string, channelId: string | null) {
    if (
      !(await this.db.get(
        'SELECT id FROM mcp_servers WHERE id = ? AND team_id = ?',
        serverId,
        teamId,
      ))
    )
      throw new StoreError('MCP server not found', 404);
    if (channelId !== null && (await this.db.channel(teamId, channelId)) === null)
      throw new StoreError('channel not found', 404);
  }

  private async limit(row: LimitRow): Promise<number | null> {
    const found = await this.db.get(
      `SELECT daily_calls FROM ${row.table} WHERE ${row.where}`,
      ...row.values,
    );
    return found === undefined ? null : Number(found.daily_calls);
  }

  /** The limits and today's calls of a workspace (`channelId` null, all its channels) or a channel. */
  async view(teamId: string, serverId: string, channelId: string | null): Promise<McpLimitView> {
    const now = Date.now();
    const day = utcDay(now);
    const [limits, usage] = await this.db.transaction(async () => {
      await this.requireScope(teamId, serverId, channelId);
      const channel = channelId === null ? [] : [channelId];
      const where = `team_id = ? AND server_id = ?${channelId === null ? '' : ' AND channel_id = ?'}`;
      return [
        await this.db.all(
          `SELECT tool, daily_calls FROM ${channelId === null ? 'workspace' : 'channel'}_mcp_limits WHERE ${where}`,
          teamId,
          serverId,
          ...channel,
        ),
        await this.db.all(
          `SELECT tool, SUM(calls) AS calls FROM mcp_usage WHERE ${where} AND day = ? AND calls > 0 GROUP BY tool`,
          teamId,
          serverId,
          ...channel,
          day,
        ),
      ];
    });
    const dailyCalls = new Map(limits.map((row) => [String(row.tool), Number(row.daily_calls)]));
    const calls = new Map(usage.map((row) => [String(row.tool), Number(row.calls)]));
    return {
      day,
      resetsAt: resetsAt(now),
      tools: [...new Set([...dailyCalls.keys(), ...calls.keys()])].sort().map((tool) => ({
        tool,
        dailyCalls: dailyCalls.get(tool) ?? null,
        calls: calls.get(tool) ?? 0,
      })),
    };
  }

  /** Sets or removes (`null`) a limit; audited. The next call is checked against it. */
  async set(
    actor: string,
    teamId: string,
    serverId: string,
    channelId: string | null,
    tool: unknown,
    dailyCalls: number | null,
  ): Promise<void> {
    if (typeof tool !== 'string' || !MCP_TOOL_NAME.test(tool))
      throw new StoreError('invalid tool name');
    await this.db.transaction(async () => {
      await this.requireScope(teamId, serverId, channelId);
      const row = limitRow(teamId, serverId, channelId, tool);
      const previous = await this.limit(row);
      if (previous === dailyCalls) return;
      if (previous === null) {
        // A mistyped name would be a limit that never applies.
        const { status } = await this.db.mcp.detail(teamId, serverId);
        if (!status?.inventory.some((t) => t.name === tool && t.classification !== 'blocked'))
          throw new StoreError('the server does not offer this tool', 404);
      }
      if (dailyCalls === null)
        await this.db.run(`DELETE FROM ${row.table} WHERE ${row.where}`, ...row.values);
      else
        await this.db.run(
          `INSERT INTO ${row.table} (${row.columns.join(', ')}, daily_calls, updated_at)
           VALUES (${row.columns.map(() => '?').join(', ')}, ?, ?)
           ON CONFLICT (${row.columns.join(', ')}) DO UPDATE SET daily_calls = excluded.daily_calls,
             updated_at = excluded.updated_at`,
          ...row.values,
          dailyCalls,
          Date.now(),
        );
      await this.db.audit(
        actor,
        channelId === null ? 'workspace.mcpLimit' : 'channel.mcpLimit',
        channelId === null ? teamId : `${teamId}/${channelId}`,
        { serverId, tool, previousCalls: previous, dailyCalls },
      );
    });
  }

  private callKey(body: Record<string, unknown>) {
    const { teamId, channelId, tool } = body;
    if (
      typeof teamId !== 'string' ||
      typeof channelId !== 'string' ||
      !channelId ||
      typeof tool !== 'string' ||
      !MCP_TOOL_NAME.test(tool)
    )
      throw new StoreError('expected teamId, channelId and tool');
    return { teamId, channelId, tool };
  }

  /**
   * Counts one call if it is under the channel's and the workspace's limit.
   * Settings transactions run one at a time, so parallel calls cannot share the
   * last free one.
   */
  async reserve(serverId: string, body: Record<string, unknown>): Promise<McpReservation> {
    const { teamId, channelId, tool } = this.callKey(body);
    return this.db.transaction(async () => {
      await this.requireScope(teamId, serverId, null);
      const now = Date.now();
      const day = utcDay(now);
      const used = await this.db.get(
        `SELECT COALESCE(SUM(calls), 0) AS workspace,
           COALESCE(SUM(CASE WHEN channel_id = ? THEN calls ELSE 0 END), 0) AS channel
         FROM mcp_usage WHERE team_id = ? AND server_id = ? AND tool = ? AND day = ?`,
        channelId,
        teamId,
        serverId,
        tool,
        day,
      );
      // The channel is named when both are used up, as with budgets.
      for (const scope of ['channel', 'workspace'] as const) {
        const dailyCalls = await this.limit(
          limitRow(teamId, serverId, scope === 'channel' ? channelId : null, tool),
        );
        if (dailyCalls !== null && Number(used![scope]) >= dailyCalls)
          return { refused: `limit_${scope}`, dailyCalls, day, resetsAt: resetsAt(now) };
      }
      await this.db.run(
        `INSERT INTO mcp_usage (team_id, channel_id, server_id, tool, day, calls) VALUES (?, ?, ?, ?, ?, 1)
         ON CONFLICT (team_id, server_id, tool, day, channel_id) DO UPDATE SET calls = mcp_usage.calls + 1`,
        teamId,
        channelId,
        serverId,
        tool,
        day,
      );
      return { refused: null, day, resetsAt: resetsAt(now) };
    });
  }

  /** Gives one reservation back on the day it was made. */
  async release(serverId: string, body: Record<string, unknown>): Promise<void> {
    const { teamId, channelId, tool } = this.callKey(body);
    if (typeof body.day !== 'string' || !UTC_DAY.test(body.day))
      throw new StoreError('expected the day of the reservation');
    await this.db.run(
      `UPDATE mcp_usage SET calls = calls - 1
       WHERE team_id = ? AND channel_id = ? AND server_id = ? AND tool = ? AND day = ? AND calls > 0`,
      teamId,
      channelId,
      serverId,
      tool,
      body.day,
    );
  }

  /** Deletes counts of UTC days older than 30 days. */
  async prune(now = Date.now()): Promise<void> {
    await this.db.run('DELETE FROM mcp_usage WHERE day < ?', utcDay(now - USAGE_DAYS * DAY_MS));
  }
}
