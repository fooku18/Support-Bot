import { isIP } from 'node:net';
import {
  MCP_CHECKS,
  MCP_DIGEST,
  MCP_SCHEMA_BYTES,
  MCP_STATUS_BYTES,
  MAX_MCP_WHEN_TO_USE_CHARS,
  MCP_TOOL_NAME,
  mcpWhenToUse,
  type McpInventoryTool,
  type McpServerStatus,
} from './generated/mcp-servers.js';
import { StoreError } from './store.js';

export function mcpText(value: unknown, field: string, limit: number): string {
  if (
    typeof value !== 'string' ||
    !value.trim() ||
    value.length > limit ||
    // eslint-disable-next-line no-control-regex
    /[\x00-\x1f\x7f]/.test(value)
  )
    throw new StoreError(`invalid ${field}`);
  return value;
}

export function endpointUrl(value: unknown): string {
  const raw = mcpText(value, 'endpoint', 2048);
  const url = URL.canParse(raw) ? new URL(raw) : null;
  if (
    !url ||
    !/^https:\/\//i.test(raw) ||
    /[\\\s?#]/.test(raw) ||
    raw.split('/')[2]?.includes('@') ||
    url.protocol !== 'https:' ||
    url.port ||
    url.username ||
    url.password ||
    !/^(?:[a-z0-9](?:[a-z0-9-]*[a-z0-9])?\.)+[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$/.test(url.hostname) ||
    isIP(url.hostname) ||
    /\.(?:localhost|local|internal|localdomain|svc|lan|home|corp|arpa)$/.test(url.hostname)
  )
    throw new StoreError(
      'endpoint must be a public HTTPS host on port 443 with no credentials, query or fragment',
    );
  return url.href;
}

export function bearerValue(value: unknown): string {
  if (typeof value !== 'string' || value.length < 16 || /\s/.test(value))
    throw new StoreError('Bearer token must contain at least 16 characters and no whitespace');
  if (!/^[A-Za-z0-9._~+/-]+=*$/.test(value) || value.length > 8192)
    throw new StoreError('a Bearer token is required');
  return value;
}

/** The token request may only go where the MCP requests go. */
export function tokenUrl(value: unknown, endpoint: string): string {
  let url;
  try {
    url = endpointUrl(value);
  } catch {
    throw new StoreError('token URL must be an HTTPS URL with no credentials, query or fragment');
  }
  if (new URL(url).origin !== new URL(endpoint).origin)
    throw new StoreError('token URL must have the same host as the endpoint');
  return url;
}

export function clientIdValue(value: unknown): string {
  if (typeof value !== 'string' || !/^[\x21-\x7e]{1,512}$/.test(value))
    throw new StoreError('client ID must contain 1 to 512 characters and no whitespace');
  return value;
}

export function clientSecretValue(value: unknown): string {
  if (typeof value !== 'string' || !/^[\x21-\x7e]{16,1024}$/.test(value))
    throw new StoreError('client secret must contain 16 to 1024 characters and no whitespace');
  return value;
}

export const MCP_SELECTION_LIMIT = 1000;

export function exactNames(value: unknown): string[] {
  if (
    !Array.isArray(value) ||
    value.length > MCP_SELECTION_LIMIT ||
    !value.every((n): n is string => typeof n === 'string' && MCP_TOOL_NAME.test(n)) ||
    new Set(value).size !== value.length
  )
    throw new StoreError('invalid tool selection');
  return [...value].sort();
}

export function whenToUseTexts(value: unknown): Record<string, string> {
  if (!value || typeof value !== 'object' || Array.isArray(value))
    throw new StoreError('whenToUse must map tool names to texts');
  const given = new Map(Object.entries(value));
  return Object.fromEntries(
    exactNames([...given.keys()]).map((name) => {
      const text = mcpWhenToUse(given.get(name));
      if (text === null)
        throw new StoreError(
          `"When to use" of ${name} must be 1 to ${MAX_MCP_WHEN_TO_USE_CHARS} characters without control characters`,
        );
      return [name, text];
    }),
  );
}

function object(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value))
    throw new StoreError('invalid discovery report');
  return value as Record<string, unknown>;
}

