import { createHash } from 'node:crypto';
import type { McpInventoryTool, McpServerStatus } from './generated/mcp-servers.js';

export function hasInventory(report: McpServerStatus) {
  return report.ready || report.checks.toolsList === 'passed' || report.inventory.length > 0;
}

export function inventoryNames(inventory: McpInventoryTool[]) {
  return [...new Set(inventory.map((tool) => tool.name))].sort();
}

export function inventoryFingerprint(inventory: McpInventoryTool[]) {
  return createHash('sha256')
    .update(JSON.stringify(inventory.map((tool) => JSON.stringify(tool)).sort()))
    .digest('hex');
}
