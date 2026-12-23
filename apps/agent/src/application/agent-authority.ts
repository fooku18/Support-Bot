import { fixRunSlug } from '../domain/publication/ci-watch.js';
import { modelConversationIdentity } from '../contracts/model-catalog.js';
import { effectiveSkillsDigest } from '../contracts/skills.js';
import type { IntakeRequest } from '../contracts/dto.js';
import {
  evaluateAuthorization,
  parseAuthorizationPolicy,
  type AuthorizationAction,
} from '../domain/authorization/policy.js';
import { acceptedOriginAllowed } from '../domain/authorization/trusted-intake.js';
import { NATIVE_INPUT_VERSION, type NativeInputIdentity } from '../domain/files/native-inputs.js';
import { NATIVE_AGENT_VERSION } from '../mastra/agents/coding.js';
import {
  coordinatorAdminSnapshot,
  coordinatorRunConfiguration,
  resolveChannelModel,
  type CoordinatorConfig,
} from './configuration/config.js';
import type { IdentityRow, NativeAgentInput, NativeAgentOptions } from './agent-options.js';
import { digest, fail } from './agent-support.js';
import { CoordinatorError } from './errors.js';
import { MENTION_RUN, nativeInstructions } from './instructions.js';
import { composeInstructions } from './instruction-tiers.js';
import type { createNativeAgentStorage } from '../infrastructure/storage/agent-storage.js';

/** Shared eligibility predicate for skills across instruction composition, hashing, epoch rotation and tool registration. */
export function skillsEligible(identity: Pick<NativeAgentInput, 'mention' | 'eventId'>): boolean {
  return !identity.mention && fixRunSlug(identity.eventId) === null;
}

