import { createHash } from 'node:crypto';
import {
  MAX_CONTEXT_TOKENS,
  MIN_CONTEXT_TOKENS,
  isModelRoute,
  validModelKey,
  validOutputCap,
  type ModelEffort,
  type ResolvedModel,
} from '../../contracts/model-catalog.js';
import type { CompiledSkill } from '../../contracts/skills.js';
import {
  parseCoordinatorAdminDocument,
  type CoordinatorAdminDocument,
} from '../../contracts/admin-document.js';

/** Deployment-owned settings are distinct from the admin's source identity. */
export interface CoordinatorDeploymentConfig {
  modelPolicy: { defaultKey: string; models: ResolvedModel[] };
  admission: { global: number; perThread: number };
  execution: { maxInferenceInvocations: number };
}
/** Complete trusted snapshot. sourceJson preserves the admin's wire key order
 * across JSONB storage. Never reconstruct the source from a JSONB object. */
export interface CoordinatorConfig extends CoordinatorDeploymentConfig {
  version: number;
  hash: string;
  sourceJson: string;
}
export function coordinatorAdminSnapshot(input: CoordinatorConfig) {
  if (typeof input?.sourceJson !== 'string' || Buffer.byteLength(input.sourceJson) > 1024 * 1024)
    throw new Error('invalid admin source');
  return parseCoordinatorAdminDocument(JSON.parse(input.sourceJson));
}
export function deriveCoordinatorConfig(
  document: CoordinatorAdminDocument,
  deployment: CoordinatorDeploymentConfig,
): CoordinatorConfig {
  const snapshot = parseCoordinatorAdminDocument(document);
  const input = {
    version: snapshot.document.version,
    sourceJson: snapshot.sourceJson,
    ...deployment,
  };
  return validateCoordinatorConfig({ ...input, hash: coordinatorConfigHash(input) });
}
export function coordinatorConfigHash(input: Omit<CoordinatorConfig, 'hash'>): string {
  return createHash('sha256')
    .update(
      JSON.stringify({
        version: input.version,
        sourceJson: input.sourceJson,
        modelPolicy: {
          defaultKey: input.modelPolicy.defaultKey,
          models: input.modelPolicy.models.map(
            ({
              key,
              model,
              label,
              route,
              connection,
              webSearch,
              contextTokens,
              maxOutputTokens,
            }) => ({
              key,
              model,
              label,
              route,
              connection,
              webSearch,
              contextTokens,
              maxOutputTokens,
            }),
          ),
        },
        admission: { global: input.admission.global, perThread: input.admission.perThread },
        execution: { maxInferenceInvocations: input.execution.maxInferenceInvocations },
      }),
    )
    .digest('hex');
}
export function validateCoordinatorConfig(input: CoordinatorConfig): CoordinatorConfig {
  if (
    !input ||
    Object.keys(input).sort().join(',') !==
      'admission,execution,hash,modelPolicy,sourceJson,version' ||
    !Number.isSafeInteger(input.version) ||
    input.version < 1
  )
    throw new Error('invalid config version or sections');
  const snapshot = coordinatorAdminSnapshot(input);
  if (snapshot.document.version !== input.version) throw new Error('admin version mismatch');
  if (
    Object.keys(input.modelPolicy ?? {})
      .sort()
      .join(',') !== 'defaultKey,models' ||
    Object.keys(input.admission ?? {})
      .sort()
      .join(',') !== 'global,perThread'
  )
    throw new Error('invalid deployment sections');
  if (
    Object.keys(input.execution ?? {}).join(',') !== 'maxInferenceInvocations' ||
    !Number.isSafeInteger(input.execution?.maxInferenceInvocations) ||
    input.execution.maxInferenceInvocations < 1 ||
    input.execution.maxInferenceInvocations > 10
  )
    throw new Error('invalid execution limits');
  const models = input.modelPolicy?.models;
  if (
    !Array.isArray(models) ||
    !models.length ||
    models.length > 16 ||
    new Set(models.map((m) => m.key)).size !== models.length ||
    !models.some((m) => m.key === input.modelPolicy.defaultKey) ||
    models.some(
      (m) =>
        !m ||
        Object.keys(m)
          .filter((name) => name !== 'label' && name !== 'maxOutputTokens')
          .sort()
          .join(',') !== 'connection,contextTokens,key,model,route,webSearch' ||
        (m.label !== undefined && typeof m.label !== 'string') ||
        (Object.hasOwn(m, 'maxOutputTokens') && !validOutputCap(m.maxOutputTokens)) ||
        !validModelKey(m.key) ||
        !isModelRoute(m.route) ||
        typeof m.model !== 'string' ||
        typeof m.connection !== 'string' ||
        typeof m.webSearch !== 'boolean' ||
        !Number.isSafeInteger(m.contextTokens) ||
        m.contextTokens < MIN_CONTEXT_TOKENS ||
        m.contextTokens > MAX_CONTEXT_TOKENS,
    )
  )
    throw new Error('invalid model policy');
  if (
    ![input.admission?.global, input.admission?.perThread].every(
      (n) => Number.isSafeInteger(n) && n > 0 && n <= 10000,
    )
  )
    throw new Error('invalid admission limits');
  if (input.hash !== coordinatorConfigHash(input)) throw new Error('config hash mismatch');
  return structuredClone(input);
}

