import { SKILL_ID } from './generated/skills.js';
import { StoreError, type AdminStore } from './store.js';

interface SkillApiRequest {
  method: string;
  path: string;
  body: Record<string, unknown>;
}
type Reply = (code: number, body: unknown) => void;

/**
 * REST API for workspace skills and per-channel skill assignments.
 * Dispatched before the generic `/api/*` uppercase `:id` normalizer in `app.ts`
 * because skill IDs (`sk-<16hex>`) are lowercase.
 */
export async function skillApi(
  req: SkillApiRequest,
  store: AdminStore,
  actor: string,
  reply: Reply,
): Promise<boolean> {
  const channel = /^\/api\/installations\/(T[A-Z0-9]+)\/channels\/([CG][A-Z0-9]+)\/skills$/.exec(
    req.path,
  );
  if (channel) {
    const teamId = channel[1]!;
    const channelId = channel[2]!;
    if (!(await store.installation(teamId))) throw new StoreError('workspace not found', 404);
    if (req.method === 'GET') {
      reply(200, await store.skills.assignmentView(teamId, channelId));
    } else if (req.method === 'PUT') {
      const { document, changed } = await store.skills.assign(
        actor,
        teamId,
        channelId,
        req.body.skillIds,
        req.body.fingerprint,
      );
      reply(200, {
        ...(await store.skills.assignmentView(teamId, channelId)),
        changed,
        configVersion: document.version,
      });
    } else {
      throw new StoreError('method not allowed', 405);
    }
    return true;
  }

  const route = /^\/api\/installations\/(T[A-Z0-9]+)\/skills(?:\/([^/]+))?$/.exec(req.path);
  if (!route) return false;
  const teamId = route[1]!;
  const id = route[2];
  if (!(await store.installation(teamId))) throw new StoreError('workspace not found', 404);
  if (!id) {
    if (req.method === 'GET') {
      reply(200, { skills: await store.skills.list(teamId) });
    } else if (req.method === 'POST') {
      const { skill, document } = await store.skills.create(actor, teamId, req.body);
      reply(201, { skill, configVersion: document.version });
    } else {
      throw new StoreError('method not allowed', 405);
    }
    return true;
  }
  if (!SKILL_ID.test(id)) throw new StoreError('skill not found', 404);
  if (req.method === 'GET') {
    reply(200, { skill: await store.skills.get(teamId, id) });
  } else if (req.method === 'PATCH') {
    const { skill, document } = await store.skills.update(actor, teamId, id, req.body);
    reply(200, { skill, configVersion: document.version });
  } else if (req.method === 'DELETE') {
    const document = await store.skills.remove(actor, teamId, id, req.body.expectedRevision);
    reply(200, { ok: true, configVersion: document.version });
  } else {
    throw new StoreError('method not allowed', 405);
  }
  return true;
}
