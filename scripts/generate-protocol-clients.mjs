#!/usr/bin/env node
/** Generate self-contained admin and egress contracts from the agent package.
 * Their images build with `tsc` and copy only their own sources; the Slack
 * adapter and the CLI runtime import apps/agent/src directly. */
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { transformSync } from 'esbuild';
import { format } from 'prettier';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const CHECK = process.argv.includes('--check');

async function main() {
  const policySource = readFileSync(
    path.join(REPO_ROOT, 'apps/agent/src/domain/authorization/policy.ts'),
    'utf8',
  );
  const policyMirror =
    '/**\n' +
    ' * GENERATED verbatim from apps/agent/src/domain/authorization/policy.ts — do not\n' +
    ' * hand-edit. Regenerate with:\n' +
    ' *\n' +
    ' *   npm run generate:protocol\n' +
    ' */\n\n' +
    policySource;
  const toolKindsSource = readFileSync(
    path.join(REPO_ROOT, 'apps/agent/src/contracts/tool-kinds.ts'),
    'utf8',
  );
  const toolKindsMirror =
    '/**\n' +
    ' * GENERATED verbatim from apps/agent/src/contracts/tool-kinds.ts — do not hand-edit.\n' +
    ' * Regenerate with:\n' +
    ' *\n' +
    ' *   npm run generate:protocol\n' +
    ' */\n\n' +
    toolKindsSource;
  const commandSource = readFileSync(
    path.join(REPO_ROOT, 'apps/agent/src/contracts/channel-commands.ts'),
    'utf8',
  );
  const commandMirror =
    '/** GENERATED from apps/agent/src/contracts/channel-commands.ts; run npm run generate:protocol. */\n' +
    commandSource;
  const modelCatalogSource = readFileSync(
    path.join(REPO_ROOT, 'apps/agent/src/contracts/model-catalog.ts'),
    'utf8',
  );
  const modelCatalogHeader =
    '/** GENERATED from apps/agent/src/contracts/model-catalog.ts. Run npm run generate:protocol. */\n';
  const formatJavascript = (source) =>
    format(transformSync(source, { loader: 'ts', format: 'esm' }).code, {
      parser: 'babel',
      singleQuote: true,
      printWidth: 100,
    });
  const citationSource = 'apps/agent/src/contracts/markdown-citation.ts';
  const citationMirror =
    `/** GENERATED from ${citationSource}. Run npm run generate:protocol. */\n` +
    (await formatJavascript(readFileSync(path.join(REPO_ROOT, citationSource), 'utf8')));
  const addressContract = 'apps/agent/src/contracts/model-address.ts';
  const mcpContract = 'apps/agent/src/contracts/mcp-servers.ts';
  const skillsContract = 'apps/agent/src/contracts/skills.ts';
  const feedbackContract = 'apps/agent/src/contracts/answer-feedback.ts';
  const routingSource = 'apps/agent/src/infrastructure/outbound-routing.ts';
  const mirrors = [
    [
      'apps/admin/src/generated/outbound-routing.ts',
      `/** GENERATED from ${routingSource}. Run npm run generate:protocol. */\n` +
        readFileSync(path.join(REPO_ROOT, routingSource), 'utf8'),
    ],
    [
      'apps/admin/src/generated/answer-feedback.ts',
      `/** GENERATED from ${feedbackContract}. Run npm run generate:protocol. */\n` +
        readFileSync(path.join(REPO_ROOT, feedbackContract), 'utf8'),
    ],
    [
      'apps/admin/src/generated/mcp-servers.ts',
      `/** GENERATED from ${mcpContract}. Run npm run generate:protocol. */\n` +
        readFileSync(path.join(REPO_ROOT, mcpContract), 'utf8'),
    ],
    [
      'apps/admin/src/generated/skills.ts',
      `/** GENERATED from ${skillsContract}. Run npm run generate:protocol. */\n` +
        readFileSync(path.join(REPO_ROOT, skillsContract), 'utf8'),
    ],
    [
      'apps/egress/src/generated/model-address.ts',
      `/** GENERATED from ${addressContract}. Run npm run generate:protocol. */\n` +
        readFileSync(path.join(REPO_ROOT, addressContract), 'utf8'),
    ],
    ...['apps/admin', 'apps/egress'].map((pkg) => [
      `${pkg}/src/generated/model-catalog.ts`,
      modelCatalogHeader + modelCatalogSource,
    ]),
    [
      'deploy/lib/model-catalog.mjs',
      modelCatalogHeader + (await formatJavascript(modelCatalogSource)),
    ],
    ['tests/live/markdown-citation.mjs', citationMirror],
    [
      'apps/admin/src/generated/migration-status.ts',
      '/** GENERATED from apps/agent/src/contracts/migration-status.ts; run npm run generate:protocol. */\n' +
        readFileSync(path.join(REPO_ROOT, 'apps/agent/src/contracts/migration-status.ts'), 'utf8'),
    ],
    ['apps/admin/src/generated/channel-commands.ts', commandMirror],
    ['apps/admin/src/generated/authorization-policy.ts', policyMirror],
    ['apps/admin/src/generated/tool-kinds.ts', toolKindsMirror],
  ];

  let drifted = [];
  for (const [target, expected] of mirrors) {
    const file = path.join(REPO_ROOT, target);
    let current;
    try {
      current = readFileSync(file, 'utf8');
    } catch {
      current = null;
    }
    if (current !== expected) {
      drifted.push(target);
      if (!CHECK) {
        mkdirSync(path.dirname(file), { recursive: true });
        writeFileSync(file, expected);
      }
    }
  }
  if (CHECK && drifted.length > 0) {
    console.error(`protocol mirrors drifted: ${drifted.join(', ')}`);
    console.error('run `npm run generate:protocol` and commit the result.');
    process.exit(1);
  }
  if (!CHECK) {
    console.log(`generated ${mirrors.length} protocol mirrors.`);
  } else {
    console.log('protocol mirrors up to date.');
  }
}

main();
