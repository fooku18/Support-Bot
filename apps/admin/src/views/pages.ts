/** Application settings pages. Each returns a complete HTML document. */

import { MODEL_EFFORTS } from '../generated/model-catalog.js';
import { toolReadiness, type CompiledDocument } from '../compile.js';
import { utcDay, type CostAggregate, type CostsView } from '../costs.js';
import { readinessMessage } from '../mcp-readiness.js';
import { centsText, type BudgetView } from '../budgets.js';
import type { McpLimitView } from '../mcp-limits.js';
import type { ChannelSkillsView } from '../skills-store.js';
import type { Listing, SlackChannel } from '../slack.js';
import type {
  AdminUser,
  AuditEntry,
  Channel,
  ChannelTool,
  Installation,
  ToolInstance,
  Schedule,
  ToolStatus,
  Webhook,
} from '../store.js';
import { MAX_WEBHOOK_INSTRUCTIONS_CHARS, MAX_WEBHOOK_NAME_CHARS } from '../store.js';
import {
  ATLASSIAN_READ_OPERATIONS,
  CREDENTIAL_KINDS,
  kindNeedsProbe,
  kindTakesNote,
  MAX_TOOL_NOTE_CHARS,
  TOOL_KIND_TITLES,
  TOOL_KINDS,
  type AtlassianSettings,
  type ChannelToolAssignment,
  type CloudflareSettings,
  type DatadogSettings,
  type ToolKind,
} from '../generated/tool-kinds.js';
import {
  confirmButton,
  count,
  csrfField,
  html,
  icon,
  iconAttrs,
  initials,
  lamp,
  page,
  postButton,
  raw,
  sparkline,
  time,
  type IconName,
  type PageContext,
  type PageOptions,
  type Raw,
} from './html.js';
import {
  currentStatus,
  enabledMcpTools,
  mcpCreateFields,
  mcpLimitsCard,
  mcpProblem,
  problemLamp,
  type McpDetail,
  type Problem,
} from './mcp.js';

const DAY_MS = 86_400_000;

export function loginPage(
  context: PageContext,
  {
    bootstrap = false,
    sso,
    passwordLogin,
  }: { bootstrap?: boolean; sso: boolean; passwordLogin: boolean },
): string {
  return page(
    'Sign in',
    context,
    html`${
      sso
        ? html`<div class="card">
            <div class="card-b stack">
              <div>
                <a class="button" href="/login/oidc">${icon('login')}Sign in with single sign-on</a>
              </div>
              ${
                passwordLogin
                  ? html`<p class="muted small">Password accounts sign in below.</p>`
                  : html``
              }
            </div>
          </div>`
        : html``
    }
    ${
      passwordLogin
        ? html`<form class="card" method="post" action="/login">
            <div class="card-b stack">
              <label class="field"
                >Name <input name="name" autocomplete="username" required autofocus
              /></label>
              <label class="field"
                >Password
                <input name="password" type="password" autocomplete="current-password" required
              /></label>
              <div><button type="submit">${icon('login')}Sign in</button></div>
            </div>
          </form>`
        : html``
    }
    ${
      bootstrap
        ? html`<p class="muted small">
            No admin exists yet. Create the first one inside the container:
            <code>node dist/cli.js create-admin &lt;name&gt;</code>
          </p>`
        : html``
    }`,
    { narrow: true },
  );
}

export function messagePage(title: string, context: PageContext, text: string): string {
  return page(
    title,
    context,
    html`<div class="card">
      <div class="card-b">
        <p>${text}</p>
        <p><a href="/workspaces">Back to workspaces</a></p>
      </div>
    </div>`,
    { narrow: true },
  );
}

/** The display name of a workspace (its team ID until Slack named it). */
function teamName(row: Installation): string {
  return row.teamName || row.teamId;
}

/** The workspace pages share a header: name and the four tabs. */
export function workspaceOptions(
  installation: Installation,
  current: 'channels' | 'tools' | 'defaults' | 'skills',
  windowTitle: string,
): PageOptions {
  const base = `/workspaces/${installation.teamId}`;
  return {
    section: 'workspaces',
    windowTitle,
    workspace: { installation, page: current },
    crumbs: [['Workspaces', '/workspaces']],
    sub: html`<span class="id">${installation.teamId}</span>`,
    tabs: [
      ['Channels', `${base}/channels`, current === 'channels'],
      ['Connections', `${base}/tools`, current === 'tools'],
      ['Defaults', `${base}/defaults`, current === 'defaults'],
      ['Skills', `${base}/skills`, current === 'skills'],
    ],
  };
}

function workspaceRow(row: Installation, actions: Raw): Raw {
  const name = teamName(row);
  return html`<div class="row">
    <span class="row-ic">${initials(name)}</span>
    <div class="row-main">
      <div class="row-title">
        <a href="/workspaces/${row.teamId}/channels">${name}</a>
      </div>
      <div class="row-meta">
        <span class="id">${row.teamId}</span>
        <span class="id">Bot ${row.botUserId} ${row.botId}</span>
        <span
          >Added ${time(row.installedAt)}${row.installedBy ? ` by ${row.installedBy}` : ''}</span
        >
      </div>
    </div>
    <div class="row-actions">${actions}</div>
  </div>`;
}

export function workspacesPage(
  context: PageContext,
  installations: Installation[],
  document: CompiledDocument,
): string {
  const rows = installations.map((row) =>
    workspaceRow(
      row,
      html`<a href="/workspaces/${row.teamId}/tools" ${iconAttrs('Connections')}
          >${icon('tools')}</a
        >
        <a href="/workspaces/${row.teamId}/defaults" ${iconAttrs('Defaults')}>${icon('prompt')}</a>
        ${
          context.visitor
            ? ''
            : confirmButton(
                `/workspaces/${row.teamId}/delete`,
                'Remove',
                'Deletes the bot token and every channel and person of this workspace. Adding it again starts from scratch.',
                context.csrf,
              )
        }`,
    ),
  );
  return page(
    'Workspaces',
    context,
    html`<p class="lead">Open a workspace to choose its channels.</p>
      <div class="list">
        ${
          rows.length > 0
            ? rows
            : html`<p class="empty">No workspace yet. Use Add to Slack to install the bot.</p>`
        }
      </div>
      <p class="muted small">
        The agent enforces configuration version ${document.version}.
        <a href="/config">See what it contains</a>.
      </p>`,
    {
      section: 'workspaces',
      actions: html`<a class="button" href="/slack/install">${icon('plus')}Add to Slack</a>`,
    },
  );
}

/** Why the bot does not answer in a channel, or nothing when it does. */
function channelLamp(enabled: boolean, botMember: boolean): Raw | null {
  if (!enabled) {
    return botMember
      ? lamp('idle', 'Off')
      : lamp('idle', 'Off', html`Invite the bot first: <code>/invite</code> in the channel.`);
  }
  if (!botMember) {
    return lamp('off', 'Not in the channel', html`Invite it again with <code>/invite</code>.`);
  }
  return null;
}

export interface ChannelSummary {
  autoReplies: boolean;
  newThreads: boolean;
  ownInstructions: boolean;
  ownModel: boolean;
  hasTools: boolean;
}

function channelChips(summary: ChannelSummary | undefined): Raw {
  const chips = [
    ...(summary?.autoReplies === false ? ['No follow-ups'] : []),
    ...(summary?.newThreads ? ['Answers new messages'] : []),
    ...(summary?.ownInstructions ? ['Own instructions'] : []),
    ...(summary?.ownModel ? ['Own model'] : []),
    ...(summary?.hasTools === false ? ['No tools'] : []),
  ];
  return chips.length === 0
    ? html`<span class="faint small">Uses the defaults</span>`
    : html`${chips.map((chip) => html`<span class="chip">${chip}</span>`)}`;
}

function plural(count: number, word: string): string {
  return `${count} ${word}${count === 1 ? '' : 's'}`;
}

