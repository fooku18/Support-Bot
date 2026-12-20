/**
 * `native_agents.mcp_approvals`: one row per approval card of an expensive
 * MCP call, keyed by its run and tool call. The row freezes the call that the
 * requester approves; only the row is sent, never the resumed arguments.
 * `prepared` becomes `claimed` atomically before the call is sent, so a second
 * click or a replay finds the claim and never sends it again. A crash after
 * the claim leaves `claimed`. The runtime never deletes a row.
 */
import type { Pool } from 'pg';
import type { McpRunPin } from '../../application/bindings/mcp.js';

export interface McpApprovalRow {
  requester: string;
  pin: McpRunPin;
  tool: string;
  /** The exact JSON text of the arguments. */
  arguments: string;
  /** What the card shows of the server's answer. */
  estimate: string;
  outcome: 'prepared' | 'claimed' | 'completed' | 'failed' | 'uncertain';
  failure: string | null;
}

export interface McpApprovalKey {
  runId: string;
  toolCallId: string;
}

export type McpApprovalDb = Pick<Pool, 'query'>;

/**
 * Freezes the call before its card is shown. The same tool call executed
 * again keeps the first row, which is returned.
 */
export async function prepareMcpApproval(
  db: McpApprovalDb,
  key: McpApprovalKey,
  value: Pick<McpApprovalRow, 'requester' | 'pin' | 'tool' | 'arguments' | 'estimate'>,
): Promise<McpApprovalRow> {
  await db.query(
    `INSERT INTO native_agents.mcp_approvals
       (run_id, tool_call_id, requester, pin, tool, arguments, estimate)
     VALUES ($1,$2,$3,$4,$5,$6,$7) ON CONFLICT (run_id, tool_call_id) DO NOTHING`,
    [
      key.runId,
      key.toolCallId,
      value.requester,
      JSON.stringify(value.pin),
      value.tool,
      value.arguments,
      value.estimate,
    ],
  );
  const row = await readMcpApproval(db, key);
  if (!row) throw new Error('MCP approval record missing');
  return row;
}

export async function readMcpApproval(db: McpApprovalDb, key: McpApprovalKey) {
  return (
    await db.query<McpApprovalRow>(
      'SELECT * FROM native_agents.mcp_approvals WHERE run_id=$1 AND tool_call_id=$2',
      [key.runId, key.toolCallId],
    )
  ).rows[0];
}

/** Moves a row on from exactly the outcome `from`. False: another execution did. */
export async function settleMcpApproval(
  db: McpApprovalDb,
  key: McpApprovalKey,
  from: 'prepared' | 'claimed',
  outcome: 'claimed' | 'completed' | 'uncertain' | { failed: string },
): Promise<boolean> {
  const failure = typeof outcome === 'object' ? outcome.failed : null;
  const settled = await db.query(
    `UPDATE native_agents.mcp_approvals SET outcome=$4, failure=$5, updated_at=now()
     WHERE run_id=$1 AND tool_call_id=$2 AND outcome=$3`,
    [key.runId, key.toolCallId, from, failure === null ? outcome : 'failed', failure],
  );
  return settled.rowCount === 1;
}
