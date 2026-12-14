import { expect, it } from 'vitest';
import { bodyLimit } from '../src/app.js';
import { MAX_COST_BODY_BYTES } from '../src/costs.js';
import { MCP_STATUS_BYTES } from '../src/generated/mcp-servers.js';
import { SKILL_WRITE_BODY_BYTES } from '../src/generated/skills.js';

const MCP = 'a'.repeat(24);
const SKILL = `sk-${'b'.repeat(16)}`;

it.each([
  ['POST', '/internal/costs', MAX_COST_BODY_BYTES],
  ['POST', '/internal/costs/', 64 * 1024],
  ['POST', `/internal/mcp-servers/${MCP}/status`, MCP_STATUS_BYTES],
  ['PUT', `/internal/mcp-servers/${MCP}/status/`, MCP_STATUS_BYTES],
  ['POST', `/workspaces/T0123456789/mcp-servers/${MCP}/permissions`, 2 * 1024 * 1024],
  ['PATCH', `/workspaces/T0123456789/mcp-servers/${MCP}/permissions`, 64 * 1024],
  ['PATCH', `/api/installations/T0123456789/mcp-servers/${MCP}`, 512 * 1024],
  ['POST', `/api/installations/T0123456789/mcp-servers/${MCP}`, 64 * 1024],
  ['POST', '/workspaces/T0123456789/skills', SKILL_WRITE_BODY_BYTES],
  ['POST', `/workspaces/T0123456789/skills/${SKILL}/`, SKILL_WRITE_BODY_BYTES],
  ['POST', '/api/installations/T0123456789/skills', SKILL_WRITE_BODY_BYTES],
  ['PATCH', `/api/installations/T0123456789/skills/${SKILL}`, SKILL_WRITE_BODY_BYTES],
  ['PATCH', '/api/installations/T0123456789/skills', 64 * 1024],
  ['POST', '/workspaces/T0123456789/settings', 64 * 1024],
])('%s %s reads at most %i bytes', (method, path, bytes) => {
  expect(bodyLimit(method, path)).toBe(bytes);
});