export function channelsPage(
  context: PageContext,
  installation: Installation,
  stored: Channel[],
  live: Listing<SlackChannel>,
  summaries: ReadonlyMap<string, ChannelSummary>,
): string {
  const storedById = new Map(stored.map((row) => [row.channelId, row]));
  const ids = new Set([
    ...(live.rows ?? []).map((row) => row.id),
    ...stored.map((row) => row.channelId),
  ]);
  // The listing holds exactly the bot's channels; without one, the saved state stands.
  const liveById = live.rows === null ? null : new Map(live.rows.map((row) => [row.id, row]));
  const base = `/workspaces/${installation.teamId}/channels`;
  const channels = [...ids].map((id) => {
    const current = storedById.get(id);
    const slack = liveById?.get(id);
    return {
      id,
      current,
      name: slack?.name ?? current?.name ?? id,
      isPrivate: slack?.isPrivate ?? current?.isPrivate ?? false,
      botMember: liveById === null ? (current?.botMember ?? false) : slack !== undefined,
      enabled: current?.enabled ?? false,
    };
  });
  // Enabled channels first, then channels the bot is in, then by name.
  channels.sort(
    (a, b) =>
      Number(b.enabled) - Number(a.enabled) ||
      Number(b.botMember) - Number(a.botMember) ||
      a.name.localeCompare(b.name),
  );
  const member = channels.filter((row) => row.botMember).length;
  const answering = channels.filter((row) => row.botMember && row.enabled).length;
  const rows = channels.map(
    (row) =>
      html`<div class="row">
        <span class="row-ic">${icon(row.isPrivate ? 'lock' : 'channels')}</span>
        <div class="row-main">
          <div class="row-title">
            ${
              row.current !== undefined
                ? html`<a class="row-link" href="${base}/${row.id}/settings">#${row.name}</a>`
                : html`<span>#${row.name}</span>`
            }
            ${row.current?.isTest === true ? html`<span class="badge">Test</span>` : ''}
          </div>
        </div>
        <div class="row-side chips">
          ${channelLamp(row.enabled, row.botMember) ?? channelChips(summaries.get(row.id))}
          ${
            !row.enabled && row.botMember
              ? postButton(`${base}/${row.id}`, 'Turn on', context.csrf, { enabled: 'true' })
              : ''
          }
        </div>
      </div>`,
  );
  return page(
    teamName(installation),
    context,
    html`${
        live.error === null
          ? ''
          : html`<div class="notice err">
              <div>
                Slack did not list the channels (${live.error}).
                ${
                  live.rows === null
                    ? 'Only channels saved earlier are shown.'
                    : `Showing the list from ${time(live.fetchedAt)}.`
                }
              </div>
            </div>`
      }
      <div class="list">
        ${
          rows.length > 0
            ? rows
            : html`<p class="empty">
                The assistant is in no channel yet. Invite it to one with <code>/invite</code>.
              </p>`
        }
      </div>
      <p class="muted small">
        Inviting the assistant with <code>/invite</code> turns a channel on, except one shared
        beyond the workspace. Just invited? <a href="?refresh=1">Refresh the list</a>
      </p>`,
    {
      ...workspaceOptions(installation, 'channels', `Channels of ${teamName(installation)}`),
      sub: `The assistant is in ${plural(member, 'channel')} and answers in ${answering}.`,
    },
  );
}

type ChannelTab = 'settings' | 'tools' | 'webhooks' | 'schedules';

export const CHANNEL_TABS: readonly ChannelTab[] = ['settings', 'tools', 'webhooks', 'schedules'];

/** The channel page header: name, on or off, and the switch. */
function channelOptions(
  context: PageContext,
  installation: Installation,
  channel: Channel,
  tab: ChannelTab,
): PageOptions {
  const channelsPath = `/workspaces/${installation.teamId}/channels`;
  return {
    section: 'workspaces',
    workspace: { installation, page: 'channels' },
    crumbs: [
      ['Workspaces', '/workspaces'],
      [teamName(installation), channelsPath],
    ],
    badge: channel.enabled ? lamp('live', 'On') : lamp('idle', 'Off'),
    actions: channel.enabled
      ? postButton(
          `${channelsPath}/${channel.channelId}`,
          'Turn off',
          context.csrf,
          { enabled: 'false', back: tab },
          'quiet',
        )
      : channel.botMember
        ? postButton(`${channelsPath}/${channel.channelId}`, 'Turn on', context.csrf, {
            enabled: 'true',
            back: tab,
          })
        : undefined,
  };
}

// -- tools ----------------------------------------------------------------------

const KIND_ICONS: Record<ToolKind, IconName> = {
  gitlab: 'tools',
  atlassian: 'audit',
  datadog: 'activity',
  cloudflare: 'shield',
  slack: 'logo',
  webSearch: 'search',
  webFetch: 'download',
  optimizely: 'activity',
  opsgenie: 'alert',
  codeMode: 'zap',
};

const KIND_SUMMARIES: Record<ToolKind, string> = {
  gitlab:
    "Reads projects, issues, merge requests, pipelines, job logs and files. It is also the channel's switch for coding: when the deployment enables coding, the assistant can clone repositories and, in sandbox mode, change code and, with publishing on, open a merge request.",
  atlassian: 'Searches and reads Jira issues with their comments and Confluence pages.',
  datadog: "Reads logs, metrics, monitors and other data through Datadog's read-only tools.",
  cloudflare: 'Reads traffic, cache and firewall analytics and zone settings such as DNS records.',
  slack:
    'Reads linked messages and their threads, searches messages in public channels and looks up users. It never posts.',
  webSearch: "Searches the web through the model provider's hosted search, on models that have it.",
  webFetch: 'Reads one public web page for the assistant.',
  optimizely: 'Reads Feature Experimentation flags, rules, results and change history.',
  opsgenie:
    'Reads who is on call, how alerts are routed and escalated, and who responded to an alert.',
  codeMode:
    "Runs a short script in an isolate inside the assistant, without network or credentials, that batches the channel's other read tools and returns one combined result. It has nothing to do with coding.",
};

/** Host and settings fields of a kind, pre-filled from an instance when editing. */
function settingsFields(kind: ToolKind, instance: ToolInstance | null): Raw {
  const host = instance?.host ?? '';
  switch (kind) {
    case 'gitlab':
      return html`<label class="field"
        >Host <input name="host" value="${host}" placeholder="gitlab.example.com" required
      /></label>`;
    case 'atlassian': {
      const settings = instance?.settings as AtlassianSettings | undefined;
      const selected = settings?.operations ?? null;
      return html`<label class="field"
          >Site <input name="host" value="${host}" placeholder="example.atlassian.net" required
        /></label>
        <label class="field"
          >Cloud ID <input name="cloudId" value="${settings?.cloudId ?? ''}" required
        /></label>
        <label class="field"
          >Token owner email <input name="email" value="${settings?.email ?? ''}" required
        /></label>
        <fieldset class="field">
          <legend>Operations</legend>
          ${ATLASSIAN_READ_OPERATIONS.map(
            (name) =>
              html`<label
                ><input
                  type="checkbox"
                  name="op_${name}"
                  ${selected === null || selected.includes(name) ? 'checked' : ''}
                />
                ${name}</label
              >`,
          )}
        </fieldset>`;
    }
    case 'datadog': {
      const settings = instance?.settings as DatadogSettings | undefined;
      return html`<label class="field"
          >Site <input name="host" value="${host}" placeholder="datadoghq.eu" required
        /></label>
        <label class="field"
          >Toolsets <input name="toolsets" value="${settings?.toolsets ?? 'all'}"
        /></label>
        <label class="field"
          >Denied tools (comma list)
          <input name="denyTools" value="${(settings?.denyTools ?? []).join(', ')}"
        /></label>`;
    }
    case 'cloudflare': {
      const settings = instance?.settings as CloudflareSettings | undefined;
      return html`<label class="field"
          >Account ID (optional, enables account-level datasets)
          <input
            name="accountId"
            value="${settings?.accountId ?? ''}"
            placeholder="32 hex characters"
        /></label>
        <label class="field"
          >Zones (optional, one per line; empty = every zone the token can see)
          <textarea name="zones" rows="4" placeholder="example.com">
${(settings?.zones ?? []).join('\n')}</textarea>
        </label>`;
    }
    case 'optimizely':
      return html`<p class="muted small">
        Reads only: the assistant can search flags and read rules, results and change history of
        every active Feature Experimentation project the token can read (at most 10, by name). The
        token is an Optimizely personal access token; the tool never writes.
      </p>`;
    case 'opsgenie':
      return html`<p class="muted small">
        Reads only: the assistant can read routing rules, escalations, alert policy names and who is
        on call, and the response to one alert. The token is an Opsgenie API key of an account on
        api.opsgenie.com; the tool never writes or pages.
      </p>`;
    case 'webSearch':
      return html`<p class="muted small">
        The selected model provider runs hosted search on supported models (Claude Code's
        WebSearch). No endpoint or key; assigning this instance to a channel admits it.
      </p>`;
    case 'codeMode':
      return html`<p class="muted small">
        Code Mode: the model may run a short JavaScript program in a sandbox (no network, no
        credentials) that calls the channel's read-only service tools and returns one combined
        result. No endpoint or key; assigning this instance to a channel admits it.
      </p>`;
    default:
      return html``;
  }
}

function instanceProblem(instance: ToolInstance, status: ToolStatus | undefined): Problem | null {
  if (instance.status !== 'enabled') return { tone: 'idle', label: 'Off', detail: null };
  const { ready, detail } = toolReadiness(instance, status);
  if (ready) return null;
  return kindNeedsProbe(instance.kind) &&
    instance.hasCredential &&
    status?.credentialVersion !== instance.credentialVersion
    ? { tone: 'wait', label: 'Not checked yet', detail: null }
    : { tone: 'off', label: 'Not working', detail };
}

const PROBLEM_ORDER = { off: 0, wait: 1, fine: 2, idle: 3 };

export function connectionsOptions(installation: Installation, title: string): PageOptions {
  const options = workspaceOptions(installation, 'tools', title);
  return {
    ...options,
    crumbs: [...options.crumbs!, ['Connections', `/workspaces/${installation.teamId}/tools`]],
  };
}

/** Write-only credential fields: never pre-filled, empty keeps the stored one. */
function credentialFields(kind: ToolKind, stored: boolean): Raw {
  if (!CREDENTIAL_KINDS.includes(kind)) return html``;
  const fields =
    kind === 'atlassian'
      ? html`<label class="field"
            >Jira token <input name="credentialJira" type="password" autocomplete="off" /></label
          ><label class="field"
            >Confluence token <input name="credentialConfluence" type="password" autocomplete="off"
          /></label>`
      : html`<label class="field"
          >Token <input name="credential" type="password" autocomplete="off"
        /></label>`;
  return stored
    ? html`${fields}
        <p class="muted small">A stored token is never shown; leave empty to keep it.</p>`
    : fields;
}

export function connectionsPage(
  context: PageContext,
  installation: Installation,
  instances: ToolInstance[],
  statuses: ReadonlyMap<string, ToolStatus>,
  assignments: ChannelTool[],
  servers: McpDetail[] | null,
): string {
  const base = `/workspaces/${installation.teamId}/tools`;
  const rows = [
    ...instances.map((instance) => ({
      href: `${base}/${instance.id}`,
      icon: KIND_ICONS[instance.kind],
      label: instance.label,
      kind: [
        TOOL_KIND_TITLES[instance.kind],
        ...(instance.host === null ? [] : [instance.host]),
      ].join(' · '),
      channels: assignments.filter((row) => row.instanceId === instance.id).length,
      problem: instanceProblem(instance, statuses.get(instance.id)),
    })),
    ...(servers ?? []).map((detail) => ({
      href: `/workspaces/${installation.teamId}/mcp-servers/${detail.server.id}`,
      icon: 'tools' as const,
      label: detail.server.label,
      kind:
        currentStatus(detail)?.ready === true
          ? `MCP server, ${plural(enabledMcpTools(detail).length, 'tool')}`
          : 'MCP server',
      channels: detail.channels.length,
      problem: mcpProblem(detail),
    })),
  ].sort(
    (a, b) =>
      PROBLEM_ORDER[a.problem?.tone ?? 'fine'] - PROBLEM_ORDER[b.problem?.tone ?? 'fine'] ||
      a.label.localeCompare(b.label),
  );
  const broken = rows.filter((row) => row.problem?.tone === 'off').length;
  return page(
    'Connections',
    context,
    html`<div class="list">
        ${
          rows.length > 0
            ? rows.map(
                (row) =>
                  html`<a class="row row-go" href="${row.href}">
                    <span class="row-ic ${row.problem?.tone === 'off' ? 'off' : ''}"
                      >${icon(row.problem?.tone === 'off' ? 'alert' : row.icon)}</span
                    >
                    <span class="row-main">
                      <span class="row-title">${row.label}</span>
                      <span class="row-meta">${row.kind}</span>
                    </span>
                    <span class="row-side">
                      ${
                        row.problem === null
                          ? ''
                          : lamp(
                              row.problem.tone,
                              row.problem.label,
                              row.problem.detail ?? undefined,
                            )
                      }
                      <span class="faint small">${plural(row.channels, 'channel')}</span>
                    </span>
                  </a>`,
              )
            : html`<p class="empty">No connection yet.</p>`
        }
      </div>
      ${context.visitor ? html`<p class="muted small">Only admins can add or change connections.</p>` : ''}`,
    {
      ...workspaceOptions(installation, 'tools', `Connections of ${teamName(installation)}`),
      sub:
        broken === 0
          ? 'The systems the assistant can use.'
          : `The systems the assistant can use. ${broken} not working.`,
      ...(!context.visitor && {
        actions: html`<form class="inline" method="get" action="${base}/new">
          <select name="kind" aria-label="Kind">
            ${TOOL_KINDS.map((kind) => html`<option value="${kind}">${TOOL_KIND_TITLES[kind]}</option>`)}
            ${context.mcpEnabled ? html`<option value="mcp">MCP server</option>` : ''}
          </select>
          <button type="submit">${icon('plus')}Add connection</button>
        </form>`,
      }),
    },
  );
}

export function newConnectionPage(
  context: PageContext,
  installation: Installation,
  kind: ToolKind | 'mcp',
): string {
  const workspacePath = `/workspaces/${installation.teamId}`;
  const title = kind === 'mcp' ? 'MCP server' : TOOL_KIND_TITLES[kind];
  return page(
    `Add ${title}`,
    context,
    html`<p class="lead">
        ${
          kind === 'mcp'
            ? 'Read tools of a remote MCP server over HTTPS. Use a token or client that can only read.'
            : KIND_SUMMARIES[kind]
        }
      </p>
      <form
        class="card"
        method="post"
        action="${workspacePath}/${kind === 'mcp' ? 'mcp-servers' : 'tools'}"
      >
        <div class="card-b stack">
          ${csrfField(context.csrf)}
          ${
            kind === 'mcp'
              ? mcpCreateFields()
              : html`<input type="hidden" name="kind" value="${kind}" />
                  <label class="field"
                    >Label <input name="label" placeholder="${title}" required
                  /></label>
                  ${settingsFields(kind, null)} ${credentialFields(kind, false)}`
          }
        </div>
        <div class="card-f">
          <button type="submit">${icon('plus')}Add connection</button>
        </div>
      </form>`,
    { ...connectionsOptions(installation, `Add ${title}`), sub: 'New connection' },
  );
}

export function connectionPage(
  context: PageContext,
  installation: Installation,
  instance: ToolInstance,
  status: ToolStatus | undefined,
  users: Channel[],
): string {
  const base = `/workspaces/${installation.teamId}`;
  const path = `${base}/tools/${instance.id}`;
  const problem = instanceProblem(instance, status);
  const used = plural(users.length, 'channel');
  const on = instance.status === 'enabled';
  return page(
    instance.label,
    context,
    html`${
        problem?.tone === 'off'
          ? html`<div class="notice err">
              <div>
                <strong>Not working:</strong> ${problem.detail ?? 'not ready'}.
                ${
                  users.length === 0
                    ? ''
                    : `Until it works, the assistant answers without it in ${used}.`
                }
              </div>
            </div>`
          : problem?.tone === 'wait'
            ? html`<div class="notice wait">
                <div>Not checked since the last change. The check runs within seconds.</div>
              </div>`
            : ''
      }
      ${
        context.visitor
          ? html`<section class="card">
              <div class="card-b">
                <dl class="kv">
                  <dt>Kind</dt>
                  <dd>${TOOL_KIND_TITLES[instance.kind]}</dd>
                  ${
                    instance.host === null
                      ? ''
                      : html`<dt>Host</dt>
                          <dd>${instance.host}</dd>`
                  }
                </dl>
                <p class="muted small">Only admins can change connections.</p>
              </div>
            </section>`
          : html`<form class="card" method="post" action="${path}">
              <div class="card-b stack">
                ${csrfField(context.csrf)}
                <label class="field"
                  >Label <input name="label" value="${instance.label}" required
                /></label>
                ${settingsFields(instance.kind, instance)}
                ${credentialFields(instance.kind, instance.hasCredential)}
                ${
                  kindTakesNote(instance.kind)
                    ? html`<label class="field"
                        >Note for the assistant (optional; added to this tool's descriptions)
                        <textarea name="note" maxlength="${MAX_TOOL_NOTE_CHARS}" rows="4">
${instance.note ?? ''}</textarea>
                      </label>`
                    : ''
                }
              </div>
              <div class="card-f">
                <button type="submit">${icon('save')}Save changes</button>
              </div>
            </form>`
      }
      <details class="card">
        <summary class="card-h"><h2>${icon('channels')}Used by ${used}</h2></summary>
        <div class="card-b stack">
          ${
            users.length === 0
              ? 'No channel uses it.'
              : users.map(
                  (row) =>
                    html`<a href="${base}/channels/${row.channelId}/tools"
                      >#${row.name || row.channelId}</a
                    >`,
                )
          }
        </div>
      </details>
      ${
        context.visitor
          ? ''
          : html`<section class="card">
              <div class="row">
                <div class="row-main">
                  <div class="row-title">${on ? 'Turn off' : 'Turn on'}</div>
                  <div class="row-meta">
                    ${
                      on
                        ? `The assistant stops using it in ${used}. Their settings stay.`
                        : `The assistant uses it again in ${used}.`
                    }
                  </div>
                </div>
                ${postButton(
                  `${path}/status`,
                  on ? 'Turn off' : 'Turn on',
                  context.csrf,
                  { status: on ? 'disabled' : 'enabled' },
                  on ? 'quiet' : 'primary',
                )}
              </div>
              <div class="row">
                <div class="row-main">
                  <div class="row-title">Delete this connection</div>
                  <div class="row-meta">
                    ${
                      users.length === 0
                        ? 'Deletes the connection and its stored token.'
                        : 'Remove it from its channels first.'
                    }
                  </div>
                </div>
                ${
                  users.length === 0
                    ? confirmButton(
                        `${path}/delete`,
                        'Delete connection',
                        `Delete ${instance.label}? This cannot be undone.`,
                        context.csrf,
                      )
                    : html`<button type="button" class="quiet" disabled>Delete connection</button>`
                }
              </div>
            </section>`
      }`,
    {
      ...connectionsOptions(installation, instance.label),
      badge: problemLamp(problem),
      sub: TOOL_KIND_TITLES[instance.kind],
    },
  );
}

/** Where a channel's or workspace's model comes from (channel → workspace → deployment). */
export interface ModelView {
  fingerprint: string | null;
  /** The key new runs use; null when the deployment has no allowlist. */
  effective: string | null;
  source: 'channel' | 'workspace' | 'deployment';
  channel: string | null;
  workspace: string | null;
  deployment: string | null;
  channelEffort: string | null;
  workspaceEffort: string | null;
  channelCoding: string | null;
  workspaceCoding: string | null;
  channelPlanning: string | null;
  workspacePlanning: string | null;
  /** False when the assigned key is absent from MODEL_CATALOG. */
  available: boolean;
  /** The deployment's keys; empty hides the controls. */
  keys: string[];
  labels?: Record<string, string>;
  route?: string | null;
  modelId?: string | null;
  webSearch?: boolean;
}

const ANSWER_HELP = 'Answers questions, investigates and diagnoses.';
const PLANNING_HELP =
  'Explores the code and proposes the plan for a requested code change (sandbox coding). A different model than the answer model takes the request over in a new run of the thread.';
const CODING_HELP =
  'Carries out a confirmed plan. A different model than the planning model takes over in a new run of the thread.';
const PLANNING_FALLBACK = 'the coding model, else the answer model';
const CODING_FALLBACK = 'the planning model, else the answer model';

function modelLabel(view: ModelView, key: string): string {
  return view.labels?.[key] ? `${view.labels[key]} (${key})` : key;
}

function roleSelect(
  view: ModelView,
  name: string,
  label: string,
  selected: string | null,
  inherited: string,
  help: string,
): Raw {
  const keys =
    selected !== null && !view.keys.includes(selected) ? [...view.keys, selected] : view.keys;
  return html`<label class="field"
      >${label}
      <select name="${name}" aria-label="${label}">
        <option value="inherit" ${selected === null ? 'selected' : ''}>
          Inherit (${inherited})
        </option>
        ${keys.map(
          (key) =>
            html`<option value="${key}" ${key === selected ? 'selected' : ''}>
              ${modelLabel(view, key)}${key === view.deployment ? ' (deployment default)' : ''}${
                view.keys.includes(key) ? '' : ' (no longer offered)'
              }
            </option>`,
        )}
      </select></label
    >
    <p class="muted small">${help}</p>`;
}

function effortSelect(selected: string | null, inherited: string): Raw {
  const offered: readonly string[] = MODEL_EFFORTS;
  const efforts =
    selected !== null && !offered.includes(selected) ? [...offered, selected] : offered;
  return html`<label class="field"
    >Effort
    <select name="effort" aria-label="Effort">
      <option value="inherit" ${selected === null ? 'selected' : ''}>Inherit (${inherited})</option>
      ${efforts.map(
        (effort) =>
          html`<option value="${effort}" ${effort === selected ? 'selected' : ''}>
            ${effort}${offered.includes(effort) ? '' : ' (no longer offered)'}
          </option>`,
      )}
    </select></label
  >`;
}

/** The workspace's default models and effort. Hidden without an allowlist. */
function modelPanel(context: PageContext, action: string, view: ModelView): Raw {
  if (view.keys.length === 0) return html``;
  return html`<form class="card" method="post" action="${action}" id="model">
    <div class="card-h">
      <h2>${icon('model')}Model</h2>
      <p>
        The default models and reasoning effort of channels in this workspace that have none of
        their own.
      </p>
    </div>
    <div class="card-b stack">
      ${csrfField(context.csrf)}
      ${roleSelect(
        view,
        'key',
        'Model (answers)',
        view.workspace,
        `deployment default: ${view.deployment ?? '—'}`,
        ANSWER_HELP,
      )}
      ${effortSelect(view.workspaceEffort, 'provider default')}
      ${roleSelect(
        view,
        'planningKey',
        'Planning model',
        view.workspacePlanning,
        PLANNING_FALLBACK,
        PLANNING_HELP,
      )}
      ${roleSelect(
        view,
        'codingKey',
        'Coding model',
        view.workspaceCoding,
        CODING_FALLBACK,
        CODING_HELP,
      )}
      <p class="muted small">The effort applies to all three models.</p>
      <div>
        ${
          view.available
            ? lamp(
                'live',
                `Runs use ${view.effective ?? '—'} · ${view.workspaceEffort ?? 'provider default'} effort`,
                `model from the ${view.source}`,
              )
            : lamp(
                'off',
                `${view.effective ?? '—'} is no longer offered`,
                'Choose a model from the deployment catalog to allow new runs.',
              )
        }
      </div>
    </div>
    <div class="card-f"><button type="submit">${icon('save')}Save model</button></div>
  </form>`;
}

/** Where a channel's or workspace's system prompt comes from (channel → workspace → none). */
export interface PromptView {
  fingerprint: string | null;
  channel: string | null;
  workspace: string | null;
  maxChars: number;
}

/** The workspace instructions every channel receives before its own. */
function promptPanel(context: PageContext, action: string, view: PromptView): Raw {
  return html`<section class="card" id="prompt">
    <div class="card-h">
      <h2>${icon('prompt')}System prompt</h2>
      <p>
        The instructions every channel in this workspace receives after the assistant's fixed rules.
        A channel prompt follows them. At most ${view.maxChars} characters.
      </p>
    </div>
    <form class="card-b stack" method="post" action="${action}" id="prompt-form">
      ${csrfField(context.csrf)}
      <label class="field"
        >Instructions
        <textarea name="text" maxlength="${view.maxChars}" rows="8" aria-label="System prompt">
${view.workspace ?? ''}</textarea>
      </label>
      <div>
        ${
          view.workspace === null
            ? lamp('idle', 'No workspace prompt')
            : lamp('live', `${view.workspace.length} characters`)
        }
      </div>
    </form>
    <div class="card-f">
      ${
        view.workspace !== null
          ? postButton(action, 'Clear', context.csrf, { reset: 'true' }, 'quiet', {
              icon: 'reset',
            })
          : html``
      }
      <button type="submit" form="prompt-form">${icon('save')}Save prompt</button>
    </div>
  </section>`;
}

/** The read-only view of the workspace model for people who are not admins. */
function modelFacts(view: ModelView): Raw {
  if (view.keys.length === 0) return html``;
  const deployment = `deployment default: ${view.deployment ?? '—'}`;
  return html`<section class="card" id="model">
    <div class="card-h">
      <h2>${icon('model')}Model</h2>
      <p>
        The default models and reasoning effort of channels in this workspace that have none of
        their own.
      </p>
    </div>
    <div class="card-b">
      <dl class="kv facts">
        <dt>Model (answers)</dt>
        <dd>${view.workspace ?? `Inherit (${deployment})`}</dd>
        <dt>Effort</dt>
        <dd>${view.workspaceEffort ?? 'Inherit (provider default)'}</dd>
        <dt>Planning model</dt>
        <dd>${view.workspacePlanning ?? `Inherit (${PLANNING_FALLBACK})`}</dd>
        <dt>Coding model</dt>
        <dd>${view.workspaceCoding ?? `Inherit (${CODING_FALLBACK})`}</dd>
      </dl>
    </div>
  </section>`;
}

/** The workspace instructions for people who are not admins. */
function promptFacts(view: PromptView): Raw {
  return html`<section class="card" id="prompt">
    <div class="card-h">
      <h2>${icon('prompt')}Instructions</h2>
      <p>
        The instructions every channel in this workspace receives after the assistant's fixed rules.
        A channel's own instructions follow them.
      </p>
    </div>
    <div class="card-b">
      ${
        view.workspace === null
          ? html`<p class="empty">No workspace instructions.</p>`
          : html`<pre>${view.workspace}</pre>`
      }
    </div>
  </section>`;
}

/** USD with cents, and enough digits to show an amount under a dollar. */
export function usd(value: number): string {
  return value.toLocaleString('en-US', {
    style: 'currency',
    currency: 'USD',
    minimumFractionDigits: 2,
    maximumFractionDigits: value > 0 && value < 1 ? 2 - Math.floor(Math.log10(value)) : 2,
  });
}

/** A workspace or channel monthly budget: admins edit it, everyone else reads it. */
function budgetCard(
  context: PageContext,
  action: string,
  budget: BudgetView,
  scope: 'workspace' | 'channel',
): Raw {
  const spent = usd(budget.spentMicros / 1_000_000);
  const coverage =
    budget.pricedSteps < budget.steps
      ? ` ${budget.pricedSteps} of ${budget.steps} steps priced.`
      : '';
  return html`<section class="card" id="budget">
    <div class="card-h">
      <h2>${icon('analytics')}Monthly budget</h2>
      <p>
        Caps the estimated model cost of
        ${scope === 'workspace' ? 'the workspace, all its channels together' : 'this channel'} per
        calendar month (UTC); Studio is not counted. Once it is used up the assistant starts no new
        work here and says so in the thread; work already running finishes. A new month, or a higher
        budget, frees it again.
      </p>
    </div>
    <div class="card-b stack">
      <div class="row">
        <span class="row-main">
          <span class="row-title"
            >${
              budget.limitCents === null
                ? `${spent} spent in ${budget.month}, no budget`
                : `${spent} of $${centsText(budget.limitCents)} spent in ${budget.month}`
            }${budget.exhausted ? html` <span class="badge">Used up</span>` : ''}</span
          >
          <span class="row-meta">Resets ${budget.resetsAt.slice(0, 10)} (UTC).${coverage}</span>
        </span>
      </div>
      ${
        context.visitor !== true
          ? html`<form class="fields" method="post" action="${action}">
              ${csrfField(context.csrf)}
              <label class="field"
                >Monthly budget in USD
                <input
                  name="monthlyUsd"
                  inputmode="decimal"
                  placeholder="No budget"
                  value="${budget.limitCents === null ? '' : centsText(budget.limitCents)}"
              /></label>
              <p class="muted small">Leave empty to remove the budget. 0 stops new work at once.</p>
              <div><button type="submit">${icon('save')}Save budget</button></div>
            </form>`
          : html`<p class="muted small">Only admins can change the budget.</p>`
      }
    </div>
  </section>`;
}

/** The admin's one switch for cross-posting in the workspace's public channels. */
function crossPostCard(context: PageContext, base: string, on: boolean): Raw {
  return html`<section class="card" id="cross-post">
    <div class="row">
      <div class="row-main">
        <div class="row-title">Cross-posting ${on ? lamp('live', 'On') : lamp('idle', 'Off')}</div>
        <div class="row-meta">
          When asked in a thread of an enabled public channel of this workspace, the assistant can
          post a summary to another public channel of the workspace after the person who asked
          presses Post. One switch for all channels: turning it off stops cross-posting everywhere
          at once, also for cards already shown. Off by default. Admins only.
        </div>
      </div>
      ${
        context.visitor !== true
          ? postButton(
              `${base}/cross-post`,
              on ? 'Turn off' : 'Turn on',
              context.csrf,
              { crossPost: on ? 'false' : 'true' },
              'quiet',
            )
          : ''
      }
    </div>
  </section>`;
}

/** The workspace defaults: instructions, model, trusted bot senders and cross-posting. Only admins change them. */
export function defaultsPage(
  context: PageContext,
  installation: Installation,
  model: ModelView,
  prompt: PromptView,
  names: ReadonlyMap<string, string>,
  budget: BudgetView,
  crossPost: boolean,
): string {
  const base = `/workspaces/${installation.teamId}`;
  const admin = context.visitor !== true;
  const senders = installation.trustedBotSenders.map(
    (sender) =>
      html`<div class="row">
        <span>${names.get(sender.botId) ?? ''} <span class="id">${sender.botId}</span></span>
        <span
          >${
            sender.allChannels
              ? 'all channels'
              : sender.channelIds.map((id) => (names.has(id) ? `#${names.get(id)}` : id)).join(', ')
          }</span
        >
        ${
          admin
            ? confirmButton(
                `${base}/trusted-senders/${sender.botId}/delete`,
                'Remove sender',
                'That bot can no longer talk to the assistant as a person.',
                context.csrf,
              )
            : ''
        }
      </div>`,
  );
  return page(
    teamName(installation),
    context,
    html`${admin ? '' : html`<p class="lead">Only admins can change these.</p>`}
      <div class="split even">
        <div>${admin ? modelPanel(context, `${base}/tools/model`, model) : modelFacts(model)}</div>
        <div>
          ${admin ? promptPanel(context, `${base}/tools/prompt`, prompt) : promptFacts(prompt)}
        </div>
      </div>
      <section class="card" id="trusted-senders">
        <div class="card-h">
          <h2>${icon('bot')}Trusted bot senders</h2>
          <p>
            Bots the assistant treats as a person in their listed channels: the live-test harness,
            or an alert or incident bot that opens threads in a channel that answers every new
            thread. Other bots are ignored.
          </p>
        </div>
        <div class="list">
          ${senders.length > 0 ? senders : html`<p class="empty">No trusted bot sender.</p>`}
        </div>
        ${
          admin
            ? html`<form class="card-b fields" method="post" action="${base}/trusted-senders">
                ${csrfField(context.csrf)}
                <label class="field">Bot ID <input name="botId" required /></label>
                <label class="field"
                  >Channel IDs, comma-separated <input name="channelIds"
                /></label>
                <label class="field"
                  ><input type="checkbox" name="allChannels" /> All channels (leave channel IDs
                  empty): the bot counts as a person in every channel</label
                >
                <button type="submit" class="quiet">${icon('plus')}Add sender</button>
              </form>`
            : ''
        }
      </section>
      ${crossPostCard(context, base, crossPost)}
      ${budgetCard(context, `${base}/budget`, budget, 'workspace')}`,
    workspaceOptions(installation, 'defaults', `Defaults of ${teamName(installation)}`),
  );
}

export interface ChannelToolsView {
  mcp?: {
    fingerprint: string;
    serverIds: string[];
    servers: McpDetail[];
    /** The daily call limits of the assigned servers, by server ID; the Tools tab shows them. */
    limits: Map<string, McpLimitView>;
  };
  skills?: ChannelSkillsView & { canAssign?: boolean };
  fingerprint: string;
  model: ModelView;
  prompt: PromptView;
  /** "Automatic thread replies" (default on). */
  autoReplies: boolean;
  newThreads: boolean;
  tools: Array<{
    kind: ToolKind;
    instanceId: string;
    label: string;
    ready: boolean;
    detail: string | null;
  }>;
  compiled: ChannelToolAssignment | null;
  webhooks?: { rows: Webhook[]; createdUrl: string | null };
  /** The channel's monthly budget; the Settings tab shows it. */
  budget?: BudgetView;
  schedules?: Schedule[];
  trustedBots?: TrustedBotsView;
  draftPrompt?: string;
}

export interface TrustedBotsView {
  trusted: Array<{ botId: string; name: string | null; everywhere: boolean }>;
  /** Untrusted bots that posted lately; null when they were not or could not be read. */
  recent: Array<{ botId: string; name: string | null }> | null;
}

function trustedBotsCard(context: PageContext, base: string, view: TrustedBotsView): Raw {
  const canChange = context.signedIn === true;
  const row = (bot: { botId: string; name: string | null }, meta: string, action: Raw | string) =>
    html`<div class="row">
      <div class="row-main">
        <div class="row-title">
          ${bot.name ?? 'Unknown bot'} <span class="id">${bot.botId}</span>
        </div>
        <div class="row-meta">${meta}</div>
      </div>
      ${action}
    </div>`;
  return html`<section class="card" id="trusted-bots">
    <div class="card-h">
      <h2>${icon('bot')}Trusted bots</h2>
      <p>
        A trusted bot's messages count as requests from a person, for example from an alert bot in a
        channel that answers new top-level messages. Trust only bots whose messages you would act on
        yourself. The assistant ignores all other bots.
        ${canChange ? '' : 'Members of the Slack channel can change this after signing in.'}
      </p>
    </div>
    <div class="list">
      ${
        view.trusted.length === 0
          ? html`<p class="empty">No trusted bot in this channel.</p>`
          : view.trusted.map((bot) =>
              row(
                bot,
                bot.everywhere ? 'Trusted in all channels, by an admin' : 'Trusted in this channel',
                canChange && !bot.everywhere
                  ? confirmButton(
                      `${base}/settings/trusted-bots/${bot.botId}/delete`,
                      'Stop trusting',
                      'The assistant then ignores this bot in this channel.',
                      context.csrf,
                    )
                  : '',
              ),
            )
      }
      ${
        !canChange
          ? ''
          : view.recent === null
            ? html`<p class="empty">
                Slack did not list the bots that posted here. Reload the page to try again.
              </p>`
            : view.recent.length === 0
              ? html`<p class="empty">No other bot posted here recently.</p>`
              : view.recent.map((bot) =>
                  row(
                    bot,
                    'Posted here recently, ignored by the assistant',
                    postButton(
                      `${base}/settings/trusted-bots`,
                      'Trust in this channel',
                      context.csrf,
                      { botId: bot.botId },
                      'quiet',
                    ),
                  ),
                )
      }
    </div>
  </section>`;
}

function webhookRow(context: PageContext, base: string, row: Webhook, write: boolean): Raw {
  const action = `${base}/webhooks/${row.id}`;
  return html`<details class="row-details">
    <summary class="row">
      <span class="row-ic">${icon('zap')}</span>
      <span class="row-main">
        <span class="row-title">${row.name}</span>
        <span class="row-meta"><span>Runs as ${row.creatorUserId}</span></span>
      </span>
      <span class="row-side">${row.enabled ? lamp('live', 'On') : lamp('idle', 'Off')}</span>
      ${
        write
          ? html`<span class="row-actions">
              ${
                row.enabled
                  ? postButton(action, 'Turn off', context.csrf, { enabled: 'false' }, 'quiet', {
                      icon: 'disable',
                      iconOnly: true,
                      tone: 'stop',
                    })
                  : postButton(action, 'Turn on', context.csrf, { enabled: 'true' }, 'primary', {
                      icon: 'enable',
                      iconOnly: true,
                      tone: 'go',
                    })
              }
              ${confirmButton(
                `${action}/delete`,
                'Delete webhook',
                `Delete ${row.name}? Its URL stops working at once.`,
                context.csrf,
              )}
            </span>`
          : html``
      }
    </summary>
    ${
      write
        ? html`<form class="card-b stack" method="post" action="${action}">
            ${csrfField(context.csrf)}
            <label class="field"
              >Name
              <input name="name" value="${row.name}" maxlength="${MAX_WEBHOOK_NAME_CHARS}" required
            /></label>
            <label class="field"
              >Instructions
              <textarea
                name="instructions"
                rows="4"
                maxlength="${MAX_WEBHOOK_INSTRUCTIONS_CHARS}"
                required
              >
${row.instructions}</textarea>
            </label>
            <div><button type="submit">${icon('save')}Save</button></div>
          </form>`
        : html`<pre>${row.instructions}</pre>`
    }
  </details>`;
}

function webhooksCard(
  context: PageContext,
  base: string,
  view: NonNullable<ChannelToolsView['webhooks']>,
): Raw {
  const write = context.signedIn === true;
  const localAdmin = write && context.visitor !== true;
  return html`<section class="card" id="webhooks">
    <div class="card-h">
      <h2>${icon('zap')}Webhooks</h2>
      <p>
        Any system that can send an HTTP POST can wake the assistant in this channel. For each
        delivery it follows the webhook's instructions and posts a new thread here, or stays silent
        when the instructions say so. It runs read-only, as the person who added the webhook.
      </p>
    </div>
    ${
      view.createdUrl === null
        ? html``
        : html`<div class="card-b">
            <div class="notice ok" role="status">
              <div>
                <strong>Copy the URL now. It is not shown again.</strong>
                Anyone with the URL can post to this webhook.
                <code class="secret">${view.createdUrl}</code>
              </div>
            </div>
          </div>`
    }
    <div class="list">
      ${
        view.rows.length > 0
          ? view.rows.map((row) => webhookRow(context, base, row, write))
          : html`<p class="empty">No webhooks.</p>`
      }
    </div>
    ${
      write
        ? html`<details class="disclose card-b">
            <summary>${icon('plus')}Add webhook</summary>
            <form class="stack" method="post" action="${base}/webhooks">
              ${csrfField(context.csrf)}
              <label class="field"
                >Name
                <input
                  name="name"
                  maxlength="${MAX_WEBHOOK_NAME_CHARS}"
                  placeholder="e.g. Critical alerts"
                  required
              /></label>
              <label class="field"
                >Instructions
                <textarea
                  name="instructions"
                  rows="4"
                  maxlength="${MAX_WEBHOOK_INSTRUCTIONS_CHARS}"
                  placeholder="What should the assistant do with each delivery? When should it stay silent?"
                  required
                ></textarea>
              </label>
              ${
                localAdmin
                  ? html`<label class="field"
                      >Runs as (Slack user ID)
                      <input name="creatorUserId" placeholder="U0123456789" required
                    /></label>`
                  : html``
              }
              <div><button type="submit">${icon('plus')}Add webhook</button></div>
            </form>
          </details>`
        : html``
    }
  </section>`;
}

function nextRunText(row: Schedule): string {
  if (row.nextRunAt === Number.MAX_SAFE_INTEGER) return 'never';
  return new Intl.DateTimeFormat('en-GB', {
    timeZone: row.timezone,
    weekday: 'short',
    day: 'numeric',
    month: 'short',
    hour: '2-digit',
    minute: '2-digit',
  }).format(new Date(row.nextRunAt));
}

function scheduleFields(row: Schedule | null): Raw {
  return html`<label class="field"
      >Name
      <input
        name="name"
        value="${row?.name ?? ''}"
        maxlength="${MAX_WEBHOOK_NAME_CHARS}"
        placeholder="e.g. Morning alert summary"
        required
    /></label>
    <label class="field"
      >Instructions
      <textarea
        name="instructions"
        rows="4"
        maxlength="${MAX_WEBHOOK_INSTRUCTIONS_CHARS}"
        placeholder="What should the assistant check and post each time? When should it stay silent?"
        required
      >
${row?.instructions ?? ''}</textarea>
    </label>
    <label class="field"
      >Schedule (cron: minute hour day month weekday)
      <input
        name="cron"
        value="${row?.cron ?? ''}"
        maxlength="100"
        placeholder="0 9 * * 1-5"
        required
    /></label>
    <label class="field"
      >Time zone
      <input
        name="timezone"
        value="${row?.timezone ?? ''}"
        maxlength="64"
        placeholder="Europe/Berlin"
        required
    /></label>`;
}

function scheduleRow(context: PageContext, base: string, row: Schedule, write: boolean): Raw {
  const action = `${base}/schedules/${row.id}`;
  return html`<details class="row-details">
    <summary class="row">
      <span class="row-ic">${icon('clock')}</span>
      <span class="row-main">
        <span class="row-title">${row.name}</span>
        <span class="row-meta"
          ><span><code>${row.cron}</code> ${row.timezone}</span
          ><span>Next run ${row.enabled ? nextRunText(row) : 'when turned on'}</span
          ><span>Runs as ${row.creatorUserId}</span></span
        >
      </span>
      <span class="row-side">${row.enabled ? lamp('live', 'On') : lamp('idle', 'Off')}</span>
      ${
        write
          ? html`<span class="row-actions">
              ${
                row.enabled
                  ? html`${postButton(`${action}/run`, 'Run now', context.csrf, {}, 'quiet', {
                      icon: 'play',
                      iconOnly: true,
                    })}${postButton(
                      action,
                      'Turn off',
                      context.csrf,
                      { enabled: 'false' },
                      'quiet',
                      {
                        icon: 'disable',
                        iconOnly: true,
                        tone: 'stop',
                      },
                    )}`
                  : postButton(action, 'Turn on', context.csrf, { enabled: 'true' }, 'primary', {
                      icon: 'enable',
                      iconOnly: true,
                      tone: 'go',
                    })
              }
              ${confirmButton(
                `${action}/delete`,
                'Delete schedule',
                `Delete ${row.name}? It stops running at once.`,
                context.csrf,
              )}
            </span>`
          : html``
      }
    </summary>
    ${
      write
        ? html`<form class="card-b stack" method="post" action="${action}">
            ${csrfField(context.csrf)} ${scheduleFields(row)}
            <div><button type="submit">${icon('save')}Save</button></div>
          </form>`
        : html`<pre>${row.instructions}</pre>`
    }
  </details>`;
}

function schedulesCard(context: PageContext, base: string, rows: Schedule[]): Raw {
  const write = context.signedIn === true;
  const localAdmin = write && context.visitor !== true;
  return html`<section class="card" id="schedules">
    <div class="card-h">
      <h2>${icon('clock')}Schedules</h2>
      <p>
        The assistant runs at the times of each schedule, follows its instructions and posts a new
        thread here, or stays silent when the instructions say so. It runs read-only, as the person
        who added the schedule. Runs are at least an hour apart; a run missed by more than an hour
        is skipped.
      </p>
    </div>
    <div class="list">
      ${
        rows.length > 0
          ? rows.map((row) => scheduleRow(context, base, row, write))
          : html`<p class="empty">No schedules.</p>`
      }
    </div>
    ${
      write
        ? html`<details class="disclose card-b">
            <summary>${icon('plus')}Add schedule</summary>
            <form class="stack" method="post" action="${base}/schedules">
              ${csrfField(context.csrf)} ${scheduleFields(null)}
              ${
                localAdmin
                  ? html`<label class="field"
                      >Runs as (Slack user ID)
                      <input name="creatorUserId" placeholder="U0123456789" required
                    /></label>`
                  : html``
              }
              <div><button type="submit">${icon('plus')}Add schedule</button></div>
            </form>
          </details>`
        : html``
    }
  </section>`;
}

function listed(items: string[]): string {
  return items.length < 2
    ? items.join('')
    : `${items.slice(0, -1).join(', ')} and ${items[items.length - 1]}`;
}

function readBack(channel: Channel, view: ChannelToolsView): string {
  const when = listed([
    'mentions',
    ...(view.autoReplies ? ['follow-ups'] : []),
    ...(view.newThreads ? ['new top-level messages'] : []),
  ]);
  const count = view.tools.length + (view.mcp?.serverIds.length ?? 0);
  const tools = count === 0 ? 'no tools' : count === 1 ? '1 tool' : `${count} tools`;
  if (!channel.enabled)
    return channel.botMember
      ? `The assistant is in this channel and stays quiet while it is off. Turned on, it answers ${when} with ${tools}.`
      : 'The assistant is not in this channel. Invite it with /invite, then turn the channel on.';
  const model =
    view.model.keys.length > 0 && view.model.effective !== null
      ? ` and ${view.model.labels?.[view.model.effective] ?? view.model.effective}`
      : '';
  const instructions =
    view.prompt.channel !== null
      ? ", and follows this channel's own instructions"
      : view.prompt.workspace !== null
        ? ', and follows the workspace instructions'
        : '';
  return `The assistant answers ${when} here. It uses ${tools}${model}${instructions}.`;
}

function choiceProblem(detail: string | null): Raw {
  return html`<span class="choice-problem">Not working: ${detail ?? 'not ready'}</span>`;
}

function kindChoice(
  kind: ToolKind,
  instances: ToolInstance[],
  assigned: ChannelToolsView['tools'][number] | undefined,
): Raw | null {
  const options = instances.filter(
    (row) => row.kind === kind && (row.status === 'enabled' || row.id === assigned?.instanceId),
  );
  const name = `kind_${kind}`;
  const title = TOOL_KIND_TITLES[kind];
  const text = html`<span class="choice-title">${title}</span>
    <span class="choice-sub">${KIND_SUMMARIES[kind]}</span>`;
  const problem = assigned !== undefined && !assigned.ready ? choiceProblem(assigned.detail) : '';
  const shown = html`<input
    type="hidden"
    name="was_${name}"
    value="${assigned?.instanceId ?? 'none'}"
  />`;
  if (assigned !== undefined && !options.some((row) => row.id === assigned.instanceId))
    return html`<div class="choice">
      <div class="choice-main">
        ${text}<span class="choice-sub">${assigned.label}</span>${problem}
      </div>
    </div>`;
  if (options.length === 0) return null;
  const selected = assigned?.instanceId ?? null;
  const optionText = (row: ToolInstance) =>
    `${row.label}${row.host === null || row.label.toLowerCase().includes(row.host.toLowerCase()) ? '' : ` (${row.host})`}${row.status === 'enabled' ? '' : ' (turned off)'}`;
  if (options.length === 1) {
    const only = options[0]!;
    return html`<div class="choice">
      ${shown}<input type="hidden" name="${name}" value="none" />
      <input
        type="checkbox"
        id="${name}"
        name="${name}"
        value="${only.id}"
        ${selected === only.id ? 'checked' : ''}
      />
      <label class="choice-main" for="${name}">
        ${text}<span class="choice-sub">${optionText(only)}</span>${problem}
      </label>
    </div>`;
  }
  return html`<div class="choice">
    ${shown}
    <div class="choice-main">
      <label for="${name}">${text}</label>
      <select id="${name}" name="${name}" aria-label="${title} connection">
        <option value="none" ${selected === null ? 'selected' : ''}>None</option>
        ${options.map(
          (row) =>
            html`<option value="${row.id}" ${row.id === selected ? 'selected' : ''}>
              ${optionText(row)}
            </option>`,
        )}
      </select>
      ${problem}
    </div>
  </div>`;
}

function mcpChoice(
  server: McpDetail,
  assigned: boolean,
  binding: { ready: boolean; detail: string | null } | undefined,
  canAssign: boolean,
): Raw {
  const status = currentStatus(server);
  const tools = enabledMcpTools(server);
  const name = `mcp_${server.server.id}`;
  return html`<div class="choice">
    <input
      type="checkbox"
      id="${name}"
      name="${name}"
      value="on"
      ${assigned ? 'checked' : ''}
      ${canAssign ? '' : 'disabled'}
    />
    <label class="choice-main" for="${name}">
      <span class="choice-title"
        >${server.server.label} <span class="id muted">${server.server.slug}</span>
        <span class="badge">MCP</span></span
      >
      <span class="choice-sub">${tools.length > 0 ? tools.join(', ') : 'No tools enabled.'}</span>
      ${
        !assigned
          ? ''
          : binding !== undefined
            ? binding.ready
              ? ''
              : choiceProblem(binding.detail)
            : status?.ready !== true
              ? choiceProblem(readinessMessage(status))
              : ''
      }
      ${canAssign || server.server.membersCanAssign ? '' : html`<span class="choice-sub">Only admins can add or remove this server.</span>`}
    </label>
  </div>`;
}

function toggle(name: string, on: boolean, title: string, sub?: Raw): Raw {
  return html`<div class="choice">
    <input type="hidden" name="${name}" value="off" />
    <input type="checkbox" id="${name}" name="${name}" ${on ? 'checked' : ''} />
    <label class="choice-main" for="${name}">
      <span class="choice-title">${title}</span>
      ${sub === undefined ? '' : html`<span class="choice-sub">${sub}</span>`}
    </label>
  </div>`;
}

function channelModelCard(view: ModelView): Raw {
  if (view.keys.length === 0) return html``;
  const inherit = (workspace: string | null, fallback: string) =>
    workspace === null ? fallback : `workspace default: ${modelLabel(view, workspace)}`;
  const planning = view.channelPlanning;
  const coding = view.channelCoding;
  const fallback = view.workspace ?? view.deployment;
  return html`<section class="card" id="model">
    <div class="card-h">
      <h2>${icon('model')}Model</h2>
      <p>
        ${fallback === null ? '' : `The workspace default is ${modelLabel(view, fallback)}. `}More
        effort answers slower and costs more. A new model starts a fresh conversation in running
        threads.
      </p>
    </div>
    <div class="card-b stack">
      ${
        view.available
          ? ''
          : html`<div class="notice err" role="status">
              <div>
                ${view.effective ?? '—'} is no longer offered. Choose another model to allow new
                runs.
              </div>
            </div>`
      }
      <div class="fields">
        <div>
          ${roleSelect(
            view,
            'key',
            'Model',
            view.channel,
            inherit(view.workspace, `deployment default: ${view.deployment ?? '—'}`),
            ANSWER_HELP,
          )}
        </div>
        <div>
          ${effortSelect(
            view.channelEffort,
            view.workspaceEffort === null
              ? 'provider default'
              : `workspace default: ${view.workspaceEffort}`,
          )}
          <p class="muted small">Applies to all three models.</p>
        </div>
      </div>
      <details class="disclose" id="roles" ${planning !== null || coding !== null ? 'open' : ''}>
        <summary>${icon('chevron')}Planning and coding models</summary>
        <div class="stack">
          ${roleSelect(
            view,
            'planningKey',
            'Planning model',
            planning,
            inherit(view.workspacePlanning, PLANNING_FALLBACK),
            PLANNING_HELP,
          )}
          ${roleSelect(
            view,
            'codingKey',
            'Coding model',
            coding,
            inherit(view.workspaceCoding, CODING_FALLBACK),
            CODING_HELP,
          )}
        </div>
      </details>
    </div>
  </section>`;
}

function channelTabs(base: string, tab: ChannelTab): Raw {
  const labels: Record<ChannelTab, string> = {
    settings: 'Settings',
    tools: 'Tools',
    webhooks: 'Webhooks',
    schedules: 'Schedules',
  };
  return html`<nav class="tabs" aria-label="Channel">
    ${CHANNEL_TABS.map(
      (name) =>
        html`<a href="${base}/${name}" ${name === tab ? raw('aria-current="page"') : ''}
          >${labels[name]}</a
        >`,
    )}
  </nav>`;
}

function channelSettingsTab(
  context: PageContext,
  base: string,
  channel: Channel,
  view: ChannelToolsView,
): Raw {
  const prompt = view.draftPrompt ?? view.prompt.channel ?? '';
  return html`<form method="post" action="${base}/settings" id="channel">
      ${csrfField(context.csrf)}
      <input type="hidden" name="fingerprint" value="${view.fingerprint}" />
      <input type="hidden" name="was_prompt" value="${view.prompt.channel ?? ''}" />
      <section class="card" id="answers">
        <div class="card-h">
          <h2>${icon('bot')}When the assistant answers</h2>
          <p>Always when someone mentions the assistant. Also:</p>
        </div>
        <div class="choices one">
          ${toggle('autoReplies', view.autoReplies, 'Follow-ups in a thread where it was mentioned')}
          ${toggle(
            'newThreads',
            view.newThreads,
            'New top-level messages in the channel',
            html`For alert channels. A new message in the channel itself, not a reply in an existing
              thread, can start an answer without a mention. Messages from people count, and
              messages from the <a href="#trusted-bots">trusted bots</a>.`,
          )}
        </div>
      </section>
      <section class="card" id="prompt">
        <div class="card-h">
          <h2>${icon('prompt')}Instructions</h2>
          <p>
            What the assistant should know or do in this channel. It reads the workspace
            instructions first, then these. At most ${view.prompt.maxChars} characters.
          </p>
        </div>
        <div class="card-b stack">
          <textarea
            name="prompt"
            maxlength="${view.prompt.maxChars}"
            rows="6"
            aria-label="Instructions"
            placeholder="Nothing yet. The assistant follows the workspace instructions."
          >
${prompt}</textarea>
          ${
            view.prompt.workspace === null
              ? ''
              : html`<details class="disclose">
                  <summary>
                    ${icon('chevron')}Workspace instructions (${view.prompt.workspace.length}
                    characters)
                  </summary>
                  <pre>${view.prompt.workspace}</pre>
                </details>`
          }
        </div>
      </section>
      ${channelModelCard(view.model)}
      <div class="savebar">
        <button type="submit">${icon('save')}Save changes</button>
      </div>
    </form>
    ${view.trustedBots === undefined ? '' : trustedBotsCard(context, base, view.trustedBots)}
    ${view.budget === undefined ? '' : budgetCard(context, `${base}/budget`, view.budget, 'channel')}
    <section class="card" id="channel-admin">
      <div class="row">
        <div class="row-main">
          <div class="row-title">
            Test channel${channel.isTest ? html` <span class="badge">Test</span>` : ''}
          </div>
          <div class="row-meta">
            ${
              channel.isTest
                ? 'Analytics leave this channel out unless asked to include it.'
                : 'Analytics include this channel.'
            }
          </div>
        </div>
        ${postButton(
          `${base}/test`,
          channel.isTest ? 'Not a test channel' : 'Mark as test channel',
          context.csrf,
          { test: channel.isTest ? 'false' : 'true' },
          'quiet',
          { icon: 'test' },
        )}
      </div>
      ${
        context.visitor !== true
          ? html`<div class="row">
              <div class="row-main">
                <div class="row-title">Reset this channel</div>
                <div class="row-meta">
                  Turns the channel off and deletes its tools, instructions, model, webhooks,
                  skills, monthly budget and the assistant's memory of it. Admins only.
                </div>
              </div>
              ${confirmButton(
                `${base}/delete`,
                'Reset channel',
                `Reset #${channel.name || channel.channelId}? This cannot be undone. The Slack channel is unchanged.`,
                context.csrf,
              )}
            </div>`
          : ''
      }
    </section>`;
}

