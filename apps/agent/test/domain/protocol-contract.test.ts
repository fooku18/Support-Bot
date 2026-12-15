import { describe, expect, it } from 'vitest';
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const AGENT_PACKAGE_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const REPO_ROOT = path.resolve(AGENT_PACKAGE_DIR, '../..');

const CONTRACT_CONSUMERS = {
  'apps/slack/src/intake.ts': '../../agent/src/contracts/dto.js',
  'apps/slack/src/slackclient.ts': '../../agent/src/domain/delivery/metadata.js',
};

function canonicalDtoNames(): string[] {
  const dto = readFileSync(path.join(AGENT_PACKAGE_DIR, 'src/contracts/dto.ts'), 'utf8');
  const names: string[] = [];
  for (const match of dto.matchAll(/^export (?:interface|type) (\w+)/gm)) {
    names.push(match[1] as string);
  }
  return names;
}

describe('shared protocol contract', () => {
  it('uses the agent contracts in the Slack adapter', () => {
    for (const name of canonicalDtoNames()) {
      for (const client of Object.keys(CONTRACT_CONSUMERS)) {
        const content = readFileSync(path.join(REPO_ROOT, client), 'utf8');
        const declaration = new RegExp(`^export\\s+(?:interface|type)\\s+${name}\\b`, 'm');
        expect(declaration.test(content), `${client} must not redeclare ${name}`).toBe(false);
      }
    }
    for (const [client, contract] of Object.entries(CONTRACT_CONSUMERS)) {
      const content = readFileSync(path.join(REPO_ROOT, client), 'utf8');
      expect(content).toContain(`from '${contract}';`);
    }
    // No hand copy of the message content contract.
    expect(existsSync(path.join(REPO_ROOT, 'apps/slack/src/message-content.ts'))).toBe(false);
  });
});
