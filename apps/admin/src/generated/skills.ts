/** GENERATED from apps/agent/src/contracts/skills.ts. Run npm run generate:protocol. */
import { createHash } from 'node:crypto';

/**
 * Shared Agent Skills wire contract, mirrored verbatim into
 * `apps/admin/src/generated/skills.ts` via `npm run generate:protocol`.
 */

/** Hyphenated ID so it conforms to `RESOURCE_PATTERN` in authorization policy. */
export const SKILL_ID = /^sk-[a-f0-9]{16}$/;
export const SKILL_SLUG = /^[a-z0-9](?:[a-z0-9-]{0,62}[a-z0-9])?$/;
/** @public Settings wire contract, mirrored by generate:protocol. */
export const SKILL_SCOPES = ['all_channels', 'selected_channels'] as const;
export type SkillScope = (typeof SKILL_SCOPES)[number];

/** @public Settings wire contract, mirrored by generate:protocol. */
export const MAX_WORKSPACE_SKILLS = 50;
export const MAX_CHANNEL_SKILLS = 16;
/** @public Settings wire contract, mirrored by generate:protocol. */
export const MAX_SKILL_DESCRIPTION_CHARS = 256;
/** @public Settings wire contract, mirrored by generate:protocol. */
export const MAX_SKILL_INSTRUCTIONS_CHARS = 8_000;
export const MAX_SKILLS_CATALOG_CHARS = 6_000;
/** @public Settings wire contract, mirrored by generate:protocol. */
export const SKILL_WRITE_BODY_BYTES = 128 * 1024;

const TEAM_ID = /^T[A-Z0-9]{1,31}$/;
// eslint-disable-next-line no-control-regex -- intentional control-character rejection
const DESCRIPTION_CONTROL = /[\u0000-\u001f\u007f-\u009f]/;
// eslint-disable-next-line no-control-regex -- intentional control-character rejection (allows \n and \t)
const INSTRUCTIONS_CONTROL = /[\u0000-\u0008\u000b-\u001f\u007f-\u009f]/;

/** @public Settings wire contract, mirrored by generate:protocol. */
export class SkillError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'SkillError';
  }
}

export interface CompiledSkill {
  id: string;
  teamId: string;
  slug: string;
  description: string;
  instructions: string;
}

/** @public Settings wire contract, mirrored by generate:protocol. */
export function normalizeSkillSlug(value: unknown): string {
  if (typeof value !== 'string') throw new SkillError('slug must be a string');
  const slug = value.trim().toLowerCase();
  if (!SKILL_SLUG.test(slug)) {
    throw new SkillError(
      'slug must be 1 to 64 lowercase ASCII letters, digits or hyphens, starting and ending with a letter or digit',
    );
  }
  return slug;
}

/** @public Settings wire contract, mirrored by generate:protocol. */
export function normalizeSkillDescription(value: unknown): string {
  if (typeof value !== 'string') throw new SkillError('description must be a string');
  const text = value.replace(/\s+/g, ' ').trim();
  if (text.length === 0) throw new SkillError('description is required');
  if (text.length > MAX_SKILL_DESCRIPTION_CHARS) {
    throw new SkillError(
      `description must be at most ${MAX_SKILL_DESCRIPTION_CHARS} characters (got ${text.length})`,
    );
  }
  if (DESCRIPTION_CONTROL.test(text)) {
    throw new SkillError('description must not contain control characters');
  }
  return text;
}

/** @public Settings wire contract, mirrored by generate:protocol. */
export function normalizeSkillInstructions(value: unknown): string {
  if (typeof value !== 'string') throw new SkillError('instructions must be a string');
  const text = value.replace(/\r\n?/g, '\n').trim();
  if (text.length === 0) throw new SkillError('instructions are required');
  if (text.length > MAX_SKILL_INSTRUCTIONS_CHARS) {
    throw new SkillError(
      `instructions must be at most ${MAX_SKILL_INSTRUCTIONS_CHARS} characters (got ${text.length})`,
    );
  }
  if (INSTRUCTIONS_CONTROL.test(text)) {
    throw new SkillError('instructions must not contain control characters');
  }
  return text;
}

/** @public Settings wire contract, mirrored by generate:protocol. */
export function normalizeSkillScope(value: unknown): SkillScope {
  if (value === 'all_channels' || value === 'selected_channels') return value;
  throw new SkillError(`scope must be one of ${SKILL_SCOPES.join(', ')}`);
}

export function validCompiledSkill(value: unknown): value is CompiledSkill {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const r = value as Record<string, unknown>;
  if (
    Object.keys(r).length !== 5 ||
    typeof r.id !== 'string' ||
    !SKILL_ID.test(r.id) ||
    typeof r.teamId !== 'string' ||
    !TEAM_ID.test(r.teamId) ||
    typeof r.slug !== 'string' ||
    !SKILL_SLUG.test(r.slug) ||
    typeof r.description !== 'string' ||
    typeof r.instructions !== 'string'
  ) {
    return false;
  }
  try {
    return (
      normalizeSkillDescription(r.description) === r.description &&
      normalizeSkillInstructions(r.instructions) === r.instructions
    );
  } catch {
    return false;
  }
}

export function escapeCatalogText(text: string): string {
  return text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

/**
 * Deterministic `<available_skills>` catalog sorted by slug for prompt-cache
 * stability. Empty list returns an empty string.
 */
export function renderAvailableSkillsCatalog(
  skills: readonly Pick<CompiledSkill, 'slug' | 'description'>[],
): string {
  if (skills.length === 0) return '';
  const ordered = [...skills].sort((a, b) => a.slug.localeCompare(b.slug));
  const lines = ordered.map((skill) => `- ${skill.slug}: ${escapeCatalogText(skill.description)}`);
  return [
    '<available_skills>',
    "Call load_skill with a skill's slug when a task matches its description.",
    ...lines,
    '</available_skills>',
  ].join('\n');
}

/** Prevents a skill body from closing its `<skill>` wrapper tag. */
export function neutralizeSkillBody(text: string): string {
  return text.replace(/<\/skill/gi, (match) => `&lt;${match.slice(1)}`);
}

export function formatLoadedSkill(skill: Pick<CompiledSkill, 'slug' | 'instructions'>): string {
  return `<skill slug="${skill.slug}">\n${neutralizeSkillBody(skill.instructions)}\n</skill>`;
}

export function skillContentDigest(
  skill: Pick<CompiledSkill, 'id' | 'slug' | 'description' | 'instructions'>,
): string {
  return createHash('sha256')
    .update(JSON.stringify([skill.id, skill.slug, skill.description, skill.instructions]))
    .digest('hex');
}

/**
 * Canonical digest of a channel's effective skills (null when empty).
 * Covers each skill's ID, slug, description and instructions.
 */
export function effectiveSkillsDigest(
  skills: readonly Pick<CompiledSkill, 'id' | 'slug' | 'description' | 'instructions'>[],
): string | null {
  if (skills.length === 0) return null;
  const tuples = [...skills]
    .sort((a, b) => a.id.localeCompare(b.id))
    .map((skill) => [skill.id, skillContentDigest(skill)]);
  return createHash('sha256').update(JSON.stringify(tuples)).digest('hex');
}

/** @public Settings wire contract, mirrored by generate:protocol. */
export function skillRoleName(skillIds: readonly string[]): string {
  const ordered = [...new Set(skillIds)].sort();
  return `skills-${createHash('sha256').update(ordered.join(',')).digest('hex').slice(0, 24)}`;
}
