import { saveMcpForm, saveMcpLimitForm } from './mcp-forms.js';
import { internalMcp, mcpApi } from './mcp-api.js';
import type { McpLimitView } from './mcp-limits.js';
import { skillApi } from './skills-api.js';
import { MCP_STATUS_BYTES } from './generated/mcp-servers.js';
import { SKILL_WRITE_BODY_BYTES, SkillError } from './generated/skills.js';
import {
  ChannelCommands,
  changesChannel,
  channelToolsUrl,
  FEEDBACK_EXPIRED,
  FULL_MEMBERS_ONLY,
  type CommandSource,
} from './channel-commands.js';
/**
 * HTTP surface of the admin service (plain `node:http`):
 *
 * - `/healthz`: unauthenticated readiness with the current config version.
 * - `/internal/*`: bearer `ADMIN_INTERNAL_TOKEN`, for the agent, the adapter,
 *   the runner and the tool runtimes on the frontend network only; requests
 *   that came through a proxy are refused. Tool credentials leave the service
 *   only through the audited `/internal/tool-instances/<id>/secret`.
 *   The runner posts the cost ledger to `/internal/costs`. Routes that act
 *   for a Slack user also need the adapter credential (`ADMIN_ADAPTER_TOKEN`).
 * - Everything else is reached through the reverse proxy and requires
 *   `X-Forwarded-Proto: https`: the login form, the Slack OAuth
 *   callback, the session-cookie UI (CSRF token on every form), and the
 *   bearer-token JSON API under `/api/*` for automation.
 */

import { createHash, randomBytes } from 'node:crypto';
import { MAX_CHANNEL_PROMPT_CHARS } from './prompts.js';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { setTimeout as sleep } from 'node:timers/promises';
import {
  hashPassword,
  login,
  MIN_PASSWORD_LENGTH,
  newApiToken,
  OIDC_FLOW_COOKIE,
  safeEqual,
  SESSION_COOKIE,
  SESSION_TTL_MS,
  Sessions,
  tokenHash,
  validAdminName,
  verifyPassword,
  VISITOR_COOKIE,
} from './auth.js';
import { loadAnalytics, parseAnalyticsQuery } from './analytics.js';
import {
  CompileError,
  distrustInChannel,
  toolReadiness,
  trustInChannel,
  type TrustedBotSender,
} from './compile.js';
import {
  buildCostsView,
  COST_GROUPS,
  CostInputError,
  costsCsv,
  isCostGroup,
  MAX_COST_BODY_BYTES,
  parseCostBatch,
  parseCostRange,
  RUN_ID,
  utcDay,
  type CostsView,
} from './costs.js';
import type { AdminConfig } from './config.js';
import { emailAllowed, OidcClient, OidcError } from './oidc.js';
import { BOT_SCOPES, SlackApi, SlackApiError, SlackDirectory } from './slack.js';
import {
  MemberCheckRequired,
  StoreError,
  type AdminStore,
  type AdminUser,
  type AnswerVote,
  type Channel,
  type Installation,
  type ToolInstance,
  type ToolStatusReport,
  type Schedule,
  type Webhook,
} from './store.js';
import {
  ATLASSIAN_READ_OPERATIONS,
  CLI_RUNTIME_KINDS,
  isToolKind,
  kindTakesNote,
  TOOL_INSTANCE_ID,
  TOOL_KINDS,
  ToolKindError,
  type ToolKind,
} from './generated/tool-kinds.js';
import { analyticsPage } from './views/analytics.js';
import { isFeedbackReason } from './generated/answer-feedback.js';
import { currentStatus, mcpDetailPage, toolChanges } from './views/mcp.js';
import { skillFormPage, skillsPage } from './views/skills.js';
import { readinessMessage } from './mcp-readiness.js';
import type { PageContext } from './views/html.js';
import { ADMIN_CLIENT_JS } from './views/admin-client.js';
import { LIVE_CLIENT_JS } from './views/live-client.js';
import { LiveFeed, type LiveSession } from './live.js';
import {
  BudgetInputError,
  budgetJson,
  centsText,
  parseBudgetUsd,
  type BudgetRow,
} from './budgets.js';
import {
  adminsPage,
  auditPage,
  channelPage,
  channelsPage,
  configPage,
  connectionPage,
  connectionsOptions,
  connectionsPage,
  defaultsPage,
  loginPage,
  messagePage,
  newConnectionPage,
  overviewPage,
  tokensPage,
  workspacesPage,
  CHANNEL_TABS,
  type ChannelSummary,
  type ChannelToolsView,
  type ModelView,
  type OverviewView,
  type PromptView,
  type TrustedBotsView,
} from './views/pages.js';

const MAX_BODY_BYTES = 64 * 1024;
const BODY_LIMITS: readonly { method?: string; path: RegExp; bytes: number }[] = [
  { path: /^\/internal\/costs$/, bytes: MAX_COST_BODY_BYTES },
  { path: /^\/internal\/mcp-servers\/[a-f0-9]{24}\/status\/?$/, bytes: MCP_STATUS_BYTES },
  {
    method: 'POST',
    path: /^\/workspaces\/T[A-Z0-9]+\/mcp-servers\/[a-f0-9]{24}\/(?:permissions|when-to-use)\/?$/,
    bytes: 2 * 1024 * 1024, // Two permission panels and URL-encoded displayed names or texts.
  },
  {
    method: 'PATCH',
    path: /^\/api\/installations\/T[A-Z0-9]+\/mcp-servers\/[a-f0-9]{24}\/?$/,
    bytes: 512 * 1024,
  },
  {
    method: 'POST',
    path: /^\/workspaces\/T[A-Z0-9]+\/skills(?:\/sk-[a-f0-9]{16})?\/?$/,
    bytes: SKILL_WRITE_BODY_BYTES,
  },
  {
    method: 'POST',
    path: /^\/api\/installations\/T[A-Z0-9]+\/skills\/?$/,
    bytes: SKILL_WRITE_BODY_BYTES,
  },
  {
    method: 'PATCH',
    path: /^\/api\/installations\/T[A-Z0-9]+\/skills\/sk-[a-f0-9]{16}\/?$/,
    bytes: SKILL_WRITE_BODY_BYTES,
  },
];
const BOT_NAME_DEADLINE_MS = 1_500;
const HOOK_PATH = /^\/hooks\/channel\/([A-Za-z0-9_-]{12})\.([A-Za-z0-9_-]{43})$/;
const MAX_HOOK_BYTES = 64 * 1024;
const HOOK_RATE = 30;
const HOOK_RATE_WINDOW_MS = 3_600_000;
const HOOK_PENDING = { perWebhook: 20, total: 100 };
const UNKNOWN_HOOK_HASH = tokenHash('');
const DAY_MS = 86_400_000;
const TEAM_ID = /^T[A-Z0-9]{1,31}$/;
const CHANNEL_ID = /^[CG][A-Z0-9]{1,31}$/;
const LEDGER_CHANNEL_ID = /^[CGD][A-Z0-9]{1,31}$/;
const USER_ID = /^[UW][A-Z0-9]{1,31}$/;
const SLACK_TS = /^\d{1,12}\.\d{1,9}$/;
const BOT_ID = /^B[A-Z0-9]{1,31}$/;
const REPORTS_PAGE = 50;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
/**
 * Who may read which credentials. All internal callers share
 * ADMIN_INTERNAL_TOKEN, so this is defense in depth against a confused
 * caller: only the CLI runtime reads credentials, of the kinds it serves
 * (the agent's Git goes through its broker). The isolation boundary is
 * ADMIN_SECRET_TOKEN: no credential is released without it, and only the
 * CLI runtime holds it. A Slack instance's credential is its workspace's
 * bot token.
 */
const SECRET_KINDS_BY_CALLER: Record<string, readonly string[]> = {
  'cli-runtime': CLI_RUNTIME_KINDS,
};
const STATUS_REPORTERS = ['cli-runtime'];
const MAX_STATUS_REPORTS = 256;
const TOOL_STATES = ['ready', 'error', 'blocked'];

export interface AppDeps {
  config: AdminConfig;
  store: AdminStore;
  slack: SlackApi;
  /** Cached channel and user listings; defaults to one over `slack`. */
  directory?: SlackDirectory;
  log?: (line: string) => void;
  /** Topic versions for cost, audit and configuration change notices. */
  feed?: LiveFeed;
}

/** what index.ts wires next to the request handler. */
export interface AdminApp {
  (req: IncomingMessage, res: ServerResponse): void;
  /** Resolves a cookie header to its live session (the `/live` upgrade). */
  resolveSession(cookieHeader: string | undefined): Promise<LiveSession | null>;
}

class HttpError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
  }
}

interface Request {
  method: string;
  path: string;
  query: URLSearchParams;
  headers: IncomingMessage['headers'];
  body: Record<string, unknown>;
}

type Session = {
  id: string;
  admin: AdminUser | null;
  csrf: string;
  account?: AdminUser;
  member?: string;
};
const actorName = (session: Session) =>
  session.member === undefined ? (session.admin?.name ?? 'ui:anonymous') : `sso:${session.member}`;