/** Apart from the tools form, which members may save. */
function channelMcpLimits(context: PageContext, base: string, mcp: ChannelToolsView['mcp']): Raw {
  const servers = (mcp?.servers ?? []).flatMap((detail) => {
    const limits = mcp!.limits.get(detail.server.id);
    return limits === undefined ? [] : [{ detail, limits }];
  });
  return mcpLimitsCard(context, 'channel', `${base}/mcp-limit`, servers);
}

function channelToolsTab(
  context: PageContext,
  workspacePath: string,
  base: string,
  channelId: string,
  instances: ToolInstance[],
  view: ChannelToolsView,
): Raw {
  const current = new Map(view.tools.map((row) => [row.kind, row]));
  const kinds = TOOL_KINDS.flatMap((kind) => kindChoice(kind, instances, current.get(kind)) ?? []);
  const mcp = view.mcp;
  const canAssignMcp = (server: McpDetail) =>
    context.visitor !== true || (context.signedIn === true && server.server.membersCanAssign);
  const someMcp = mcp?.servers.some(canAssignMcp) === true;
  const servers =
    mcp === undefined
      ? []
      : mcp.servers.map((server) =>
          mcpChoice(
            server,
            mcp.serverIds.includes(server.server.id),
            view.compiled?.mcpServers?.find((row) => row.id === server.server.id),
            canAssignMcp(server),
          ),
        );
  const choices = [...kinds, ...servers];
  const skills = view.skills;
  const canAssignSkills = skills?.canAssign !== false;
  const skillChoices =
    skills === undefined
      ? []
      : skills.selectable.map((skill) => {
          const name = `skill_${skill.id}`;
          const checked = skills.skillIds.includes(skill.id);
          if (!canAssignSkills) {
            return html`<div class="row">
              <span class="row-main">
                <span class="row-title"
                  >${skill.slug}${checked ? html` <span class="badge">Assigned</span>` : ''}${
                    skill.enabled ? '' : html` <span class="badge">disabled</span>`
                  }</span
                >
                <span class="row-meta">${skill.description}</span>
              </span>
            </div>`;
          }
          return html`<div class="choice">
            <input
              type="checkbox"
              id="${name}"
              name="${name}"
              value="on"
              ${checked ? 'checked' : ''}
            />
            <label class="choice-main" for="${name}">
              <span class="choice-title"
                >${skill.slug}${skill.enabled ? '' : html` <span class="badge">disabled</span>`}</span
              >
              <span class="choice-sub">${skill.description}</span>
            </label>
          </div>`;
        });
  const canSave = kinds.length > 0 || someMcp || (canAssignSkills && skillChoices.length > 0);
  return html`<form method="post" action="${base}/tools" id="channel">
    ${csrfField(context.csrf)}
    ${mcp === undefined || !someMcp ? '' : html`<input type="hidden" name="mcpFingerprint" value="${mcp.fingerprint}" />`}
    ${skills === undefined || !canAssignSkills ? '' : html`<input type="hidden" name="skillsFingerprint" value="${skills.fingerprint}" />`}
    <section class="card" id="tools">
      <div class="card-h">
        <h2>${icon('tools')}What the assistant can use</h2>
        <p>
          What each one may do is set on its connection under
          <a href="${workspacePath}/tools">Connections</a>.
        </p>
      </div>
      ${choices.length === 0 ? '' : html`<div class="choices">${choices}</div>`}
      <p class="card-b muted small">
        More tools can be added under <a href="${workspacePath}/tools">Connections</a>.
      </p>
    </section>
    ${
      skills === undefined
        ? ''
        : html`<section class="card" id="skills">
            <div class="card-h">
              <h2>${icon('prompt')}Skills</h2>
              <p>
                Reusable procedures the assistant can load with <code>load_skill</code>. Workspace
                skills are managed on the <a href="${workspacePath}/skills">Skills</a> page.
              </p>
            </div>
            <div class="card-b stack">
              <div class="muted small">This channel's own skills</div>
              ${
                skills.owned.length === 0
                  ? html`<p class="muted small">None yet.</p>`
                  : html`<div class="list">
                      ${skills.owned.map(
                        (skill) =>
                          html`<div class="row">
                            <span class="row-main">
                              <span class="row-title"
                                ><a href="${workspacePath}/skills/${skill.id}">${skill.slug}</a>${
                                  skill.enabled ? '' : html` <span class="badge">off</span>`
                                }</span
                              >
                              <span class="row-meta">${skill.description}</span>
                            </span>
                          </div>`,
                      )}
                    </div>`
              }
              ${
                canAssignSkills
                  ? html`<div>
                      <a
                        class="button quiet"
                        href="${workspacePath}/skills/new?channel=${channelId}"
                        >${icon('plus')}New channel skill</a
                      >
                    </div>`
                  : ''
              }
            </div>
            ${
              skills.inherited.length === 0
                ? ''
                : html`<div class="card-b stack">
                    <div class="muted small">Active (workspace-wide)</div>
                    <div class="list">
                      ${skills.inherited.map(
                        (skill) =>
                          html`<div class="row">
                            <span class="row-main">
                              <span class="row-title"
                                >${skill.slug} <span class="badge">All channels</span></span
                              >
                              <span class="row-meta">${skill.description}</span>
                            </span>
                          </div>`,
                      )}
                    </div>
                  </div>`
            }
            ${
              skillChoices.length === 0
                ? skills.inherited.length === 0
                  ? html`<p class="card-b muted small">No workspace skills to assign.</p>`
                  : ''
                : canAssignSkills
                  ? html`<div class="choices">${skillChoices}</div>`
                  : html`<div class="list">${skillChoices}</div>
                      <p class="card-b muted small">Sign in to assign skills.</p>`
            }
          </section>`
    }
    ${
      canSave
        ? html`<div class="savebar">
            <button type="submit">${icon('save')}Save changes</button>
          </div>`
        : ''
    }
  </form>`;
}

