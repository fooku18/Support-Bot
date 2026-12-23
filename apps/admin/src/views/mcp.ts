import { inventoryFingerprint, inventoryNames, hasInventory } from '../mcp-reviewed.js';
import {
  MAX_MCP_WHEN_TO_USE_CHARS,
  MCP_CHECKS,
  type McpInventoryTool,
  type McpServerConfig,
} from '../generated/mcp-servers.js';
import { readinessMessage } from '../mcp-readiness.js';
import type { McpLimitView } from '../mcp-limits.js';
import type { McpServerStore } from '../mcp-store.js';
import type { Channel } from '../store.js';
import {
  csrfField,
  html,
  icon,
  lamp,
  page,
  type PageContext,
  type PageOptions,
  type Raw,
} from './html.js';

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
export interface Problem {
  tone: 'off' | 'wait' | 'idle';
  label: string;
  detail: string | null;
}
export function mcpProblem(detail: McpDetail): Problem | null {
  const status = currentStatus(detail);
  if (status === null) return { tone: 'wait', label: 'Waiting for discovery', detail: null };
  const message = readinessMessage(status);
  if (message !== null) return { tone: 'off', label: 'Not working', detail: message };
  const changes = toolChanges(detail).length;
  return changes === 0
    ? null
    : {
        tone: 'wait',
        label: `${changes} tool change${changes === 1 ? '' : 's'} to review`,
        detail: null,
      };
}
export function problemLamp(problem: Problem | null) {
  return problem === null ? lamp('live', 'Working') : lamp(problem.tone, problem.label);
}
export function enabledMcpTools({ server, status }: McpDetail): string[] {
  const pins = new Map(server.allowed.map((tool) => [tool.name, tool.schemaHash]));
  return (status?.inventory ?? [])
    .filter((tool) =>
      server.mode === 'custom'
        ? tool.schemaHash !== null && pins.get(tool.name) === tool.schemaHash
        : tool.classification === 'read_only' && !server.denied.includes(tool.name),
    )
    .map((tool) => tool.name);
}
/**
 * The daily call limits of a workspace or a channel: admins edit them, everyone
 * else reads them. Each limit is a form of its own, apart from the permissions
 * and the channel's tools.
 */
