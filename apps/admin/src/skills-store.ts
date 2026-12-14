import { createHash, randomBytes } from 'node:crypto';
import type { Row } from './database.js';
import {
  MAX_CHANNEL_SKILLS,
  MAX_WORKSPACE_SKILLS,
  SKILL_ID,
  SkillError,
  normalizeSkillDescription,
  normalizeSkillInstructions,
  normalizeSkillScope,
  normalizeSkillSlug,
  type SkillScope,
} from './generated/skills.js';
import {
  CompiledDocumentSizeError,
  type ChannelSkillRow,
  type CompiledDocument,
  type SkillRow,
} from './compile.js';
import { StoreError, type AdminStore } from './store.js';

const CHANNEL_ID = /^[CG][A-Z0-9]{1,31}$/;

export interface StoredSkill extends SkillRow {
  channelId: string | null;
  revision: number;
  createdAt: number;
  updatedAt: number;
  createdBy: string;
  updatedBy: string;
}

export interface ChannelSkillsView {
  fingerprint: string;
  skillIds: string[];
  inherited: Array<{ id: string; slug: string; description: string }>;
  owned: Array<{ id: string; slug: string; description: string; enabled: boolean }>;
  selectable: Array<{ id: string; slug: string; description: string; enabled: boolean }>;
}

function skillFromRow(row: Row): StoredSkill {
  return {
    id: String(row.id),
    teamId: String(row.team_id),
    slug: String(row.slug),
    description: String(row.description),
    instructions: String(row.instructions),
    scope: String(row.scope) as SkillScope,
    enabled: Number(row.enabled) === 1,
    channelId: row.channel_id === null ? null : String(row.channel_id),
    revision: Number(row.revision),
    createdAt: Number(row.created_at),
    updatedAt: Number(row.updated_at),
    createdBy: String(row.created_by),
    updatedBy: String(row.updated_by),
  };
}

function auditDetail(skill: {
  channelId: string | null;
  slug: string;
  description: string;
  instructions: string;
  scope: SkillScope;
  enabled: boolean;
  revision?: number;
}): Record<string, unknown> {
  return {
    slug: skill.slug,
    ...(skill.channelId !== null ? { channelId: skill.channelId } : {}),
    scope: skill.scope,
    enabled: skill.enabled,
    ...(skill.revision !== undefined ? { revision: skill.revision } : {}),
    descriptionChars: skill.description.length,
    description: skill.description,
    instructionsChars: skill.instructions.length,
    instructionsSha256: createHash('sha256').update(skill.instructions).digest('hex'),
    instructions: skill.instructions,
  };
}

function positiveRevision(value: unknown): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 1) {
    throw new StoreError('expectedRevision must be a positive integer', 400);
  }
  return value;
}

function checkAllowedFields(body: Record<string, unknown>, allowed: readonly string[]) {
  for (const key of Object.keys(body)) {
    if (!allowed.includes(key)) throw new StoreError(`unsupported skill field: ${key}`, 400);
  }
}

function normalizeError(err: unknown): never {
  if (err instanceof SkillError) throw new StoreError(err.message, 400);
  if (err instanceof CompiledDocumentSizeError) {
    throw new StoreError('skills exceed the configuration size limit (1 MiB)', 409);
  }
  throw err;
}

export class SkillStore {
  constructor(private readonly db: AdminStore) {}

  async list(teamId?: string): Promise<StoredSkill[]> {
    const rows =
      teamId === undefined
        ? await this.db.all('SELECT * FROM skills ORDER BY team_id, slug, id')
        : await this.db.all('SELECT * FROM skills WHERE team_id = ? ORDER BY slug, id', teamId);
    return rows.map(skillFromRow);
  }

  async listChannelMappings(teamId?: string): Promise<ChannelSkillRow[]> {
    const rows =
      teamId === undefined
        ? await this.db.all(
            `SELECT cs.team_id, cs.channel_id, cs.skill_id FROM channel_skills cs
             JOIN skills s ON s.team_id = cs.team_id AND s.id = cs.skill_id WHERE s.channel_id IS NULL
             UNION ALL SELECT team_id, channel_id, id FROM skills WHERE channel_id IS NOT NULL
             ORDER BY team_id, channel_id, skill_id`,
          )
        : await this.db.all(
            `SELECT cs.team_id, cs.channel_id, cs.skill_id FROM channel_skills cs
             JOIN skills s ON s.team_id = cs.team_id AND s.id = cs.skill_id
             WHERE cs.team_id = ? AND s.channel_id IS NULL
             UNION ALL SELECT team_id, channel_id, id FROM skills WHERE team_id = ? AND channel_id IS NOT NULL
             ORDER BY channel_id, skill_id`,
            teamId,
            teamId,
          );
    return rows.map((row) => ({
      teamId: String(row.team_id),
      channelId: String(row.channel_id),
      skillId: String(row.skill_id),
    }));
  }