export function channelPage(
  context: PageContext,
  installation: Installation,
  channel: Channel,
  instances: ToolInstance[],
  view: ChannelToolsView,
  tab: ChannelTab,
): string {
  const workspacePath = `/workspaces/${installation.teamId}`;
  const base = `${workspacePath}/channels/${channel.channelId}`;
  const body =
    tab === 'settings'
      ? channelSettingsTab(context, base, channel, view)
      : tab === 'tools'
        ? html`${channelToolsTab(context, workspacePath, base, channel.channelId, instances, view)}
          ${channelMcpLimits(context, base, view.mcp)}`
        : tab === 'webhooks'
          ? webhooksCard(context, base, view.webhooks ?? { rows: [], createdUrl: null })
          : schedulesCard(context, base, view.schedules ?? []);
  return page(
    `#${channel.name || channel.channelId}`,
    context,
    html`<p class="lead">${readBack(channel, view)}</p>
      ${channelTabs(base, tab)}${body}`,
    channelOptions(context, installation, channel, tab),
  );
}

export function adminsPage(
  context: PageContext,
  accounts: AdminUser[],
  selfId: number,
  signIn: { ssoDomains: string[] | null; passwordLogin: boolean },
): string {
  const self = accounts.find((row) => row.id === selfId);
  const rows = accounts.map((row) => {
    const own = row.id === selfId;
    const actions = own
      ? []
      : [
          row.sso && !row.disabled
            ? postButton(
                `/admins/${row.id}/role`,
                row.admin ? 'Remove admin' : 'Make admin',
                context.csrf,
                { admin: row.admin ? 'false' : 'true' },
                'quiet',
              )
            : null,
          postButton(
            `/admins/${row.id}`,
            row.disabled ? 'Enable' : 'Disable',
            context.csrf,
            { disabled: row.disabled ? 'false' : 'true' },
            row.disabled ? 'primary' : 'quiet',
            row.disabled
              ? { icon: 'enable', iconOnly: true, tone: 'go' }
              : { icon: 'disable', iconOnly: true, tone: 'stop' },
          ),
        ].filter((action) => action !== null);
    return html`<div class="row">
      <span class="row-ic">${initials(row.name)}</span>
      <div class="row-main">
        <div class="row-title">
          ${row.name}${own ? html` <span class="tag set">You</span>` : ''}
        </div>
        <div class="row-meta">
          <span
            >${row.sso ? 'Single sign-on' : signIn.passwordLogin ? 'Password' : 'Password sign-in is off'}</span
          >
          <span
            >${row.lastLoginAt === null ? 'Never signed in' : `Last signed in ${time(row.lastLoginAt)}`}</span
          >
        </div>
      </div>
      <div class="row-side">
        ${
          row.disabled
            ? lamp('off', 'Disabled')
            : html`<span class="tag${row.admin ? ' set' : ''}"
                >${row.admin ? 'Admin' : 'Member'}</span
              >`
        }
      </div>
      <div class="row-actions">${actions}</div>
    </div>`;
  });
  const forms = [
    signIn.passwordLogin
      ? html`<details class="disclose">
          <summary>${icon('userPlus')}Add a password account</summary>
          <form class="stack" method="post" action="/admins">
            ${csrfField(context.csrf)}
            <label class="field">Name <input name="name" autocomplete="off" required /></label>
            <label class="field"
              >Password (12 characters or more)
              <input
                name="password"
                type="password"
                minlength="12"
                autocomplete="new-password"
                required
            /></label>
            <div><button type="submit">${icon('userPlus')}Add admin</button></div>
          </form>
        </details>`
      : null,
    self !== undefined && !self.sso && signIn.passwordLogin
      ? html`<details class="disclose">
          <summary>${icon('tokens')}Change your password</summary>
          <form class="stack" method="post" action="/admins/password">
            ${csrfField(context.csrf)}
            <label class="field"
              >Current password
              <input name="current" type="password" autocomplete="current-password" required
            /></label>
            <label class="field"
              >New password
              <input
                name="password"
                type="password"
                minlength="12"
                autocomplete="new-password"
                required
            /></label>
            <div><button type="submit" class="quiet">${icon('save')}Change password</button></div>
          </form>
        </details>`
      : null,
  ].filter((form) => form !== null);
  return page(
    'Accounts',
    context,
    html`<p class="lead">
        ${
          signIn.ssoDomains === null
            ? 'Single sign-on is off.'
            : `Everyone from ${listed(signIn.ssoDomains)} who signs in with single sign-on gets a member account. Members change channels; admins also manage accounts, API tokens, connections and workspace defaults.`
        }
        Password sign-in is ${signIn.passwordLogin ? 'on' : 'off'}.
      </p>
      <div class="list">${rows}</div>
      ${forms.length > 0 ? html`<section class="card"><div class="card-b">${forms}</div></section>` : ''}`,
    { section: 'admins' },
  );
}

