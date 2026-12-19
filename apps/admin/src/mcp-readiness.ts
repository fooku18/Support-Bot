import type { McpServerStatus } from './generated/mcp-servers.js';

const FAILURE_MESSAGES = new Map([
  ['forbidden_scope', 'Insufficient MCP permission scope'],
  ['invalid_auth', 'Authentication failed'],
  ['token_unavailable', 'Token endpoint unavailable'],
  ['dns', 'DNS lookup failed'],
  ['publicAddress', 'Endpoint resolves to a denied network'],
  ['mesh_routed', 'Endpoint routed by the cluster mesh'],
  ['tls', 'TLS verification failed'],
  ['initialize', 'Initialization failed'],
  ['toolsList', 'Tool discovery failed'],
]);

export const MCP_CAPACITY_DETAIL = 'Channel MCP input schemas exceed 131072 bytes';
const pending = 'waiting for discovery',
  unavailable = 'MCP server unavailable';
export const longestMcpDetail = [
  MCP_CAPACITY_DETAIL,
  pending,
  unavailable,
  ...FAILURE_MESSAGES.values(),
].reduce((a, b) =>
  Buffer.byteLength(JSON.stringify(a)) >= Buffer.byteLength(JSON.stringify(b)) ? a : b,
);
export function readinessMessage(report: McpServerStatus | null) {
  if (!report) return pending;
  if (report.ready) return null;
  return FAILURE_MESSAGES.get(report.detail ?? '') ?? unavailable;
}