  async channelCounts(teamId: string): Promise<Map<string, number>> {
    const rows = await this.db.all(
      `SELECT cs.skill_id, COUNT(*) AS count
       FROM channel_skills cs
       JOIN channels c ON c.team_id = cs.team_id AND c.channel_id = cs.channel_id
       WHERE cs.team_id = ? AND c.enabled = 1
       GROUP BY cs.skill_id`,
      teamId,
    );
    return new Map(rows.map((row) => [String(row.skill_id), Number(row.count)]));
  }

  async get(teamId: string, id: string): Promise<StoredSkill> {
    if (!SKILL_ID.test(id)) throw new StoreError('skill not found', 404);
    const row = await this.db.get('SELECT * FROM skills WHERE team_id = ? AND id = ?', teamId, id);
    if (!row) throw new StoreError('skill not found', 404);
    return skillFromRow(row);
  }

  async create(
    actor: string,
    teamId: string,
    body: Record<string, unknown>,
  ): Promise<{ skill: StoredSkill; document: CompiledDocument }> {
    checkAllowedFields(body, [
      'slug',
      'description',
      'instructions',
      'scope',
      'enabled',
      'channelId',
    ]);
    const channelId = body.channelId ?? null;
    if (channelId !== null && (typeof channelId !== 'string' || !CHANNEL_ID.test(channelId))) {
      throw new StoreError('channelId must be a channel ID', 400);
    }
    let slug: string;
    let description: string;
    let instructions: string;
    let scope: SkillScope;
    let enabled: boolean;
    try {
      slug = normalizeSkillSlug(body.slug);
      description = normalizeSkillDescription(body.description);
      instructions = normalizeSkillInstructions(body.instructions);
      scope = body.scope === undefined ? 'selected_channels' : normalizeSkillScope(body.scope);
      if (channelId !== null && scope !== 'selected_channels') {
        throw new SkillError('a channel skill applies only to its own channel');
      }
      if (body.enabled !== undefined && typeof body.enabled !== 'boolean') {
        throw new SkillError('enabled must be a boolean');
      }
      enabled = body.enabled ?? true;
    } catch (err) {
      normalizeError(err);
    }
    const id = `sk-${randomBytes(8).toString('hex')}`;
    const now = Date.now();
    try {
      const { result, document } = await this.db.mutate(
        actor,
        'skill.create',
        `${teamId}/${id}`,
        auditDetail({ channelId, slug, description, instructions, scope, enabled, revision: 1 }),
        async () => {
          if (!(await this.db.installation(teamId))) {
            throw new StoreError('workspace not found', 404);
          }
          if (channelId !== null && !(await this.db.channel(teamId, channelId))) {
            throw new StoreError('channel not found', 404);
          }
          const existingCount = await this.db.get(
            'SELECT COUNT(*) AS count FROM skills WHERE team_id = ?',
            teamId,
          );
          if (Number(existingCount?.count ?? 0) >= MAX_WORKSPACE_SKILLS) {
            throw new StoreError(
              `a workspace may have at most ${MAX_WORKSPACE_SKILLS} skills`,
              409,
            );
          }
          const duplicate = await this.db.get(
            'SELECT id FROM skills WHERE team_id = ? AND slug = ?',
            teamId,
            slug,
          );
          if (duplicate) {
            throw new StoreError(
              `a skill with slug "${slug}" already exists in this workspace`,
              409,
            );
          }
          await this.db.run(
            `INSERT INTO skills (
              id, team_id, channel_id, slug, description, instructions, scope, enabled, revision,
              created_at, updated_at, created_by, updated_by
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 1, ?, ?, ?, ?)`,
            id,
            teamId,
            channelId,
            slug,
            description,
            instructions,
            scope,
            Number(enabled),
            now,
            now,
            actor,
            actor,
          );
          return this.get(teamId, id);
        },
      );
      return { skill: result, document };
    } catch (err) {
      normalizeError(err);
    }
  }