export function tokensPage(
  context: PageContext,
  tokens: Array<{ id: number; name: string; createdBy: string; createdAt: number }>,
  created: string | null,
): string {
  return page(
    'API tokens',
    context,
    html`${
        created === null
          ? html``
          : html`<div class="notice ok">
              <div>
                <strong>Copy the new token now. It is not shown again.</strong>
                <code class="secret">${created}</code>
              </div>
            </div>`
      }
      <p class="lead">
        A token has full admin rights on <code>/api/*</code>. Use one per automation, such as the
        live-test harness, so you can revoke it alone.
      </p>
      <div class="list">
        ${
          tokens.length > 0
            ? tokens.map(
                (row) =>
                  html`<div class="row">
                    <span class="row-ic">${icon('tokens')}</span>
                    <div class="row-main">
                      <div class="row-title">${row.name}</div>
                      <div class="row-meta">
                        <span>Created ${time(row.createdAt)} by ${row.createdBy}</span>
                      </div>
                    </div>
                    <div class="row-side">
                      ${confirmButton(
                        `/tokens/${row.id}/delete`,
                        'Delete',
                        'Anything still using this token loses access at once.',
                        context.csrf,
                      )}
                    </div>
                  </div>`,
              )
            : html`<p class="empty">No tokens.</p>`
        }
      </div>
      <form class="card" method="post" action="/tokens">
        <div class="card-h"><h2>${icon('tokens')}Create a token</h2></div>
        <div class="card-b">
          <div class="fields">
            ${csrfField(context.csrf)}
            <label class="field"
              >Name <input name="name" placeholder="e.g. live-test harness" required
            /></label>
            <button type="submit">${icon('plus')}Create token</button>
          </div>
        </div>
      </form>`,
    { section: 'tokens' },
  );
}

