import { inventoryFingerprint, inventoryNames, hasInventory } from '../mcp-reviewed.js';
import {
  MCP_CHECKS,
  type McpInventoryTool,
  type McpServerConfig,
} from '../generated/mcp-servers.js';
import { readinessMessage } from '../mcp-readiness.js';
import type { McpServerStore } from '../mcp-store.js';
import type { Channel, Installation } from '../store.js';
import { csrfField, html, icon, lamp, page, type PageContext, type PageOptions } from './html.js';

export type McpDetail = Awaited<ReturnType<McpServerStore['detail']>>;
export function currentStatus({ server, status }: McpDetail) {
  return status?.configRevision === server.configRevision ? status : null;
}
export function toolChanges(detail: McpDetail): string[] {
  const status = detail.status;
  if (!status || !hasInventory(status)) return [];
  const byName = new Map(status.inventory.map((t) => [t.name, t]));
  const reviewed = new Set(detail.reviewedNames);
  const added =
    detail.reviewedNames === null
      ? []
      : [...byName.keys()].filter((name) => !reviewed.has(name)).map((name) => `${name} is new`);
  return added.concat(
    detail.server.allowed.flatMap((pin) => {
      const tool = byName.get(pin.name);
      if (!tool) return [`${pin.name} disappeared`];
      return tool.schemaHash !== pin.schemaHash ? [`${pin.name} changed, review before use`] : [];
    }),
  );
}
function connectionStatus(detail: McpDetail) {
  const status = currentStatus(detail);
  return status?.ready
    ? lamp('live', 'Ready')
    : status
      ? lamp('off', 'Unavailable', readinessMessage(status) ?? '')
      : lamp('wait', 'Waiting for discovery');
}
const checkNames = {
  dns: 'DNS',
  publicAddress: 'Public address',
  tls: 'TLS',
  initialize: 'Initialize',
  toolsList: 'tools/list',
  auth: 'Authentication',
};
export function mcpList(
  context: PageContext,
  workspace: Installation,
  details: McpDetail[],
  options: PageOptions,
) {
  const base = `/workspaces/${workspace.teamId}/mcp-servers`;
  return page(
    workspace.teamName || workspace.teamId,
    context,
    html` <section class="card">
        <div class="card-h"><h2>${icon('tools')}MCP servers</h2></div>
        ${
          details.length
            ? details.map(
                (d) =>
                  html`<div class="row">
                    <span class="row-ic">${icon('tools')}</span>
                    <div class="row-main">
                      <a href="${base}/${d.server.id}">${d.server.label}</a>
                      <div class="row-meta">
                        ${d.server.slug} · ${d.server.mode === 'auto' ? 'Auto' : 'Custom'} ·
                        ${d.channels.length} channels
                      </div>
                    </div>
                    ${connectionStatus(d)}
                  </div>`,
              )
            : html`<p class="empty">No remote MCP servers configured.</p>`
        }
      </section>
      ${
        context.visitor
          ? null
          : html`<details class="card">
              <summary class="card-h">Add MCP server</summary>
              <form method="post" class="card-b stack" action="${base}">
                ${csrfField(context.csrf)}
                <label>Server name<input required name="label" maxlength="80" /></label
                ><label>Slug<input required name="slug" placeholder="org-chart" /></label>
                <label
                  >Endpoint<input
                    required
                    type="url"
                    name="endpoint"
                    placeholder="https://example.org/mcp"
                /></label>
                <label
                  >Bearer token<input
                    required
                    type="password"
                    name="token"
                    autocomplete="new-password"
                    minlength="16" /></label
                ><button>Add server</button>
              </form>
            </details>`
      }`,
    options,
  );
}
function accessLabel(server: McpServerConfig, tool: McpInventoryTool) {
  if (tool.classification === 'blocked') return `Blocked · ${tool.reason ?? 'unavailable'}`;
  if (server.mode === 'auto') {
    if (server.denied.includes(tool.name)) return 'Denied';
    return tool.classification === 'read_only' ? 'Allowed' : 'Not selected';
  }
  const pin = server.allowed.find((t) => t.name === tool.name);
  if (!pin) return 'Not selected';
  return pin.schemaHash === tool.schemaHash ? 'Allowed' : 'Blocked · schema changed';
}