/** Bind each approval to the definition the administrator actually reviewed. */
export function approvedTools(value: unknown, inventory: McpInventoryTool[]) {
  if (!Array.isArray(value) || value.length > MCP_SELECTION_LIMIT)
    throw new StoreError('invalid tool selection');
  const current = new Map(inventory.map((tool) => [tool.name, tool]));
  const pins = value.map((raw) => {
    const { name, schemaHash } = object(raw);
    if (typeof name !== 'string' || typeof schemaHash !== 'string' || !MCP_DIGEST.test(schemaHash))
      throw new StoreError('expected reviewed tool names and schema hashes');
    const tool = current.get(name);
    if (!tool || tool.classification === 'blocked' || tool.schemaHash !== schemaHash)
      throw new StoreError('tool changed or is unavailable; review permissions again', 409);
    return { name, schemaHash };
  });
  exactNames(pins.map((pin) => pin.name));
  return pins.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
}

function scrub(value: unknown, credential?: string): unknown {
  if (typeof value === 'string' && credential) value = value.replaceAll(credential, '[redacted]');
  return typeof value === 'string'
    ? value
        .replace(/authorization\s*:[^\r\n]*/gi, '[redacted]')
        .replace(/\bbearer\s+[^\s,;]+/gi, '[redacted]')
    : value;
}

const BLOCKED_REASONS = new Set([
  'credential_echo',
  'invalid_name',
  'duplicate',
  'invalid_schema',
  'schema_too_large',
  'requires_task_execution',
  'destructive',
  'mutating',
  'requires_confirmed',
  'not_allowed',
]);
const CLASSIFICATIONS = ['read_only', 'unannotated', 'name_blocked', 'blocked'] as const;
function inventoryTool(raw: unknown, credential?: string): McpInventoryTool {
  const t = object(raw);
  const name = mcpText(scrub(t.name, credential), 'inventory name', 128);
  const size = t.inputSchemaBytes;
  const classification = CLASSIFICATIONS.find((value) => value === t.classification);
  if (typeof size !== 'number' || !Number.isSafeInteger(size) || size < 0 || !classification)
    throw new StoreError('invalid tool inventory');
  const echo =
    credential &&
    [t.name, t.reason, t.schemaHash].some((v) => typeof v === 'string' && v.includes(credential));
  if (echo || classification === 'blocked')
    return {
      name,
      classification: 'blocked',
      reason: echo
        ? 'credential_echo'
        : typeof t.reason === 'string' && BLOCKED_REASONS.has(t.reason)
          ? t.reason
          : 'blocked',
      schemaHash: null,
      inputSchemaBytes: size,
    };
  if (
    !MCP_TOOL_NAME.test(name) ||
    typeof t.schemaHash !== 'string' ||
    !MCP_DIGEST.test(t.schemaHash) ||
    size === 0 ||
    size > MCP_SCHEMA_BYTES
  )
    throw new StoreError('invalid selectable tool or input schema exceeds 16384 bytes');
  return {
    name,
    classification,
    reason: null,
    schemaHash: t.schemaHash,
    inputSchemaBytes: size,
  };
}

/** Persist only the bounded summary fields. Upstream schemas and call content stay in the runtime. */
export function parseMcpStatus(raw: Record<string, unknown>, credential?: string): McpServerStatus {
  if (Buffer.byteLength(JSON.stringify(raw)) > MCP_STATUS_BYTES)
    throw new StoreError('MCP status exceeds 512 KB', 413);
  if (
    !Number.isSafeInteger(raw.configRevision) ||
    Number(raw.configRevision) < 1 ||
    typeof raw.ready !== 'boolean' ||
    !Array.isArray(raw.inventory) ||
    raw.inventory.length > 1000
  )
    throw new StoreError('invalid discovery report');
  const checks: McpServerStatus['checks'] = {};
  for (const [key, state] of Object.entries(object(raw.checks))) {
    if (
      !MCP_CHECKS.some((k) => k === key) ||
      (state !== 'passed' && state !== 'failed' && state !== 'pending')
    )
      throw new StoreError('invalid discovery check');
    checks[key as keyof typeof checks] = state;
  }
  const inventory = raw.inventory.map((t) => inventoryTool(t, credential));
  const seen = new Map<string, boolean>();
  for (const tool of inventory) {
    const selectable = tool.classification !== 'blocked';
    if (seen.has(tool.name) && (selectable || seen.get(tool.name)))
      throw new StoreError('duplicate selectable tool');
    seen.set(tool.name, selectable);
  }
  return {
    configRevision: Number(raw.configRevision),
    ready: raw.ready,
    detail:
      raw.detail === null ? null : mcpText(scrub(raw.detail, credential), 'readiness detail', 500),
    checks,
    inventory,
  };
}