export interface LiveRegion {
  epoch: string;
  versions: Record<string, number>;
}

function auditRow(row: AuditEntry): Raw {
  return html`<details class="row-details">
    <summary class="row">
      <span class="row-ic">${initials(row.actor)}</span>
      <span class="row-main">
        <span class="row-title"
          ><span class="tag accent">${row.action}</span><span class="id">${row.target}</span></span
        >
        <span class="row-meta"
          ><span>${row.actor}</span><span class="when">${time(row.at)}</span></span
        >
      </span>
      <span class="row-side">
        ${row.configVersion === null ? '' : html`<span class="badge">v${row.configVersion}</span>`}
      </span>
    </summary>
    <pre class="detail">${JSON.stringify(row.detail, null, 2)}</pre>
  </details>`;
}

export function auditPage(context: PageContext, entries: AuditEntry[], live?: LiveRegion): string {
  return page(
    'Audit log',
    context,
    html`<div class="list audit">
      ${entries.length === 0 ? html`<p class="empty">No entries yet.</p>` : entries.map(auditRow)}
    </div>`,
    {
      section: 'audit',
      sub: `The latest ${entries.length} changes and token reads, newest first. Open an entry for its detail.`,
      ...(live === undefined
        ? {}
        : { liveNotice: { topics: ['audit'], ...live, text: 'New audit entries were recorded.' } }),
    },
  );
}

