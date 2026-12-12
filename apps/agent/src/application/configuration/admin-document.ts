import { createHash } from 'node:crypto';
import { parseAuthorizationPolicy } from '../../domain/authorization/policy.js';
import {
  MAX_SKILLS_CATALOG_CHARS,
  renderAvailableSkillsCatalog,
  validCompiledSkill,
  type CompiledSkill,
} from '../../contracts/skills.js';
import type { ChannelToolAssignment } from '../../contracts/tool-kinds.js';
import { parseToolAssignments } from '../../domain/authorization/tool-assignments.js';

interface Installation {
  teamId: string;
  teamName: string;
  botUserId: string;
  botId: string;
  trustedBotSenders: { botId: string; channelIds: string[]; allChannels?: true }[];
  installedAt: number | null;
}

export interface CoordinatorAdminDocument {
  version: number;
  hash: string;
  installations: Installation[];
  authorizationPolicy: Record<string, unknown>;
  toolAssignments: ChannelToolAssignment[];
  skills: CompiledSkill[];
}

const TOOL_SETTINGS_FIELDS: Record<ChannelToolAssignment['tools'][number]['kind'], string[]> = {
  gitlab: ['host'],
  atlassian: ['operations'],
  datadog: ['denyTools'],
  cloudflare: ['accountId', 'zones'],
  slack: [],
  webSearch: [],
  webFetch: [],
  optimizely: [],
  opsgenie: [],
  codeMode: [],
};

/** The complete trusted admin snapshot. Its source hash stays separate from the
 * coordinator configuration hash (which also covers deployment model/admission
 * settings). Unsupported sections are refused, never silently discarded.
 * This parser does not enable capabilities or write the coordinator database.
 */
