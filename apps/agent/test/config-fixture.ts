import { createHash } from 'node:crypto';
import {
  compileDocument,
  type CompiledDocument,
  type CompileRows,
  type InstallationRow,
} from '../../admin/src/compile.js';
import type { ResolvedModel } from '../src/contracts/model-catalog.js';
import { deriveCoordinatorConfig } from '../src/application/configuration/config.js';
import { testSelection } from './model-fixture.js';

export interface TestConfigOptions extends Partial<CompileRows> {
  version?: number;
  teamId?: string;
  channelId?: string;
  enabled?: boolean;
  installation?: Partial<InstallationRow>;
  models?: [ResolvedModel, ...ResolvedModel[]];
  admission?: { global: number; perThread: number };
  maxInferenceInvocations?: number;
}

export function testConfig({
  version = 1,
  teamId = 'TTEAM',
  channelId = 'CCHAN',
  enabled = true,
  installation = {},
  models = [testSelection('test', 'synthetic')],
  admission = { global: 1, perThread: 1 },
  maxInferenceInvocations = 3,
  ...rows
}: TestConfigOptions = {}) {
  return deriveCoordinatorConfig(
    compileDocument(version, {
      installations: [
        {
          teamId,
          teamName: 'Synthetic',
          botUserId: 'UBOT',
          botId: 'BBOT',
          trustedBotSenders: [],
          ...installation,
        },
      ],
      channels: [{ teamId, channelId, enabled }],
      ...rows,
    }),
    {
      modelPolicy: { defaultKey: models[0].key, models },
      admission,
      execution: { maxInferenceInvocations },
    },
  );
}

export function rehash(input: CompiledDocument): CompiledDocument {
  const { version, installations, authorizationPolicy, toolAssignments, skills } = input;
  const body = { version, installations, authorizationPolicy, toolAssignments, skills };
  return { ...body, hash: createHash('sha256').update(JSON.stringify(body)).digest('hex') };
}
