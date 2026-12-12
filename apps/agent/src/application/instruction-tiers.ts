import { renderAvailableSkillsCatalog, type CompiledSkill } from '../contracts/skills.js';

export interface InstructionTiers {
  workspace: string | null;
  channel: string | null;
  skills?: ReadonlyArray<Pick<CompiledSkill, 'slug' | 'description'>>;
  memory: string;
}

export function composeInstructions(fixed: string, tiers: InstructionTiers): string {
  const section = (tag: string, text: string | null) =>
    text?.trim() ? [`<${tag}>\n${text.trim()}\n</${tag}>`] : [];
  const catalog = tiers.skills?.length ? [renderAvailableSkillsCatalog(tiers.skills)] : [];
  return [
    fixed,
    ...section('workspace_instructions', tiers.workspace),
    ...section('channel_instructions', tiers.channel),
    ...catalog,
    ...section('channel_memory', tiers.memory),
  ].join('\n\n');
}