export function mcpLimitsCard(
  context: PageContext,
  scope: 'workspace' | 'channel',
  action: string,
  servers: { detail: McpDetail; limits: McpLimitView }[],
): Raw {
  const rows = servers.flatMap(({ detail, limits }) => {
    const stored = new Map(limits.tools.map((row) => [row.tool, row]));
    // A limit of a tool that is gone stays here, so that it can be removed.
    const limited = limits.tools.filter((row) => row.dailyCalls !== null).map((row) => row.tool);
    return [...new Set([...enabledMcpTools(detail), ...limited])].map((tool) => {
      const { dailyCalls = null, calls = 0 } = stored.get(tool) ?? {};
      return html`<div class="row">
        <span class="row-main">
          <span class="row-title"
            >${scope === 'channel' ? `${detail.server.label} ` : ''}<span class="id">${tool}</span
            >${
              dailyCalls === null || calls < dailyCalls
                ? ''
                : html` <span class="badge">${dailyCalls === 0 ? 'Blocked' : 'Used up'}</span>`
            }</span
          >
          <span class="row-meta"
            >${
              dailyCalls === null
                ? `${calls} calls today, no limit`
                : `${calls} of ${dailyCalls} calls today`
            }</span
          >
        </span>
        ${
          context.visitor === true
            ? ''
            : html`<form class="inline" method="post" action="${action}">
                ${csrfField(context.csrf)}
                <input type="hidden" name="serverId" value="${detail.server.id}" />
                <input type="hidden" name="tool" value="${tool}" />
                <input
                  name="dailyCalls"
                  inputmode="numeric"
                  aria-label="Calls per day for ${tool}"
                  placeholder="No limit"
                  value="${dailyCalls ?? ''}"
                />
                <button type="submit">Save</button>
              </form>`
        }
      </div>`;
    });
  });
  if (rows.length === 0) return html``;
  return html`<section class="card" id="limits">
    <div class="card-h">
      <h2>${icon('analytics')}Daily call limits</h2>
      <p>
        How often
        ${scope === 'workspace' ? 'the workspace, all its channels together,' : 'this channel'} may
        call each tool per day (UTC). A call must be under the limit of its channel and of the
        workspace.
      </p>
    </div>
    <div class="list">${rows}</div>
    <p class="card-b muted small">
      ${
        context.visitor === true
          ? 'Only admins can change the limits.'
          : 'Leave empty for no limit. 0 blocks the tool at once.'
      }
      Resets at 00:00 UTC.
    </p>
  </section>`;
}
function whenToUseCard(context: PageContext, detail: McpDetail, action: string, revision: Raw) {
  const texts = new Map(Object.entries(detail.server.whenToUse));
  const offered = new Set(enabledMcpTools(detail));
  const visitor = context.visitor === true;
  const tools = visitor ? [...texts.keys()] : [...new Set([...offered, ...texts.keys()])];
  const listed = detail.status !== null && hasInventory(detail.status);
  if (tools.length === 0) return html``;
  const name = (tool: string) =>
    html`<span class="id">${tool}</span
      >${offered.has(tool) || !listed ? '' : html` <span class="badge">Not offered</span>`}`;
  return html`<section class="card" id="when-to-use">
    <div class="card-h">
      <h2>${icon('prompt')}When to use</h2>
      <p>
        Tells the assistant what each tool is for, in every channel using this server. It never sees
        the server’s own descriptions.
      </p>
    </div>
    ${
      visitor
        ? html`<div class="list">
            ${tools.map(
              (tool) =>
                html`<div class="row">
                  <span class="row-main"
                    ><span class="row-title">${name(tool)}</span
                    ><span class="row-meta">${texts.get(tool)}</span></span
                  >
                </div>`,
            )}
          </div>`
        : html`<form method="post" action="${action}">
            <div class="card-b stack">
              ${revision}
              ${tools.map(
                (tool) =>
                  html`<input type="hidden" name="was_${tool}" value="${texts.get(tool) ?? ''}" />
                    <label
                      >${name(tool)}<input
                        name="tool_${tool}"
                        maxlength="${MAX_MCP_WHEN_TO_USE_CHARS}"
                        value="${texts.get(tool) ?? ''}"
                    /></label>`,
              )}
              <p class="muted small">
                One sentence: when the tool helps, and what it leaves out. Leave empty to remove it.
              </p>
            </div>
            <div class="card-f"><button>${icon('save')}Save when to use</button></div>
          </form>`
    }
  </section>`;
}
const checkNames = {
  dns: 'DNS',
  publicAddress: 'Public address',
  tls: 'TLS',
  initialize: 'Initialize',
  toolsList: 'tools/list',
  auth: 'Authentication',
};
export function mcpCreateFields() {
  return html`<label>Server name<input required name="label" maxlength="80" /></label
    ><label>Slug<input required name="slug" placeholder="org-chart" /></label>
    <label
      >Endpoint<input required type="url" name="endpoint" placeholder="https://example.org/mcp"
    /></label>
    <fieldset class="mcp-mode">
      <legend>Authentication</legend>
      <label class="check"
        ><input type="radio" name="authKind" value="bearer" checked /> Bearer token</label
      >
      <label class="check"
        ><input type="radio" name="authKind" value="client_credentials" /> Client credentials (OAuth
        2.0)</label
      >
    </fieldset>
    <div class="mcp-bearer stack">${secretField('Bearer token', 'token')}</div>
    <div class="mcp-client stack">
      ${clientFields()} ${secretField('Client secret', 'clientSecret')}
    </div>
    ${newChannelsField(false)} ${channelMembersField(false)}`;
}
function newChannelsField(on: boolean) {
  return html`<label
      ><input type="checkbox" name="giveToNewChannels" ${on ? 'checked' : ''} /> Give to new
      channels</label
    >
    <p class="muted small">
      A channel turned on for the first time gets this server without an administrator. Channels
      that already exist stay as they are.
    </p>`;
}
function channelMembersField(on: boolean) {
  return html`<label
      ><input type="checkbox" name="membersCanAssign" ${on ? 'checked' : ''} /> Channel members can
      add this server</label
    >
    <p class="muted small">
      Members of a Slack channel who signed in with single sign-on add or remove this server on
      their channel's Tools tab, but Slack guests cannot. In a channel shared beyond the workspace
      only admins do.
    </p>`;
}
// The kind that is not chosen hides its fields, and a browser does not send a form with an
// invalid hidden field. So these have no `required`, `minlength` or `type="url"`: the server checks.
function secretField(label: string, name: 'token' | 'clientSecret') {
  return html`<label
    >${label}<input type="password" name="${name}" autocomplete="new-password"
  /></label>`;
}
function clientFields(stored?: { tokenUrl: string; clientId: string }) {
  return html`<label
      >Token URL<input
        inputmode="url"
        name="tokenUrl"
        value="${stored?.tokenUrl ?? ''}"
        placeholder="https://example.org/oauth/token" /></label
    ><label
      >Client ID<input name="clientId" maxlength="512" value="${stored?.clientId ?? ''}"
    /></label>`;
}
function classificationLabel(tool: McpInventoryTool, mode: McpServerConfig['mode']) {
  if (tool.classification === 'blocked') return `Blocked · ${tool.reason ?? 'unavailable'}`;
  if (tool.classification === 'name_blocked')
    return mode === 'custom'
      ? 'Blocked by name · allow only if this server itself refuses writes for this tool. The assistant cannot check this'
      : 'Blocked by name';
  return tool.classification === 'read_only'
    ? 'Read-only'
    : 'Unannotated · make sure the token is read-only';
}