export function createApp(deps: AppDeps): AdminApp {
  const { config, store, slack } = deps;
  const feed = deps.feed ?? new LiveFeed();
  // Local commits (audit, configuration, cost ledger) bump their topics.
  store.onCommitted = (topics) => feed.bump(topics);
  const wsOrigin = (() => {
    try {
      const url = new URL(config.publicUrl);
      return `wss://${url.host}`;
    } catch {
      return '';
    }
  })();
  const log = deps.log ?? ((line: string) => console.log(line));
  const directory = deps.directory ?? new SlackDirectory(slack);
  const sessions = new Sessions(store, config.sessionKey);
  const oidc =
    config.oidc === null
      ? null
      : new OidcClient(config.oidc, `${config.publicUrl}/login/oidc/callback`);
  const signIn = () => ({ sso: oidc !== null, passwordLogin: config.passwordLogin });
  const resolveAccount = async (cookie: string | undefined): Promise<Session | null> => {
    const found = await sessions.resolve(cookie);
    if (found === null) return null;
    const account = found.admin;
    const allowed = account.sso
      ? config.oidc !== null && emailAllowed(account.name, config.oidc.emailDomains)
      : config.passwordLogin;
    if (!allowed) return null;
    return {
      id: found.id,
      csrf: found.csrf,
      account,
      admin: account.admin ? account : null,
      ...(account.sso && { member: account.name }),
    };
  };
  const resolveSession = async (header: string | undefined): Promise<Session | null> => {
    const jar = cookies(header);
    return (
      (await resolveAccount(jar[SESSION_COOKIE])) ??
      (config.uiLoginRequired === false ? sessions.resolveVisitor(jar[VISITOR_COOKIE]) : null)
    );
  };
  // Post/redirect/get notices, per session and in memory only.
  const notices = new Map<string, PageContext['notice']>();
  const redirectUri = `${config.publicUrl}/slack/oauth/callback`;
  const send = (
    res: ServerResponse,
    status: number,
    body: string,
    type: string,
    headers: Record<string, string> = {},
  ): void => {
    res.writeHead(status, {
      'content-type': type,
      'cache-control': 'no-store',
      'x-content-type-options': 'nosniff',
      'referrer-policy': 'same-origin',
      'x-frame-options': 'DENY',
      'content-security-policy': `default-src 'none'; style-src 'unsafe-inline'; script-src 'self'; connect-src 'self'${wsOrigin.length > 0 ? ` ${wsOrigin}` : ''}; form-action 'self' https://slack.com; frame-ancestors 'none'; base-uri 'none'`,
      ...headers,
    });
    res.end(body);
  };
  const json = (res: ServerResponse, status: number, body: unknown, headers = {}): void =>
    send(res, status, JSON.stringify(body), 'application/json', headers);
  const htmlPage = (res: ServerResponse, body: string, status = 200): void =>
    send(res, status, body, 'text/html; charset=utf-8');
  const redirect = (res: ServerResponse, location: string, headers = {}): void => {
    res.writeHead(303, { location, 'cache-control': 'no-store', ...headers });
    res.end();
  };

  /** What every signed-in page shows: the flash notice and the workspace switcher. */
  const pageContext = async (session: Session | null): Promise<PageContext> => {
    if (session === null) return { adminName: null, csrf: null, studioUrl: config.studioUrl };
    const notice = notices.get(session.id);
    notices.delete(session.id);
    return {
      adminName: session.admin?.name ?? session.member ?? 'Guest',
      visitor: session.admin === null,
      signedIn: session.admin !== null || session.member !== undefined,
      csrf: session.csrf,
      studioUrl: config.studioUrl,
      notice,
      workspaces: await store.listInstallations(),
      mcpEnabled: await store.mcp.enabled(),
    };
  };
  const flash = (session: Session, kind: 'ok' | 'err', text: string): void => {
    if (notices.size >= 1024) notices.delete(notices.keys().next().value!);
    notices.set(session.id, { kind, text });
  };

  const authorizeUrl = async (): Promise<string> => {
    const url = new URL('https://slack.com/oauth/v2/authorize');
    url.searchParams.set('client_id', config.slackClientId);
    url.searchParams.set('scope', BOT_SCOPES.join(','));
    url.searchParams.set('redirect_uri', redirectUri);
    url.searchParams.set('state', await sessions.oauthState());
    return url.toString();
  };

  /**
   * Turns a channel on that the caller verified against Slack. A channel
   * without saved settings gets the default tools in the same transaction, so
   * no reader of the configuration sees it on without them. When they cannot
   * be assigned, the channel is turned on alone, unless someone saved settings
   * for it meanwhile. Resolves to whether the channel is on.
   */
  const enableChannel = async (
    actor: string,
    channel: Omit<Parameters<AdminStore['setChannel']>[1], 'enabled'>,
    shared: boolean,
  ): Promise<boolean> => {
    const { teamId, channelId } = channel;
    let unassigned: { error: unknown } | undefined;
    try {
      await store.transaction(async () => {
        const isNew = (await store.channel(teamId, channelId)) === null;
        await store.setChannel(actor, { ...channel, enabled: true });
        if (!isNew || shared) return;
        try {
          await store.assignDefaultTools(actor, teamId, channelId);
        } catch (error) {
          // Nested transactions have no savepoint: roll all of it back.
          unassigned = { error };
          throw error;
        }
      });
      return true;
    } catch (failure) {
      if (!unassigned) throw failure;
      const { error } = unassigned;
      const reason =
        error instanceof StoreError || error instanceof CompileError
          ? error.message
          : failureReason(error);
      log(`default tools not assigned channel=${channelId} reason=${reason}`);
      return store.transaction(async () => {
        const stored = await store.channel(teamId, channelId);
        if (stored !== null) return stored.enabled;
        await store.setChannel(actor, { ...channel, enabled: true });
        return true;
      });
    }
  };

  /** Enable (verified against Slack) or disable one channel. */
  const setChannel = async (
    actor: string,
    teamId: string,
    channelId: string,
    enabled: boolean,
  ): Promise<void> => {
    if (!enabled) {
      const stored = await store.channel(teamId, channelId);
      await store.setChannel(actor, {
        teamId,
        channelId,
        name: stored?.name ?? channelId,
        isPrivate: stored?.isPrivate ?? false,
        botMember: stored?.botMember ?? false,
        enabled: false,
      });
      return;
    }
    const token = await store.botToken(teamId);
    if (token === null) throw new StoreError('the workspace has not completed pairing', 409);
    const live = await slack.channel(token, channelId);
    if (live === null || !live.botMember)
      throw new StoreError('the channel is not visible to the bot', 409);
    const on = await enableChannel(
      actor,
      {
        teamId,
        channelId,
        name: live.name,
        isPrivate: live.isPrivate,
        botMember: live.botMember,
      },
      live.shared,
    );
    if (!on)
      throw new StoreError(
        'the channel was changed while it was being turned on; check it and try again',
        409,
      );
  };

  const channelJoined = async (
    teamId: string,
    channelId: string,
    inviter: unknown,
  ): Promise<{ outcome: 'enabled' | 'shared' | 'ignored'; settingsUrl?: string }> => {
    if (
      !TEAM_ID.test(teamId) ||
      !CHANNEL_ID.test(channelId) ||
      (inviter !== undefined && !USER_ID.test(String(inviter)))
    )
      throw new HttpError(400, 'invalid channel join');
    const token = await store.botToken(teamId);
    if (token === null) return { outcome: 'ignored' };
    const live = await slack.channel(token, channelId);
    if (live === null || !live.botMember) return { outcome: 'ignored' };
    if (live.shared) {
      const stored = await store.channel(teamId, channelId);
      return { outcome: stored?.enabled ? 'ignored' : 'shared' };
    }
    const actor = `slack:${teamId}/${inviter === undefined ? 'unknown' : String(inviter)}`;
    const on = await enableChannel(
      actor,
      { teamId, channelId, name: live.name, isPrivate: live.isPrivate, botMember: true },
      false,
    );
    directory.forget(teamId);
    if (!on) return { outcome: 'ignored' };
    return {
      outcome: 'enabled',
      ...(config.publicUrl
        ? { settingsUrl: channelToolsUrl(config.publicUrl, teamId, channelId) }
        : {}),
    };
  };

  const parseSender = (value: unknown): TrustedBotSender => {
    const body = (value ?? {}) as Record<string, unknown>;
    const botId = String(body.botId ?? '').trim();
    const allChannels = body.allChannels;
    if (allChannels !== undefined && typeof allChannels !== 'boolean')
      throw new HttpError(400, 'allChannels must be a boolean');
    const channelIds = [
      ...new Set(
        (Array.isArray(body.channelIds)
          ? body.channelIds
          : String(body.channelIds ?? '').split(/[\s,]+/)
        )
          .map((id) => String(id).trim())
          .filter(Boolean),
      ),
    ];
    if (!BOT_ID.test(botId)) throw new HttpError(400, 'a trusted bot sender needs a bot ID');
    if (allChannels === true) {
      if (channelIds.length > 0)
        throw new HttpError(400, 'an all channels trusted bot sender takes no channel IDs');
      return { botId, channelIds, allChannels: true };
    }
    if (channelIds.length === 0 || !channelIds.every((id) => CHANNEL_ID.test(id)))
      throw new HttpError(400, 'a trusted bot sender needs channel IDs');
    return { botId, channelIds };
  };
  const parseSenders = (value: unknown): TrustedBotSender[] => {
    if (!Array.isArray(value)) throw new HttpError(400, 'trustedBotSenders must be a list');
    return value.map(parseSender);
  };

  const installationView = (row: Installation): Record<string, unknown> => ({
    teamId: row.teamId,
    teamName: row.teamName,
    botUserId: row.botUserId,
    botId: row.botId,
    scopes: row.scopes,
    installedBy: row.installedBy,
    installedAt: row.installedAt,
    trustedBotSenders: row.trustedBotSenders,
  });

  const requireTeam = async (teamId: string): Promise<Installation> => {
    const row = TEAM_ID.test(teamId) ? await store.installation(teamId) : null;
    if (row === null) throw new HttpError(404, 'unknown workspace');
    return row;
  };

  /** The public view of an instance: settings and readiness, never the credential. */
  const instanceView = async (instance: ToolInstance): Promise<Record<string, unknown>> => {
    const status = await store.toolStatus(instance.id);
    // The same readiness a channel assignment compiles with.
    const { ready, detail } = toolReadiness(instance, status ?? undefined);
    return {
      id: instance.id,
      teamId: instance.teamId,
      kind: instance.kind,
      label: instance.label,
      host: instance.host,
      settings: instance.settings,
      hasCredential: instance.hasCredential,
      credentialVersion: instance.credentialVersion,
      status: instance.status,
      ready,
      detail,
      readiness:
        status === null
          ? null
          : {
              state: status.state,
              detail: status.detail,
              toolsCount: status.toolsCount,
              reportedAt: status.reportedAt,
              current: status.credentialVersion === instance.credentialVersion,
            },
      assignedTo: (await store.listChannelTools(instance.teamId))
        .filter((row) => row.instanceId === instance.id)
        .map((row) => row.channelId),
    };
  };

  const requireTeamInstance = async (teamId: string, id: string): Promise<ToolInstance> => {
    const instance = await store.toolInstance(id);
    if (instance === null || instance.teamId !== teamId)
      throw new HttpError(404, 'unknown tool instance');
    return instance;
  };

  const requireChannel = async (teamId: string, channelId: string): Promise<void> => {
    if (!CHANNEL_ID.test(channelId) || (await store.channel(teamId, channelId)) === null)
      throw new HttpError(404, 'unknown channel');
  };

  type ChannelSettings = Awaited<ReturnType<AdminStore['channelSettings']>>;

  /** A channel's settings and tools as its page shows them. */
  const channelToolsView = async (
    teamId: string,
    channelId: string,
  ): Promise<ChannelToolsView & { teamId: string; channelId: string }> => {
    const tools: ChannelToolsView['tools'] = [];
    for (const row of await store.listChannelTools(teamId, channelId)) {
      const instance = await store.toolInstance(row.instanceId);
      if (instance === null) continue;
      const { ready, detail } = toolReadiness(
        instance,
        (await store.toolStatus(instance.id)) ?? undefined,
      );
      tools.push({ kind: row.kind, instanceId: instance.id, label: instance.label, ready, detail });
    }
    tools.sort((a, b) => TOOL_KINDS.indexOf(a.kind) - TOOL_KINDS.indexOf(b.kind));
    const compiled =
      (await store.currentDocument())?.toolAssignments.find(
        (row) => row.teamId === teamId && row.channelId === channelId,
      ) ?? null;
    const settings = await store.channelSettings(teamId, channelId);
    return {
      teamId,
      channelId,
      fingerprint: settings.fingerprint,
      model: await modelView(teamId, settings),
      prompt: await promptView(teamId, settings),
      autoReplies: settings.autoReplies,
      newThreads: settings.newThreads,
      tools,
      compiled,
    };
  };

  /** Where a channel's (or with null a workspace's) model comes from. */
  const modelView = async (
    teamId: string,
    settings: ChannelSettings | null,
  ): Promise<ModelView> => {
    const channel = settings?.model ?? null;
    const workspace = await store.modelAssignment(teamId, null);
    const deployment = config.models?.defaultKey ?? null;
    const [effective, source] =
      channel !== null
        ? [channel, 'channel' as const]
        : workspace !== null
          ? [workspace, 'workspace' as const]
          : [deployment, 'deployment' as const];
    const entry = config.models?.entries?.find(({ key }) => key === effective);
    const channelEffort = settings?.effort ?? null;
    const workspaceEffort = await store.effortAssignment(teamId, null);
    const channelCoding = settings?.codingModel ?? null;
    const workspaceCoding = await store.modelAssignment(teamId, null, 'coding_model_assignments');
    const channelPlanning = settings?.planningModel ?? null;
    const workspacePlanning = await store.modelAssignment(
      teamId,
      null,
      'planning_model_assignments',
    );
    return {
      fingerprint: settings?.fingerprint ?? null,
      effective,
      source,
      channel,
      workspace,
      deployment,
      channelEffort,
      workspaceEffort,
      channelCoding,
      workspaceCoding,
      channelPlanning,
      workspacePlanning,
      // Show missing keys explicitly so an admin can correct the assignment.
      available: effective === null || (config.models?.keys.includes(effective) ?? false),
      keys: config.models?.keys ?? [],
      labels: Object.fromEntries(
        (config.models?.entries ?? []).flatMap(({ key, label }) => (label ? [[key, label]] : [])),
      ),
      ...(config.models?.entries
        ? {
            route: entry?.route ?? null,
            modelId: entry?.model ?? null,
            webSearch: entry?.webSearch ?? false,
          }
        : {}),
    };
  };

  /** A channel's (or with null a workspace's) system prompts; runs receive both, workspace first. */
  const promptView = async (
    teamId: string,
    settings: ChannelSettings | null,
  ): Promise<PromptView> => {
    const channel = settings?.prompt ?? null;
    const workspace = await store.promptAssignment(teamId, null);
    return {
      fingerprint: settings?.fingerprint ?? null,
      channel,
      workspace,
      maxChars: MAX_CHANNEL_PROMPT_CHARS,
    };
  };

  /** A model form or API body value: a key, or null/"inherit" to clear. */
  const parseModelKey = (value: unknown): string | null => {
    if (value === null || value === 'inherit' || value === '') return null;
    if (typeof value !== 'string') throw new HttpError(400, 'key must be a model key or null');
    return value;
  };

  const parseRoleKey = (value: unknown): string | null | undefined =>
    value === undefined ? undefined : parseModelKey(value);

  const lineEnds = (value: string): string => value.replace(/\r\n?/g, '\n');

  const parseToggle = (value: unknown): boolean | undefined =>
    value === undefined ? undefined : value === 'on';

  const parseInstanceChoice = (value: unknown): string | null =>
    value === 'none' || value === '' ? null : String(value);

  const parseEffort = (value: unknown): string | null | undefined => {
    if (value === undefined) return undefined;
    if (value === null || value === 'inherit' || value === '') return null;
    if (typeof value !== 'string') throw new HttpError(400, 'effort must be a level or null');
    return value;
  };

  const oauthCallback = async (
    req: Request,
    res: ServerResponse,
    session: Session | null,
  ): Promise<void> => {
    const context = await pageContext(session);
    const state = req.query.get('state') ?? '';
    if (!(await sessions.consumeOauthState(state))) {
      htmlPage(
        res,
        messagePage(
          'Installation failed',
          context,
          'The install link expired or was already used.',
        ),
        400,
      );
      return;
    }
    const code = req.query.get('code') ?? '';
    if (code.length === 0) {
      htmlPage(
        res,
        messagePage('Installation cancelled', context, 'Slack returned no authorization code.'),
        400,
      );
      return;
    }
    let installation: Installation;
    try {
      const exchanged = await slack.exchangeCode({
        clientId: config.slackClientId,
        clientSecret: config.slackClientSecret,
        code,
        redirectUri,
      });
      const identity = await slack.identity(exchanged.botToken);
      if (identity.teamId !== exchanged.teamId || identity.botUserId !== exchanged.botUserId) {
        throw new SlackApiError('auth.test', 'identity_mismatch');
      }
      if (!BOT_ID.test(identity.botId)) throw new SlackApiError('auth.test', 'no_bot_id');
      installation = await store.saveInstallation(
        session === null ? `slack:${exchanged.installerUserId || 'unknown'}` : actorName(session),
        {
          teamId: exchanged.teamId,
          teamName: exchanged.teamName,
          botUserId: exchanged.botUserId,
          botId: identity.botId,
          botToken: exchanged.botToken,
          scopes: exchanged.scopes,
        },
      );
      directory.forget(installation.teamId);
    } catch (err) {
      const reason = err instanceof SlackApiError ? err.code : 'internal error';
      log(`oauth callback failed: ${reason}`);
      htmlPage(
        res,
        messagePage('Installation failed', context, `Slack pairing failed: ${reason}.`),
        502,
      );
      return;
    }
    log(`workspace paired team=${installation.teamId}`);
    const text = `Workspace ${installation.teamName} installed.`;
    if (session !== null) {
      flash(session, 'ok', text);
      redirect(res, '/workspaces');
      return;
    }
    htmlPage(res, messagePage('Workspace installed', context, text));
  };

  /** A monthly budget as typed (`"50.00"`), blank or null to clear; 400 otherwise. */
  const budgetInput = (value: unknown): number | null => {
    try {
      return parseBudgetUsd(value);
    } catch (err) {
      if (err instanceof BudgetInputError) throw new HttpError(400, err.message);
      throw err;
    }
  };

  /** Budget rows named for the page, from names the page already loaded. */
  const budgetLabels = async (rows: BudgetRow[], channels: Channel[]) => {
    if (rows.length === 0) return [];
    const teams = new Map(
      (await store.listInstallations()).map((installation) => [
        installation.teamId,
        installation.teamName,
      ]),
    );
    const names = new Map(
      channels.map((channel) => [`${channel.teamId}/${channel.channelId}`, channel.name]),
    );
    return rows.map((row) => {
      const name =
        row.channelId === null
          ? teams.get(row.teamId)
          : names.get(`${row.teamId}/${row.channelId}`);
      return {
        ...row,
        label:
          row.channelId === null
            ? name
              ? `${name} (workspace)`
              : 'Workspace'
            : name
              ? `#${name}`
              : row.channelId,
      };
    });
  };

  // -- internal API ----------------------------------------------------------

  const commands = new ChannelCommands(
    store,
    () => config.models?.keys ?? null,
    Date.now,
    config.publicUrl,
    () => ({
      defaultKey: config.models?.defaultKey ?? null,
      labels: Object.fromEntries(
        (config.models?.entries ?? []).flatMap(({ key, label }) => (label ? [[key, label]] : [])),
      ),
    }),
  );

  const internal = async (req: Request, res: ServerResponse): Promise<void> => {
    if (
      req.headers['x-forwarded-for'] !== undefined ||
      req.headers['x-forwarded-proto'] !== undefined ||
      req.headers['x-forwarded-host'] !== undefined
    ) {
      throw new HttpError(404, 'not found');
    }
    const auth = req.headers.authorization ?? '';
    if (!auth.startsWith('Bearer ') || !safeEqual(auth.slice(7), config.internalToken)) {
      throw new HttpError(401, 'unauthorized');
    }
    if (req.path === '/internal/mcp-servers' || req.path.startsWith('/internal/mcp-servers/')) {
      return internalMcp(req, store, config, (code, body) => json(res, code, body));
    }
    if (req.method === 'POST' && req.path.startsWith('/internal/channel-commands/')) {
      const b = req.body;
      const route = req.path.slice('/internal/channel-commands/'.length);
      // These routes act for a Slack user, whose identity only the adapter
      // knows: other holders of the internal token must not choose one.
      if (
        ['execute', 'open', 'save', 'feedback-open', 'feedback-report', 'feedback'].includes(route)
      ) {
        const adapter = req.headers['x-support-agent-adapter-token'];
        if (
          !config.adapterToken ||
          typeof adapter !== 'string' ||
          !safeEqual(adapter, config.adapterToken)
        )
          throw new HttpError(403, 'adapter credential required');
      }
      if (['execute', 'open', 'save', 'feedback-open', 'feedback-report'].includes(route)) {
        const team = String(b.teamId),
          actor = String(b.userId);
        // A form submission carries no channel: take it from the session or grant.
        const channel =
          route === 'save'
            ? await commands.sessionChannel(String(b.session), team, actor)
            : route === 'feedback-report'
              ? await commands.feedbackChannel(String(b.grant), team, actor)
              : String(b.channelId);
        // An expired and pruned, or another sender's, feedback form names no channel.
        if (route === 'feedback-report' && !channel) throw new HttpError(409, FEEDBACK_EXPIRED);
        const token = await store.botToken(team);
        if (!channel || !token || !(await slack.isChannelMember(token, channel, actor)))
          throw new HttpError(403, 'You do not currently belong to this channel.');
        const writes =
          route === 'open' ||
          route === 'save' ||
          (route === 'execute' &&
            changesChannel(b.text, (await store.installation(team))?.botUserId ?? ''));
        if (writes && !(await slack.isFullMember(token, team, actor)))
          throw new HttpError(403, FULL_MEMBERS_ONLY);
      }
      let result: unknown;
      switch (route) {
        case 'execute': {
          const outcome = await commands.execute(b as unknown as CommandSource);
          result =
            outcome.kind === 'configure'
              ? {
                  ...outcome,
                  summary: await commands.summary(String(b.teamId), String(b.channelId)),
                }
              : outcome;
          break;
        }
        case 'open':
          result = await commands.open(
            String(b.grant),
            String(b.teamId),
            String(b.channelId),
            String(b.userId),
          );
          break;
        case 'save':
          result = await commands.save(
            String(b.session),
            String(b.teamId),
            String(b.userId),
            {
              model: b.model,
              effort: b.effort,
              coding: b.coding,
              part1: b.part1,
              part2: b.part2,
              autoReplies: b.autoReplies,
              newThreads: b.newThreads,
            },
            Math.min(Number(b.deadline), Date.now() + 1800),
          );
          break;
        case 'feedback-open':
          result = await commands.feedbackOpen(
            String(b.grant),
            String(b.teamId),
            String(b.channelId),
            String(b.userId),
          );
          break;
        case 'feedback-report':
          result = await commands.feedbackReport(
            String(b.grant),
            String(b.teamId),
            String(b.userId),
            b.text,
            Math.min(Number(b.deadline), Date.now() + 1800),
          );
          break;
        case 'feedback': {
          if (
            !TEAM_ID.test(String(b.teamId)) ||
            !CHANNEL_ID.test(String(b.channelId)) ||
            !USER_ID.test(String(b.userId)) ||
            !RUN_ID.test(String(b.runId)) ||
            !SLACK_TS.test(String(b.rootTs)) ||
            !SLACK_TS.test(String(b.answerTs)) ||
            (b.vote !== 'up' && b.vote !== 'down') ||
            (b.reason !== undefined && (b.vote !== 'down' || !isFeedbackReason(b.reason)))
          )
            throw new HttpError(400, 'invalid feedback');
          await store.recordFeedback(b as unknown as AnswerVote);
          result = { ok: true };
          break;
        }
        case 'snapshot':
          result = await commands.snapshot(String(b.teamId), String(b.channelId));
          break;
        case 'joined':
          result = await channelJoined(String(b.teamId), String(b.channelId), b.inviter);
          break;
        case 'claim-receipt':
          result = await commands.claimReceipt();
          break;
        case 'authorize-receipt':
          result = await commands.authorizeReceipt(String(b.id), String(b.lease));
          break;
        case 'report-receipt':
          await commands.reportReceipt(
            String(b.id),
            String(b.lease),
            b.state as 'delivered' | 'uncertain' | 'failed',
            typeof b.ts === 'string' ? b.ts : undefined,
            typeof b.retryAfterMs === 'number' ? b.retryAfterMs : undefined,
          );
          result = { ok: true };
          break;
        default:
          throw new HttpError(404, 'not found');
      }
      json(res, 200, result);
      return;
    }
    if (req.method === 'GET' && req.path === '/internal/config') {
      const document = await store.currentDocument();
      if (document === null) throw new HttpError(503, 'no configuration document');
      if (notModified(req, res, document.hash)) return;
      json(res, 200, document, { etag: `"${document.hash}"` });
      return;
    }
    const token = /^\/internal\/installations\/([A-Z0-9]+)\/token$/.exec(req.path);
    if (req.method === 'GET' && token !== null) {
      const adapterToken = req.headers['x-support-agent-adapter-token'];
      if (typeof adapterToken !== 'string' || !safeEqual(adapterToken, config.adapterToken))
        throw new HttpError(403, 'adapter credential required');
      const teamId = token[1] as string;
      const botToken = await store.transaction(async () => {
        const token = TEAM_ID.test(teamId) ? await store.botToken(teamId) : null;
        if (token === null) throw new HttpError(404, 'no paired installation');
        await store.audit('adapter', 'installation.token.read', teamId);
        return token;
      });
      json(res, 200, { teamId, botToken });
      return;
    }
    if (req.method === 'GET' && req.path === '/internal/tool-instances') {
      // Enabled instances, with every non-secret setting the runtimes need;
      // never a credential.
      const body = await store.transaction(async () => {
        const instances = (await store.listToolInstances())
          .filter((row) => row.status === 'enabled')
          .sort((a, b) => a.id.localeCompare(b.id))
          .map((row) => ({
            id: row.id,
            teamId: row.teamId,
            kind: row.kind,
            label: row.label,
            host: row.host,
            settings: row.settings,
            credentialVersion: row.credentialVersion,
            hasCredential: row.hasCredential,
          }));
        return JSON.stringify({
          configVersion: (await store.currentDocument())?.version ?? null,
          instances,
        });
      });
      const hash = createHash('sha256').update(body).digest('hex');
      if (notModified(req, res, hash)) return;
      send(res, 200, body, 'application/json', { etag: `"${hash}"` });
      return;
    }
    const secret = /^\/internal\/tool-instances\/([^/]+)\/secret$/.exec(req.path);
    if (req.method === 'GET' && secret !== null) {
      const id = secret[1] as string;
      const caller = String(req.headers['x-support-agent-caller'] ?? '');
      const presented = String(req.headers['x-support-agent-secret-token'] ?? '');
      // Without ADMIN_SECRET_TOKEN configured no credential is released at all.
      const secretTokenOk = config.secretToken !== null && safeEqual(presented, config.secretToken);
      const result = await store.transaction(async () => {
        const instance = TOOL_INSTANCE_ID.test(id) ? await store.toolInstance(id) : null;
        const stored = instance === null ? null : await store.toolSecret(id);
        if (instance === null || stored === null) throw new HttpError(404, 'no usable credential');
        if (!secretTokenOk || !(SECRET_KINDS_BY_CALLER[caller] ?? []).includes(instance.kind)) {
          await store.audit('internal', 'tool.secret.refused', id, {
            caller: caller.slice(0, 32),
            ...(secretTokenOk
              ? {}
              : {
                  secretToken:
                    config.secretToken === null
                      ? 'unconfigured'
                      : presented === ''
                        ? 'missing'
                        : 'wrong',
                }),
          });
          return null;
        }
        await store.audit(caller, 'tool.secret.read', id, {
          credentialVersion: stored.credentialVersion,
        });
        return { id, kind: instance.kind, teamId: instance.teamId, ...stored };
      });
      if (result === null)
        throw new HttpError(
          403,
          `caller ${caller.slice(0, 32) || '(none)'} may not read this credential`,
        );
      json(res, 200, result);
      return;
    }
    if (req.method === 'POST' && req.path === '/internal/tool-instances/status') {
      const reporter = String(req.body.reporter ?? '');
      if (!STATUS_REPORTERS.includes(reporter))
        throw new HttpError(400, `reporter must be one of ${STATUS_REPORTERS.join(', ')}`);
      await store.recordToolStatus(reporter, parseStatusReports(req.body.statuses));
      res.writeHead(204);
      res.end();
      return;
    }
    if (req.method === 'GET' && req.path === '/internal/costs/requests') {
      // Inference requests of one run, for the live driver's request budget.
      const runId = req.query.get('runId') ?? '';
      if (!RUN_ID.test(runId)) throw new HttpError(400, 'runId must be a run ID');
      const inference = await store.costRequestsForRun(runId);
      json(res, 200, {
        runId,
        requests: inference.reduce((count, row) => count + row.requests, 0),
        inference,
      });
      return;
    }
    if (req.method === 'GET' && req.path === '/internal/costs/budget') {
      // The month's budgets of a channel and its workspace, read by the agent on each admission.
      const teamId = req.query.get('teamId') ?? '';
      const channelId = req.query.get('channelId') ?? '';
      // Direct messages too: the ledger attributes runs to `D…` conversations as well.
      if (!TEAM_ID.test(teamId) || !LEDGER_CHANNEL_ID.test(channelId)) {
        throw new HttpError(400, 'teamId and channelId must be Slack IDs');
      }
      res.setHeader('cache-control', 'no-store');
      json(res, 200, await store.budgetStatus(teamId, channelId));
      return;
    }
    if (req.method === 'POST' && req.path === '/internal/webhooks/claim') {
      json(res, 200, { delivery: await store.claimWebhookDelivery() });
      return;
    }
    if (req.method === 'POST' && req.path === '/internal/webhooks/manage') {
      json(res, 200, await manageWebhooks(req.body));
      return;
    }
    if (req.method === 'POST' && req.path === '/internal/schedules/claim') {
      json(res, 200, { run: await store.claimSchedule() });
      return;
    }
    if (req.method === 'POST' && req.path === '/internal/schedules/manage') {
      json(res, 200, await manageSchedules(req.body));
      return;
    }
    if (req.method === 'POST' && req.path === '/internal/costs') {
      // Cost ledger rows from the runner: validated field by field, stored idempotently, never audited.
      const stored = await store.recordCostRows(parseCostBatch(req.body));
      json(res, 200, { stored });
      return;
    }
    throw new HttpError(404, 'not found');
  };

  // -- channel webhooks --------------------------------------------------------

  const hookAttempts = new Map<string, number[]>();
  const receiveHook = async (incoming: IncomingMessage, res: ServerResponse, path: string) => {
    if (incoming.headers['x-forwarded-proto'] !== 'https')
      throw new HttpError(403, 'HTTPS is required');
    const chunks: Buffer[] = [];
    let size = 0;
    for await (const chunk of incoming) {
      size += (chunk as Buffer).length;
      if (size > MAX_HOOK_BYTES) throw new HttpError(413, 'request body too large');
      chunks.push(chunk as Buffer);
    }
    const match = HOOK_PATH.exec(path);
    const webhook = incoming.method === 'POST' && match ? await store.webhook(match[1]!) : null;
    const valid = safeEqual(tokenHash(match?.[2] ?? ''), webhook?.secretHash ?? UNKNOWN_HOOK_HASH);
    if (webhook === null || !valid || !webhook.live) throw new HttpError(404, 'not found');
    const now = Date.now();
    const recent = (hookAttempts.get(webhook.id) ?? []).filter(
      (at) => now - at < HOOK_RATE_WINDOW_MS,
    );
    hookAttempts.set(webhook.id, recent);
    if (recent.length >= HOOK_RATE) throw new HttpError(429, 'too many deliveries');
    recent.push(now);
    const body = Buffer.concat(chunks).toString('utf8').replaceAll('\u0000', '�');
    const type = String(incoming.headers['content-type'] ?? '').slice(0, 200);
    const recorded = await store.recordWebhookDelivery(webhook.id, body, type, HOOK_PENDING);
    if (recorded === 'gone') throw new HttpError(404, 'not found');
    if (recorded === 'full') throw new HttpError(429, 'too many pending deliveries');
    json(res, 202, { ok: true });
  };

  const channelMember = async (
    session: Session,
    teamId: string,
    channelId: string,
    what: 'webhooks' | 'schedules' | 'skills' | 'MCP servers' | 'trusted bots',
  ): Promise<string | null> => {
    if (session.admin !== null) return null;
    if (session.member === undefined) throw new HttpError(401, `sign in to manage ${what}`);
    const token = await store.botToken(teamId);
    if (token === null) throw new HttpError(409, 'the workspace has not completed pairing');
    const userId = await slack.userByEmail(token, session.member);
    if (userId === null)
      throw new HttpError(403, 'No Slack account in this workspace has your email address.');
    if (!(await slack.isChannelMember(token, channelId, userId)))
      throw new HttpError(403, `Only members of this channel can change its ${what}.`);
    return userId;
  };

  /** For anyone but an admin: refuses Slack guests, people outside the channel, and everyone if it is shared beyond the workspace. */
  const requireFullMember = async (
    session: Session,
    teamId: string,
    channelId: string,
    what: 'MCP servers' | 'trusted bots',
  ) => {
    try {
      const userId = await channelMember(session, teamId, channelId, what);
      if (userId === null) return;
      const token = (await store.botToken(teamId))!;
      if (!(await slack.isFullMember(token, teamId, userId)))
        throw new HttpError(
          403,
          `Only full members of the Slack workspace can add or remove ${what}, not Slack guests.`,
        );
      const channel = await slack.channel(token, channelId);
      if (channel === null)
        throw new HttpError(403, 'Slack does not show this channel to the app.');
      if (channel.shared)
        throw new HttpError(
          403,
          `Only admins can add or remove ${what} in a channel shared beyond the workspace.`,
        );
    } catch (err) {
      if (err instanceof SlackApiError)
        throw new HttpError(502, `Slack check failed: ${err.code}.`);
      throw err;
    }
  };

  const botNames = (teamId: string, token: string | null) => {
    const deadline = sleep(BOT_NAME_DEADLINE_MS, null, { ref: false });
    return async (botId: string) =>
      token === null ? null : Promise.race([directory.botName(teamId, token, botId), deadline]);
  };

  const trustedBotsView = async (
    session: Session,
    installation: Installation,
    channelId: string,
  ): Promise<TrustedBotsView> => {
    const { teamId, botId: ownBotId, trustedBotSenders } = installation;
    const here = trustedBotSenders.filter(
      (sender) => sender.allChannels === true || sender.channelIds.includes(channelId),
    );
    const token = await store.botToken(teamId);
    const nameOf = botNames(teamId, token);
    const recent =
      token === null || (session.admin === null && session.member === undefined)
        ? null
        : await Promise.race([
            slack.recentBots(token, channelId).catch(() => null),
            sleep(BOT_NAME_DEADLINE_MS, null, { ref: false }),
          ]);
    const trusted = await Promise.all(
      here.map(async ({ botId, allChannels }) => ({
        botId,
        name: recent?.find((bot) => bot.botId === botId)?.name ?? (await nameOf(botId)),
        everywhere: allChannels === true,
      })),
    );
    return {
      trusted,
      recent:
        recent?.filter(
          ({ botId }) => botId !== ownBotId && !here.some((sender) => sender.botId === botId),
        ) ?? null,
    };
  };

  const channelCreator = async (teamId: string, channelId: string, value: unknown) => {
    const userId = String(value ?? '').trim();
    if (!USER_ID.test(userId)) throw new HttpError(400, 'Enter the Slack user ID (U…) it runs as.');
    const token = await store.botToken(teamId);
    if (token === null) throw new HttpError(409, 'the workspace has not completed pairing');
    if (!(await slack.isChannelMember(token, channelId, userId)))
      throw new HttpError(403, `${userId} is not a member of this channel.`);
    return userId;
  };

  const webhookView = (w: Webhook) => ({
    id: w.id,
    name: w.name,
    instructions: w.instructions,
    enabled: w.enabled,
    creatorUserId: w.creatorUserId,
  });

  /** A thread request's requester, checked as a member of the enabled channel. */
  const threadRequester = async (b: Record<string, unknown>, what: 'webhooks' | 'schedules') => {
    const [teamId, channelId, userId, threadTs, id] = [
      b.teamId,
      b.channelId,
      b.userId,
      b.threadTs,
      b.id,
    ].map((v) => String(v ?? '')) as [string, string, string, string, string];
    if (
      !TEAM_ID.test(teamId) ||
      !CHANNEL_ID.test(channelId) ||
      !USER_ID.test(userId) ||
      !SLACK_TS.test(threadTs)
    )
      throw new HttpError(400, `invalid ${what} request`);
    if ((await store.channel(teamId, channelId))?.enabled !== true)
      throw new HttpError(404, 'The channel is not enabled.');
    const token = await store.botToken(teamId);
    if (token === null) throw new HttpError(409, 'the workspace has not completed pairing');
    if (!(await slack.isChannelMember(token, channelId, userId)))
      throw new HttpError(403, `Only members of this channel can change its ${what}.`);
    return { teamId, channelId, userId, threadTs, id, token, actor: `slack:${teamId}/${userId}` };
  };

  const manageWebhooks = async (b: Record<string, unknown>) => {
    const { teamId, channelId, userId, threadTs, id, token, actor } = await threadRequester(
      b,
      'webhooks',
    );
    if (b.action === 'list')
      return { webhooks: (await store.listWebhooks(teamId, channelId)).map(webhookView) };
    if (b.action === 'add') {
      const secret = randomBytes(32).toString('base64url');
      const webhook = await store.createWebhook(actor, {
        teamId,
        channelId,
        name: b.name,
        instructions: b.instructions,
        creatorUserId: userId,
        secretHash: tokenHash(secret),
      });
      const name = webhook.name
        .replaceAll('&', '&amp;')
        .replaceAll('<', '&lt;')
        .replaceAll('>', '&gt;');
      try {
        await slack.postEphemeral(token, {
          channel: channelId,
          user: userId,
          thread_ts: threadTs,
          text: `Webhook *${name}* is ready. Paste this URL into the sending system as its webhook URL. Only you see this message, and the URL is not shown again:\n\`${config.publicUrl}/hooks/channel/${webhook.id}.${secret}\``,
        });
      } catch (err) {
        await store.deleteWebhook(actor, teamId, channelId, webhook.id);
        throw err;
      }
      return { webhook: webhookView(webhook) };
    }
    if (b.action === 'edit') {
      const current = await store.webhook(id);
      return {
        webhook: webhookView(
          await store.updateWebhook(actor, teamId, channelId, id, {
            name: b.name ?? current?.name,
            instructions: b.instructions ?? current?.instructions,
          }),
        ),
      };
    }
    if (b.action === 'switch' && typeof b.enabled === 'boolean')
      return {
        webhook: webhookView(
          await store.updateWebhook(actor, teamId, channelId, id, { enabled: b.enabled }),
        ),
      };
    if (b.action === 'delete') {
      await store.deleteWebhook(actor, teamId, channelId, id);
      return { deleted: id };
    }
    throw new HttpError(400, 'unknown webhook action');
  };

  const scheduleView = (s: Schedule) => ({
    id: s.id,
    name: s.name,
    instructions: s.instructions,
    cron: s.cron,
    timezone: s.timezone,
    enabled: s.enabled,
    creatorUserId: s.creatorUserId,
    nextRun:
      s.nextRunAt === Number.MAX_SAFE_INTEGER ? 'never' : new Date(s.nextRunAt).toISOString(),
  });

  const manageSchedules = async (b: Record<string, unknown>) => {
    const { teamId, channelId, userId, id, actor } = await threadRequester(b, 'schedules');
    if (b.action === 'list')
      return { schedules: (await store.listSchedules(teamId, channelId)).map(scheduleView) };
    if (b.action === 'add')
      return {
        schedule: scheduleView(
          await store.createSchedule(actor, {
            teamId,
            channelId,
            name: b.name,
            instructions: b.instructions,
            cron: b.cron,
            timezone: b.timezone,
            creatorUserId: userId,
          }),
        ),
      };
    if (b.action === 'edit')
      return {
        schedule: scheduleView(
          await store.updateSchedule(
            actor,
            teamId,
            channelId,
            id,
            { name: b.name, instructions: b.instructions, cron: b.cron, timezone: b.timezone },
            userId,
          ),
        ),
      };
    if (b.action === 'switch' && typeof b.enabled === 'boolean')
      return {
        schedule: scheduleView(
          await store.updateSchedule(actor, teamId, channelId, id, { enabled: b.enabled }),
        ),
      };
    if (b.action === 'delete') {
      await store.deleteSchedule(actor, teamId, channelId, id);
      return { deleted: id };
    }
    throw new HttpError(400, 'unknown schedule action');
  };

  // -- JSON API ----------------------------------------------------------------

  /** Tool instance, assignment and limit routes (explicit patterns: IDs are lowercase). */
  const toolApi = async (req: Request, res: ServerResponse, actor: string): Promise<boolean> => {
    const tools = /^\/api\/installations\/([^/]+)\/tools(?:\/([^/]+))?$/.exec(req.path);
    if (tools !== null) {
      const teamId = (await requireTeam(tools[1] as string)).teamId;
      const id = tools[2];
      if (id === undefined && req.method === 'GET') {
        json(res, 200, {
          instances: await Promise.all((await store.listToolInstances(teamId)).map(instanceView)),
        });
        return true;
      }
      if (id === undefined && req.method === 'POST') {
        const { instance, document } = await store.createToolInstance(actor, teamId, {
          kind: req.body.kind,
          label: req.body.label,
          host: req.body.host,
          settings: req.body.settings,
          credential: req.body.credential,
        });
        json(res, 201, { instance: await instanceView(instance), configVersion: document.version });
        return true;
      }
      if (id !== undefined && req.method === 'PUT') {
        await requireTeamInstance(teamId, id);
        const { instance, document } = await store.updateToolInstance(actor, id, {
          label: req.body.label,
          host: req.body.host,
          settings: req.body.settings,
          credential: req.body.credential,
          status: req.body.status,
        });
        json(res, 200, { instance: await instanceView(instance), configVersion: document.version });
        return true;
      }
      if (id !== undefined && req.method === 'DELETE') {
        await requireTeamInstance(teamId, id);
        const document = await store.deleteToolInstance(actor, id);
        json(res, 200, { configVersion: document.version });
        return true;
      }
      throw new HttpError(405, 'method not allowed');
    }
    const workspaceModel = /^\/api\/installations\/([^/]+)\/model$/.exec(req.path);
    if (workspaceModel !== null) {
      const teamId = (await requireTeam(workspaceModel[1] as string)).teamId;
      if (req.method === 'GET') {
        json(res, 200, await modelView(teamId, null));
        return true;
      }
      if (req.method !== 'PUT') throw new HttpError(405, 'method not allowed');
      if (req.body.key === undefined) throw new HttpError(400, 'key must be a model key or null');
      const document = await store.setWorkspaceModel(
        actor,
        teamId,
        parseModelKey(req.body.key),
        config.models?.keys ?? null,
        parseEffort(req.body.effort),
        parseRoleKey(req.body.codingKey),
        parseRoleKey(req.body.planningKey),
      );
      json(res, 200, { ...(await modelView(teamId, null)), configVersion: document.version });
      return true;
    }
    const workspacePrompt = /^\/api\/installations\/([^/]+)\/prompt$/.exec(req.path);
    if (workspacePrompt !== null) {
      const teamId = (await requireTeam(workspacePrompt[1] as string)).teamId;
      if (req.method === 'GET') {
        json(res, 200, await promptView(teamId, null));
        return true;
      }
      if (req.method !== 'PUT') throw new HttpError(405, 'method not allowed');
      if (req.body.text === undefined) throw new HttpError(400, 'text must be a string or null');
      const document = await store.setWorkspacePrompt(actor, teamId, req.body.text);
      json(res, 200, { ...(await promptView(teamId, null)), configVersion: document.version });
      return true;
    }
    const channel =
      /^\/api\/installations\/([^/]+)\/channels\/([^/]+)\/(tools|model|prompt|replies)(?:\/([^/]+))?$/.exec(
        req.path,
      );
    if (channel === null) return false;
    const teamId = (await requireTeam(channel[1] as string)).teamId;
    const channelId = channel[2] as string;
    await requireChannel(teamId, channelId);
    const [section, kind] = [channel[3], channel[4]];
    if (section === 'tools' && kind === undefined && req.method === 'GET') {
      json(res, 200, await channelToolsView(teamId, channelId));
      return true;
    }
    if (section === 'tools' && kind !== undefined) {
      if (!isToolKind(kind)) throw new HttpError(404, 'unknown tool kind');
      if (req.method === 'PUT') {
        const instanceId = String(req.body.instanceId ?? '');
        if (!TOOL_INSTANCE_ID.test(instanceId))
          throw new HttpError(400, 'instanceId must be a tool instance ID');
        const document = await store.assignTool(actor, teamId, channelId, kind, instanceId);
        json(res, 200, {
          ...(await channelToolsView(teamId, channelId)),
          configVersion: document.version,
        });
        return true;
      }
      if (req.method === 'DELETE') {
        const document = await store.unassignTool(actor, teamId, channelId, kind);
        json(res, 200, {
          ...(await channelToolsView(teamId, channelId)),
          configVersion: document.version,
        });
        return true;
      }
    }
    if (section === 'model' && kind === undefined && req.method === 'PUT') {
      if (req.body.key === undefined) throw new HttpError(400, 'key must be a model key or null');
      const document = (
        await store.setChannelSettings(
          actor,
          teamId,
          channelId,
          req.body.fingerprint,
          {
            model: parseModelKey(req.body.key),
            codingModel: parseRoleKey(req.body.codingKey),
            planningModel: parseRoleKey(req.body.planningKey),
            effort: parseEffort(req.body.effort),
          },
          config.models?.keys ?? null,
        )
      ).document;
      json(res, 200, {
        ...(await channelToolsView(teamId, channelId)),
        configVersion: document.version,
      });
      return true;
    }
    if (section === 'replies' && kind === undefined && req.method === 'PUT') {
      const flags = [req.body.autoReplies, req.body.newThreads];
      if (
        flags.every((flag) => flag === undefined) ||
        flags.some((flag) => flag !== undefined && typeof flag !== 'boolean')
      )
        throw new HttpError(400, 'set autoReplies or newThreads to true or false');
      const document = (
        await store.setChannelSettings(
          actor,
          teamId,
          channelId,
          req.body.fingerprint,
          {
            autoReplies: req.body.autoReplies as boolean | undefined,
            newThreads: req.body.newThreads as boolean | undefined,
          },
          config.models?.keys ?? null,
        )
      ).document;
      json(res, 200, {
        ...(await channelToolsView(teamId, channelId)),
        configVersion: document.version,
      });
      return true;
    }
    if (section === 'prompt' && kind === undefined && req.method === 'PUT') {
      if (req.body.text === undefined) throw new HttpError(400, 'text must be a string or null');
      const document = (
        await store.setChannelSettings(
          actor,
          teamId,
          channelId,
          req.body.fingerprint,
          { prompt: req.body.text },
          config.models?.keys ?? null,
        )
      ).document;
      json(res, 200, {
        ...(await promptView(teamId, await store.channelSettings(teamId, channelId))),
        configVersion: document.version,
      });
      return true;
    }
    throw new HttpError(405, 'method not allowed');
  };

  const api = async (req: Request, res: ServerResponse): Promise<void> => {
    const auth = req.headers.authorization ?? '';
    const token = auth.startsWith('Bearer ')
      ? await store.apiTokenByHash(tokenHash(auth.slice(7)))
      : null;
    if (token === null) throw new HttpError(401, 'unauthorized');
    const actor = `token:${token.name}`;
    if (req.method === 'GET' && req.path === '/api/channel-command-receipts') {
      const receipts = await store.all(
        `SELECT id, team_id AS "teamId", channel_id AS "channelId", thread_ts AS "threadTs", state,
          attempts, slack_ts AS "slackTs", committed_at AS "committedAt", last_error AS "lastError"
         FROM channel_command_receipts ORDER BY committed_at DESC LIMIT 200`,
      );
      json(res, 200, { receipts });
      return;
    }
    if (await mcpApi(req, store, actor, (code, body) => json(res, code, body))) return;
    if (await skillApi(req, store, actor, (code, body) => json(res, code, body))) return;
    if (await toolApi(req, res, actor)) return;
    const parts = req.path.split('/').slice(2);
    const route = `${req.method} /${parts
      .map((part, index) => (index > 0 && /^[A-Z0-9]+$/.test(part) ? ':id' : part))
      .join('/')}`;
    switch (route) {
      case 'GET /config':
        json(res, 200, await store.currentDocument());
        return;
      case 'GET /installations':
        json(res, 200, { installations: (await store.listInstallations()).map(installationView) });
        return;
      case 'POST /installations/authorize':
        json(res, 200, { url: await authorizeUrl() });
        return;
      case 'PATCH /installations/:id': {
        const teamId = (await requireTeam(parts[1] as string)).teamId;
        if (Object.keys(req.body).some((key) => key !== 'trustedBotSenders')) {
          throw new HttpError(400, 'only trustedBotSenders can be changed');
        }
        const document =
          req.body.trustedBotSenders === undefined
            ? await store.currentDocument()
            : await store.setTrustedBotSenders(
                actor,
                teamId,
                parseSenders(req.body.trustedBotSenders),
              );
        json(res, 200, {
          installation: installationView(await requireTeam(teamId)),
          configVersion: document?.version,
        });
        return;
      }
      case 'DELETE /installations/:id': {
        const teamId = (await requireTeam(parts[1] as string)).teamId;
        const document = await store.deleteInstallation(actor, teamId);
        directory.forget(teamId);
        json(res, 200, { configVersion: document.version });
        return;
      }
      case 'GET /installations/:id/channels': {
        const teamId = (await requireTeam(parts[1] as string)).teamId;
        const body: Record<string, unknown> = { channels: await store.listChannels(teamId) };
        if (req.query.get('live') === '1') {
          const botToken = await store.botToken(teamId);
          if (botToken === null) {
            body.slack = [];
          } else {
            const listing = await directory.channels(
              teamId,
              botToken,
              req.query.get('refresh') === '1',
            );
            if (listing.rows === null) {
              throw new SlackApiError('users.conversations', listing.error ?? 'error');
            }
            body.slack = listing.rows;
            body.slackFetchedAt = listing.fetchedAt;
            if (listing.error !== null) body.slackError = listing.error;
          }
        }
        json(res, 200, body);
        return;
      }
      case 'PUT /installations/:id/channels/:id': {
        const teamId = (await requireTeam(parts[1] as string)).teamId;
        const channelId = parts[3] as string;
        if (!CHANNEL_ID.test(channelId)) throw new HttpError(400, 'invalid channel ID');
        if (typeof req.body.enabled !== 'boolean')
          throw new HttpError(400, 'enabled must be a boolean');
        await setChannel(actor, teamId, channelId, req.body.enabled);
        json(res, 200, {
          channel: await store.channel(teamId, channelId),
          configVersion: (await store.currentDocument())?.version,
        });
        return;
      }
      case 'GET /installations/:id/budget':
      case 'PUT /installations/:id/budget':
      case 'GET /installations/:id/channels/:id/budget':
      case 'PUT /installations/:id/channels/:id/budget': {
        const teamId = (await requireTeam(parts[1] as string)).teamId;
        const channelId = parts.length === 5 ? (parts[3] as string) : null;
        if (channelId !== null) await requireChannel(teamId, channelId);
        if (req.method === 'PUT') {
          if (Object.keys(req.body).some((key) => key !== 'monthlyUsd'))
            throw new HttpError(400, 'only monthlyUsd can be changed');
          await store.setBudget(actor, teamId, channelId, budgetInput(req.body.monthlyUsd));
        }
        json(res, 200, budgetJson(await store.budgetView(teamId, channelId)));
        return;
      }
      case 'GET /installations/:id/cross-post':
      case 'PUT /installations/:id/cross-post': {
        const teamId = (await requireTeam(parts[1] as string)).teamId;
        let configVersion = (await store.currentDocument())?.version;
        if (req.method === 'PUT') {
          if (
            Object.keys(req.body).some((key) => key !== 'crossPost') ||
            typeof req.body.crossPost !== 'boolean'
          )
            throw new HttpError(400, 'set crossPost to true or false');
          configVersion = (await store.setWorkspaceCrossPost(actor, teamId, req.body.crossPost))
            .document.version;
        }
        json(res, 200, { crossPost: await store.workspaceCrossPost(teamId), configVersion });
        return;
      }
      case 'GET /audit': {
        const limit = Math.min(Math.max(Number(req.query.get('limit') ?? 100) || 100, 1), 1000);
        json(res, 200, { entries: await store.listAudit(limit) });
        return;
      }
      default:
        throw new HttpError(404, 'not found');
    }
  };

  /** Versions of `topics` at this moment (read before the data the page shows). */
  const liveRegion = (topics: string[]) => ({
    epoch: feed.epoch,
    versions: Object.fromEntries(topics.map((topic) => [topic, feed.version(topic)])),
  });
  // -- Cost ledger API and CSV (read-only) ------------------------------------------

  const costsView = async (query: URLSearchParams): Promise<CostsView> => {
    const group = query.get('group') ?? 'day';
    if (!isCostGroup(group)) {
      throw new HttpError(400, `group must be one of ${Object.keys(COST_GROUPS).join(', ')}`);
    }
    return buildCostsView(store, parseCostRange(query), group, config.costRetentionDays);
  };

  /** `GET /api/costs` and `GET /costs.csv` for a session or an API token. */
  const costsData = async (req: Request, res: ServerResponse): Promise<void> => {
    if (req.method !== 'GET') throw new HttpError(405, 'method not allowed');
    if (req.path === '/api/costs') {
      const view = await costsView(req.query);
      const { days: _days, ...body } = view;
      void _days;
      json(res, 200, body);
      return;
    }
    const view = await costsView(req.query);
    send(res, 200, costsCsv(view), 'text/csv; charset=utf-8', {
      'content-disposition': `attachment; filename="costs-${view.group}-${view.from}-${view.to}.csv"`,
    });
  };

  // -- UI ------------------------------------------------------------------------

  /** One transaction, so the boxes a member may tick match the fingerprint the Save is checked with. */
  const channelMcpView = (session: Session, teamId: string, channelId: string, tab: string) =>
    store.transaction(async () => {
      const { serverIds, fingerprint } =
        session.admin === null
          ? await store.mcp.memberSelection(teamId, channelId, [])
          : await store.mcp.assignmentView(teamId, channelId);
      const limits = new Map<string, McpLimitView>();
      if (tab === 'tools')
        for (const id of serverIds)
          limits.set(id, await store.mcpLimits.view(teamId, id, channelId));
      return { serverIds, fingerprint, servers: await store.mcp.listDetails(teamId), limits };
    });

  /** The Overview: the last 7 days of the ledger and what needs attention. */
  const overview = async (): Promise<OverviewView> => {
    const now = Date.now();
    const range = { from: utcDay(now - 6 * DAY_MS), to: utcDay(now) };
    return {
      mcpAttention: (await store.mcp.enabled())
        ? (await store.mcp.listDetails()).flatMap((detail) => {
            const s = detail.server,
              status = currentStatus(detail);
            const reason = readinessMessage(status);
            return [...(reason ? [reason] : []), ...toolChanges(detail)].map((message) => ({
              icon: 'alert' as const,
              tone: 'off' as const,
              title: s.label,
              detail: message,
              href: `/workspaces/${s.teamId}/mcp-servers/${s.id}`,
              action: 'Review',
            }));
          })
        : [],
      costs: await buildCostsView(store, range, 'day', config.costRetentionDays, now),
      installations: await store.listInstallations(),
      channels: await store.listChannels(),
      instances: await store.listToolInstances(),
      statuses: new Map((await store.listToolStatuses()).map((row) => [row.instanceId, row])),
      audit: await store.listAudit(6),
    };
  };

  /** The command palette's destinations: pages, workspaces and their channels. */
  const paletteItems = async (): Promise<
    Array<{ group: string; label: string; sub: string; href: string }>
  > => {
    const installations = await store.listInstallations();
    const names = new Map(installations.map((row) => [row.teamId, row.teamName || row.teamId]));
    const pages: Array<[string, string]> = [
      ['Overview', '/'],
      ['Workspaces', '/workspaces'],
      ['Analytics', '/analytics'],
      ['Audit log', '/audit'],
      ['Accounts', '/admins'],
      ['API tokens', '/tokens'],
      ['Application settings', '/config'],
      ['Add to Slack', '/slack/install'],
    ];
    return [
      ...pages.map(([label, href]) => ({ group: 'Pages', label, sub: '', href })),
      ...installations.flatMap((row) => [
        {
          group: 'Workspaces',
          label: names.get(row.teamId)!,
          sub: 'Channels',
          href: `/workspaces/${row.teamId}/channels`,
        },
        {
          group: 'Workspaces',
          label: names.get(row.teamId)!,
          sub: 'Connections',
          href: `/workspaces/${row.teamId}/tools`,
        },
        {
          group: 'Workspaces',
          label: names.get(row.teamId)!,
          sub: 'Defaults',
          href: `/workspaces/${row.teamId}/defaults`,
        },
        {
          group: 'Workspaces',
          label: names.get(row.teamId)!,
          sub: 'Skills',
          href: `/workspaces/${row.teamId}/skills`,
        },
      ]),
      ...(await store.listChannels())
        .filter((row) => names.has(row.teamId))
        .map((row) => ({
          group: 'Channels',
          label: `#${row.name || row.channelId}`,
          sub: names.get(row.teamId)!,
          href: `/workspaces/${row.teamId}/channels/${row.channelId}/settings`,
        })),
    ];
  };

  const ui = async (req: Request, res: ServerResponse, session: Session): Promise<void> => {
    const actor = actorName(session);
    if (req.method === 'POST' && !safeEqual(String(req.body.csrf ?? ''), session.csrf)) {
      throw new HttpError(403, 'invalid form token; reload the page');
    }
    const back = (path: string, kind: 'ok' | 'err', text: string): void => {
      flash(session, kind, text);
      redirect(res, path);
    };
    const adminOnly = (what: string): void => {
      if (session.admin === null) throw new HttpError(403, `Only admins can ${what}.`);
    };
    /** Saves a budget form; a typing mistake returns to the form with its reason. */
    const budgetForm = async (
      actor: string,
      teamId: string,
      channelId: string | null,
      value: unknown,
      path: string,
    ): Promise<void> => {
      let cents: number | null;
      try {
        // A form without the field is a mistake, never a request to remove the budget.
        cents = parseBudgetUsd(value);
      } catch (err) {
        if (!(err instanceof BudgetInputError)) throw err;
        back(path, 'err', 'Enter the monthly budget in USD, for example 50 or 49.99.');
        return;
      }
      await store.setBudget(actor, teamId, channelId, cents);
      back(
        path,
        'ok',
        cents === null ? 'Monthly budget removed.' : `Monthly budget set to $${centsText(cents)}.`,
      );
    };
    const parts = req.path.split('/').slice(1);
    if (req.method === 'GET' && req.path === '/') {
      htmlPage(res, overviewPage(await pageContext(session), await overview()));
      return;
    }
    if (req.method === 'GET' && req.path === '/palette.json') {
      json(res, 200, { items: await paletteItems() });
      return;
    }
    if (req.method === 'GET' && req.path === '/workspaces') {
      htmlPage(
        res,
        workspacesPage(
          await pageContext(session),
          await store.listInstallations(),
          (await store.currentDocument())!,
        ),
      );
      return;
    }
    if (req.method === 'GET' && req.path === '/slack/install') {
      redirect(res, await authorizeUrl());
      return;
    }
    if (parts[0] === 'workspaces' && parts[1] !== undefined) {
      const installation = await requireTeam(parts[1]);
      const teamId = installation.teamId;
      const tail = parts.slice(2).join('/');
      const defaultsPath = `/workspaces/${teamId}/defaults`;
      if (req.method === 'GET' && tail === 'defaults') {
        const names = new Map(
          (await store.listChannels(teamId)).map((row) => [row.channelId, row.name]),
        );
        const nameOf = botNames(teamId, await store.botToken(teamId));
        await Promise.all(
          installation.trustedBotSenders.map(async ({ botId }) => {
            const name = await nameOf(botId);
            if (name !== null) names.set(botId, name);
          }),
        );
        htmlPage(
          res,
          defaultsPage(
            await pageContext(session),
            installation,
            await modelView(teamId, null),
            await promptView(teamId, null),
            names,
            await store.budgetView(teamId, null),
            await store.workspaceCrossPost(teamId),
          ),
        );
        return;
      }
      if (req.method === 'POST' && tail === 'trusted-senders') {
        adminOnly('change trusted bot senders');
        const sender = parseSender({
          ...req.body,
          allChannels: req.body.allChannels === 'on' ? true : undefined,
        });
        await store.setTrustedBotSenders(actor, teamId, (current) => {
          if (current.some((row) => row.botId === sender.botId))
            throw new StoreError(`${sender.botId} is listed already; remove it first`, 409);
          return [...current, sender];
        });
        back(defaultsPath, 'ok', 'Trusted bot sender added.');
        return;
      }
      const removed = /^trusted-senders\/(B[A-Z0-9]+)\/delete$/.exec(tail);
      if (req.method === 'POST' && removed !== null) {
        adminOnly('change trusted bot senders');
        await store.setTrustedBotSenders(actor, teamId, (current) =>
          current.filter((row) => row.botId !== removed[1]),
        );
        back(defaultsPath, 'ok', 'Trusted bot sender removed.');
        return;
      }
      if (req.method === 'POST' && tail === 'cross-post') {
        adminOnly('turn cross-posting on or off');
        if (req.body.crossPost !== 'true' && req.body.crossPost !== 'false')
          throw new HttpError(400, 'crossPost must be true or false');
        const crossPost = req.body.crossPost === 'true';
        await store.setWorkspaceCrossPost(actor, teamId, crossPost);
        back(
          `${defaultsPath}#cross-post`,
          'ok',
          crossPost ? 'Cross-posting turned on.' : 'Cross-posting turned off.',
        );
        return;
      }
      if (req.method === 'POST' && tail === 'budget') {
        adminOnly('change budgets');
        await budgetForm(actor, teamId, null, req.body.monthlyUsd, `${defaultsPath}#budget`);
        return;
      }
      if (req.method === 'POST' && tail === 'delete') {
        adminOnly('remove a workspace');
        await store.deleteInstallation(actor, teamId);
        directory.forget(teamId);
        back('/workspaces', 'ok', 'Workspace removed.');
        return;
      }
      if (req.method === 'GET' && tail === 'channels') {
        const botToken = await store.botToken(teamId);
        const live =
          botToken === null
            ? { rows: [], fetchedAt: null, error: null }
            : await directory.channels(teamId, botToken, req.query.get('refresh') === '1');
        const stored = await store.listChannels(teamId);
        const withTools = new Set([
          ...(await store.listChannelTools(teamId)).map((row) => row.channelId),
          ...((await store.mcp.enabled()) ? await store.mcp.assignedChannels(teamId) : []),
        ]);
        const summaries = new Map<string, ChannelSummary>();
        for (const row of stored) {
          const settings = await store.channelSettings(teamId, row.channelId);
          summaries.set(row.channelId, {
            autoReplies: settings.autoReplies,
            newThreads: settings.newThreads,
            ownInstructions: settings.prompt !== null,
            ownModel: [
              settings.model,
              settings.effort,
              settings.planningModel,
              settings.codingModel,
            ].some((value) => value !== null),
            hasTools: withTools.has(row.channelId),
          });
        }
        htmlPage(
          res,
          channelsPage(await pageContext(session), installation, stored, live, summaries),
        );
        return;
      }
      const toolsPath = `/workspaces/${teamId}/tools`;
      /** Tool forms report validation and compile refusals as a notice on the page. */
      const toolForm = async (
        path: string,
        action: () => string | Promise<string>,
        errorPath = path,
      ) => {
        try {
          back(path, 'ok', await action());
        } catch (err) {
          if (
            err instanceof ToolKindError ||
            err instanceof StoreError ||
            err instanceof CompileError ||
            err instanceof HttpError
          ) {
            if (err instanceof StoreError && err.status >= 500) throw err;
            back(errorPath, 'err', err.message);
            return;
          }
          throw err;
        }
      };
      if (parts[2] === 'skills') {
        const skillsPath = `/workspaces/${teamId}/skills`;
        const requireEditor = async (channelId: string | null, what: string) => {
          if (channelId === null) return adminOnly(what);
          try {
            await channelMember(session, teamId, channelId, 'skills');
          } catch (err) {
            if (err instanceof SlackApiError)
              throw new HttpError(502, `Slack check failed: ${err.code}.`);
            throw err;
          }
        };
        const mayEdit = (channelId: string | null) =>
          requireEditor(channelId, 'manage skills').then(
            () => true,
            (err: unknown) => {
              if (err instanceof HttpError && (err.status === 401 || err.status === 403))
                return false;
              throw err;
            },
          );
        const skillChannel = async (value: unknown) => {
          if (value === undefined || value === null || value === '') return null;
          const channelId = String(value);
          if (!CHANNEL_ID.test(channelId)) throw new HttpError(404, 'not found');
          const channel = await store.channel(teamId, channelId);
          if (channel === null) throw new HttpError(404, 'not found');
          return channel;
        };
        const parseFormRevision = (value: unknown): number => {
          const parsed = Number(value);
          if (!Number.isSafeInteger(parsed) || parsed < 1) {
            throw new StoreError('expectedRevision must be a positive integer', 400);
          }
          return parsed;
        };
        const parseFormEnabled = (value: unknown): boolean => value === 'true' || value === 'on';
        if (req.method === 'GET' && parts.length === 3) {
          htmlPage(
            res,
            skillsPage(
              await pageContext(session),
              installation,
              await store.skills.list(teamId),
              await store.skills.channelCounts(teamId),
              session.admin !== null,
              new Map(
                (await store.listChannels())
                  .filter((row) => row.teamId === teamId)
                  .map((row) => [row.channelId, row.name || row.channelId]),
              ),
            ),
          );
          return;
        }
        if (req.method === 'GET' && parts[3] === 'new' && parts.length === 4) {
          const channel = await skillChannel(req.query.get('channel'));
          await requireEditor(channel?.channelId ?? null, 'create skills');
          htmlPage(
            res,
            skillFormPage(await pageContext(session), installation, null, true, undefined, channel),
          );
          return;
        }
        if (req.method === 'POST' && parts.length === 3) {
          const channel = await skillChannel(req.body.channelId);
          await requireEditor(channel?.channelId ?? null, 'create skills');
          try {
            const { skill } = await store.skills.create(actor, teamId, {
              slug: req.body.slug,
              description: req.body.description,
              instructions: req.body.instructions,
              ...(channel === null ? { scope: req.body.scope } : { channelId: channel.channelId }),
              enabled: parseFormEnabled(req.body.enabled),
            });
            back(`${skillsPath}/${skill.id}`, 'ok', `Skill ${skill.slug} created.`);
          } catch (err) {
            if (!(err instanceof StoreError || err instanceof CompileError)) throw err;
            if (err instanceof StoreError && err.status >= 500) throw err;
            flash(session, 'err', err.message);
            htmlPage(
              res,
              skillFormPage(
                await pageContext(session),
                installation,
                null,
                true,
                {
                  slug: typeof req.body.slug === 'string' ? req.body.slug : '',
                  description: typeof req.body.description === 'string' ? req.body.description : '',
                  instructions:
                    typeof req.body.instructions === 'string' ? req.body.instructions : '',
                  scope: req.body.scope === 'all_channels' ? 'all_channels' : 'selected_channels',
                  enabled: parseFormEnabled(req.body.enabled),
                },
                channel,
              ),
              err instanceof StoreError ? err.status : 409,
            );
          }
          return;
        }
        const skillId = parts[3];
        if (skillId === undefined) throw new HttpError(404, 'not found');
        if (req.method === 'GET' && parts.length === 4) {
          const skill = await store.skills.get(teamId, skillId);
          htmlPage(
            res,
            skillFormPage(
              await pageContext(session),
              installation,
              skill,
              await mayEdit(skill.channelId),
              undefined,
              await skillChannel(skill.channelId),
            ),
          );
          return;
        }
        if (req.method === 'POST' && parts.length === 4) {
          const owner = (await store.skills.get(teamId, skillId)).channelId;
          await requireEditor(owner, 'manage skills');
          const toggle = req.body.action === 'toggle';
          if (toggle) {
            await toolForm(
              skillsPath,
              async () => {
                const { skill } = await store.skills.update(actor, teamId, skillId, {
                  enabled: parseFormEnabled(req.body.enabled),
                  expectedRevision: parseFormRevision(req.body.expectedRevision),
                });
                return `Skill ${skill.slug} turned ${skill.enabled ? 'on' : 'off'}.`;
              },
              skillsPath,
            );
            return;
          }
          try {
            const { skill } = await store.skills.update(actor, teamId, skillId, {
              slug: req.body.slug,
              description: req.body.description,
              instructions: req.body.instructions,
              scope: req.body.scope,
              enabled: parseFormEnabled(req.body.enabled),
              expectedRevision: parseFormRevision(req.body.expectedRevision),
            });
            back(`${skillsPath}/${skillId}`, 'ok', `Skill ${skill.slug} saved.`);
          } catch (err) {
            if (!(err instanceof StoreError || err instanceof CompileError)) throw err;
            if (err instanceof StoreError && (err.status >= 500 || err.status === 404)) throw err;
            const current = await store.skills.get(teamId, skillId);
            flash(session, 'err', err.message);
            const submittedRevision = parseFormRevision(req.body.expectedRevision);
            htmlPage(
              res,
              skillFormPage(
                await pageContext(session),
                installation,
                current,
                true,
                {
                  slug: typeof req.body.slug === 'string' ? req.body.slug : current.slug,
                  description:
                    typeof req.body.description === 'string'
                      ? req.body.description
                      : current.description,
                  instructions:
                    typeof req.body.instructions === 'string'
                      ? req.body.instructions
                      : current.instructions,
                  scope: req.body.scope === 'all_channels' ? 'all_channels' : 'selected_channels',
                  enabled: parseFormEnabled(req.body.enabled),
                  expectedRevision: submittedRevision ?? current.revision,
                },
                await skillChannel(current.channelId),
              ),
              err instanceof StoreError ? err.status : 409,
            );
          }
          return;
        }
        if (req.method === 'POST' && parts.length === 5 && parts[4] === 'delete') {
          const owner = (await store.skills.get(teamId, skillId)).channelId;
          await requireEditor(owner, 'delete skills');
          await toolForm(
            owner === null ? skillsPath : `/workspaces/${teamId}/channels/${owner}/tools`,
            async () => {
              await store.skills.remove(
                actor,
                teamId,
                skillId,
                parseFormRevision(req.body.expectedRevision),
              );
              return 'Skill deleted.';
            },
            `${skillsPath}/${skillId}`,
          );
          return;
        }
        throw new HttpError(404, 'not found');
      }
      if (parts[2] === 'mcp-servers') {
        const requireEnabled = async () => {
          if (!(await store.mcp.enabled())) throw new HttpError(404, 'not found');
        };
        if (req.method === 'POST' && !session.admin)
          throw new HttpError(401, 'sign in to manage MCP servers');
        await requireEnabled();
        const id = parts[3],
          url = `/workspaces/${teamId}/mcp-servers/${id}`;
        if (req.method === 'GET' && parts.length === 3) {
          redirect(res, toolsPath);
          return;
        }
        if (req.method === 'GET' && parts.length === 4) {
          htmlPage(
            res,
            mcpDetailPage(
              await pageContext(session),
              await store.mcp.detail(teamId, id!),
              await store.listChannels(teamId),
              await store.mcpLimits.view(teamId, id!, null),
              connectionsOptions(installation, 'MCP servers'),
            ),
          );
          return;
        }
        if (
          req.method === 'POST' &&
          (parts.length === 3 ||
            (parts.length === 5 &&
              [
                'permissions',
                'when-to-use',
                'limit',
                'connection',
                'new-channels',
                'channel-members',
                'delete',
              ].includes(parts[4]!)))
        ) {
          const action = parts[4],
            section = { limit: '#limits', 'when-to-use': '#when-to-use' }[action ?? ''] ?? '',
            page = url + section;
          try {
            const message = await saveMcpForm(store, actor, teamId, id, action, req.body);
            back(id === undefined || action === 'delete' ? toolsPath : page, 'ok', message);
          } catch (error) {
            if (!(error instanceof StoreError || error instanceof CompileError)) throw error;
            if (error instanceof StoreError && error.status >= 500) throw error;
            back(id === undefined ? `${toolsPath}/new?kind=mcp` : page, 'err', error.message);
          }
          return;
        }
        throw new HttpError(404, 'not found');
      }
      if (parts[2] === 'tools') {
        if (req.method === 'GET' && parts.length === 3) {
          htmlPage(
            res,
            connectionsPage(
              await pageContext(session),
              installation,
              await store.listToolInstances(teamId),
              new Map((await store.listToolStatuses()).map((row) => [row.instanceId, row])),
              await store.listChannelTools(teamId),
              (await store.mcp.enabled()) ? await store.mcp.listDetails(teamId) : null,
            ),
          );
          return;
        }
        if (req.method === 'GET' && parts[3] === 'new' && parts.length === 4) {
          if (session.admin === null)
            throw new HttpError(401, 'sign in to manage tool connections');
          const kind = req.query.get('kind') ?? '';
          if (!isToolKind(kind) && !(kind === 'mcp' && (await store.mcp.enabled())))
            throw new HttpError(404, 'not found');
          htmlPage(res, newConnectionPage(await pageContext(session), installation, kind));
          return;
        }
        if (req.method === 'GET' && parts[3] !== undefined && parts.length === 4) {
          const instance = await requireTeamInstance(teamId, parts[3]);
          const users = new Set(
            (await store.listChannelTools(teamId))
              .filter((row) => row.instanceId === instance.id)
              .map((row) => row.channelId),
          );
          htmlPage(
            res,
            connectionPage(
              await pageContext(session),
              installation,
              instance,
              (await store.listToolStatuses()).find((row) => row.instanceId === instance.id),
              (await store.listChannels(teamId)).filter((row) => users.has(row.channelId)),
            ),
          );
          return;
        }
        if (req.method === 'POST' && parts[3] === 'model' && parts.length === 4) {
          adminOnly('change the workspace model');
          await toolForm(defaultsPath, async () => {
            await store.setWorkspaceModel(
              actor,
              teamId,
              parseModelKey(req.body.key),
              config.models?.keys ?? null,
              parseEffort(req.body.effort),
              parseRoleKey(req.body.codingKey),
              parseRoleKey(req.body.planningKey),
            );
            return 'Workspace model saved.';
          });
          return;
        }
        if (req.method === 'POST' && parts[3] === 'prompt' && parts.length === 4) {
          adminOnly('change the workspace instructions');
          await toolForm(defaultsPath, async () => {
            await store.setWorkspacePrompt(
              actor,
              teamId,
              req.body.reset === 'true' ? null : String(req.body.text ?? ''),
            );
            return 'Workspace instructions saved.';
          });
          return;
        }
        if (req.method === 'POST' && session.admin === null)
          throw new HttpError(401, 'sign in to manage tool connections');
        if (req.method === 'POST' && parts.length === 3) {
          const kind = String(req.body.kind ?? '');
          await toolForm(
            toolsPath,
            async () => {
              if (!isToolKind(kind)) throw new HttpError(400, 'unknown tool kind');
              const { instance } = await store.createToolInstance(actor, teamId, {
                kind,
                label: req.body.label,
                host: String(req.body.host ?? '').trim() || undefined,
                settings: settingsFromForm(kind, req.body),
                credential: credentialFromForm(kind, req.body),
              });
              return `${instance.label} added.`;
            },
            isToolKind(kind) ? `${toolsPath}/new?kind=${kind}` : toolsPath,
          );
          return;
        }
        const id = parts[3];
        if (req.method === 'POST' && id !== undefined && parts.length <= 5) {
          const instance = await requireTeamInstance(teamId, id);
          const action = parts[4];
          const instancePath = `${toolsPath}/${id}`;
          await toolForm(
            action === 'delete' ? toolsPath : instancePath,
            async () => {
              if (action === 'delete') {
                await store.deleteToolInstance(actor, id);
                return `${instance.label} deleted.`;
              }
              if (action === 'status') {
                const status = req.body.status === 'enabled' ? 'enabled' : 'disabled';
                await store.updateToolInstance(actor, id, { status });
                return `${instance.label} turned ${status === 'enabled' ? 'on' : 'off'}.`;
              }
              if (action !== undefined) throw new HttpError(404, 'not found');
              const { instance: saved } = await store.updateToolInstance(actor, id, {
                label: req.body.label,
                host: String(req.body.host ?? '').trim() || null,
                settings: settingsFromForm(instance.kind, req.body),
                credential: credentialFromForm(instance.kind, req.body),
                keepStoredTokens: true,
                ...(kindTakesNote(instance.kind) ? { note: req.body.note ?? '' } : {}),
              });
              return `${saved.label} saved.`;
            },
            instancePath,
          );
          return;
        }
      }
      const channelId = parts[3];
      const tab = CHANNEL_TABS.find((name) => name === parts[4]);
      if (
        parts[2] === 'channels' &&
        channelId !== undefined &&
        CHANNEL_ID.test(channelId) &&
        tab !== undefined
      ) {
        await requireChannel(teamId, channelId);
        const tabPath = `/workspaces/${teamId}/channels/${channelId}/${tab}`;
        const showTab = async (
          extra: { createdUrl?: string; draftPrompt?: string } = {},
          status = 200,
        ) =>
          htmlPage(
            res,
            channelPage(
              await pageContext(session),
              installation,
              (await store.channel(teamId, channelId))!,
              await store.listToolInstances(teamId),
              {
                ...(await channelToolsView(teamId, channelId)),
                ...((await store.mcp.enabled()) && {
                  mcp: await channelMcpView(session, teamId, channelId, tab),
                }),
                skills: {
                  ...(await store.skills.assignmentView(teamId, channelId)),
                  canAssign: session.admin !== null || session.member !== undefined,
                },
                webhooks: {
                  rows: await store.listWebhooks(teamId, channelId),
                  createdUrl: extra.createdUrl ?? null,
                },
                ...(tab === 'settings' && {
                  budget: await store.budgetView(teamId, channelId),
                  trustedBots: await trustedBotsView(session, installation, channelId),
                }),
                schedules: await store.listSchedules(teamId, channelId),
                ...(extra.draftPrompt !== undefined && { draftPrompt: extra.draftPrompt }),
              },
              tab,
            ),
            status,
          );
        if (req.method === 'GET' && parts.length === 5) {
          await showTab();
          return;
        }
        /** Shows a refused webhook or schedule change as a notice on its tab. */
        const refuseOnTab = (err: unknown, path: string) => {
          if (err instanceof SlackApiError) back(path, 'err', `Slack check failed: ${err.code}.`);
          else if (
            (err instanceof HttpError && err.status !== 401) ||
            (err instanceof StoreError && err.status < 500)
          )
            back(path, 'err', err.message);
          else throw err;
        };
        if (req.method === 'POST' && tab === 'webhooks') {
          const id = parts[5];
          let created: string | null = null;
          let text: string;
          try {
            const member = await channelMember(session, teamId, channelId, 'webhooks');
            if (id === undefined && parts.length === 5) {
              const creator =
                member ?? (await channelCreator(teamId, channelId, req.body.creatorUserId));
              const secret = randomBytes(32).toString('base64url');
              const webhook = await store.createWebhook(actor, {
                teamId,
                channelId,
                name: req.body.name,
                instructions: req.body.instructions,
                creatorUserId: creator,
                secretHash: tokenHash(secret),
              });
              created = `${config.publicUrl}/hooks/channel/${webhook.id}.${secret}`;
              text = `Webhook ${webhook.name} added.`;
            } else if (id !== undefined && parts.length === 7 && parts[6] === 'delete') {
              await store.deleteWebhook(actor, teamId, channelId, id);
              text = 'Webhook deleted.';
            } else if (id !== undefined && parts.length === 6) {
              const webhook = await store.updateWebhook(
                actor,
                teamId,
                channelId,
                id,
                req.body.enabled === 'true' || req.body.enabled === 'false'
                  ? { enabled: req.body.enabled === 'true' }
                  : { name: req.body.name, instructions: req.body.instructions },
              );
              text =
                req.body.enabled === undefined
                  ? `Webhook ${webhook.name} saved.`
                  : `Webhook ${webhook.name} turned ${webhook.enabled ? 'on' : 'off'}.`;
            } else throw new HttpError(404, 'not found');
          } catch (err) {
            refuseOnTab(err, tabPath);
            return;
          }
          if (created === null) back(tabPath, 'ok', text);
          else {
            flash(session, 'ok', text);
            await showTab({ createdUrl: created });
          }
          return;
        }
        if (req.method === 'POST' && tab === 'schedules') {
          const id = parts[5];
          let text: string;
          try {
            const member = await channelMember(session, teamId, channelId, 'schedules');
            if (id === undefined && parts.length === 5) {
              const schedule = await store.createSchedule(actor, {
                teamId,
                channelId,
                name: req.body.name,
                instructions: req.body.instructions,
                cron: req.body.cron,
                timezone: req.body.timezone,
                creatorUserId:
                  member ?? (await channelCreator(teamId, channelId, req.body.creatorUserId)),
              });
              text = `Schedule ${schedule.name} added.`;
            } else if (id !== undefined && parts.length === 7 && parts[6] === 'delete') {
              await store.deleteSchedule(actor, teamId, channelId, id);
              text = 'Schedule deleted.';
            } else if (id !== undefined && parts.length === 7 && parts[6] === 'run') {
              const schedule = await store.runScheduleNow(actor, teamId, channelId, id);
              text = `Schedule ${schedule.name} runs now.`;
            } else if (id !== undefined && parts.length === 6) {
              const schedule = await store.updateSchedule(
                actor,
                teamId,
                channelId,
                id,
                req.body.enabled === 'true' || req.body.enabled === 'false'
                  ? { enabled: req.body.enabled === 'true' }
                  : {
                      name: req.body.name,
                      instructions: req.body.instructions,
                      cron: req.body.cron,
                      timezone: req.body.timezone,
                    },
                member ?? undefined,
              );
              text =
                req.body.enabled === undefined
                  ? `Schedule ${schedule.name} saved.`
                  : `Schedule ${schedule.name} turned ${schedule.enabled ? 'on' : 'off'}.`;
            } else throw new HttpError(404, 'not found');
          } catch (err) {
            refuseOnTab(err, tabPath);
            return;
          }
          back(tabPath, 'ok', text);
          return;
        }
        const bot = parts[6];
        if (
          req.method === 'POST' &&
          tab === 'settings' &&
          parts[5] === 'trusted-bots' &&
          (parts.length === 6 || (parts.length === 8 && parts[7] === 'delete'))
        ) {
          const cardPath = `${tabPath}#trusted-bots`;
          const botId = bot ?? String(req.body.botId ?? '');
          try {
            if (!BOT_ID.test(botId)) throw new HttpError(400, 'Choose a bot.');
            await requireFullMember(session, teamId, channelId, 'trusted bots');
            await store.setTrustedBotSenders(actor, teamId, (current) => {
              if (bot === undefined) return trustInChannel(current, botId, channelId);
              if (current.some((row) => row.botId === botId && row.allChannels === true))
                throw new HttpError(
                  409,
                  'This bot is trusted in all channels. Admins change that under Defaults.',
                );
              return distrustInChannel(current, botId, channelId);
            });
          } catch (err) {
            refuseOnTab(err, cardPath);
            return;
          }
          back(
            cardPath,
            'ok',
            bot === undefined
              ? 'Bot trusted in this channel.'
              : 'Bot no longer trusted in this channel.',
          );
          return;
        }
        if (req.method === 'POST' && parts.length === 5) {
          const body = req.body;
          const skillIds = Object.keys(body)
            .filter((key) => key.startsWith('skill_'))
            .map((key) => key.slice(6));
          if (
            (body.skillsFingerprint !== undefined || skillIds.length > 0) &&
            session.admin === null &&
            session.member === undefined
          ) {
            throw new HttpError(403, 'sign in to assign skills');
          }
          try {
            const kinds: Partial<
              Record<ToolKind, { wanted: string | null; shown?: string | null }>
            > = {};
            for (const kind of TOOL_KINDS) {
              const wanted = body[`kind_${kind}`];
              const shown = body[`was_kind_${kind}`];
              if (wanted !== undefined)
                kinds[kind] = {
                  wanted: parseInstanceChoice(wanted),
                  ...(shown !== undefined && { shown: parseInstanceChoice(shown) }),
                };
            }
            const mcpIds = Object.keys(body)
              .filter((key) => key.startsWith('mcp_'))
              .map((key) => key.slice(4));
            const save = (memberChecked: boolean) =>
              store.saveChannelForm(
                actor,
                teamId,
                channelId,
                {
                  fingerprint: body.fingerprint,
                  settings: {
                    model: parseRoleKey(body.key),
                    planningModel: parseRoleKey(body.planningKey),
                    codingModel: parseRoleKey(body.codingKey),
                    effort: parseEffort(body.effort),
                    prompt: body.prompt,
                    autoReplies: parseToggle(body.autoReplies),
                    newThreads: parseToggle(body.newThreads),
                  },
                  kinds,
                  ...((body.mcpFingerprint !== undefined || mcpIds.length > 0) && {
                    mcp: {
                      ids: mcpIds,
                      fingerprint: body.mcpFingerprint,
                      ...(session.admin === null && { memberChecked }),
                    },
                  }),
                  ...((body.skillsFingerprint !== undefined || skillIds.length > 0) && {
                    skills: { ids: skillIds, fingerprint: body.skillsFingerprint },
                  }),
                },
                config.models?.keys ?? null,
              );
            // Slack is asked outside the transaction, and only if a member's Save changes servers.
            const changed = await save(false).catch(async (err: unknown) => {
              if (!(err instanceof MemberCheckRequired)) throw err;
              await requireFullMember(session, teamId, channelId, 'MCP servers');
              return save(true);
            });
            back(tabPath, 'ok', changed ? 'Saved.' : 'No change.');
          } catch (err) {
            if (!(
              err instanceof ToolKindError ||
              err instanceof CompileError ||
              err instanceof HttpError ||
              (err instanceof StoreError && err.status < 500)
            ))
              throw err;
            const message = /[.!?]$/.test(err.message) ? err.message : `${err.message}.`;
            flash(
              session,
              'err',
              tab === 'settings'
                ? `${message} Your instructions are kept; everything else shows the current settings. Check and save again.`
                : `${message} The page shows the current tools. Check and save again.`,
            );
            await showTab(
              tab === 'settings' &&
                typeof body.prompt === 'string' &&
                (typeof body.was_prompt !== 'string' ||
                  lineEnds(body.prompt) !== lineEnds(body.was_prompt))
                ? { draftPrompt: body.prompt }
                : {},
              err instanceof HttpError || err instanceof StoreError
                ? err.status
                : err instanceof CompileError
                  ? 409
                  : 400,
            );
          }
          return;
        }
      }
      if (parts[2] === 'channels' && channelId !== undefined && CHANNEL_ID.test(channelId)) {
        const channelPath = `/workspaces/${teamId}/channels/${channelId}`;
        if (req.method === 'POST' && parts.length === 5 && parts[4] === 'delete') {
          adminOnly('reset a channel');
          await store.deleteChannel(actor, teamId, channelId);
          back(`/workspaces/${teamId}/channels`, 'ok', 'Channel reset.');
          return;
        }
        if (req.method === 'POST' && parts.length === 5 && parts[4] === 'budget') {
          adminOnly('change budgets');
          await requireChannel(teamId, channelId);
          await budgetForm(
            actor,
            teamId,
            channelId,
            req.body.monthlyUsd,
            `${channelPath}/settings#budget`,
          );
          return;
        }
        if (req.method === 'POST' && parts.length === 5 && parts[4] === 'mcp-limit') {
          adminOnly('change MCP call limits');
          if (!(await store.mcp.enabled())) throw new HttpError(404, 'not found');
          const { serverId } = req.body;
          await toolForm(`${channelPath}/tools#limits`, () =>
            saveMcpLimitForm(store, actor, teamId, String(serverId), channelId, req.body),
          );
          return;
        }
        if (req.method === 'POST' && parts.length === 5 && parts[4] === 'test') {
          if (req.body.test !== 'true' && req.body.test !== 'false')
            throw new HttpError(400, 'test must be true or false');
          const isTest = req.body.test === 'true';
          await store.setChannelTest(actor, teamId, channelId, isTest);
          back(
            `${channelPath}/settings`,
            'ok',
            isTest ? 'Channel marked as a test channel.' : 'Channel is no longer a test channel.',
          );
          return;
        }
        if (req.method === 'POST' && parts.length === 4) {
          const enabled = req.body.enabled === 'true';
          await setChannel(actor, teamId, channelId, enabled);
          const backTab = CHANNEL_TABS.find((name) => name === req.body.back) ?? 'settings';
          back(`${channelPath}/${backTab}`, 'ok', `Channel turned ${enabled ? 'on' : 'off'}.`);
          return;
        }
      }
    }
    if (/^\/(?:admins|tokens)(?:\/|$)/.test(req.path)) {
      if (session.admin === null) {
        if (req.method !== 'GET') throw new HttpError(401, 'sign in first');
        redirect(res, '/login');
        return;
      }
      if (req.method === 'GET' && req.path === '/admins') {
        htmlPage(
          res,
          adminsPage(await pageContext(session), await store.listAdmins(), session.admin.id, {
            ssoDomains: config.oidc?.emailDomains ?? null,
            passwordLogin: config.passwordLogin,
          }),
        );
        return;
      }
      if (req.method === 'POST' && req.path === '/admins') {
        if (!config.passwordLogin) throw new HttpError(403, 'Password sign-in is turned off.');
        const name = String(req.body.name ?? '').trim();
        if (!validAdminName(name)) throw new HttpError(400, 'invalid admin name');
        const password = String(req.body.password ?? '');
        if (password.length < MIN_PASSWORD_LENGTH) {
          back('/admins', 'err', `Passwords need at least ${MIN_PASSWORD_LENGTH} characters.`);
          return;
        }
        await store.createAdmin(actor, name, await hashPassword(password));
        back('/admins', 'ok', `Admin ${name} created.`);
        return;
      }
      if (req.method === 'POST' && req.path === '/admins/password') {
        const password = String(req.body.password ?? '');
        if (!(await verifyPassword(String(req.body.current ?? ''), session.admin.passwordHash))) {
          back('/admins', 'err', 'The current password is wrong.');
          return;
        }
        if (password.length < MIN_PASSWORD_LENGTH) {
          back('/admins', 'err', `Passwords need at least ${MIN_PASSWORD_LENGTH} characters.`);
          return;
        }
        await store.setAdminPassword(actor, session.admin.name, await hashPassword(password));
        redirect(res, '/login', { 'set-cookie': clearCookies() });
        return;
      }
      const adminId = /^\/admins\/(\d+)$/.exec(req.path);
      if (req.method === 'POST' && adminId !== null) {
        const id = Number(adminId[1]);
        if (id === session.admin.id) throw new HttpError(400, 'you cannot disable yourself');
        await store.setAdminDisabled(actor, id, req.body.disabled === 'true');
        back('/admins', 'ok', 'Account updated.');
        return;
      }
      const roleId = /^\/admins\/(\d+)\/role$/.exec(req.path);
      if (req.method === 'POST' && roleId !== null) {
        const id = Number(roleId[1]);
        if (id === session.admin.id) throw new HttpError(400, 'you cannot change your own role');
        await store.setAdminRole(actor, id, req.body.admin === 'true');
        back('/admins', 'ok', 'Account updated.');
        return;
      }
      if (req.method === 'GET' && req.path === '/tokens') {
        htmlPage(res, tokensPage(await pageContext(session), await store.listApiTokens(), null));
        return;
      }
      if (req.method === 'POST' && req.path === '/tokens') {
        const name = String(req.body.name ?? '').trim();
        if (!validAdminName(name)) throw new HttpError(400, 'invalid token name');
        const token = newApiToken();
        await store.createApiToken(actor, name, tokenHash(token));
        // Shown once in the response body; never redirected through a URL.
        htmlPage(res, tokensPage(await pageContext(session), await store.listApiTokens(), token));
        return;
      }
      const tokenId = /^\/tokens\/(\d+)\/delete$/.exec(req.path);
      if (req.method === 'POST' && tokenId !== null) {
        await store.deleteApiToken(actor, Number(tokenId[1]));
        back('/tokens', 'ok', 'Token deleted.');
        return;
      }
    }
    if (req.method === 'GET' && req.path === '/analytics') {
      const live = liveRegion(['costs']);
      const { filter, tab } = parseAnalyticsQuery(req.query);
      // Written feedback pages by 50, so admins reach and can delete every report.
      const offset = /^\d{1,7}$/.test(req.query.get('reports') ?? '')
        ? Number(req.query.get('reports'))
        : 0;
      const reports = await store.feedbackReports(REPORTS_PAGE + 1, offset);
      // One clock for the panel's month and its label, and budgets only where they show.
      const now = Date.now();
      const channels = await store.listChannels();
      htmlPage(
        res,
        analyticsPage(
          await pageContext(session),
          {
            view: await loadAnalytics(store, filter),
            tab,
            channels,
            feedback: await store.answerFeedback(),
            reports: reports.slice(0, REPORTS_PAGE),
            reportPage: { offset, size: REPORTS_PAGE, more: reports.length > REPORTS_PAGE },
            ledger: {
              ...(await store.costLedgerStatus()),
              retentionDays: config.costRetentionDays,
            },
            budgets:
              tab === 'overview' ? await budgetLabels(await store.budgetRows(now), channels) : [],
            now,
          },
          live,
        ),
      );
      return;
    }
    const reportId = /^\/feedback\/([^/]+)\/delete$/.exec(req.path);
    if (req.method === 'POST' && reportId !== null) {
      if (session.admin === null) throw new HttpError(401, 'Only admins can delete feedback.');
      const id = reportId[1]!;
      if (!UUID.test(id) || !(await store.deleteFeedbackReport(actor, id)))
        throw new HttpError(404, 'unknown feedback report');
      back('/analytics', 'ok', 'Feedback deleted.');
      return;
    }
    if (req.method === 'GET' && req.path === '/audit') {
      const live = liveRegion(['audit']);
      htmlPage(res, auditPage(await pageContext(session), await store.listAudit(200), live));
      return;
    }
    if (req.method === 'POST' && req.path === '/config/mcp-servers') {
      if (!session.admin) throw new HttpError(401, 'sign in to manage MCP servers');
      await store.mcp.switch(actor, req.body.enabled === 'on');
      back('/config', 'ok', 'MCP setting saved.');
      return;
    }
    if (req.method === 'GET' && req.path === '/config') {
      const live = liveRegion(['config']);
      htmlPage(res, configPage(await pageContext(session), (await store.currentDocument())!, live));
      return;
    }
    throw new HttpError(404, 'not found');
  };

  const handle = async (req: Request, res: ServerResponse): Promise<void> => {
    if (req.method === 'GET' && req.path === '/healthz') {
      const document = await store.currentDocument();
      json(res, document === null ? 503 : 200, {
        ok: document !== null,
        service: 'support-agent-admin',
        configVersion: document?.version ?? null,
        configHash: document?.hash ?? null,
      });
      return;
    }
    if (req.path.startsWith('/internal/')) {
      await internal(req, res);
      return;
    }
    if (req.headers['x-forwarded-proto'] !== 'https') {
      throw new HttpError(
        403,
        'HTTPS is required (the admin UI is served through a TLS-terminating reverse proxy only)',
      );
    }
    if (req.path === '/live') {
      // the WebSocket endpoint has no page; upgrades never reach this
      // handler (index.ts routes them to the socket service).
      send(
        res,
        426,
        'This is the WebSocket endpoint for settings change notices. Open /config; the page connects here by itself.',
        'text/plain; charset=utf-8',
        { upgrade: 'websocket', connection: 'Upgrade' },
      );
      return;
    }
    if (req.method === 'GET' && req.path === '/assets/admin.js') {
      send(res, 200, ADMIN_CLIENT_JS, 'text/javascript; charset=utf-8', {
        'cache-control': 'no-cache',
      });
      return;
    }
    if (req.method === 'GET' && req.path === '/assets/live.js') {
      send(res, 200, LIVE_CLIENT_JS, 'text/javascript; charset=utf-8', {
        'cache-control': 'no-cache',
      });
      return;
    }
    if (req.path.startsWith('/api/') && req.path !== '/api/costs') {
      await api(req, res);
      return;
    }
    let session = await resolveSession(req.headers.cookie);
    if (req.path === '/api/costs' || req.path === '/costs.csv') {
      // Read-only: the page's CSV link uses the
      // session, automation (the live harness) an API token.
      const auth = req.headers.authorization ?? '';
      const token = auth.startsWith('Bearer ')
        ? await store.apiTokenByHash(tokenHash(auth.slice(7)))
        : null;
      const sessionAllowed =
        session !== null && (req.path === '/costs.csv' || session.admin !== null);
      if (token === null && !sessionAllowed) throw new HttpError(401, 'unauthorized');
      await costsData(req, res);
      return;
    }
    if (req.path === '/slack/oauth/callback' && req.method === 'GET') {
      await oauthCallback(req, res, session);
      return;
    }
    if (
      oidc !== null &&
      req.method === 'GET' &&
      (req.path === '/login/oidc' || req.path === '/login/oidc/callback')
    ) {
      const clearFlow = browserCookie(OIDC_FLOW_COOKIE, '', 0);
      try {
        if (req.path === '/login/oidc') {
          const { url, flow } = await oidc.start();
          redirect(res, url, {
            'set-cookie': browserCookie(OIDC_FLOW_COOKIE, sessions.createOidcFlow(flow), 600),
          });
          return;
        }
        const jar = cookies(req.headers.cookie);
        const flow = sessions.resolveOidcFlow(jar[OIDC_FLOW_COOKIE]);
        if (flow === null) throw new OidcError('flow_missing');
        if (!safeEqual(req.query.get('state') ?? '', flow.state)) throw new OidcError('state');
        const code = req.query.get('code');
        if (code === null) {
          const error = req.query.get('error') ?? '';
          throw new OidcError(`provider_${/^[a-z_]{1,64}$/.test(error) ? error : 'no_code'}`);
        }
        const email = await oidc.finish(code, flow);
        const account = await store.ssoAccount(email);
        const cookie = await sessions.create(account);
        if (cookie === null) throw new OidcError('account_disabled');
        const local = await sessions.resolve(jar[SESSION_COOKIE]);
        if (local !== null) await sessions.destroy(local.id);
        await store.audit(`sso:${email}`, 'admin.login.oidc', email);
        redirect(res, '/', {
          'set-cookie': [clearFlow, browserCookie(SESSION_COOKIE, cookie)],
        });
      } catch (err) {
        if (!(err instanceof OidcError)) throw err;
        log(`single sign-on refused reason=${err.reason}`);
        res.setHeader('set-cookie', clearFlow);
        const text =
          err.reason === 'account_disabled'
            ? 'Your account is disabled. Ask an admin to enable it.'
            : 'Single sign-on failed. Try again.';
        const notice = { kind: 'err' as const, text };
        htmlPage(res, loginPage({ adminName: null, csrf: null, notice }, signIn()), 401);
      }
      return;
    }
    if (req.path === '/login') {
      if (req.method === 'GET') {
        const bootstrap = config.passwordLogin && (await store.adminCount()) === 0;
        htmlPage(res, loginPage(await pageContext(null), { ...signIn(), bootstrap }));
        return;
      }
      if (req.method === 'POST') {
        if (!config.passwordLogin) throw new HttpError(403, 'Password sign-in is turned off.');
        const result = await login(
          store,
          String(req.body.name ?? ''),
          String(req.body.password ?? ''),
        );
        if (!result.ok) {
          const text =
            result.reason === 'locked'
              ? 'Too many failed sign-ins; try again in 15 minutes.'
              : result.reason === 'busy'
                ? 'Too many sign-ins at once; try again in a moment.'
                : 'Wrong name or password.';
          htmlPage(
            res,
            loginPage({ adminName: null, csrf: null, notice: { kind: 'err', text } }, signIn()),
            401,
          );
          return;
        }
        const cookie = await sessions.create(result.admin);
        if (cookie === null) throw new HttpError(401, 'Sign in again.');
        redirect(res, '/', { 'set-cookie': browserCookie(SESSION_COOKIE, cookie) });
        return;
      }
    }
    if (session === null && config.uiLoginRequired === false && req.method === 'GET') {
      const visitor = sessions.createVisitor();
      res.setHeader('set-cookie', browserCookie(VISITOR_COOKIE, visitor.cookie));
      session = visitor.session;
    }
    if (session === null) {
      if (req.method === 'GET') {
        redirect(res, '/login');
        return;
      }
      throw new HttpError(401, 'sign in first');
    }
    if (req.path === '/logout' && req.method === 'POST') {
      if (session.account === undefined) throw new HttpError(401, 'sign in first');
      if (!safeEqual(String(req.body.csrf ?? ''), session.csrf))
        throw new HttpError(403, 'invalid form token');
      await sessions.destroy(session.id);
      await store.audit(actorName(session), 'admin.logout', session.account.name);
      redirect(res, '/login', { 'set-cookie': clearCookies() });
      return;
    }
    await ui(req, res, session);
  };

  const failureReason = (err: unknown): string => {
    if (!(err instanceof Error)) return 'error';
    const label = (error: Error) => {
      const code = (error as { code?: unknown }).code;
      return typeof code === 'string' && /^[A-Z0-9_]{2,32}$/.test(code)
        ? `${error.name}:${code}`
        : error.name;
    };
    return err.cause instanceof Error ? `${label(err)} cause=${label(err.cause)}` : label(err);
  };

  const handler = (incoming: IncomingMessage, res: ServerResponse): void => {
    void (async () => {
      const url = URL.parse(incoming.url ?? '/', 'http://admin.internal');
      if (url === null) {
        json(res, 400, { error: 'invalid request target' }, { connection: 'close' });
        return;
      }
      let request: Request;
      try {
        if (url.pathname === '/hooks' || url.pathname.startsWith('/hooks/')) {
          await receiveHook(incoming, res, url.pathname);
          return;
        }
        request = {
          method: incoming.method ?? 'GET',
          path: url.pathname.replace(/\/+$/, '') || '/',
          query: url.searchParams,
          headers: incoming.headers,
          body: await readBody(incoming, bodyLimit(incoming.method, url.pathname)),
        };
        await handle(request, res);
      } catch (err) {
        const status =
          err instanceof HttpError || err instanceof StoreError
            ? err.status
            : err instanceof ToolKindError ||
                err instanceof CostInputError ||
                err instanceof SkillError
              ? 400
              : err instanceof CompileError
                ? 409
                : err instanceof SlackApiError
                  ? 502
                  : 500;
        const message =
          status === 500 ? 'internal error' : err instanceof Error ? err.message : 'error';
        if (status === 500)
          log(`request failed path=${loggedPath(url.pathname)} reason=${failureReason(err)}`);
        if (res.headersSent) {
          res.end();
          return;
        }
        const wantsHtml =
          !url.pathname.startsWith('/api/') &&
          !url.pathname.startsWith('/internal/') &&
          (incoming.headers.accept ?? '').includes('text/html');
        if (wantsHtml) {
          htmlPage(res, messagePage('Error', { adminName: null, csrf: null }, message), status);
        } else {
          json(res, status, { error: message });
        }
      }
    })().catch(() => {
      res.destroy();
    });
  };
  return Object.assign(handler, {
    resolveSession: async (cookieHeader: string | undefined) => {
      const session = await resolveSession(cookieHeader);
      return session === null ? null : { id: session.id, adminId: session.account?.id ?? null };
    },
  });
}