export function mcpDetailPage(
  context: PageContext,
  d: McpDetail,
  channels: Channel[],
  options: PageOptions,
) {
  const { server: s } = d,
    base = `/workspaces/${s.teamId}/mcp-servers`,
    url = `${base}/${s.id}`,
    status = currentStatus(d);
  const revision = html`${csrfField(context.csrf)}<input
      type="hidden"
      name="expectedConfigRevision"
      value="${s.configRevision}"
    /><input type="hidden" name="expectedEndpointRevision" value="${s.endpointRevision}" />`;
  const changes = toolChanges(d),
    allowed = new Set(s.allowed.map((t) => t.name)),
    denied = new Set(s.denied);
  return page(
    s.label,
    context,
    html`<div class="split">
      <div>
        ${
          context.visitor
            ? html`<section class="card">
                <div class="card-h"><h2>Tool permissions</h2></div>
                <div class="card-b stack">
                  <p>${s.mode === 'auto' ? 'Auto' : 'Custom'}</p>
                  ${changes.map((change) => html`<p class="notice wait">${change}</p>`)}
                  ${status?.inventory.map((t) => html`<div class="row"><span class="id">${t.name}</span><span class="badge">${accessLabel(s, t)}</span></div>`)}
                </div>
              </section>`
            : html`<form class="card mcp-permissions" action="${url}/permissions" method="post">
                <div class="card-h">
                  <h2>${icon('shield')}Tool permissions</h2>
                  <p>These permissions apply to every channel using this server.</p>
                </div>
                <div class="card-b stack">
                  ${revision}<input
                    type="hidden"
                    name="inventory"
                    value="${inventoryFingerprint(status?.inventory ?? [])}"
                  />
                  <input
                    type="hidden"
                    name="displayed"
                    value="${JSON.stringify(inventoryNames(status?.inventory ?? []))}"
                  />
                  <fieldset class="mcp-mode">
                    <legend>Permission mode</legend>
                    <label
                      ><input
                        type="radio"
                        name="mode"
                        value="auto"
                        ${s.mode === 'auto' ? 'checked' : ''}
                      />
                      Auto</label
                    >
                    <label
                      ><input
                        type="radio"
                        name="mode"
                        value="custom"
                        ${s.mode === 'custom' ? 'checked' : ''}
                      />
                      Custom</label
                    >
                  </fieldset>
                  ${changes.map((change) => html`<p class="notice wait">${change}</p>`)}
                  ${(['auto', 'custom'] as const).map(
                    (mode) =>
                      html`<div class="mcp-${mode} stack">
                        <p>
                          ${mode === 'auto' ? 'Auto trusts the server’s read-only annotations, including for new tools. Use a read-only token. Uncheck a tool to deny it.' : 'Select the exact tools this server may offer. New tools start off.'}
                        </p>
                        ${
                          status?.inventory.length
                            ? status.inventory.map((t) => {
                                const selectable =
                                  t.classification === 'read_only' ||
                                  (mode === 'custom' && t.classification === 'unannotated');
                                const badge =
                                  t.classification === 'blocked'
                                    ? `Blocked · ${t.reason ?? 'unavailable'}`
                                    : t.classification === 'read_only'
                                      ? 'Read-only'
                                      : 'Unannotated · make sure the token is read-only';
                                return html`<label class="row"
                                  ><input
                                    type="checkbox"
                                    name="${mode}_${t.name}"
                                    value="${t.schemaHash}"
                                    ${selectable ? '' : 'disabled'}
                                    ${selectable && (mode === 'auto' ? !denied.has(t.name) : allowed.has(t.name)) ? 'checked' : ''}
                                  /><span class="row-main"
                                    ><span class="id">${t.name}</span
                                    ><span class="badge">${badge}</span></span
                                  ></label
                                >`;
                              })
                            : html`<p>No current tool inventory.</p>`
                        }
                      </div>`,
                  )}
                </div>
                <div class="card-f">
                  <button ${status?.ready || status?.inventory.length ? '' : 'disabled'}>
                    ${icon('save')}Save permissions
                  </button>
                </div>
              </form>`
        }
      </div>
      <div>
        <section class="card">
          <div class="card-h"><h2>${icon('tokens')}Connection</h2></div>
          <div class="card-b stack">
            ${connectionStatus(d)}
            <dl class="kv">
              <dt>Endpoint</dt>
              <dd class="id">${s.endpoint}</dd>
              <dt>Bearer token</dt>
              <dd>Set</dd>
              ${MCP_CHECKS.map(
                (key) =>
                  html`<dt>${checkNames[key]}</dt>
                    <dd>${status?.checks[key] ?? 'pending'}</dd>`,
              )}
            </dl>
            ${
              context.visitor
                ? null
                : html`<details>
                    <summary>Edit connection</summary>
                    <form method="post" class="stack" action="${url}/connection">
                      ${revision}
                      <label
                        >Server name<input name="label" required maxlength="80" value="${s.label}"
                      /></label>
                      <label
                        >Endpoint<input name="endpoint" required type="url" value="${s.endpoint}"
                      /></label>
                      <label
                        >Replace Bearer token<input
                          name="token"
                          type="password"
                          autocomplete="new-password"
                          minlength="16"
                      /></label>
                      <p>Changing the endpoint requires a new token and clears tool permissions.</p>
                      <button>Save connection</button>
                    </form>
                  </details>`
            }
          </div>
        </section>
        <section class="card">
          <div class="card-h"><h2>${icon('channels')}Used by</h2></div>
          <div class="card-b stack">
            ${d.channels.length ? d.channels.map((id) => html`<a href="/workspaces/${s.teamId}/channels/${id}/tools">#${channels.find((c) => c.channelId === id)?.name || id}</a>`) : 'No channels use this server.'}
          </div>
        </section>
        ${
          context.visitor
            ? null
            : html`<details class="card">
                <summary class="card-h">Delete server</summary>
                <form class="card-b" method="post" action="${url}/delete">
                  ${revision}
                  <p>Remove all channel assignments before deleting this server.</p>
                  <button ${d.channels.length ? 'disabled' : ''}>Delete server</button>
                </form>
              </details>`
        }
      </div>
    </div>`,
    { ...options, crumbs: [...(options.crumbs ?? []), ['MCP servers', base]], sub: s.slug },
  );
}
