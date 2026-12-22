/** GENERATED from apps/agent/src/contracts/mcp-servers.ts. Run npm run generate:protocol. */
/** Public wire contract shared by settings, the runner and the MCP runtime. */
export const MCP_SERVER_ID = /^[a-f0-9]{24}$/;
export const MCP_SLUG = /^[a-z][a-z0-9-]{0,62}$/;
/** @public Settings and runtime wire contract, mirrored by generate:protocol. */
export const MCP_TOOL_NAME = /^[A-Za-z0-9._-]{1,128}$/;
export const MCP_DIGEST = /^[a-f0-9]{64}$/;
export const MCP_CHANNEL_LIMIT = 16;
/** @public Settings and runtime wire contract, mirrored by generate:protocol. */
export const MCP_SCHEMA_BYTES = 16_384;
/** @public Settings and runtime wire contract, mirrored by generate:protocol. */
export const MCP_CHANNEL_SCHEMA_BYTES = 131_072;
/** @public Settings and runtime wire contract, mirrored by generate:protocol. */
export const MCP_STATUS_BYTES = 524_288;
/** @public Settings wire contract, mirrored by generate:protocol. */
export const MAX_MCP_WHEN_TO_USE_CHARS = 300;

export interface AssignedMcpServer {
  id: string;
  slug: string;
  label: string;
  endpointDigest: string;
  endpointRevision: number;
  grantGeneration: number;
  ready: boolean;
  detail: string | null;
}

/** @public Settings and runtime wire contract, mirrored by generate:protocol. */
export interface McpServerConfig {
  id: string;
  teamId: string;
  slug: string;
  label: string;
  endpoint: string;
  endpointRevision: number;
  grantGeneration: number;
  configRevision: number;
  mode: 'custom' | 'auto';
  /** Exact names and the schema digests last approved for Custom. */
  allowed: { name: string; schemaHash: string }[];
  denied: string[];
  whenToUse?: Record<string, string>;
}

export function mcpWhenToUse(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const text = value.replace(/\s+/g, ' ').trim();
  return text && text.length <= MAX_MCP_WHEN_TO_USE_CHARS && !/\p{Cc}/u.test(text) ? text : null;
}

export interface McpInventoryTool {
  name: string;
  /** `name_blocked`: only the name looks mutating; Custom may select it, Auto never admits it. */
  classification: 'read_only' | 'unannotated' | 'name_blocked' | 'blocked';
  reason: string | null;
  schemaHash: string | null;
  inputSchemaBytes: number;
}

export const MCP_CHECKS = [
  'dns',
  'publicAddress',
  'tls',
  'initialize',
  'toolsList',
  'auth',
] as const;
export type McpCheckState = 'passed' | 'failed' | 'pending';
/** @public Settings and runtime wire contract, mirrored by generate:protocol. */
export interface McpServerStatus {
  configRevision: number;
  ready: boolean;
  detail: string | null;
  checks: Partial<Record<(typeof MCP_CHECKS)[number], McpCheckState>>;
  inventory: McpInventoryTool[];
}

export function validAssignedMcpServer(value: unknown): value is AssignedMcpServer {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const r = value as Record<string, unknown>;
  return (
    Object.keys(r).length === 8 &&
    typeof r.id === 'string' &&
    MCP_SERVER_ID.test(r.id) &&
    typeof r.slug === 'string' &&
    MCP_SLUG.test(r.slug) &&
    typeof r.label === 'string' &&
    r.label.length > 0 &&
    r.label.length <= 80 &&
    typeof r.endpointDigest === 'string' &&
    MCP_DIGEST.test(r.endpointDigest) &&
    Number.isSafeInteger(r.endpointRevision) &&
    Number(r.endpointRevision) > 0 &&
    Number.isSafeInteger(r.grantGeneration) &&
    Number(r.grantGeneration) > 0 &&
    typeof r.ready === 'boolean' &&
    (r.detail === null || (typeof r.detail === 'string' && r.detail.length <= 500))
  );
}

/** The settings service's answer to a reservation of one call; a refused one counted nothing. */
export type McpReservation = {
  /** The UTC day the call counts for. */
  day: string;
  resetsAt: string;
} & ({ refused: null } | { refused: 'limit_channel' | 'limit_workspace'; dailyCalls: number });