function loggedPath(path: string): string {
  return path.replace(/^(\/hooks\/channel\/[A-Za-z0-9_-]{0,12}|\/hooks).*$/s, '$1');
}

function clearCookies(): string {
  return browserCookie(SESSION_COOKIE, '', 0);
}

function browserCookie(name: string, value: string, maxAge = SESSION_TTL_MS / 1000): string {
  return `${name}=${value}; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=${maxAge}`;
}

function cookies(header: string | undefined): Record<string, string> {
  const result: Record<string, string> = {};
  for (const part of (header ?? '').split(';')) {
    const index = part.indexOf('=');
    if (index > 0) result[part.slice(0, index).trim()] = part.slice(index + 1).trim();
  }
  return result;
}

export function bodyLimit(method: string | undefined, pathname: string): number {
  const limit = BODY_LIMITS.find(
    (entry) => (entry.method === undefined || entry.method === method) && entry.path.test(pathname),
  );
  return limit?.bytes ?? MAX_BODY_BYTES;
}

function notModified(req: Request, res: ServerResponse, hash: string): boolean {
  const etag = `"${hash}"`;
  const match = (req.headers['if-none-match'] ?? '').split(',').map((v) => v.trim());
  if (!match.includes(etag) && !match.includes(hash)) return false;
  res.writeHead(304, { etag, 'cache-control': 'no-store' });
  res.end();
  return true;
}