export function configPage(
  context: PageContext,
  document: CompiledDocument,
  live?: LiveRegion,
): string {
  return page(
    'Application settings',
    context,
    html`${
        context.visitor
          ? null
          : html`<form class="card" method="post" action="/config/mcp-servers">
              <div class="card-h">
                <h2>${icon('tools')}Remote MCP servers</h2>
                <p>
                  Connect workspace servers and assign their read tools to channels. Switching off
                  keeps saved servers and tokens.
                </p>
              </div>
              <div class="card-b">
                ${csrfField(context.csrf)}<label
                  ><input name="enabled" type="checkbox" ${context.mcpEnabled ? 'checked' : ''} />
                  Enable remote MCP servers</label
                >
              </div>
              <div class="card-f"><button>${icon('save')}Save</button></div>
            </form>`
      }
      <section class="card">
        <div class="card-h">
          <h2>${icon('shield')}Configuration in force</h2>
          <p>
            What the agent and the adapter enforce right now. They fetch it again at most 2 seconds
            after a change here.
          </p>
        </div>
        <div class="card-b">
          <dl class="kv facts">
            <dt>Version</dt>
            <dd>${document.version}</dd>
            <dt>Hash</dt>
            <dd><span class="id">${document.hash}</span></dd>
          </dl>
          <details class="disclose">
            <summary>${icon('chevron')}Compiled configuration</summary>
            <pre>${JSON.stringify(document, null, 2)}</pre>
          </details>
        </div>
      </section>`,
    {
      section: 'config',
      ...(live === undefined
        ? {}
        : {
            liveNotice: {
              topics: ['config'],
              ...live,
              text: 'The configuration changed elsewhere; what you type here is kept until you reload.',
            },
          }),
    },
  );
}