/** Current owner, policy and original input provenance, rechecked at effect boundaries. */
export function createNativeAgentAuthority(
  options: NativeAgentOptions,
  receipts: ReturnType<typeof createNativeAgentStorage>,
) {
  const { stopped, inputReceipts, answerPolicy } = receipts;
  async function authorize(
    row: IdentityRow,
    action: AuthorizationAction,
    capability?: string,
    admission = false,
    externalAuthority = true,
    step = false,
  ) {
    const currentOwner = (
      await options.pool.query('SELECT owner FROM native_agents.tasks WHERE task_key=$1', [
        row.task_key,
      ])
    ).rows[0];
    if (!admission && currentOwner?.owner !== row.owner) fail('stale_owner');
    const cfg = await options.configuration();
    const { document, policySource } = coordinatorAdminSnapshot(cfg);
    const i = row.accepted;
    const task = { installation_id: i.installationId, team_id: i.teamId, channel_id: i.channelId };
    if (
      !acceptedOriginAllowed(document, task, {
        authorKind: i.authorBotId ? 'bot' : 'human',
        userId: i.userId,
        botId: i.authorBotId ?? null,
      })
    )
      fail('origin_revoked');
    const decision = evaluateAuthorization(parseAuthorizationPolicy(policySource), {
      workspace: i.teamId,
      channel: i.channelId,
      action,
      ...(capability && capability !== 'gitlab'
        ? { resourceType: 'tool' as const, resourceId: capability }
        : {}),
    });
    if (!decision.allowed) fail('authorization_revoked');
    if (externalAuthority) await options.authority?.(i, step);
    if (capability) {
      const tool = coordinatorRunConfiguration(cfg, i.teamId, i.channelId).tools.find(
        (t) => t.kind === capability && t.ready,
      );
      if (!tool) fail('service_unavailable');
    }
    return cfg;
  }
  async function authorizeSkill(
    row: IdentityRow,
    skillId: string,
    admission = false,
    externalAuthority = true,
    step = false,
  ) {
    const currentOwner = (
      await options.pool.query('SELECT owner FROM native_agents.tasks WHERE task_key=$1', [
        row.task_key,
      ])
    ).rows[0];
    if (!admission && currentOwner?.owner !== row.owner) fail('stale_owner');
    const cfg = await options.configuration();
    const { document, policySource } = coordinatorAdminSnapshot(cfg);
    const i = row.accepted;
    const task = { installation_id: i.installationId, team_id: i.teamId, channel_id: i.channelId };
    if (
      !acceptedOriginAllowed(document, task, {
        authorKind: i.authorBotId ? 'bot' : 'human',
        userId: i.userId,
        botId: i.authorBotId ?? null,
      })
    )
      fail('origin_revoked');
    const decision = evaluateAuthorization(parseAuthorizationPolicy(policySource), {
      workspace: i.teamId,
      channel: i.channelId,
      action: 'skill.use',
      resourceType: 'skill',
      resourceId: skillId,
    });
    if (!decision.allowed) fail('authorization_revoked');
    if (externalAuthority) await options.authority?.(i, step);
    return cfg;
  }
  async function definition(identity: NativeAgentInput, cfg: CoordinatorConfig) {
    const current = coordinatorRunConfiguration(cfg, identity.teamId, identity.channelId);
    const model = resolveChannelModel(cfg, identity);
    if (!model) fail('model_unavailable');
    const skills = skillsEligible(identity) ? current.skills : [];
    const skillsDigest = effectiveSkillsDigest(skills);
    const base = identity.readOnly ? nativeInstructions(options.limits) : options.instructions;
    const instructions = composeInstructions(
      // A mention run's approval is its comment, not a confirmed plan.
      identity.mention ? `${base}\n\n${MENTION_RUN}` : base,
      {
        workspace: current.channel.workspacePrompt,
        channel: current.channel.systemPrompt,
        skills,
        // A mention run writes to GitLab: no Slack channel's saved memory.
        memory: identity.mention ? '' : await options.channelInstructions(identity),
      },
    );
    const policyHash = (covered: unknown) =>
      digest(
        JSON.stringify({
          model: [...modelConversationIdentity(model), model.webSearch],
          ...(model.maxOutputTokens !== undefined
            ? { maxOutputTokens: model.maxOutputTokens }
            : {}),
          ...(model.effort ? { effort: model.effort } : {}),
          instructions: covered,
          ...(skillsDigest ? { skills: skillsDigest } : {}),
          ...(identity.readOnly ? { readOnly: true } : {}),
          tools: current.tools,
          limits: options.limits,
          inputs: options.inputs ? NATIVE_INPUT_VERSION : null,
          agent: NATIVE_AGENT_VERSION,
          ...(fixRunSlug(identity.eventId) ? { fixRequirements: 3 } : {}),
          // A mention run has the coding tools only and answers on GitLab.
          ...(identity.mention ? { mention: 2 } : {}),
          // Only a coding deployment's runs carry it, so coding off keeps the hash.
          ...(options.coding ? { coding: options.coding.version } : {}),
        }),
      );
    return {
      key: model.key,
      model,
      instructions,
      skills,
      skillsDigest,
      hash: policyHash(instructions),
      // For an open question: neither a release's built-in text nor a new
      // channel note changes it.
      answerHash: policyHash({
        workspace: current.channel.workspacePrompt,
        channel: current.channel.systemPrompt,
      }),
    };
  }
  /** Current authorization of a run's recipient: owner, origin, policy, Slack
   * authority, cancellation and input receipts. Settings are not part of it:
   * a finished run is delivered under the settings it was accepted with. */
  async function recipient(r: IdentityRow) {
    const cfg = await authorize(r, 'task.read');
    await stopped(r);
    await checkInputs(r, AbortSignal.timeout(90000));
    return cfg;
  }
  /** Whether the channel's current settings still give the run's accepted
   * execution policy. An unresolvable current definition (for example a
   * removed model) counts as changed. */
  async function policyCurrent(r: IdentityRow, cfg: CoordinatorConfig) {
    try {
      return (await definition(r.accepted, cfg)).hash === r.execution_policy_hash;
    } catch (error) {
      if (error instanceof CoordinatorError) return false;
      throw error;
    }
  }
  /** Whether an answer may still continue `r`: as {@link policyCurrent}, but
   * by the `answerHash` recorded at admission. A run admitted before that
   * hash existed has none and keeps the strict comparison. */
  async function answerPolicyCurrent(r: IdentityRow, cfg: CoordinatorConfig) {
    const accepted = await answerPolicy(r);
    if (accepted === undefined) return policyCurrent(r, cfg);
    try {
      return (await definition(r.accepted, cfg)).answerHash === accepted;
    } catch (error) {
      if (error instanceof CoordinatorError) return false;
      throw error;
    }
  }
  function inputIdentity(
    i: IntakeRequest & Pick<NativeAgentInput, 'messageAuthor'>,
  ): NativeInputIdentity {
    return {
      installationId: i.installationId,
      teamId: i.teamId,
      channelId: i.channelId,
      rootTs: i.rootTs,
      messageTs: i.messageTs,
      userId: i.userId,
      authorBotId: i.authorBotId ?? null,
      ...(i.messageAuthor ? { messageAuthor: i.messageAuthor } : {}),
    };
  }
  async function authorizeInputSource(r: IdentityRow, identity: NativeInputIdentity) {
    await authorize(
      { ...r, accepted: { ...r.accepted, ...identity } },
      'task.start',
      undefined,
      false,
      false,
    );
  }
  async function checkInputs(
    r: IdentityRow,
    signal: AbortSignal,
    remote: (check: () => Promise<void>) => Promise<void> = (check) => check(),
    step = false,
  ) {
    // A mention run reads no Slack message or file, and its model
    // conversation is its own: only its own receipts (none) are inputs it
    // can see. A file an earlier Slack run of the thread used, deleted
    // since, is not its input. The run's requester, source message and
    // channel are checked by `authorize` all the same.
    const receipts = await inputReceipts(r, !!r.accepted.mention);
    if (!receipts.length) return;
    if (!options.inputs) fail('input_authority_unavailable');
    // Check both the current recipient and each original exposure's requester.
    // Owner is the current task owner; the historical identity is immutable.
    // The input transport checks current Slack identity, membership, sharing
    // and each source before/after transfer. Here retain the distinct local
    // policy checks without repeating those remote reads per file.
    const identities = [
      ...new Map(receipts.map((p) => [JSON.stringify(p.identity), p.identity])).values(),
    ];
    for (const identity of identities) await authorizeInputSource(r, identity);
    const inputs = options.inputs;
    await remote(() => inputs.check(inputIdentity(r.accepted), receipts, signal));
    await stopped(r);
    // Historical file sources do not establish the current request's continued
    // existence or current installation synchronization (notably on follow-up).
    await authorize(r, 'task.read', undefined, false, true, step);
    for (const identity of identities) await authorizeInputSource(r, identity);
    signal.throwIfAborted();
  }
  return {
    authorize,
    authorizeSkill,
    authorizeInputSource,
    definition,
    recipient,
    policyCurrent,
    answerPolicyCurrent,
    inputIdentity,
    checkInputs,
  };
}