async function readBody(req: IncomingMessage, maxBytes: number): Promise<Record<string, unknown>> {
  if (req.method === 'GET' || req.method === 'HEAD') return {};
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    size += (chunk as Buffer).length;
    if (size > maxBytes) throw new HttpError(413, 'request body too large');
    chunks.push(chunk as Buffer);
  }
  const text = Buffer.concat(chunks).toString('utf8');
  if (text.length === 0) return {};
  const type = req.headers['content-type'] ?? '';
  if (type.startsWith('application/json')) {
    try {
      const parsed = JSON.parse(text) as unknown;
      if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) throw new Error();
      return parsed as Record<string, unknown>;
    } catch {
      throw new HttpError(400, 'body must be a JSON object');
    }
  }
  if (type.startsWith('application/x-www-form-urlencoded')) {
    return Object.fromEntries(new URLSearchParams(text));
  }
  throw new HttpError(415, 'unsupported content type');
}

/** Validates a runtime's readiness reports; unknown instance IDs are ignored by the store. */
function parseStatusReports(value: unknown): ToolStatusReport[] {
  if (!Array.isArray(value) || value.length > MAX_STATUS_REPORTS)
    throw new HttpError(400, `statuses must be a list of at most ${MAX_STATUS_REPORTS} reports`);
  return value.map((entry, index) => {
    const where = `statuses[${index}]`;
    if (typeof entry !== 'object' || entry === null || Array.isArray(entry))
      throw new HttpError(400, `${where} must be an object`);
    const row = entry as Record<string, unknown>;
    if (typeof row.instanceId !== 'string' || !TOOL_INSTANCE_ID.test(row.instanceId))
      throw new HttpError(400, `${where}.instanceId must be a tool instance ID`);
    if (typeof row.state !== 'string' || !TOOL_STATES.includes(row.state))
      throw new HttpError(400, `${where}.state must be ready, error or blocked`);
    if (row.detail !== undefined && row.detail !== null && typeof row.detail !== 'string')
      throw new HttpError(400, `${where}.detail must be a string`);
    const count = row.toolsCount;
    if (
      count !== undefined &&
      count !== null &&
      (typeof count !== 'number' || !Number.isInteger(count) || count < 0)
    )
      throw new HttpError(400, `${where}.toolsCount must be a non-negative integer or null`);
    const version = row.credentialVersion;
    if (typeof version !== 'number' || !Number.isInteger(version) || version < 0)
      throw new HttpError(400, `${where}.credentialVersion must be a non-negative integer`);
    return {
      instanceId: row.instanceId,
      state: row.state as ToolStatusReport['state'],
      detail: typeof row.detail === 'string' ? row.detail : '',
      toolsCount: typeof count === 'number' ? count : null,
      credentialVersion: version,
    };
  });
}

