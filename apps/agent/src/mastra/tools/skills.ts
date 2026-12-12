import { createTool } from '@mastra/core/tools';
import { z } from 'zod';
import { formatLoadedSkill, type CompiledSkill } from '../../contracts/skills.js';

export function createLoadSkillTool(options: {
  skills: readonly CompiledSkill[];
  beforeLookup(): Promise<void>;
  load(skill: CompiledSkill): Promise<void>;
}) {
  const bySlug = new Map(options.skills.map((skill) => [skill.slug, skill]));
  const available = [...bySlug.keys()].sort();
  return createTool({
    id: 'load_skill',
    description:
      'Load the full instructions for an available channel skill listed in <available_skills> when a task matches its description.',
    inputSchema: z.object({
      slug: z
        .string()
        .min(1)
        .max(64)
        .describe('The exact slug of the skill listed in <available_skills>.'),
    }),
    execute: async ({ slug }) => {
      await options.beforeLookup();
      const skill = bySlug.get(slug.trim().toLowerCase());
      if (!skill) {
        return available.length > 0
          ? `Requested skill is not available in this channel. Available skills: ${available.join(', ')}.`
          : 'No skills are available in this channel.';
      }
      await options.load(skill);
      return formatLoadedSkill(skill);
    },
  });
}