function accessLabel(server: McpServerConfig, tool: McpInventoryTool) {
  if (tool.classification === 'blocked') return classificationLabel(tool, server.mode);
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
  limits: McpLimitView,
  options: PageOptions,
) {
  const { server: s } = d,
    url = `/workspaces/${s.teamId}/mcp-servers/${s.id}`,
    status = currentStatus(d),
    problem = mcpProblem(d);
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
                  ${status?.inventory.map((t) => html`<div class="row"><span class="id">${t.name}</span><span class="badge">${classificationLabel(t, s.mode)}</span>${t.classification === 'blocked' ? null : html`<span class="badge">${accessLabel(s, t)}</span>`}</div>`)}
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
                                  (mode === 'custom' && t.classification !== 'blocked');
                                return html`<label class="row"
                                  ><input
                                    type="checkbox"
                                    name="${mode}_${t.name}"
                                    value="${t.schemaHash}"
                                    ${selectable ? '' : 'disabled'}
                                    ${selectable && (mode === 'auto' ? !denied.has(t.name) : allowed.has(t.name)) ? 'checked' : ''}
                                  /><span class="row-main"
                                    ><span class="id">${t.name}</span
                                    ><span class="badge"
                                      >${classificationLabel(t, mode)}</span
                                    ></span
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
        ${whenToUseCard(context, d, `${url}/when-to-use`, revision)}
        ${mcpLimitsCard(context, 'workspace', `${url}/limit`, [{ detail: d, limits }])}
      </div>
      <div>
        <section class="card">
          <div class="card-h"><h2>${icon('tokens')}Connection</h2></div>
          <div class="card-b stack">
            ${
              problem === null
                ? ''
                : html`<p class="notice ${problem.tone === 'off' ? 'err' : 'wait'}">
                    ${problem.label}${problem.detail === null ? '' : `: ${problem.detail}`}.
                  </p>`
            }
            <dl class="kv">
              <dt>Endpoint</dt>
              <dd class="id">${s.endpoint}</dd>
              <dt>Slug</dt>
              <dd><span class="id">${s.slug}</span> · fixed when added</dd>
              <dt>Access</dt>
              <dd>${d.auth.kind === 'bearer' ? 'Bearer token' : 'Client credentials'}</dd>
              ${MCP_CHECKS.filter((key) => status?.checks[key] === 'failed').map(
                (key) =>
                  html`<dt>${checkNames[key]}</dt>
                    <dd>failed</dd>`,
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
                      ${
                        d.auth.kind === 'bearer'
                          ? html`${secretField('Replace Bearer token', 'token')}
                              <p>
                                Changing the endpoint requires a new token and clears tool
                                permissions.
                              </p>`
                          : html`${clientFields(d.auth)}
                              ${secretField('Replace client secret', 'clientSecret')}
                              <p>
                                Changing the endpoint, the token URL or the client ID requires the
                                client secret again. A new endpoint also clears tool permissions.
                              </p>`
                      }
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
            ${
              context.visitor
                ? html`<p>
                    ${s.giveToNewChannels ? 'New channels get this server.' : 'New channels do not get this server.'}
                    ${s.membersCanAssign ? 'Channel members can add this server.' : 'Only admins can add this server to a channel.'}
                  </p>`
                : html`<form method="post" class="stack" action="${url}/new-channels">
                      ${revision} ${newChannelsField(s.giveToNewChannels)}
                      <button>${icon('save')}Save</button>
                    </form>
                    <form method="post" class="stack" action="${url}/channel-members">
                      ${revision} ${channelMembersField(s.membersCanAssign)}
                      <button>${icon('save')}Save</button>
                    </form>`
            }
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
    { ...options, windowTitle: s.label, sub: 'MCP server', badge: problemLamp(problem) },
  );
}
