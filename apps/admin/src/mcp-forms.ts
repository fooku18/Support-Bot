import { MCP_SELECTION_LIMIT } from './mcp-data.js';
import { parseCallLimit } from './mcp-limits.js';
import type { McpAuth } from './mcp-store.js';
import { StoreError, type AdminStore } from './store.js';
import { inventoryFingerprint, inventoryNames, hasInventory } from './mcp-reviewed.js';
import { currentStatus } from './views/mcp.js';

/** The fields of the server's own authentication; the form also sends the hidden ones. */
function credentialFields(kind: McpAuth['kind'], body: Record<string, unknown>) {
  return kind === 'bearer'
    ? { token: body.token }
    : { tokenUrl: body.tokenUrl, clientId: body.clientId, clientSecret: body.clientSecret };
}

/** One limit of the server page (`channelId` null) or of a channel's Tools tab. */
export async function saveMcpLimitForm(
  store: AdminStore,
  actor: string,
  teamId: string,
  serverId: string,
  channelId: string | null,
  body: Record<string, unknown>,
) {
  // A form without the field is a mistake, never a request to remove the limit.
  const dailyCalls = parseCallLimit(body.dailyCalls);
  await store.mcpLimits.set(actor, teamId, serverId, channelId, body.tool, dailyCalls);
  return dailyCalls === null
    ? `Daily limit of ${String(body.tool)} removed.`
    : `Daily limit of ${String(body.tool)} set to ${dailyCalls}.`;
}

export async function saveMcpForm(
  store: AdminStore,
  actor: string,
  teamId: string,
  id: string | undefined,
  action: string | undefined,
  body: Record<string, unknown>,
) {
  return store.transaction(async () => {
    if (!(await store.mcp.enabled()))
      throw new StoreError('Remote MCP servers are switched off.', 409);
    if (!id) {
      await store.mcp.create(actor, teamId, {
        label: body.label,
        slug: body.slug,
        endpoint: body.endpoint,
        authKind: body.authKind,
        ...credentialFields(
          body.authKind === 'client_credentials' ? 'client_credentials' : 'bearer',
          body,
        ),
        giveToNewChannels: body.giveToNewChannels === 'on',
        membersCanAssign: body.membersCanAssign === 'on',
      });
      return 'MCP server added.';
    }
    if (action === 'limit') return saveMcpLimitForm(store, actor, teamId, id, null, body);
    const revisions = {
      expectedConfigRevision: Number(body.expectedConfigRevision),
      expectedEndpointRevision: Number(body.expectedEndpointRevision),
    };
    if (action === 'delete') {
      await store.mcp.remove(actor, teamId, id, revisions.expectedConfigRevision);
      return 'MCP server deleted.';
    }
    if (action === 'connection') {
      const { auth } = await store.mcp.detail(teamId, id);
      await store.mcp.update(actor, teamId, id, {
        ...revisions,
        label: body.label,
        endpoint: body.endpoint,
        // An empty field keeps what is stored.
        ...Object.fromEntries(
          Object.entries(credentialFields(auth.kind, body)).filter(([, value]) => value),
        ),
      });
      return 'Connection saved.';
    }
    if (action === 'new-channels') {
      await store.mcp.update(actor, teamId, id, {
        ...revisions,
        giveToNewChannels: body.giveToNewChannels === 'on',
      });
      return 'New channels setting saved.';
    }
    if (action === 'channel-members') {
      await store.mcp.update(actor, teamId, id, {
        ...revisions,
        membersCanAssign: body.membersCanAssign === 'on',
      });
      return 'Channel members setting saved.';
    }
    if (action === 'when-to-use') {
      const { server } = await store.mcp.detail(teamId, id);
      const texts = new Map(Object.entries(server.whenToUse));
      for (const [field, text] of Object.entries(body)) {
        const tool = field.slice(5);
        if (!field.startsWith('tool_') || text === body[`was_${tool}`]) continue;
        if (typeof text === 'string' && text.trim()) texts.set(tool, text);
        else texts.delete(tool);
      }
      await store.mcp.update(actor, teamId, id, {
        ...revisions,
        whenToUse: Object.fromEntries(texts),
      });
      return 'When to use saved.';
    }
    if (action !== 'permissions') throw new StoreError('Unknown form.', 404);
    const detail = await store.mcp.detail(teamId, id);
    const status = currentStatus(detail);
    let displayed: unknown;
    try {
      displayed = JSON.parse(String(body.displayed));
    } catch {
      throw new StoreError('Invalid displayed tool names. Reload before saving.', 409);
    }
    if (
      !Array.isArray(displayed) ||
      displayed.length > 1000 ||
      !displayed.every((n) => typeof n === 'string')
    )
      throw new StoreError('Invalid displayed tool names. Reload before saving.', 409);
    const namesOnPage = new Set(displayed);
    const seen = status?.inventory.filter((tool) => namesOnPage.has(tool.name)) ?? [];
    if (
      !status ||
      !hasInventory(status) ||
      inventoryNames(seen).length !== namesOnPage.size ||
      inventoryFingerprint(seen) !== body.inventory
    )
      throw new StoreError('The tool inventory changed. Reload and review before saving.', 409);
    const mode = body.mode;
    if (mode !== 'auto' && mode !== 'custom') throw new StoreError('Choose Auto or Custom.');
    const inventory = new Map(seen.map((t) => [t.name, t]));
    const selected = Object.entries(body)
      .filter(([k]) => k.startsWith(mode + '_'))
      .map(([k, hash]) => {
        const name = k.slice(mode.length + 1),
          t = inventory.get(name);
        if (
          !t ||
          t.schemaHash !== hash ||
          t.classification === 'blocked' ||
          (mode === 'auto' && t.classification !== 'read_only')
        )
          throw new StoreError('Invalid tool selection.', 409);
        return { name, schemaHash: t.schemaHash };
      });
    const names = new Set(selected.map((t) => t.name));
    const denied =
      mode === 'auto'
        ? [
            ...new Set([
              ...detail.server.denied.filter(
                (n) => inventory.get(n)?.classification !== 'read_only',
              ),
              ...seen
                .filter((t) => t.classification === 'read_only' && !names.has(t.name))
                .map((t) => t.name),
            ]),
          ]
        : [];
    if (denied.length > MCP_SELECTION_LIMIT)
      throw new StoreError(
        `Auto supports at most ${MCP_SELECTION_LIMIT} denied tools. Denials of disappeared tools count toward this limit.`,
      );
    await store.mcp.update(
      actor,
      teamId,
      id,
      {
        ...revisions,
        mode,
        allowed: mode === 'custom' ? selected : [],
        denied,
      },
      inventoryNames(seen),
    );
    return 'Tool permissions saved.';
  });
}
