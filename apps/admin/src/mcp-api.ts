import type { IncomingHttpHeaders } from 'node:http';
import { safeEqual } from './auth.js';
import type { AdminConfig } from './config.js';
import { MCP_SERVER_ID } from './generated/mcp-servers.js';
import { StoreError, type AdminStore } from './store.js';

interface McpRequest {
  method: string;
  path: string;
  body: Record<string, unknown>;
  headers: IncomingHttpHeaders;
}
type Reply = (code: number, body: unknown) => void;

/** Called after the ordinary internal service authentication and direct-network check. */
export async function internalMcp(req: McpRequest, db: AdminStore, cfg: AdminConfig, reply: Reply) {
  if (req.method === 'GET' && req.path === '/internal/mcp-servers') {
    reply(
      200,
      await db.transaction(async () => {
        const enabled = await db.mcp.enabled();
        return { enabled, servers: enabled ? await db.mcp.list() : [] };
      }),
    );
    return;
  }
  const route = /^\/internal\/mcp-servers\/([^/]+)\/(access-token|status)$/.exec(req.path);
  if (!route || req.method !== 'POST' || !MCP_SERVER_ID.test(route[1]!))
    throw new StoreError('not found', 404);
  const id = route[1]!;
  if (
    req.headers['x-support-agent-caller'] !== 'cli-runtime' ||
    !cfg.secretToken ||
    !safeEqual(String(req.headers['x-support-agent-secret-token'] ?? ''), cfg.secretToken)
  ) {
    await db.audit(
      'internal',
      route[2] === 'access-token' ? 'mcp.token.refused' : 'mcp.status.refused',
      id,
    );
    throw new StoreError('forbidden', 403);
  }
  if (route[2] === 'access-token')
    reply(200, await db.mcp.accessToken(id, req.body.configRevision));
  else {
    await db.mcp.report(id, req.body);
    reply(200, { ok: true });
  }
}

/** Workspace administration uses the existing automation-client boundary. */
export async function mcpApi(req: McpRequest, db: AdminStore, actor: string, reply: Reply) {
  if (req.path === '/api/settings/mcp-servers') {
    if (req.method === 'GET') reply(200, { enabled: await db.mcp.enabled() });
    else if (req.method === 'PUT') {
      const doc = await db.mcp.switch(actor, req.body.enabled);
      reply(200, { enabled: req.body.enabled, configVersion: doc.version });
    } else throw new StoreError('method not allowed', 405);
    return true;
  }
  const channel =
    /^\/api\/installations\/(T[A-Z0-9]+)\/channels\/([CG][A-Z0-9]+)\/mcp-servers$/.exec(req.path);
  if (channel) {
    const teamId = channel[1]!,
      channelId = channel[2]!;
    if (req.method === 'GET') reply(200, await db.mcp.assignmentView(teamId, channelId));
    else if (req.method === 'PUT') {
      const doc = await db.mcp.assign(
        actor,
        teamId,
        channelId,
        req.body.serverIds,
        req.body.fingerprint,
      );
      reply(200, { configVersion: doc.version });
    } else throw new StoreError('method not allowed', 405);
    return true;
  }
  const route = /^\/api\/installations\/(T[A-Z0-9]+)\/mcp-servers(?:\/([^/]+))?$/.exec(req.path);
  if (!route) return false;
  const teamId = route[1]!,
    id = route[2];
  if (!(await db.installation(teamId))) throw new StoreError('workspace not found', 404);
  if (!id && req.method === 'GET') reply(200, { servers: await db.mcp.list(teamId) });
  else if (!id && req.method === 'POST')
    reply(201, { server: await db.mcp.create(actor, teamId, req.body) });
  else if (id && req.method === 'GET') reply(200, await db.mcp.detail(teamId, id));
  else if (id && req.method === 'PATCH')
    reply(200, { server: await db.mcp.update(actor, teamId, id, req.body) });
  else if (id && req.method === 'DELETE') {
    await db.mcp.remove(actor, teamId, id, req.body.expectedConfigRevision);
    reply(200, { ok: true });
  } else throw new StoreError('method not allowed', 405);
  return true;
}
