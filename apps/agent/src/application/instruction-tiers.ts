export interface InstructionTiers {
  workspace: string | null;
  channel: string | null;
  memory: string;
}

export function composeInstructions(fixed: string, tiers: InstructionTiers): string {
  const section = (tag: string, text: string | null) =>
    text?.trim() ? [`<${tag}>\n${text.trim()}\n</${tag}>`] : [];
  return [
    fixed,
    ...section('workspace_instructions', tiers.workspace),
    ...section('channel_instructions', tiers.channel),
    ...section('channel_memory', tiers.memory),
  ].join('\n\n');
}