/** Settings of a kind from the UI form fields. */
function settingsFromForm(kind: ToolKind, body: Record<string, unknown>): Record<string, unknown> {
  const field = (name: string): string => String(body[name] ?? '').trim();
  switch (kind) {
    case 'atlassian': {
      const operations = ATLASSIAN_READ_OPERATIONS.filter(
        (name) => body[`op_${name}`] !== undefined,
      );
      return {
        cloudId: field('cloudId'),
        email: field('email'),
        // Every operation checked means "all", including operations added later.
        operations: operations.length === ATLASSIAN_READ_OPERATIONS.length ? null : operations,
      };
    }
    case 'datadog':
      return {
        toolsets: field('toolsets') || 'all',
        denyTools: field('denyTools')
          .split(',')
          .map((name) => name.trim())
          .filter((name) => name.length > 0),
      };
    case 'cloudflare':
      return {
        accountId: field('accountId') || null,
        zones: field('zones')
          .split(/[\s,]+/)
          .map((name) => name.trim())
          .filter((name) => name.length > 0),
      };
    default:
      return {};
  }
}

/** The credential from the UI form; undefined when every credential field is empty (keep). */
function credentialFromForm(kind: ToolKind, body: Record<string, unknown>): unknown {
  if (kind === 'atlassian') {
    const jira = String(body.credentialJira ?? '').trim();
    const confluence = String(body.credentialConfluence ?? '').trim();
    if (jira === '' && confluence === '') return undefined;
    return { ...(jira === '' ? {} : { jira }), ...(confluence === '' ? {} : { confluence }) };
  }
  const credential = String(body.credential ?? '').trim();
  return credential === '' ? undefined : credential;
}