// -- Ledger figures ---------------------------------------------------------------

export function grouped(value: number): string {
  return value.toLocaleString('en-US');
}

/** Every UTC day of a range, oldest first, or null when it is too long to chart. */
export function rangeDays(from: string, to: string, limit = 92): string[] | null {
  const start = Date.parse(`${from}T00:00:00Z`);
  const end = Date.parse(`${to}T00:00:00Z`);
  const days = Math.round((end - start) / DAY_MS) + 1;
  if (!(days > 0) || days > limit) return null;
  return Array.from({ length: days }, (_, index) => utcDay(start + index * DAY_MS));
}

export function percent(part: number, whole: number): string {
  return whole === 0 ? '—' : `${((part / whole) * 100).toFixed(1)}%`;
}

function outcomeBar(totals: CostAggregate): Raw {
  if (totals.requests === 0) return html``;
  const share = (value: number) => `${((value / totals.requests) * 100).toFixed(2)}%`;
  return html`<div class="mini-bar" aria-hidden="true">
    <i style="width:${share(totals.completedRequests)};background:var(--accent)"></i
    ><i style="width:${share(totals.failedRequests)};background:var(--err)"></i
    ><i style="width:${share(totals.interruptedRequests)};background:var(--warn)"></i>
  </div>`;
}

// -- Overview ---------------------------------------------------------------------

export interface OverviewView {
  mcpAttention?: Attention[];
  /** The last 7 days, grouped by day. */
  costs: CostsView;
  installations: Installation[];
  channels: Channel[];
  instances: ToolInstance[];
  statuses: ReadonlyMap<string, ToolStatus>;
  /** The newest audit entries. */
  audit: AuditEntry[];
}

interface Attention {
  icon: IconName;
  tone: 'off';
  title: string;
  detail: string;
  href: string;
  action: string;
}

/** What blocks the bot somewhere, worst first. */
export function attentionItems(view: OverviewView): Attention[] {
  const names = new Map(view.installations.map((row) => [row.teamId, teamName(row)]));
  const items: Attention[] = [...(view.mcpAttention ?? [])];
  for (const instance of view.instances) {
    if (instance.status !== 'enabled' || !kindNeedsProbe(instance.kind)) continue;
    const where = `${names.get(instance.teamId) ?? instance.teamId} · ${TOOL_KIND_TITLES[instance.kind]}`;
    const href = `/workspaces/${instance.teamId}/tools/${instance.id}`;
    if (!instance.hasCredential && CREDENTIAL_KINDS.includes(instance.kind)) {
      items.push({
        icon: 'tokens',
        tone: 'off',
        title: `${instance.label} has no credential`,
        detail: where,
        href,
        action: 'Set',
      });
      continue;
    }
    const status = view.statuses.get(instance.id);
    if (
      status !== undefined &&
      status.credentialVersion === instance.credentialVersion &&
      status.state !== 'ready'
    ) {
      items.push({
        icon: 'alert',
        tone: 'off',
        title: `${instance.label}: runtime check ${status.state === 'blocked' ? 'blocked' : 'failed'}`,
        detail: `${status.detail || where} · checked ${time(status.reportedAt)}`,
        href,
        action: 'Fix',
      });
    }
  }
  for (const channel of view.channels) {
    if (!channel.enabled || channel.botMember) continue;
    items.push({
      icon: 'channels',
      tone: 'off',
      title: `The bot left #${channel.name || channel.channelId}`,
      detail: `${names.get(channel.teamId) ?? channel.teamId} · invite it again with /invite`,
      href: `/workspaces/${channel.teamId}/channels/${channel.channelId}/settings`,
      action: 'Open',
    });
  }
  return items;
}

export function overviewPage(context: PageContext, view: OverviewView): string {
  const totals = view.costs.totals;
  const days = rangeDays(view.costs.from, view.costs.to) ?? [];
  const byDay = new Map(view.costs.days.map((row) => [row.label, row.requests]));
  const series = days.map((day) => byDay.get(day) ?? 0);
  const answering = view.channels.filter((row) => row.enabled && row.botMember).length;
  const attention = attentionItems(view);
  const channelCounts = new Map<string, number>();
  for (const row of view.channels)
    channelCounts.set(row.teamId, (channelCounts.get(row.teamId) ?? 0) + 1);
  return page(
    'Overview',
    context,
    html`<div class="stats">
        <a class="stat" href="/analytics">
          <div class="stat-l">${icon('activity')}Attempts</div>
          <div class="stat-v">${count(totals.requests)}</div>
          ${sparkline(series, `Attempts per day: ${series.join(', ')}`)}
        </a>
        <a class="stat" href="/analytics">
          <div class="stat-l">${icon('check')}Completed</div>
          <div class="stat-v">${percent(totals.completedRequests, totals.requests)}</div>
          <div class="stat-s">
            ${totals.completedRequests} completed · ${totals.failedRequests} failed ·
            ${totals.interruptedRequests} interrupted
          </div>
          ${outcomeBar(totals)}
        </a>
        <a class="stat" href="/analytics">
          <div class="stat-l">${icon('zap')}Input tokens</div>
          <div class="stat-v">${count(totals.inputTokens)}</div>
          <div class="stat-s">${count(totals.outputTokens)} out</div>
        </a>
        <a class="stat" href="/workspaces">
          <div class="stat-l">${icon('channels')}Answering channels</div>
          <div class="stat-v">${answering}<small> / ${view.channels.length}</small></div>
          <div class="stat-s">
            in ${view.installations.length} workspace${view.installations.length === 1 ? '' : 's'}
          </div>
        </a>
      </div>
      <div class="split">
        <section class="card">
          <div class="card-h">
            <h2>${icon('alert')}Needs attention</h2>
            <span class="faint small"
              >${attention.length} item${attention.length === 1 ? '' : 's'}</span
            >
          </div>
          <div class="list">
            ${
              attention.length === 0
                ? html`<p class="empty">Nothing needs attention. Every line holds.</p>`
                : attention.map(
                    (item) =>
                      html`<a class="row row-go" href="${item.href}">
                        <span class="row-ic ${item.tone}">${icon(item.icon)}</span>
                        <span class="row-main">
                          <span class="row-title">${item.title}</span>
                          <span class="row-meta">${item.detail}</span>
                        </span>
                        <span class="row-side faint small">${item.action}${icon('chevron')}</span>
                      </a>`,
                  )
            }
          </div>
        </section>
        <section class="card">
          <div class="card-h">
            <h2>${icon('audit')}Recent activity</h2>
            <a class="small" href="/audit">Audit log</a>
          </div>
          <div class="list audit">
            ${
              view.audit.length === 0
                ? html`<p class="empty">No entries yet.</p>`
                : view.audit.map(auditRow)
            }
          </div>
        </section>
      </div>
      <div class="section-h">
        <h2>${icon('workspaces')}Workspaces</h2>
        <a class="small" href="/workspaces">Manage</a>
      </div>
      <div class="list">
        ${
          view.installations.length === 0
            ? html`<p class="empty">
                No workspace yet. <a href="/slack/install">Add to Slack</a> to install the bot.
              </p>`
            : view.installations.map(
                (row) =>
                  html`<div class="row">
                    <span class="row-ic">${initials(teamName(row))}</span>
                    <div class="row-main">
                      <div class="row-title">
                        <a href="/workspaces/${row.teamId}/channels">${teamName(row)}</a>
                      </div>
                      <div class="row-meta">
                        <span class="id">${row.teamId}</span
                        ><span>${channelCounts.get(row.teamId) ?? 0} channels</span>
                      </div>
                    </div>
                  </div>`,
              )
        }
      </div>`,
    {
      section: 'overview',
      sub: `${view.costs.from} to ${view.costs.to} (UTC), last 7 days`,
      actions: html`<a class="button quiet" href="/slack/install">${icon('plus')}Add to Slack</a>`,
    },
  );
}