  async update(
    actor: string,
    teamId: string,
    id: string,
    body: Record<string, unknown>,
  ): Promise<{ skill: StoredSkill; document: CompiledDocument }> {
    checkAllowedFields(body, [
      'slug',
      'description',
      'instructions',
      'scope',
      'enabled',
      'expectedRevision',
    ]);
    const expectedRevision = positiveRevision(body.expectedRevision);
    const detail: Record<string, unknown> = {};
    try {
      return await this.db.transaction(async () => {
        const current = await this.get(teamId, id);
        if (current.revision !== expectedRevision) {
          throw new StoreError('this skill changed since you loaded it; reload and try again', 409);
        }
        let slug = current.slug;
        let description = current.description;
        let instructions = current.instructions;
        let scope = current.scope;
        let enabled = current.enabled;
        try {
          if (body.slug !== undefined) slug = normalizeSkillSlug(body.slug);
          if (body.description !== undefined)
            description = normalizeSkillDescription(body.description);
          if (body.instructions !== undefined)
            instructions = normalizeSkillInstructions(body.instructions);
          if (body.scope !== undefined) scope = normalizeSkillScope(body.scope);
          if (current.channelId !== null && scope !== 'selected_channels') {
            throw new SkillError('a channel skill applies only to its own channel');
          }
          if (body.enabled !== undefined) {
            if (typeof body.enabled !== 'boolean') {
              throw new SkillError('enabled must be a boolean');
            }
            enabled = body.enabled;
          }
        } catch (err) {
          normalizeError(err);
        }
        if (
          slug === current.slug &&
          description === current.description &&
          instructions === current.instructions &&
          scope === current.scope &&
          enabled === current.enabled
        ) {
          return { skill: current, document: (await this.db.currentDocument())! };
        }
        const { result, document } = await this.db.mutate(
          actor,
          'skill.update',
          `${teamId}/${id}`,
          detail,
          async () => {
            if (slug !== current.slug) {
              const duplicate = await this.db.get(
                'SELECT id FROM skills WHERE team_id = ? AND slug = ? AND id <> ?',
                teamId,
                slug,
                id,
              );
              if (duplicate) {
                throw new StoreError(
                  `a skill with slug "${slug}" already exists in this workspace`,
                  409,
                );
              }
            }
            const nextRevision = current.revision + 1;
            await this.db.run(
              `UPDATE skills
               SET slug = ?, description = ?, instructions = ?, scope = ?, enabled = ?,
                   revision = ?, updated_at = ?, updated_by = ?
               WHERE team_id = ? AND id = ?`,
              slug,
              description,
              instructions,
              scope,
              Number(enabled),
              nextRevision,
              Date.now(),
              actor,
              teamId,
              id,
            );
            // Switching to all_channels clears explicit selected-channel rows.
            if (current.scope !== 'all_channels' && scope === 'all_channels') {
              await this.db.run(
                'DELETE FROM channel_skills WHERE team_id = ? AND skill_id = ?',
                teamId,
                id,
              );
            }
            Object.assign(
              detail,
              auditDetail({
                channelId: current.channelId,
                slug,
                description,
                instructions,
                scope,
                enabled,
                revision: nextRevision,
              }),
            );
            return this.get(teamId, id);
          },
        );
        return { skill: result, document };
      });
    } catch (err) {
      normalizeError(err);
    }
  }

  async remove(
    actor: string,
    teamId: string,
    id: string,
    expectedRevision: unknown,
  ): Promise<CompiledDocument> {
    const revision = positiveRevision(expectedRevision);
    const detail: Record<string, unknown> = {};
    const { document } = await this.db.mutate(
      actor,
      'skill.delete',
      `${teamId}/${id}`,
      detail,
      async () => {
        const current = await this.get(teamId, id);
        if (current.revision !== revision) {
          throw new StoreError('this skill changed since you loaded it; reload and try again', 409);
        }
        await this.db.run(
          'DELETE FROM channel_skills WHERE team_id = ? AND skill_id = ?',
          teamId,
          id,
        );
        await this.db.run('DELETE FROM skills WHERE team_id = ? AND id = ?', teamId, id);
        Object.assign(detail, auditDetail(current));
      },
    );
    return document;
  }