export function parseCoordinatorAdminDocument(value: unknown) {
  try {
    const input = object(value);
    keys(input, [
      'version',
      'hash',
      'installations',
      'authorizationPolicy',
      'toolAssignments',
      'skills',
    ]);
    if (
      !Number.isSafeInteger(input.version) ||
      (input.version as number) < 1 ||
      typeof input.hash !== 'string' ||
      !/^[a-f0-9]{64}$/.test(input.hash)
    )
      fail();
    if (!Array.isArray(input.installations) || input.installations.length > 2000) fail();
    const installations = input.installations.map((raw) => {
      const row = object(raw);
      keys(row, ['teamId', 'teamName', 'botUserId', 'botId', 'trustedBotSenders', 'installedAt']);
      id(row.teamId, /^T[A-Z0-9]{1,31}$/);
      id(row.botUserId, /^U[A-Z0-9]{1,31}$/);
      id(row.botId, /^B[A-Z0-9]{1,31}$/);
      if (
        typeof row.teamName !== 'string' ||
        row.teamName.length > 1000 ||
        (row.installedAt !== null &&
          (!Number.isSafeInteger(row.installedAt) || (row.installedAt as number) < 0))
      )
        fail();
      if (!Array.isArray(row.trustedBotSenders) || row.trustedBotSenders.length > 100) fail();
      const senderBots = new Set<unknown>();
      for (const raw of row.trustedBotSenders as unknown[]) {
        const sender = object(raw);
        if (sender.allChannels === undefined) keys(sender, ['botId', 'channelIds']);
        else if (sender.allChannels === true) keys(sender, ['botId', 'channelIds', 'allChannels']);
        else fail();
        id(sender.botId, /^B[A-Z0-9]{1,31}$/);
        if (!Array.isArray(sender.channelIds)) fail();
        if (sender.allChannels === true) {
          if (sender.channelIds.length !== 0) fail();
        } else if (sender.channelIds.length === 0) fail();
        for (const channel of sender.channelIds) id(channel, /^[CG][A-Z0-9]{1,31}$/);
        if (sender.botId === row.botId) fail();
        if (senderBots.has(sender.botId)) fail();
        senderBots.add(sender.botId);
      }
      return row as unknown as Installation;
    });
    const teams = new Set(installations.map((row) => row.teamId));
    if (teams.size !== installations.length) fail();
    const policySource = JSON.stringify(object(input.authorizationPolicy));
    parseAuthorizationPolicy(policySource);
    const assignments = parseToolAssignments(input.toolAssignments);
    if (assignments.some((row) => !teams.has(row.teamId))) fail();
    for (const row of assignments) {
      for (const tool of row.tools) {
        keys(object(tool), [
          'kind',
          'instanceId',
          'label',
          'credentialVersion',
          'ready',
          'detail',
          ...TOOL_SETTINGS_FIELDS[tool.kind],
          ...(tool.note === undefined ? [] : ['note']),
        ]);
      }
    }
    // This parser historically defaults missing fields and drops unknown ones.
    // A new coordinator accepts only the current complete compiler contract.
    if (!same(input.toolAssignments, assignments)) fail();
    if (!Array.isArray(input.skills) || !input.skills.every(validCompiledSkill)) fail();
    const skills = input.skills as CompiledSkill[];
    const skillsById = new Map<string, CompiledSkill>();
    const slugsByTeam = new Set<string>();
    for (let idx = 0; idx < skills.length; idx++) {
      const skill = skills[idx]!;
      if (!teams.has(skill.teamId)) fail();
      if (skillsById.has(skill.id)) fail();
      const slugKey = `${skill.teamId}:${skill.slug}`;
      if (slugsByTeam.has(slugKey)) fail();
      if (idx > 0) {
        const prev = skills[idx - 1]!;
        const cmp = prev.teamId.localeCompare(skill.teamId) || prev.id.localeCompare(skill.id);
        if (cmp >= 0) fail();
      }
      skillsById.set(skill.id, skill);
      slugsByTeam.add(slugKey);
    }
    const referencedSkills = new Set<string>();
    for (const row of assignments) {
      if (!row.skillIds) continue;
      const channelSkills: CompiledSkill[] = [];
      for (const skillId of row.skillIds) {
        const skill = skillsById.get(skillId);
        if (!skill || skill.teamId !== row.teamId) fail();
        referencedSkills.add(skillId);
        channelSkills.push(skill);
      }
      if (renderAvailableSkillsCatalog(channelSkills).length > MAX_SKILLS_CATALOG_CHARS) fail();
    }
    if (referencedSkills.size !== skills.length) fail();
    const body = {
      version: input.version,
      installations: input.installations,
      authorizationPolicy: input.authorizationPolicy,
      toolAssignments: input.toolAssignments,
      skills: input.skills,
    };
    const serialized = JSON.stringify(body);
    if (
      Buffer.byteLength(serialized) > 1024 * 1024 ||
      createHash('sha256').update(serialized).digest('hex') !== input.hash
    )
      fail();
    const document = structuredClone({ ...body, hash: input.hash }) as CoordinatorAdminDocument;
    return {
      document,
      // The admin's digest covers wire JSON order. Persist this string when
      // storing the snapshot in JSONB; JSONB's object ordering is not the wire
      // identity and must never be used to recompute the admin hash.
      sourceJson: JSON.stringify(document),
      policySource,
      trustedEditSenders: installations.flatMap((row) =>
        row.trustedBotSenders.map((sender) => ({ teamId: row.teamId, ...sender })),
      ),
    };
  } catch {
    throw new Error('Invalid coordinator admin document');
  }
}

function fail(): never {
  throw new Error('invalid');
}
function object(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) fail();
  return value as Record<string, unknown>;
}
function keys(value: Record<string, unknown>, expected: string[]) {
  if (
    Object.keys(value).length !== expected.length ||
    expected.some((key) => !Object.hasOwn(value, key))
  )
    fail();
}
function id(value: unknown, pattern: RegExp) {
  if (typeof value !== 'string' || !pattern.test(value)) fail();
}
/** Object key order is not a schema constraint; array order remains significant. */
function same(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (Array.isArray(a) && Array.isArray(b))
    return a.length === b.length && a.every((v, i) => same(v, b[i]));
  if (
    !a ||
    !b ||
    typeof a !== 'object' ||
    typeof b !== 'object' ||
    Array.isArray(a) ||
    Array.isArray(b)
  )
    return false;
  const left = a as Record<string, unknown>,
    right = b as Record<string, unknown>;
  return (
    Object.keys(left).length === Object.keys(right).length &&
    Object.keys(left).every((key) => Object.hasOwn(right, key) && same(left[key], right[key]))
  );
}
