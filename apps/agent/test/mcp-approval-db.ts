import type { McpApprovalRow } from '../src/infrastructure/storage/mcp-approvals.js';

/** The mcp_approvals table, answering the three statements the store sends. */
export function fakeApprovalDb() {
  const rows = new Map<string, McpApprovalRow>();
  const query = async (sql: string, params: unknown[] = []) => {
    const key = `${params[0]}/${params[1]}`;
    const row = rows.get(key);
    if (sql.startsWith('INSERT')) {
      if (!row)
        rows.set(key, {
          requester: params[2] as string,
          pin: JSON.parse(params[3] as string),
          tool: params[4] as string,
          arguments: params[5] as string,
          estimate: params[6] as string,
          outcome: 'prepared',
          failure: null,
        });
      return { rows: [], rowCount: row ? 0 : 1 };
    }
    if (sql.startsWith('SELECT')) return { rows: row ? [{ ...row }] : [], rowCount: row ? 1 : 0 };
    if (row?.outcome !== params[2]) return { rows: [], rowCount: 0 };
    row!.outcome = params[3] as McpApprovalRow['outcome'];
    row!.failure = params[4] as string | null;
    return { rows: [], rowCount: 1 };
  };
  return { rows, db: { query } as never };
}