/** Historical settings of one logical run. Current authorization is always
 * re-evaluated from coordinatorAdminSnapshot(currentConfig).policySource. */
export interface CoordinatorRunConfiguration {
  config: { version: number; hash: string; adminHash: string };
  tools: import('../../contracts/dto.js').ChannelToolDto[];
  skills: CompiledSkill[];
  /** Runtime-owned logical-run session pin, populated by the first session ACK. */
  nativeSession?: { id: string; resumed: boolean };
  channel: {
    name: string | null;
    modelKey: string | null;
    codingModelKey: string | null;
    planningModelKey: string | null;
    effort: ModelEffort | null;
    workspacePrompt: string | null;
    systemPrompt: string | null;
    autoReplies: boolean;
    newThreads: boolean;
    crossPost: boolean;
  };
  maxInferenceInvocations: number;
}
export function coordinatorRunConfiguration(
  config: CoordinatorConfig,
  teamId: string,
  channelId: string,
): CoordinatorRunConfiguration {
  const snapshot = coordinatorAdminSnapshot(config).document;
  const channel = snapshot.toolAssignments.find(
    (c) => c.teamId === teamId && c.channelId === channelId,
  );
  const skillsById = new Map(snapshot.skills.map((skill) => [skill.id, skill]));
  const skills = (channel?.skillIds ?? [])
    .map((id) => skillsById.get(id))
    .filter((skill): skill is CompiledSkill => skill !== undefined)
    .sort((a, b) => a.slug.localeCompare(b.slug));
  return {
    config: { version: config.version, hash: config.hash, adminHash: snapshot.hash },
    channel: {
      name: channel?.channelName ?? null,
      modelKey: channel?.modelKey ?? null,
      codingModelKey: channel?.codingModelKey ?? null,
      planningModelKey: channel?.planningModelKey ?? null,
      effort: (channel?.effort ?? null) as ModelEffort | null,
      workspacePrompt: channel?.workspacePrompt ?? null,
      systemPrompt: channel?.systemPrompt ?? null,
      autoReplies: channel?.autoReplies ?? false,
      newThreads: channel?.newThreads ?? false,
      crossPost: channel?.crossPost ?? false,
    },
    tools: structuredClone(channel?.tools ?? []),
    skills: structuredClone(skills),
    maxInferenceInvocations: config.execution.maxInferenceInvocations,
  };
}

export type RunPhase = 'answer' | 'planning' | 'coding';

export function resolveChannelModel(
  config: CoordinatorConfig,
  {
    teamId,
    channelId,
    phase = 'answer',
    boost,
  }: {
    teamId: string;
    channelId: string;
    phase?: RunPhase;
    boost?: { key: string; effort?: ModelEffort };
  },
): ResolvedModel | undefined {
  const { channel } = coordinatorRunConfiguration(config, teamId, channelId);
  const roles =
    phase === 'coding'
      ? [channel.codingModelKey, channel.planningModelKey]
      : phase === 'planning'
        ? [channel.planningModelKey, channel.codingModelKey]
        : [];
  const role = roles.find((key) => key !== null);
  const key = role ?? boost?.key ?? channel.modelKey ?? config.modelPolicy.defaultKey;
  const model = config.modelPolicy.models.find((entry) => entry.key === key);
  const effort = (role === undefined ? boost?.effort : undefined) ?? channel.effort;
  return model && effort ? { ...model, effort } : model;
}