  async assignmentView(teamId: string, channelId: string): Promise<ChannelSkillsView> {
    return await this.db.transaction(async () => {
      if (!(await this.db.channel(teamId, channelId))) {
        throw new StoreError('channel not found', 404);
      }
      const all = await this.list(teamId);
      const workspaceSkills = all.filter((skill) => skill.channelId === null);
      const assignedRows = await this.db.all(
        'SELECT skill_id FROM channel_skills WHERE team_id = ? AND channel_id = ? ORDER BY skill_id',
        teamId,
        channelId,
      );
      const workspaceIds = new Set(workspaceSkills.map((skill) => skill.id));
      const assignedSet = new Set(
        assignedRows.map((row) => String(row.skill_id)).filter((id) => workspaceIds.has(id)),
      );
      const skillIds = [...assignedSet].sort();
      // Deliberately omits `revision` so description/body edits do not cause
      // spurious 409s on open channel forms.
      const libraryState = [...workspaceSkills]
        .sort((a, b) => a.id.localeCompare(b.id))
        .map((skill) => [skill.id, skill.scope, skill.enabled]);
      const fingerprint = createHash('sha256')
        .update(JSON.stringify([teamId, channelId, skillIds, libraryState]))
        .digest('hex');
      const inherited = workspaceSkills
        .filter((skill) => skill.enabled && skill.scope === 'all_channels')
        .map((skill) => ({ id: skill.id, slug: skill.slug, description: skill.description }));
      const selectable = workspaceSkills
        .filter(
          (skill) =>
            skill.scope === 'selected_channels' && (skill.enabled || assignedSet.has(skill.id)),
        )
        .map((skill) => ({
          id: skill.id,
          slug: skill.slug,
          description: skill.description,
          enabled: skill.enabled,
        }));
      const owned = all
        .filter((skill) => skill.channelId === channelId)
        .map((skill) => ({
          id: skill.id,
          slug: skill.slug,
          description: skill.description,
          enabled: skill.enabled,
        }));
      return { fingerprint, skillIds, inherited, owned, selectable };
    });
  }

  async assign(
    actor: string,
    teamId: string,
    channelId: string,
    ids: unknown,
    fingerprint: unknown,
  ): Promise<{ document: CompiledDocument; changed: boolean; view: ChannelSkillsView }> {
    try {
      return await this.db.transaction(async () => {
        if (
          !Array.isArray(ids) ||
          !ids.every((id): id is string => typeof id === 'string' && SKILL_ID.test(id)) ||
          new Set(ids).size !== ids.length
        ) {
          throw new StoreError('invalid skill selection', 400);
        }
        const current = await this.assignmentView(teamId, channelId);
        if (fingerprint !== current.fingerprint) {
          throw new StoreError(
            'Skills changed since this channel was loaded; reload the channel before saving.',
            409,
          );
        }
        const sortedIds = [...ids].sort();
        if (
          sortedIds.length === current.skillIds.length &&
          sortedIds.every((id, index) => id === current.skillIds[index])
        ) {
          return { document: (await this.db.currentDocument())!, changed: false, view: current };
        }
        const byId = new Map((await this.list(teamId)).map((skill) => [skill.id, skill]));
        for (const id of sortedIds) {
          const skill = byId.get(id);
          if (!skill) {
            throw new StoreError('selected skill does not belong to this workspace', 400);
          }
          if (skill.channelId !== null) {
            throw new StoreError(`skill "${skill.slug}" belongs to one channel`, 400);
          }
          if (skill.scope === 'all_channels') {
            throw new StoreError(
              `skill "${skill.slug}" applies to all channels and cannot be assigned per channel`,
              400,
            );
          }
          if (!skill.enabled && !current.skillIds.includes(id)) {
            throw new StoreError(`enable skill "${skill.slug}" before assigning it`, 409);
          }
        }
        const enabledSelected = sortedIds.filter((id) => byId.get(id)?.enabled);
        const totalActive =
          current.inherited.length +
          current.owned.filter((skill) => skill.enabled).length +
          enabledSelected.length;
        if (totalActive > MAX_CHANNEL_SKILLS) {
          throw new StoreError(
            `channel would have ${totalActive} active skills; at most ${MAX_CHANNEL_SKILLS} are allowed`,
            409,
          );
        }
        const { document } = await this.db.mutate(
          actor,
          'skill.assign',
          `${teamId}/${channelId}`,
          { previous: current.skillIds, skillIds: sortedIds },
          async () => {
            await this.db.run(
              'DELETE FROM channel_skills WHERE team_id = ? AND channel_id = ?',
              teamId,
              channelId,
            );
            for (const skillId of sortedIds) {
              await this.db.run(
                'INSERT INTO channel_skills (team_id, channel_id, skill_id) VALUES (?, ?, ?)',
                teamId,
                channelId,
                skillId,
              );
            }
          },
        );
        const view = await this.assignmentView(teamId, channelId);
        return { document, changed: true, view };
      });
    } catch (err) {
      normalizeError(err);
    }
  }
}
