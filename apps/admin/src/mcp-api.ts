import type { IncomingHttpHeaders } from 'node:http';
import { safeEqual } from './auth.js';
import type { AdminConfig } from './config.js';
import { MCP_SERVER_ID } from './generated/mcp-servers.js';
import { parseCallLimit } from './mcp-limits.js';
import { StoreError, type AdminStore } from './store.js';

interface McpRequest {
  method: string;
  path: string;
  body: Record<string, unknown>;
  headers: IncomingHttpHeaders;
}
type Reply = (code: number, body: unknown) => void;
/** What the CLI runtime may ask of one server, and the audit action when someone else asks. */
const RUNTIME_ROUTES = {
  'access-token': 'mcp.token.refused',
  status: 'mcp.status.refused',
  'reserve-call': 'mcp.call.refused',
  'release-call': 'mcp.call.refused',
};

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
  const route =
    /^\/internal\/mcp-servers\/([^/]+)\/(access-token|status|reserve-call|release-call)$/.exec(
      req.path,
    );
  if (!route || req.method !== 'POST' || !MCP_SERVER_ID.test(route[1]!))
    throw new StoreError('not found', 404);
  const id = route[1]!,
    request = route[2] as keyof typeof RUNTIME_ROUTES;
  if (
    req.headers['x-support-agent-caller'] !== 'cli-runtime' ||
    !cfg.secretToken ||
    !safeEqual(String(req.headers['x-support-agent-secret-token'] ?? ''), cfg.secretToken)
  ) {
    await db.audit('internal', RUNTIME_ROUTES[request], id);
    throw new StoreError('forbidden', 403);
  }
  if (request === 'access-token') reply(200, await db.mcp.accessToken(id, req.body.configRevision));
  else if (request === 'reserve-call') reply(200, await db.mcpLimits.reserve(id, req.body));
  else {
    if (request === 'release-call') await db.mcpLimits.release(id, req.body);
    else await db.mcp.report(id, req.body);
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
  const limits =
    /^\/api\/installations\/(T[A-Z0-9]+)(?:\/channels\/([CG][A-Z0-9]+))?\/mcp-servers\/([^/]+)\/limits$/.exec(
      req.path,
    );
  if (limits) {
    const teamId = limits[1]!,
      channelId = limits[2] ?? null,
      id = limits[3]!;
    if (req.method === 'PUT') {
      const { tool, dailyCalls, ...rest } = req.body;
      if (Object.keys(rest).length) throw new StoreError('only tool and dailyCalls can be set');
      await db.mcpLimits.set(actor, teamId, id, channelId, tool, parseCallLimit(dailyCalls));
    } else if (req.method !== 'GET') throw new StoreError('method not allowed', 405);
    reply(200, await db.mcpLimits.view(teamId, id, channelId));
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
