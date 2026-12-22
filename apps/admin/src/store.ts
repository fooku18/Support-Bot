import { toUSVString } from 'node:util';
import { McpLimitStore } from './mcp-limits.js';
import { McpServerStore } from './mcp-store.js';
import { SkillStore } from './skills-store.js';
import type { FeedbackReason } from './generated/answer-feedback.js';
/** Settings data, credential encryption and atomic compiled policy updates. */
import { createCipheriv, createDecipheriv, createHash, randomBytes } from 'node:crypto';
import { SettingsDatabase, type Row, type SettingsDatabaseConfig } from './database.js';
import { awaitSettingsMigrations, migrateSettings } from './migrations.js';
import {
  MAX_SCHEDULES_PER_CHANNEL,
  SCHEDULE_GRACE_MS,
  nextRun,
  scheduleCheck,
} from './schedules.js';
import {
  CompiledDocumentSizeError,
  MAX_STATUS_DETAIL_CHARS,
  assertCompiledDocumentSize,
  compileDocument,
  contentHash,
  type ChannelRow,
  type ChannelToolRow,
  type CompiledDocument,
  type EffortAssignmentRow,
  type InstallationRow,
  type ModelAssignmentRow,
  type PromptAssignmentRow,
  type ReplySettingRow,
  type ToolInstanceRow,
  type ToolStatusRow,
  type TrustedBotSender,
} from './compile.js';
import type { AnalyticsFilter, AnalyticsRows } from './analytics.js';
import {
  budgetMonth,
  budgetReached,
  exhaustedScope,
  MAX_BUDGET_CENTS,
  spentMicros,
  type BudgetRow,
  type BudgetStatus,
  type BudgetView,
  type ScopeBudget,
} from './budgets.js';
import {
  COST_GROUPS,
  EMPTY_COST_SUMS,
  utcDay,
  type CostGroup,
  type CostLedgerStatus,
  type CostRequestRow,
  type CostStepRow,
  type CostSums,
} from './costs.js';
import {
  isModelEffort,
  MODEL_EFFORTS,
  validModelKey,
  type ModelEffort,
} from './generated/model-catalog.js';
import { ChannelPromptError, normalizeChannelPrompt, promptAuditDetail } from './prompts.js';
import {
  isToolKind,
  normalizeToolNote,
  parseAtlassianCredential,
  TOOL_INSTANCE_ID,
  validateToolCredential,
  validateToolInstance as validateContractToolInstance,
  ToolKindError,
  type ToolInstanceState,
  type ToolKind,
  type ToolSettings,
} from './generated/tool-kinds.js';

/**
 * The shared contract accepts `host:port` for GitLab, but the egress proxy
 * admits bare host names on port 443 only. Refuse a port here, where an
 * operator enters it, instead of letting the instance fail as unreachable.
 */
function validateToolInstance(input: Parameters<typeof validateContractToolInstance>[0]) {
  const validated = validateContractToolInstance(input);
  if (validated.kind === 'gitlab' && validated.host?.includes(':'))
    throw new ToolKindError(
      'host must be a bare hostname served on port 443, such as gitlab.example.com (no port)',
    );
  return validated;
}

export interface Installation extends InstallationRow {
  scopes: string;
  installedBy: string;
  installedAt: number | null;
}

export interface Channel extends ChannelRow {
  name: string;
  isPrivate: boolean;
  botMember: boolean;
  isTest: boolean;
}

/** A stored tool instance; the credential itself is never part of it. */
export interface ToolInstance extends ToolInstanceRow {
  createdAt: number;
  updatedAt: number;
}

export type ToolStatus = ToolStatusRow;

export interface AnswerVote {
  runId: string;
  userId: string;
  teamId: string;
  channelId: string;
  rootTs: string;
  answerTs: string;
  vote: 'up' | 'down';
  reason?: FeedbackReason;
}

export interface AnswerFeedback {
  channelId: string;
  rootTs: string;
  answerTs: string;
  runId: string;
  up: number;
  down: number;
  lastAt: number;
  reasons: Array<{ reason: FeedbackReason; count: number }>;
}
/** One written `!feedback` report, as Analytics lists it. */
export interface FeedbackReport {
  id: string;
  teamId: string;
  channelId: string;
  /** The channel's saved name, or null when it is unknown or was deleted. */
  channelName: string | null;
  isTest: boolean;
  threadTs: string | null;
  userId: string;
  text: string;
  createdAt: number;
}
export type ChannelTool = ChannelToolRow;

/** One readiness report from a runtime. */
export interface ToolStatusReport {
  instanceId: string;
  state: ToolInstanceState;
  detail?: string;
  toolsCount?: number | null;
  credentialVersion: number;
}

export { MAX_STATUS_DETAIL_CHARS };

export interface AdminUser {
  id: number;
  name: string;
  passwordHash: string;
  disabled: boolean;
  admin: boolean;
  sso: boolean;
  lastLoginAt: number | null;
}

export interface AuditEntry {
  id: number;
  at: number;
  actor: string;
  action: string;
  target: string;
  detail: unknown;
  configVersion: number | null;
}

export const MAX_WEBHOOK_NAME_CHARS = 80;
export const MAX_WEBHOOK_INSTRUCTIONS_CHARS = 4000;
const MAX_SCHEDULE_CRON_CHARS = 100;
const MAX_SCHEDULE_TIMEZONE_CHARS = 64;
const CHANNEL_CHANGED = 'Someone changed this channel while you edited.';

export interface Webhook {
  id: string;
  teamId: string;
  channelId: string;
  name: string;
  instructions: string;
  creatorUserId: string;
  enabled: boolean;
  createdBy: string;
  createdAt: number;
}

function webhookAudit(webhook: Webhook): Record<string, unknown> {
  return {
    id: webhook.id,
    name: webhook.name,
    instructions: webhook.instructions,
    creator: webhook.creatorUserId,
  };
}

export interface WebhookDelivery {
  id: string;
  body: string;
  contentType: string;
  receivedAt: number;
  webhook: Pick<Webhook, 'id' | 'teamId' | 'channelId' | 'name' | 'instructions' | 'creatorUserId'>;
}

function itemText(value: unknown, field: string, max: number): string {
  const text = typeof value === 'string' ? value.replace(/\r\n?/g, '\n').trim() : '';
  if (text.length === 0) throw new StoreError(`The ${field} must not be empty.`);
  if (text.length > max) throw new StoreError(`The ${field} must be ${max} characters or fewer.`);
  return text;
}

export interface Schedule {
  id: string;
  teamId: string;
  channelId: string;
  name: string;
  instructions: string;
  cron: string;
  timezone: string;
  creatorUserId: string;
  enabled: boolean;
  nextRunAt: number;
  createdBy: string;
  createdAt: number;
}

function scheduleAudit(schedule: Schedule): Record<string, unknown> {
  return {
    id: schedule.id,
    name: schedule.name,
    instructions: schedule.instructions,
    cron: schedule.cron,
    timezone: schedule.timezone,
    creator: schedule.creatorUserId,
  };
}

export interface ScheduleRun {
  id: string;
  dueAt: number;
  schedule: Pick<
    Schedule,
    'id' | 'teamId' | 'channelId' | 'name' | 'instructions' | 'cron' | 'timezone' | 'creatorUserId'
  >;
}

function scheduleFromRow(row: Row): Schedule {
  return {
    id: String(row.id),
    teamId: String(row.team_id),
    channelId: String(row.channel_id),
    name: String(row.name),
    instructions: String(row.instructions),
    cron: String(row.cron),
    timezone: String(row.timezone),
    creatorUserId: String(row.creator_user_id),
    enabled: Number(row.enabled) === 1,
    nextRunAt: Number(row.next_run_at),
    createdBy: String(row.created_by),
    createdAt: Number(row.created_at),
  };
}

function scheduleTiming(cron: unknown, timezone: unknown, now: Date) {
  const timing = {
    cron: itemText(cron, 'schedule', MAX_SCHEDULE_CRON_CHARS),
    timezone: itemText(timezone, 'time zone', MAX_SCHEDULE_TIMEZONE_CHARS),
  };
  const first = scheduleCheck(timing.cron, timing.timezone, now);
  if (typeof first === 'string') throw new StoreError(first);
  return { ...timing, nextRunAt: first.getTime() };
}

function webhookFromRow(row: Row): Webhook {
  return {
    id: String(row.id),
    teamId: String(row.team_id),
    channelId: String(row.channel_id),
    name: String(row.name),
    instructions: String(row.instructions),
    creatorUserId: String(row.creator_user_id),
    enabled: Number(row.enabled) === 1,
    createdBy: String(row.created_by),
    createdAt: Number(row.created_at),
  };
}

export class StoreError extends Error {
  constructor(
    message: string,
    readonly status = 400,
  ) {
    super(message);
    this.name = 'StoreError';
  }
}

/** Nothing is saved: the Save changes MCP servers, and its member's right to do so is unchecked. */
export class MemberCheckRequired extends Error {}

export class AdminStore {
  onCommitted: ((topics: string[]) => void) | null = null;
  onSessionsRevoked: ((scope: { sessionId?: string; adminId?: number }) => void) | null = null;

  private notify(topics: string[]): void {
    const listener = this.onCommitted;
    if (listener) this.database.afterCommit(() => listener(topics));
  }

  private revoked(scope: { sessionId?: string; adminId?: number }): void {
    const listener = this.onSessionsRevoked;
    if (listener) this.database.afterCommit(() => listener(scope));
  }

  readonly mcp: McpServerStore;
  readonly mcpLimits = new McpLimitStore(this);
  readonly skills: SkillStore;

  private constructor(
    private readonly database: SettingsDatabase,
    private readonly storeKey: Buffer,
  ) {
    this.mcp = new McpServerStore(
      this,
      (aad, token) => this.encryptToken(aad, token),
      (aad, value) => this.decryptToken(aad, value),
      async () => {
        // With emission off, validate the prospective policy before committing the write.
        // When on, mutate() compiles it in the same transaction.
        if (!(await this.mcp.enabled())) await this.compileCandidate(true);
      },
    );
    this.skills = new SkillStore(this);
  }

  static async open(
    config: SettingsDatabaseConfig,
    storeKey: Buffer,
    options: { schemaWaitMs?: number } = {},
  ): Promise<AdminStore> {
    const database = new SettingsDatabase(config);
    const store = new AdminStore(database, storeKey);
    try {
      if (database.backend === 'sqlite') await migrateSettings(database);
      else await awaitSettingsMigrations(database, options.schemaWaitMs ?? 0);
      await store.transaction(async () => {
        const current = await store.currentDocument();
        try {
          if (current === null) {
            // An unconfigured service denies requests until an operator pairs a workspace.
            await store.mutate('system', 'config.initialize', 'config', {}, () => undefined);
          } else if ((await store.compileCandidate()).changed) {
            await store.mutate(
              'system',
              'config.recompile',
              'config',
              { reason: 'startup' },
              () => undefined,
            );
          } else {
            assertCompiledDocumentSize(JSON.stringify(current));
          }
        } catch (error) {
          if (!(error instanceof CompiledDocumentSizeError)) throw error;
          // Deny requests while keeping the settings service available for repair.
          const fallback = compileDocument((current?.version ?? 0) + 1, {
            installations: [],
            channels: [],
          });
          const hash = contentHash(fallback);
          if (current === null || contentHash(current) !== hash) {
            await store.persistDocument('system', fallback, hash);
            await store.audit(
              'system',
              'config.sizeFallback',
              'config',
              { reason: 'document-size' },
              fallback.version,
            );
          }
          console.warn(`settings startup: ${error.message}; reduce the settings size to publish`);
        }
      });
      return store;
    } catch (error) {
      await store.close();
      throw error;
    }
  }

  async close(): Promise<void> {
    await this.database.close();
  }

  async all(sql: string, ...params: Array<string | number | null>): Promise<Row[]> {
    return (await this.database.query(sql, ...params)).rows;
  }

  async get(sql: string, ...params: Array<string | number | null>): Promise<Row | undefined> {
    return (await this.all(sql, ...params))[0];
  }

  async run(sql: string, ...params: Array<string | number | null>): Promise<number> {
    return (await this.database.query(sql, ...params)).changes;
  }

  /**
   * Runs one audited configuration mutation: change, recompile, store a new
   * version when the content changed, audit. Any error rolls back all of it.
   */
  async mutate<T>(
    actor: string,
    action: string,
    target: string,
    detail: Record<string, unknown>,
    change: () => T | Promise<T>,
  ): Promise<{ result: T; document: CompiledDocument }> {
    return await this.transaction(async () => {
      const result = await change();
      const document = await this.recompile(actor);
      await this.run(
        `INSERT INTO audit (at, actor, action, target, detail_json, config_version, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?)`,
        Date.now(),
        actor,
        action,
        target,
        JSON.stringify(detail),
        document.version,
        Date.now(),
      );
      this.notify(['audit', 'config']);
      return { result, document };
    });
  }

  /** Audit row for an action that changes no configuration (logins, token reads). */
  async audit(
    actor: string,
    action: string,
    target: string,
    detail: Record<string, unknown> = {},
    configVersion: number | null = null,
  ): Promise<void> {
    await this.run(
      `INSERT INTO audit (at, actor, action, target, detail_json, config_version, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
      Date.now(),
      actor,
      action,
      target,
      JSON.stringify(detail),
      configVersion,
      Date.now(),
    );
    this.notify(['audit']);
  }

  /** The document the current tables compile to, and whether it differs from the stored one. */
  private async compileCandidate(includeMcp?: boolean): Promise<{
    current: CompiledDocument | null;
    candidate: CompiledDocument;
    hash: string;
    changed: boolean;
  }> {
    const current = await this.currentDocument();
    const rows = {
      mcpAssignments:
        (includeMcp ?? (await this.mcp.enabled()))
          ? await this.mcp.compiledAssignments()
          : undefined,
      installations: await this.listInstallations(),
      channels: await this.listChannels(),
      toolInstances: await this.listToolInstances(),
      toolStatuses: await this.listToolStatuses(),
      channelTools: await this.listChannelTools(),
      modelAssignments: await this.listModelAssignments(),
      codingModelAssignments: await this.listModelAssignments(
        undefined,
        'coding_model_assignments',
      ),
      planningModelAssignments: await this.listModelAssignments(
        undefined,
        'planning_model_assignments',
      ),
      effortAssignments: await this.listEffortAssignments(),
      promptAssignments: await this.listPromptAssignments(),
      replySettings: await this.listReplySettings(),
      newThreadChannels: await this.listNewThreadChannels(),
      crossPostWorkspaces: await this.listCrossPostWorkspaces(),
      skills: await this.skills.list(),
      channelSkills: await this.skills.listChannelMappings(),
    };
    const candidate = compileDocument((current?.version ?? 0) + 1, rows);
    const hash = contentHash(candidate);
    // The content hash covers only the sections this version compiles; a
    // stored document with a removed or added section has changed too.
    const sections = (document: object) => Object.keys(document).sort().join();
    return {
      current,
      candidate,
      hash,
      changed:
        current === null ||
        contentHash(current) !== hash ||
        sections(current) !== sections(candidate),
    };
  }

  private async recompile(actor: string): Promise<CompiledDocument> {
    const { current, candidate, hash, changed } = await this.compileCandidate();
    if (!changed && current !== null) return current;
    await this.persistDocument(actor, candidate, hash);
    return candidate;
  }

  private async persistDocument(
    actor: string,
    candidate: CompiledDocument,
    hash: string,
  ): Promise<void> {
    const compiledJson = JSON.stringify(candidate);
    assertCompiledDocumentSize(compiledJson);
    await this.run(
      `INSERT INTO config_versions (version, compiled_json, hash, content_hash, created_at, actor, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
      candidate.version,
      compiledJson,
      candidate.hash,
      hash,
      Date.now(),
      actor,
      Date.now(),
    );
  }

  async currentDocument(): Promise<CompiledDocument | null> {
    const row = await this.get(
      'SELECT compiled_json FROM config_versions ORDER BY version DESC LIMIT 1',
    );
    return row === undefined ? null : (JSON.parse(String(row.compiled_json)) as CompiledDocument);
  }

  // -- installations -------------------------------------------------------

  async listInstallations(): Promise<Installation[]> {
    return (await this.all('SELECT * FROM installations ORDER BY team_id')).map(
      installationFromRow,
    );
  }

  async installation(teamId: string): Promise<Installation | null> {
    const row = await this.get('SELECT * FROM installations WHERE team_id = ?', teamId);
    return row === undefined ? null : installationFromRow(row);
  }

  /** Stores (or refreshes) a paired installation. */
  async saveInstallation(
    actor: string,
    install: {
      teamId: string;
      teamName: string;
      botUserId: string;
      botId: string;
      botToken: string;
      scopes: string;
    },
  ): Promise<Installation> {
    await this.mutate(
      actor,
      'installation.paired',
      install.teamId,
      { teamName: install.teamName },
      async () => {
        const now = Date.now();
        const encrypted = this.encryptToken(install.teamId, install.botToken);
        const existing = await this.installation(install.teamId);
        if (existing === null) {
          await this.run(
            `INSERT INTO installations (team_id, team_name, bot_user_id, bot_id, bot_token_enc, scopes,
             installed_by, installed_at, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
            install.teamId,
            install.teamName,
            install.botUserId,
            install.botId,
            encrypted,
            install.scopes,
            actor,
            now,
            now,
          );
        } else {
          // A reinstall replaces the token and identity.
          await this.run(
            `UPDATE installations SET team_name = ?, bot_user_id = ?, bot_id = ?, bot_token_enc = ?,
             scopes = ?, installed_by = ?, installed_at = ?, updated_at = ? WHERE team_id = ?`,
            install.teamName,
            install.botUserId,
            install.botId,
            encrypted,
            install.scopes,
            actor,
            now,
            now,
            install.teamId,
          );
        }
      },
    );
    return (await this.installation(install.teamId)) as Installation;
  }

  async setTrustedBotSenders(
    actor: string,
    teamId: string,
    change: TrustedBotSender[] | ((current: TrustedBotSender[]) => TrustedBotSender[]),
  ): Promise<CompiledDocument> {
    const detail: { senders?: TrustedBotSender[] } = {};
    return (
      await this.mutate(actor, 'installation.trustedBotSenders', teamId, detail, async () => {
        const existing = await this.requireInstallation(teamId);
        const senders = typeof change === 'function' ? change(existing.trustedBotSenders) : change;
        detail.senders = senders;
        if (senders.length > 100) throw new StoreError('at most 100 trusted bot senders');
        if (senders.some((sender) => sender.botId === existing.botId)) {
          throw new StoreError('a trusted bot sender must not be the application itself');
        }
        if (new Set(senders.map((sender) => sender.botId)).size !== senders.length) {
          throw new StoreError('each trusted bot sender needs its own bot ID');
        }
        if (
          senders.some((sender) =>
            sender.allChannels === true
              ? sender.channelIds.length > 0
              : sender.allChannels !== undefined || sender.channelIds.length === 0,
          )
        ) {
          throw new StoreError(
            'a trusted bot sender is all channels with channel IDs, or selected channels without channel IDs',
          );
        }
        await this.run(
          'UPDATE installations SET trusted_bot_senders_json = ?, updated_at = ? WHERE team_id = ?',
          JSON.stringify(senders),
          Date.now(),
          teamId,
        );
      })
    ).document;
  }

  async deleteInstallation(actor: string, teamId: string): Promise<CompiledDocument> {
    return (
      await this.mutate(actor, 'installation.delete', teamId, {}, async () => {
        await this.requireInstallation(teamId);
        await this.run('DELETE FROM channel_tools WHERE team_id = ?', teamId);
        await this.run('DELETE FROM model_assignments WHERE team_id = ?', teamId);
        await this.run('DELETE FROM coding_model_assignments WHERE team_id = ?', teamId);
        await this.run('DELETE FROM planning_model_assignments WHERE team_id = ?', teamId);
        await this.run('DELETE FROM effort_assignments WHERE team_id = ?', teamId);
        await this.run('DELETE FROM prompt_assignments WHERE team_id = ?', teamId);
        await this.run('DELETE FROM channel_reply_settings WHERE team_id = ?', teamId);
        await this.run('DELETE FROM channel_new_threads WHERE team_id = ?', teamId);
        await this.run('DELETE FROM channel_skills WHERE team_id = ?', teamId);
        await this.run('DELETE FROM skills WHERE team_id = ?', teamId);
        await this.run('DELETE FROM channel_budgets WHERE team_id = ?', teamId);
        await this.run('DELETE FROM workspace_budgets WHERE team_id = ?', teamId);
        await this.run('DELETE FROM workspace_cross_posts WHERE team_id = ?', teamId);
        this.notify(['costs']);
        await this.run(
          'DELETE FROM tool_instance_status WHERE instance_id IN (SELECT id FROM tool_instances WHERE team_id = ?)',
          teamId,
        );
        await this.run('DELETE FROM tool_instances WHERE team_id = ?', teamId);
        await this.run('DELETE FROM channels WHERE team_id = ?', teamId);
        await this.run('DELETE FROM installations WHERE team_id = ?', teamId);
      })
    ).document;
  }

  async botToken(teamId: string): Promise<string | null> {
    const row = await this.get('SELECT bot_token_enc FROM installations WHERE team_id = ?', teamId);
    if (row === undefined || row.bot_token_enc === null) return null;
    return this.decryptToken(teamId, String(row.bot_token_enc));
  }

  private async requireInstallation(teamId: string): Promise<Installation> {
    const existing = await this.installation(teamId);
    if (existing === null) throw new StoreError('unknown workspace', 404);
    return existing;
  }

  // -- channels ------------------------------------------------------------------

  async listChannels(teamId?: string): Promise<Channel[]> {
    const rows =
      teamId === undefined
        ? await this.all('SELECT * FROM channels ORDER BY team_id, name, channel_id')
        : await this.all(
            'SELECT * FROM channels WHERE team_id = ? ORDER BY name, channel_id',
            teamId,
          );
    return rows.map(channelFromRow);
  }

  async channel(teamId: string, channelId: string): Promise<Channel | null> {
    const row = await this.get(
      'SELECT * FROM channels WHERE team_id = ? AND channel_id = ?',
      teamId,
      channelId,
    );
    return row === undefined ? null : channelFromRow(row);
  }

  async deleteChannel(actor: string, teamId: string, channelId: string): Promise<CompiledDocument> {
    const detail: Record<string, unknown> = {};
    return (
      await this.mutate(actor, 'channel.delete', `${teamId}/${channelId}`, detail, async () => {
        detail.webhooks = (await this.listWebhooks(teamId, channelId)).map(webhookAudit);
        detail.schedules = (await this.listSchedules(teamId, channelId)).map(scheduleAudit);
        detail.skills = (await this.skills.list(teamId))
          .filter((skill) => skill.channelId === channelId)
          .map((skill) => skill.slug);
        const removed = await this.run(
          'DELETE FROM channels WHERE team_id = ? AND channel_id = ?',
          teamId,
          channelId,
        );
        if (!removed) throw new StoreError('unknown channel', 404);
        for (const table of [
          'channel_tools',
          'model_assignments',
          'coding_model_assignments',
          'planning_model_assignments',
          'effort_assignments',
          'prompt_assignments',
          'channel_reply_settings',
          'channel_new_threads',
          'channel_memory',
          'channel_memory_state',
          'channel_config_grants',
          'channel_config_sessions',
          'channel_webhooks',
          'channel_schedules',
          'channel_skills',
          'skills',
          // Reports outlive the channel: they are feedback about the bot.
          'feedback_grants',
          'channel_budgets',
        ]) {
          await this.run(
            `DELETE FROM ${table} WHERE team_id = ? AND channel_id = ?`,
            teamId,
            channelId,
          );
        }
        this.notify(['costs']);
        await this.run(
          "DELETE FROM channel_command_receipts WHERE team_id = ? AND channel_id = ? AND state IN ('pending','posting','uncertain')",
          teamId,
          channelId,
        );
      })
    ).document;
  }

  /**
   * Enables or disables a channel. Enabling requires the bot's membership,
   * which the caller verified against Slack just before.
   */
  async setChannel(
    actor: string,
    channel: {
      teamId: string;
      channelId: string;
      name: string;
      isPrivate: boolean;
      botMember: boolean;
      enabled: boolean;
    },
  ): Promise<CompiledDocument> {
    return (
      await this.mutate(
        actor,
        channel.enabled ? 'channel.enable' : 'channel.disable',
        `${channel.teamId}/${channel.channelId}`,
        { name: channel.name },
        async () => {
          await this.requireInstallation(channel.teamId);
          if (channel.enabled && !channel.botMember) {
            throw new StoreError('invite the bot to the channel before enabling it', 409);
          }
          await this.run(
            `INSERT INTO channels (team_id, channel_id, name, is_private, enabled, bot_member, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?)
           ON CONFLICT (team_id, channel_id) DO UPDATE SET name = excluded.name,
             is_private = excluded.is_private, enabled = excluded.enabled,
             bot_member = excluded.bot_member, updated_at = excluded.updated_at`,
            channel.teamId,
            channel.channelId,
            channel.name,
            channel.isPrivate ? 1 : 0,
            channel.enabled ? 1 : 0,
            channel.botMember ? 1 : 0,
            Date.now(),
          );
        },
      )
    ).document;
  }

  async setChannelTest(
    actor: string,
    teamId: string,
    channelId: string,
    isTest: boolean,
  ): Promise<void> {
    await this.transaction(async () => {
      const changed = await this.run(
        'UPDATE channels SET is_test = ? WHERE team_id = ? AND channel_id = ?',
        isTest ? 1 : 0,
        teamId,
        channelId,
      );
      if (!changed) throw new StoreError('unknown channel', 404);
      await this.audit(actor, 'channel.test', `${teamId}/${channelId}`, { test: isTest });
      this.notify(['costs']);
    });
  }

  // -- cost budgets ----------------------------------------------------------------

  /** The monthly budget in cents of a workspace (`channelId` null) or a channel; null when none. */
  async budget(teamId: string, channelId: string | null): Promise<number | null> {
    const row =
      channelId === null
        ? await this.get('SELECT monthly_cents FROM workspace_budgets WHERE team_id = ?', teamId)
        : await this.get(
            'SELECT monthly_cents FROM channel_budgets WHERE team_id = ? AND channel_id = ?',
            teamId,
            channelId,
          );
    return row === undefined ? null : Number(row.monthly_cents);
  }

  /**
   * Sets (`cents`) or clears (`null`) a workspace or channel budget. Audited, but
   * no configuration change: budgets are not compiled, so runs keep their
   * conversations and the agent reads the budget on its next admission.
   */
  async setBudget(
    actor: string,
    teamId: string,
    channelId: string | null,
    cents: number | null,
  ): Promise<void> {
    if (cents !== null && (!Number.isSafeInteger(cents) || cents < 0 || cents > MAX_BUDGET_CENTS)) {
      throw new StoreError('a budget is a whole number of cents up to 100000000', 400);
    }
    await this.transaction(async () => {
      await this.requireInstallation(teamId);
      if (channelId !== null && (await this.channel(teamId, channelId)) === null) {
        throw new StoreError('unknown channel', 404);
      }
      const previous = await this.budget(teamId, channelId);
      if (previous === cents) return;
      if (cents === null && channelId === null) {
        await this.run('DELETE FROM workspace_budgets WHERE team_id = ?', teamId);
      } else if (cents === null) {
        await this.run(
          'DELETE FROM channel_budgets WHERE team_id = ? AND channel_id = ?',
          teamId,
          channelId,
        );
      } else if (channelId === null) {
        await this.run(
          `INSERT INTO workspace_budgets (team_id, monthly_cents, updated_at) VALUES (?, ?, ?)
           ON CONFLICT (team_id) DO UPDATE SET monthly_cents = excluded.monthly_cents,
             updated_at = excluded.updated_at`,
          teamId,
          cents,
          Date.now(),
        );
      } else {
        await this.run(
          `INSERT INTO channel_budgets (team_id, channel_id, monthly_cents, updated_at) VALUES (?, ?, ?, ?)
           ON CONFLICT (team_id, channel_id) DO UPDATE SET monthly_cents = excluded.monthly_cents,
             updated_at = excluded.updated_at`,
          teamId,
          channelId,
          cents,
          Date.now(),
        );
      }
      await this.audit(
        actor,
        channelId === null ? 'workspace.budget' : 'channel.budget',
        channelId === null ? teamId : `${teamId}/${channelId}`,
        { previousCents: previous, monthlyCents: cents },
      );
      this.notify(['costs']);
    });
  }

  /**
   * The budgets that apply to one channel in the UTC month of `now`, with the
   * priced non-Studio spend the ledger holds for each. Both null, and no ledger
   * scan, when neither the workspace nor the channel has a budget.
   */
  async budgetStatus(teamId: string, channelId: string, now = Date.now()): Promise<BudgetStatus> {
    const month = budgetMonth(now);
    const workspaceLimit = await this.budget(teamId, null);
    const channelLimit = await this.budget(teamId, channelId);
    let workspace: ScopeBudget | null = null;
    let channel: ScopeBudget | null = null;
    if (workspaceLimit !== null || channelLimit !== null) {
      const sums = await this.get(
        `SELECT COALESCE(SUM(estimate_usd), 0) AS usd, COUNT(*) AS steps, COUNT(estimate_usd) AS priced,
           COALESCE(SUM(CASE WHEN channel_id = ? THEN estimate_usd END), 0) AS channel_usd,
           COALESCE(SUM(CASE WHEN channel_id = ? THEN 1 ELSE 0 END), 0) AS channel_steps,
           COUNT(CASE WHEN channel_id = ? THEN estimate_usd END) AS channel_priced
         FROM agent_step_estimates
         WHERE team_id = ? AND mode <> 'studio' AND day >= ? AND day < ?`,
        channelId,
        channelId,
        channelId,
        teamId,
        month.from,
        month.until,
      );
      if (workspaceLimit !== null) {
        workspace = {
          limitCents: workspaceLimit,
          spentMicros: spentMicros(Number(sums?.usd ?? 0)),
          steps: Number(sums?.steps ?? 0),
          pricedSteps: Number(sums?.priced ?? 0),
        };
      }
      if (channelLimit !== null) {
        channel = {
          limitCents: channelLimit,
          spentMicros: spentMicros(Number(sums?.channel_usd ?? 0)),
          steps: Number(sums?.channel_steps ?? 0),
          pricedSteps: Number(sums?.channel_priced ?? 0),
        };
      }
    }
    return {
      month: month.month,
      resetsAt: month.resetsAt,
      workspace,
      channel,
      exhausted: exhaustedScope(workspace, channel),
    };
  }

  /** A workspace (`channelId` null) or channel budget with its spend in the UTC month of `now`. */
  async budgetView(
    teamId: string,
    channelId: string | null,
    now = Date.now(),
  ): Promise<BudgetView> {
    const month = budgetMonth(now);
    const limitCents = await this.budget(teamId, channelId);
    const sums = await this.get(
      `SELECT COALESCE(SUM(estimate_usd), 0) AS usd, COUNT(*) AS steps, COUNT(estimate_usd) AS priced
       FROM agent_step_estimates
       WHERE team_id = ?${channelId === null ? '' : ' AND channel_id = ?'}
         AND mode <> 'studio' AND day >= ? AND day < ?`,
      ...(channelId === null ? [teamId] : [teamId, channelId]),
      month.from,
      month.until,
    );
    const micros = spentMicros(Number(sums?.usd ?? 0));
    return {
      limitCents,
      month: month.month,
      resetsAt: month.resetsAt,
      spentMicros: micros,
      steps: Number(sums?.steps ?? 0),
      pricedSteps: Number(sums?.priced ?? 0),
      exhausted: limitCents !== null && budgetReached(limitCents, micros),
    };
  }

  /** Every configured budget with its spend in the UTC month of `now` (Analytics). */
  async budgetRows(now = Date.now()): Promise<BudgetRow[]> {
    const month = budgetMonth(now);
    const budgets = await this.all(
      `SELECT team_id, '' AS channel_id, monthly_cents FROM workspace_budgets
       UNION ALL SELECT team_id, channel_id, monthly_cents FROM channel_budgets
       ORDER BY team_id, channel_id`,
    );
    if (budgets.length === 0) return [];
    // Summed by the database per scope, like `budgetStatus`, so both agree to the microdollar.
    const sums = (columns: string) =>
      this.all(
        `SELECT ${columns}, COALESCE(SUM(estimate_usd), 0) AS usd, COUNT(*) AS steps,
           COUNT(estimate_usd) AS priced
         FROM agent_step_estimates
         WHERE team_id IN (SELECT team_id FROM workspace_budgets UNION SELECT team_id FROM channel_budgets) AND mode <> 'studio' AND day >= ? AND day < ?
         GROUP BY ${columns}`,
        month.from,
        month.until,
      );
    const [teams, channels] = await Promise.all([sums('team_id'), sums('team_id, channel_id')]);
    return budgets.map((row) => {
      const teamId = String(row.team_id);
      const channelId = String(row.channel_id) === '' ? null : String(row.channel_id);
      const scope = (channelId === null ? teams : channels).find(
        (entry) =>
          String(entry.team_id) === teamId &&
          (channelId === null || String(entry.channel_id) === channelId),
      );
      const limitCents = Number(row.monthly_cents);
      const micros = spentMicros(Number(scope?.usd ?? 0));
      return {
        teamId,
        channelId,
        limitCents,
        spentMicros: micros,
        steps: Number(scope?.steps ?? 0),
        pricedSteps: Number(scope?.priced ?? 0),
        exhausted: budgetReached(limitCents, micros),
      };
    });
  }

  // -- channel webhooks ----------------------------------------------------------

  async listWebhooks(teamId: string, channelId: string): Promise<Webhook[]> {
    return (
      await this.all(
        'SELECT * FROM channel_webhooks WHERE team_id = ? AND channel_id = ? ORDER BY created_at, id',
        teamId,
        channelId,
      )
    ).map(webhookFromRow);
  }

  async webhook(id: string): Promise<(Webhook & { secretHash: string; live: boolean }) | null> {
    const row = await this.get(
      `SELECT w.*, c.enabled AS channel_enabled FROM channel_webhooks w
       LEFT JOIN channels c ON c.team_id = w.team_id AND c.channel_id = w.channel_id
       WHERE w.id = ?`,
      id,
    );
    if (row === undefined) return null;
    const webhook = webhookFromRow(row);
    return {
      ...webhook,
      secretHash: String(row.secret_hash),
      live: webhook.enabled && Number(row.channel_enabled) === 1,
    };
  }

  async createWebhook(
    actor: string,
    input: {
      teamId: string;
      channelId: string;
      name: unknown;
      instructions: unknown;
      creatorUserId: string;
      secretHash: string;
    },
  ): Promise<Webhook> {
    const name = itemText(input.name, 'webhook name', MAX_WEBHOOK_NAME_CHARS);
    const instructions = itemText(
      input.instructions,
      'webhook instructions',
      MAX_WEBHOOK_INSTRUCTIONS_CHARS,
    );
    return this.transaction(async () => {
      if ((await this.channel(input.teamId, input.channelId)) === null)
        throw new StoreError('unknown channel', 404);
      const id = randomBytes(9).toString('base64url');
      const now = Date.now();
      await this.run(
        `INSERT INTO channel_webhooks (id, team_id, channel_id, name, instructions, secret_hash,
           creator_user_id, enabled, created_by, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, 1, ?, ?, ?)`,
        id,
        input.teamId,
        input.channelId,
        name,
        instructions,
        input.secretHash,
        input.creatorUserId,
        actor,
        now,
        now,
      );
      const webhook = (await this.webhook(id))!;
      await this.audit(
        actor,
        'webhook.create',
        `${input.teamId}/${input.channelId}`,
        webhookAudit(webhook),
      );
      return webhook;
    });
  }

  async updateWebhook(
    actor: string,
    teamId: string,
    channelId: string,
    id: string,
    change: { name: unknown; instructions: unknown } | { enabled: boolean },
  ): Promise<Webhook> {
    return this.transaction(async () => {
      const current = await this.requireWebhook(teamId, channelId, id);
      const target = `${teamId}/${channelId}`;
      if ('enabled' in change) {
        await this.run(
          'UPDATE channel_webhooks SET enabled = ?, updated_at = ? WHERE id = ?',
          change.enabled ? 1 : 0,
          Date.now(),
          id,
        );
        if (!change.enabled)
          await this.run('DELETE FROM channel_webhook_deliveries WHERE webhook_id = ?', id);
        await this.audit(actor, change.enabled ? 'webhook.enable' : 'webhook.disable', target, {
          id,
          name: current.name,
        });
      } else {
        const name = itemText(change.name, 'webhook name', MAX_WEBHOOK_NAME_CHARS);
        const instructions = itemText(
          change.instructions,
          'webhook instructions',
          MAX_WEBHOOK_INSTRUCTIONS_CHARS,
        );
        await this.run(
          'UPDATE channel_webhooks SET name = ?, instructions = ?, updated_at = ? WHERE id = ?',
          name,
          instructions,
          Date.now(),
          id,
        );
        await this.audit(actor, 'webhook.update', target, {
          ...webhookAudit((await this.webhook(id))!),
          previous: webhookAudit(current),
        });
      }
      return (await this.webhook(id))!;
    });
  }

  async deleteWebhook(actor: string, teamId: string, channelId: string, id: string) {
    await this.transaction(async () => {
      const current = await this.requireWebhook(teamId, channelId, id);
      await this.run('DELETE FROM channel_webhook_deliveries WHERE webhook_id = ?', id);
      await this.run('DELETE FROM channel_webhooks WHERE id = ?', id);
      await this.audit(actor, 'webhook.delete', `${teamId}/${channelId}`, webhookAudit(current));
    });
  }

  private async requireWebhook(teamId: string, channelId: string, id: string) {
    const webhook = await this.webhook(id);
    if (webhook === null || webhook.teamId !== teamId || webhook.channelId !== channelId)
      throw new StoreError('unknown webhook', 404);
    return webhook;
  }

  async recordWebhookDelivery(
    webhookId: string,
    body: string,
    contentType: string,
    limits: { perWebhook: number; total: number },
  ): Promise<'stored' | 'full' | 'gone'> {
    return this.transaction(async () => {
      if (!(await this.webhook(webhookId))?.live) return 'gone';
      const row = await this.get(
        `SELECT count(*) AS total, sum(CASE WHEN webhook_id = ? THEN 1 ELSE 0 END) AS own
         FROM channel_webhook_deliveries`,
        webhookId,
      );
      if (Number(row?.own ?? 0) >= limits.perWebhook || Number(row?.total ?? 0) >= limits.total)
        return 'full';
      await this.run(
        `INSERT INTO channel_webhook_deliveries (id, webhook_id, body, content_type, received_at)
         VALUES (?, ?, ?, ?, ?)`,
        randomBytes(12).toString('base64url'),
        webhookId,
        body,
        contentType,
        Date.now(),
      );
      return 'stored';
    });
  }

  async claimWebhookDelivery(): Promise<WebhookDelivery | null> {
    return this.transaction(async () => {
      const delivery = await this.get(
        `DELETE FROM channel_webhook_deliveries WHERE id = (
           SELECT id FROM channel_webhook_deliveries ORDER BY received_at, id LIMIT 1)
         RETURNING id, webhook_id, body, content_type, received_at`,
      );
      if (delivery === undefined) return null;
      const webhook = (await this.webhook(String(delivery.webhook_id)))!;
      return {
        id: String(delivery.id),
        body: String(delivery.body),
        contentType: String(delivery.content_type),
        receivedAt: Number(delivery.received_at),
        webhook: {
          id: webhook.id,
          teamId: webhook.teamId,
          channelId: webhook.channelId,
          name: webhook.name,
          instructions: webhook.instructions,
          creatorUserId: webhook.creatorUserId,
        },
      };
    });
  }

  // -- channel schedules ---------------------------------------------------------

  async listSchedules(teamId: string, channelId: string): Promise<Schedule[]> {
    return (
      await this.all(
        'SELECT * FROM channel_schedules WHERE team_id = ? AND channel_id = ? ORDER BY created_at, id',
        teamId,
        channelId,
      )
    ).map(scheduleFromRow);
  }

  private async requireSchedule(teamId: string, channelId: string, id: string) {
    const row = await this.get('SELECT * FROM channel_schedules WHERE id = ?', id);
    const schedule = row === undefined ? null : scheduleFromRow(row);
    if (schedule === null || schedule.teamId !== teamId || schedule.channelId !== channelId)
      throw new StoreError('unknown schedule', 404);
    return schedule;
  }

  async createSchedule(
    actor: string,
    input: {
      teamId: string;
      channelId: string;
      name: unknown;
      instructions: unknown;
      cron: unknown;
      timezone: unknown;
      creatorUserId: string;
    },
  ): Promise<Schedule> {
    const name = itemText(input.name, 'schedule name', MAX_WEBHOOK_NAME_CHARS);
    const instructions = itemText(
      input.instructions,
      'schedule instructions',
      MAX_WEBHOOK_INSTRUCTIONS_CHARS,
    );
    const timing = scheduleTiming(input.cron, input.timezone, new Date());
    return this.transaction(async () => {
      if ((await this.channel(input.teamId, input.channelId)) === null)
        throw new StoreError('unknown channel', 404);
      if (
        (await this.listSchedules(input.teamId, input.channelId)).length >=
        MAX_SCHEDULES_PER_CHANNEL
      )
        throw new StoreError(
          `A channel can have at most ${MAX_SCHEDULES_PER_CHANNEL} schedules.`,
          409,
        );
      const id = randomBytes(9).toString('base64url');
      const now = Date.now();
      await this.run(
        `INSERT INTO channel_schedules (id, team_id, channel_id, name, instructions, cron, timezone,
           creator_user_id, enabled, next_run_at, created_by, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, 1, ?, ?, ?, ?)`,
        id,
        input.teamId,
        input.channelId,
        name,
        instructions,
        timing.cron,
        timing.timezone,
        input.creatorUserId,
        timing.nextRunAt,
        actor,
        now,
        now,
      );
      const schedule = await this.requireSchedule(input.teamId, input.channelId, id);
      await this.audit(
        actor,
        'schedule.create',
        `${input.teamId}/${input.channelId}`,
        scheduleAudit(schedule),
      );
      return schedule;
    });
  }

  async updateSchedule(
    actor: string,
    teamId: string,
    channelId: string,
    id: string,
    change:
      | { name?: unknown; instructions?: unknown; cron?: unknown; timezone?: unknown }
      | { enabled: boolean },
    /** A member who writes new instructions becomes the creator: a run follows them. */
    editor?: string,
  ): Promise<Schedule> {
    return this.transaction(async () => {
      const current = await this.requireSchedule(teamId, channelId, id);
      const target = `${teamId}/${channelId}`;
      if ('enabled' in change) {
        const now = Date.now();
        const resumed = change.enabled && !current.enabled && current.nextRunAt <= now;
        await this.run(
          'UPDATE channel_schedules SET enabled = ?, next_run_at = ?, updated_at = ? WHERE id = ?',
          change.enabled ? 1 : 0,
          resumed
            ? (nextRun(current.cron, current.timezone, new Date(now))?.getTime() ??
                Number.MAX_SAFE_INTEGER)
            : current.nextRunAt,
          now,
          id,
        );
        await this.audit(actor, change.enabled ? 'schedule.enable' : 'schedule.disable', target, {
          id,
          name: current.name,
        });
      } else {
        const name = itemText(change.name ?? current.name, 'schedule name', MAX_WEBHOOK_NAME_CHARS);
        const instructions = itemText(
          change.instructions ?? current.instructions,
          'schedule instructions',
          MAX_WEBHOOK_INSTRUCTIONS_CHARS,
        );
        const timing = scheduleTiming(
          change.cron ?? current.cron,
          change.timezone ?? current.timezone,
          new Date(),
        );
        const retimed = timing.cron !== current.cron || timing.timezone !== current.timezone;
        const creator =
          instructions === current.instructions.replace(/\r\n?/g, '\n')
            ? current.creatorUserId
            : (editor ?? current.creatorUserId);
        await this.run(
          `UPDATE channel_schedules SET name = ?, instructions = ?, cron = ?, timezone = ?,
             creator_user_id = ?, next_run_at = ?, updated_at = ? WHERE id = ?`,
          name,
          instructions,
          timing.cron,
          timing.timezone,
          creator,
          retimed ? timing.nextRunAt : current.nextRunAt,
          Date.now(),
          id,
        );
        await this.audit(actor, 'schedule.update', target, {
          ...scheduleAudit(await this.requireSchedule(teamId, channelId, id)),
          previous: scheduleAudit(current),
        });
      }
      return this.requireSchedule(teamId, channelId, id);
    });
  }

  /** The next claim takes it, unless it or its channel is switched off by then. */
  async runScheduleNow(actor: string, teamId: string, channelId: string, id: string) {
    return this.transaction(async () => {
      const current = await this.requireSchedule(teamId, channelId, id);
      if (!current.enabled || (await this.channel(teamId, channelId))?.enabled !== true)
        throw new StoreError('Turn the schedule and its channel on to run it.', 409);
      await this.run('UPDATE channel_schedules SET next_run_at = ? WHERE id = ?', Date.now(), id);
      await this.audit(actor, 'schedule.run', `${teamId}/${channelId}`, { id, name: current.name });
      return current;
    });
  }

  async deleteSchedule(actor: string, teamId: string, channelId: string, id: string) {
    await this.transaction(async () => {
      const current = await this.requireSchedule(teamId, channelId, id);
      await this.run('DELETE FROM channel_schedules WHERE id = ?', id);
      await this.audit(actor, 'schedule.delete', `${teamId}/${channelId}`, scheduleAudit(current));
    });
  }

  /**
   * Claims the oldest due schedule that may run now (on, in an enabled channel,
   * not later than the grace period) and moves it to its next run. Due schedules
   * that may not run are moved on too, so a missed run is never caught up.
   */
  async claimSchedule(now = Date.now()): Promise<ScheduleRun | null> {
    return this.transaction(async () => {
      const due = await this.all(
        `SELECT s.*, c.enabled AS channel_enabled FROM channel_schedules s
         LEFT JOIN channels c ON c.team_id = s.team_id AND c.channel_id = s.channel_id
         WHERE s.next_run_at <= ? ORDER BY s.next_run_at, s.id`,
        now,
      );
      let claimed: ScheduleRun | null = null;
      for (const row of due) {
        const schedule = scheduleFromRow(row);
        const runs =
          schedule.enabled &&
          Number(row.channel_enabled) === 1 &&
          now - schedule.nextRunAt <= SCHEDULE_GRACE_MS;
        if (runs && claimed !== null) continue;
        const next = nextRun(schedule.cron, schedule.timezone, new Date(now));
        await this.run(
          'UPDATE channel_schedules SET next_run_at = ? WHERE id = ?',
          next?.getTime() ?? Number.MAX_SAFE_INTEGER,
          schedule.id,
        );
        if (runs)
          claimed = {
            id: randomBytes(12).toString('base64url'),
            dueAt: schedule.nextRunAt,
            schedule: {
              id: schedule.id,
              teamId: schedule.teamId,
              channelId: schedule.channelId,
              name: schedule.name,
              instructions: schedule.instructions,
              cron: schedule.cron,
              timezone: schedule.timezone,
              creatorUserId: schedule.creatorUserId,
            },
          };
      }
      return claimed;
    });
  }

  // -- tool instances (credentials are write-only) ----------------------------

  async listToolInstances(teamId?: string): Promise<ToolInstance[]> {
    const rows =
      teamId === undefined
        ? await this.all(`${TOOL_INSTANCE_SELECT} ORDER BY t.team_id, t.kind, t.label, t.id`)
        : await this.all(
            `${TOOL_INSTANCE_SELECT} WHERE t.team_id = ? ORDER BY t.kind, t.label, t.id`,
            teamId,
          );
    return rows.filter((row) => isToolKind(row.kind)).map(toolInstanceFromRow);
  }

  async toolInstance(id: string): Promise<ToolInstance | null> {
    if (!TOOL_INSTANCE_ID.test(id)) return null;
    const row = await this.get(`${TOOL_INSTANCE_SELECT} WHERE t.id = ?`, id);
    return row === undefined || !isToolKind(row.kind) ? null : toolInstanceFromRow(row);
  }

  async listToolStatuses(): Promise<ToolStatus[]> {
    return (await this.all('SELECT * FROM tool_instance_status ORDER BY instance_id')).map(
      toolStatusFromRow,
    );
  }

  async toolStatus(id: string): Promise<ToolStatus | null> {
    const row = await this.get('SELECT * FROM tool_instance_status WHERE instance_id = ?', id);
    return row === undefined ? null : toolStatusFromRow(row);
  }

  async listChannelTools(teamId?: string, channelId?: string): Promise<ChannelTool[]> {
    const rows =
      teamId === undefined
        ? await this.all('SELECT * FROM channel_tools ORDER BY team_id, channel_id, kind')
        : channelId === undefined
          ? await this.all(
              'SELECT * FROM channel_tools WHERE team_id = ? ORDER BY channel_id, kind',
              teamId,
            )
          : await this.all(
              'SELECT * FROM channel_tools WHERE team_id = ? AND channel_id = ? ORDER BY kind',
              teamId,
              channelId,
            );
    return rows
      .filter((row) => isToolKind(row.kind))
      .map((row) => ({
        teamId: String(row.team_id),
        channelId: String(row.channel_id),
        kind: String(row.kind) as ToolKind,
        instanceId: String(row.instance_id),
      }));
  }

  async createToolInstance(
    actor: string,
    teamId: string,
    input: {
      kind: unknown;
      label: unknown;
      host?: unknown;
      settings?: unknown;
      credential?: unknown;
    },
  ): Promise<{ instance: ToolInstance; document: CompiledDocument }> {
    const validated = validateToolInstance(input);
    const credential =
      input.credential === undefined
        ? null
        : validateToolCredential(validated.kind, input.credential);
    const id = `ti_${randomBytes(8).toString('hex')}`;
    const { document } = await this.mutate(
      actor,
      'tool.create',
      id,
      {
        teamId,
        kind: validated.kind,
        label: validated.label,
        host: validated.host,
        credentialChanged: credential !== null,
      },
      async () => {
        await this.requireInstallation(teamId);
        const now = Date.now();
        await this.run(
          `INSERT INTO tool_instances (id, team_id, kind, label, host, settings_json, credential_enc,
             credential_ver, status, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'enabled', ?, ?)`,
          id,
          teamId,
          validated.kind,
          validated.label,
          validated.host,
          JSON.stringify(validated.settings),
          credential === null ? null : this.encryptToken(id, credential),
          credential === null ? 0 : 1,
          now,
          now,
        );
      },
    );
    return { instance: (await this.toolInstance(id)) as ToolInstance, document };
  }

  /**
   * Changes an instance. `settings` is merged over the stored settings; a
   * settings, host or credential change drops the runtime's readiness report,
   * so the instance is not ready again until a runtime has probed it.
   */
  async updateToolInstance(
    actor: string,
    id: string,
    change: {
      label?: unknown;
      host?: unknown;
      settings?: unknown;
      credential?: unknown;
      keepStoredTokens?: boolean;
      status?: unknown;
      note?: unknown;
    },
  ): Promise<{ instance: ToolInstance; document: CompiledDocument }> {
    return this.transaction(async () => {
      const existing = await this.requireToolInstance(id);
      const settings =
        change.settings === undefined || change.settings === null
          ? existing.settings
          : typeof change.settings === 'object' && !Array.isArray(change.settings)
            ? { ...existing.settings, ...(change.settings as Record<string, unknown>) }
            : change.settings;
      const validated = validateToolInstance({
        kind: existing.kind,
        label: change.label ?? existing.label,
        host: change.host !== undefined ? change.host : existing.host,
        settings,
      });
      if (
        change.status !== undefined &&
        change.status !== 'enabled' &&
        change.status !== 'disabled'
      ) {
        throw new StoreError('status must be enabled or disabled');
      }
      const status = (change.status as ToolInstance['status'] | undefined) ?? existing.status;
      const note =
        change.note === undefined
          ? (existing.note ?? null)
          : normalizeToolNote(existing.kind, change.note);
      let credentialInput = change.credential;
      if (
        change.keepStoredTokens === true &&
        existing.kind === 'atlassian' &&
        typeof credentialInput === 'object' &&
        credentialInput !== null &&
        !('jira' in credentialInput && 'confluence' in credentialInput)
      ) {
        const row = await this.get('SELECT credential_enc FROM tool_instances WHERE id = ?', id);
        if (row !== undefined && row.credential_enc !== null)
          credentialInput = {
            ...parseAtlassianCredential(this.decryptToken(id, String(row.credential_enc))),
            ...credentialInput,
          };
      }
      const credential =
        credentialInput === undefined
          ? null
          : validateToolCredential(existing.kind, credentialInput);
      const settingsChanged =
        validated.host !== existing.host ||
        JSON.stringify(validated.settings) !== JSON.stringify(existing.settings);
      const { document } = await this.mutate(
        actor,
        'tool.update',
        id,
        {
          teamId: existing.teamId,
          kind: existing.kind,
          label: validated.label,
          host: validated.host,
          status,
          settingsChanged,
          credentialChanged: credential !== null,
          noteChanged: note !== existing.note,
        },
        async () => {
          await this.run(
            `UPDATE tool_instances SET label = ?, host = ?, settings_json = ?, status = ?, note = ?,
             updated_at = ? WHERE id = ?`,
            validated.label,
            validated.host,
            JSON.stringify(validated.settings),
            status,
            note,
            Date.now(),
            id,
          );
          if (credential !== null) {
            await this.run(
              `UPDATE tool_instances SET credential_enc = ?, credential_ver = credential_ver + 1
               WHERE id = ?`,
              this.encryptToken(id, credential),
              id,
            );
          }
          if (settingsChanged || credential !== null) {
            await this.run('DELETE FROM tool_instance_status WHERE instance_id = ?', id);
          }
        },
      );
      return { instance: (await this.toolInstance(id)) as ToolInstance, document };
    });
  }

  /** Deletes an instance; refused while any channel uses it. */
  async deleteToolInstance(actor: string, id: string): Promise<CompiledDocument> {
    return this.transaction(async () => {
      const existing = await this.requireToolInstance(id);
      return (
        await this.mutate(
          actor,
          'tool.delete',
          id,
          { teamId: existing.teamId, kind: existing.kind, label: existing.label },
          async () => {
            const users = (
              await this.all(
                'SELECT channel_id FROM channel_tools WHERE instance_id = ? ORDER BY channel_id',
                id,
              )
            ).map((row) => String(row.channel_id));
            if (users.length > 0) {
              throw new StoreError(
                `the instance is assigned to ${users.length} channel(s) (${users.slice(0, 5).join(', ')}); unassign it first`,
                409,
              );
            }
            await this.run('DELETE FROM tool_instance_status WHERE instance_id = ?', id);
            await this.run('DELETE FROM tool_instances WHERE id = ?', id);
          },
        )
      ).document;
    });
  }

  /** Assigns an instance to a channel, replacing another instance of the same kind. */
  async assignTool(
    actor: string,
    teamId: string,
    channelId: string,
    kind: string,
    instanceId: string,
  ): Promise<CompiledDocument> {
    if (!isToolKind(kind)) throw new StoreError('unknown tool kind');
    return (
      await this.mutate(
        actor,
        'tool.assign',
        `${teamId}/${channelId}/${kind}`,
        { instanceId },
        async () => await this.assignInTransaction(teamId, channelId, kind, instanceId),
      )
    ).document;
  }

  async unassignTool(
    actor: string,
    teamId: string,
    channelId: string,
    kind: string,
  ): Promise<CompiledDocument> {
    if (!isToolKind(kind)) throw new StoreError('unknown tool kind');
    return (
      await this.mutate(actor, 'tool.unassign', `${teamId}/${channelId}/${kind}`, {}, async () => {
        await this.requireInstallation(teamId);
        await this.unassignInTransaction(teamId, channelId, kind);
      })
    ).document;
  }

  /**
   * Sets several kinds of a channel at once (the channel page's Save): an
   * instance ID assigns, `null` unassigns; one transaction, one version.
   */
  async setChannelTools(
    actor: string,
    teamId: string,
    channelId: string,
    change: Partial<Record<ToolKind, string | null>>,
    mcp?: { ids: unknown; fingerprint: unknown },
  ): Promise<{ document: CompiledDocument; changed: boolean }> {
    for (const kind of Object.keys(change))
      if (!isToolKind(kind)) throw new StoreError('unknown tool kind');
    return this.transaction(async () => {
      const remote = mcp
        ? await this.mcp.assignmentChange(teamId, channelId, mcp.ids, mcp.fingerprint)
        : null;
      const builtins = Object.keys(change).length > 0;
      if (mcp && !remote && !builtins)
        return { document: (await this.currentDocument())!, changed: false };
      const { document } = await this.mutate(
        actor,
        remote && !builtins ? 'mcp.assign' : 'tool.assignments',
        `${teamId}/${channelId}`,
        {
          ...(builtins || !remote ? { change } : {}),
          ...(remote ? { serverIds: remote.ids } : {}),
        },
        async () => {
          await this.requireInstallation(teamId);
          for (const [kind, instanceId] of Object.entries(change) as Array<
            [ToolKind, string | null]
          >) {
            if (instanceId === null) await this.unassignInTransaction(teamId, channelId, kind);
            else await this.assignInTransaction(teamId, channelId, kind, instanceId);
          }
          if (remote) await this.mcp.replaceAssignments(teamId, channelId, remote);
        },
      );
      return { document, changed: true };
    });
  }

  async assignDefaultTools(actor: string, teamId: string, channelId: string): Promise<void> {
    const oldestFirst = (await this.listToolInstances(teamId))
      .filter((instance) => instance.status === 'enabled')
      .sort((a, b) => a.createdAt - b.createdAt);
    const change: Partial<Record<ToolKind, string>> = {};
    for (const instance of oldestFirst) change[instance.kind] ??= instance.id;
    const servers = (await this.mcp.enabled()) ? await this.mcp.list(teamId) : [];
    await this.setChannelTools(actor, teamId, channelId, change, {
      ids: servers.filter((server) => server.giveToNewChannels).map((server) => server.id),
      fingerprint: (await this.mcp.assignmentView(teamId, channelId)).fingerprint,
    });
  }

  async saveChannelForm(
    actor: string,
    teamId: string,
    channelId: string,
    input: {
      fingerprint: unknown;
      settings: Parameters<AdminStore['setChannelSettings']>[4];
      kinds: Partial<Record<ToolKind, { wanted: string | null; shown?: string | null }>>;
      /** `memberChecked` is set for everyone but admins: whether they were found to be a channel member. */
      mcp?: { ids: string[]; fingerprint: unknown; memberChecked?: boolean };
      skills?: { ids: unknown; fingerprint: unknown };
    },
    allowed: readonly string[] | null,
  ): Promise<boolean> {
    const hasSettings = Object.values(input.settings).some((value) => value !== undefined);
    return await this.transaction(async () => {
      let mcp = input.mcp;
      if (mcp?.memberChecked !== undefined) {
        const selection = await this.mcp.memberSelection(teamId, channelId, mcp.ids);
        if (selection.changed && mcp.fingerprint !== selection.fingerprint)
          throw new StoreError(CHANNEL_CHANGED, 409);
        const { fingerprint } = await this.mcp.assignmentView(teamId, channelId);
        mcp = selection.changed ? { ...mcp, ids: selection.ids, fingerprint } : undefined;
      }
      if (
        (hasSettings &&
          input.fingerprint !== (await this.channelSettings(teamId, channelId)).fingerprint) ||
        (mcp !== undefined &&
          mcp.fingerprint !== (await this.mcp.assignmentView(teamId, channelId)).fingerprint) ||
        (input.skills !== undefined &&
          input.skills.fingerprint !==
            (await this.skills.assignmentView(teamId, channelId)).fingerprint)
      )
        throw new StoreError(CHANNEL_CHANGED, 409);
      if (mcp !== undefined && !(await this.mcp.enabled()))
        throw new StoreError('Remote MCP servers were switched off.', 409);
      if (mcp?.memberChecked === false) throw new MemberCheckRequired();
      const settings = hasSettings
        ? await this.setChannelSettings(
            actor,
            teamId,
            channelId,
            input.fingerprint,
            input.settings,
            allowed,
          )
        : { changed: false };
      const current = new Map(
        (await this.listChannelTools(teamId, channelId)).map((row) => [row.kind, row.instanceId]),
      );
      const change: Partial<Record<ToolKind, string | null>> = {};
      for (const [kind, { wanted, shown }] of Object.entries(input.kinds) as Array<
        [ToolKind, { wanted: string | null; shown?: string | null }]
      >)
        if (wanted !== (current.get(kind) ?? null) && (shown === undefined || wanted !== shown))
          change[kind] = wanted;
      const tools =
        mcp !== undefined || Object.keys(change).length > 0
          ? (await this.setChannelTools(actor, teamId, channelId, change, mcp)).changed
          : false;
      const skillsChanged =
        input.skills !== undefined
          ? (
              await this.skills.assign(
                actor,
                teamId,
                channelId,
                input.skills.ids,
                input.skills.fingerprint,
              )
            ).changed
          : false;
      return settings.changed || tools || skillsChanged;
    });
  }

  private async assignInTransaction(
    teamId: string,
    channelId: string,
    kind: ToolKind,
    instanceId: string,
  ): Promise<void> {
    await this.requireInstallation(teamId);
    const instance = await this.toolInstance(instanceId);
    if (instance === null || instance.teamId !== teamId) {
      throw new StoreError('the tool instance does not belong to this workspace', 404);
    }
    if (instance.kind !== kind) {
      throw new StoreError(`the tool instance is a ${instance.kind} instance, not ${kind}`);
    }
    if (instance.status !== 'enabled') {
      throw new StoreError('enable the tool instance before assigning it', 409);
    }
    if ((await this.channel(teamId, channelId)) === null) {
      throw new StoreError('enable or register the channel before assigning tools', 409);
    }
    await this.run(
      `INSERT INTO channel_tools (team_id, channel_id, kind, instance_id, updated_at)
       VALUES (?, ?, ?, ?, ?)
       ON CONFLICT (team_id, channel_id, kind) DO UPDATE SET instance_id = excluded.instance_id,
         updated_at = excluded.updated_at`,
      teamId,
      channelId,
      kind,
      instanceId,
      Date.now(),
    );
  }

  private async unassignInTransaction(
    teamId: string,
    channelId: string,
    kind: ToolKind,
  ): Promise<void> {
    await this.run(
      'DELETE FROM channel_tools WHERE team_id = ? AND channel_id = ? AND kind = ?',
      teamId,
      channelId,
      kind,
    );
  }

  // -- models ----------------------------------------------------------------

  /** Admin model choices; `channel_id = ''` stores the workspace default. */
  async listModelAssignments(
    teamId?: string,
    table: ModelTable = 'model_assignments',
  ): Promise<ModelAssignmentRow[]> {
    const rows =
      teamId === undefined
        ? await this.all(`SELECT * FROM ${table} ORDER BY team_id, channel_id`)
        : await this.all(`SELECT * FROM ${table} WHERE team_id = ? ORDER BY channel_id`, teamId);
    return rows.map((row) => ({
      teamId: String(row.team_id),
      channelId: row.channel_id === '' ? null : String(row.channel_id),
      modelKey: String(row.model_key),
    }));
  }

  /** The stored choice of a channel, or with `channelId` null the workspace default. */
  async modelAssignment(
    teamId: string,
    channelId: string | null,
    table: ModelTable = 'model_assignments',
  ): Promise<string | null> {
    const row = await this.get(
      `SELECT model_key FROM ${table} WHERE team_id = ? AND channel_id = ?`,
      teamId,
      channelId ?? '',
    );
    return row === undefined ? null : String(row.model_key);
  }

  async listEffortAssignments(): Promise<EffortAssignmentRow[]> {
    return (await this.all('SELECT * FROM effort_assignments ORDER BY team_id, channel_id')).map(
      (row) => ({
        teamId: String(row.team_id),
        channelId: row.channel_id === '' ? null : String(row.channel_id),
        effort: String(row.effort),
      }),
    );
  }

  async effortAssignment(teamId: string, channelId: string | null): Promise<string | null> {
    const row = await this.get(
      'SELECT effort FROM effort_assignments WHERE team_id = ? AND channel_id = ?',
      teamId,
      channelId ?? '',
    );
    return row === undefined ? null : String(row.effort);
  }

  /** Sets (or with null clears) a workspace's default model; an omitted effort, planning or coding model stays unchanged. */
  async setWorkspaceModel(
    actor: string,
    teamId: string,
    key: string | null,
    allowed: readonly string[] | null,
    effort?: string | null,
    codingKey?: string | null,
    planningKey?: string | null,
  ): Promise<CompiledDocument> {
    checkModelKey(key, allowed);
    if (effort !== undefined) checkEffort(effort);
    const roles: Array<[string | null | undefined, ModelTable]> = [
      [codingKey, 'coding_model_assignments'],
      [planningKey, 'planning_model_assignments'],
    ];
    return (
      await this.mutate(
        actor,
        'workspace.model',
        teamId,
        { key, effort, codingKey, planningKey },
        async () => {
          await this.requireInstallation(teamId);
          for (const [role, table] of roles)
            if (role !== undefined && role !== (await this.modelAssignment(teamId, null, table)))
              checkModelKey(role, allowed);
          await this.storeModelAssignment(teamId, '', key);
          if (effort !== undefined) await this.storeEffortAssignment(teamId, '', effort);
          for (const [role, table] of roles)
            if (role !== undefined) await this.storeModelAssignment(teamId, '', role, table);
        },
      )
    ).document;
  }

  /** Fingerprint only the channel overrides: changing inherited defaults does not stale a draft. */
  async channelSettings(
    teamId: string,
    channelId: string,
  ): Promise<{
    model: string | null;
    planningModel: string | null;
    codingModel: string | null;
    effort: string | null;
    prompt: string | null;
    autoReplies: boolean;
    newThreads: boolean;
    fingerprint: string;
  }> {
    const row = await this.get(
      `SELECT
        (SELECT model_key FROM model_assignments WHERE team_id = ? AND channel_id = ?) AS model,
        (SELECT model_key FROM coding_model_assignments WHERE team_id = ? AND channel_id = ?) AS coding,
        (SELECT model_key FROM planning_model_assignments WHERE team_id = ? AND channel_id = ?) AS planning,
        (SELECT effort FROM effort_assignments WHERE team_id = ? AND channel_id = ?) AS effort,
        (SELECT text FROM prompt_assignments WHERE team_id = ? AND channel_id = ?) AS prompt,
        (SELECT auto_replies FROM channel_reply_settings WHERE team_id = ? AND channel_id = ?) AS replies,
        (SELECT COUNT(*) FROM channel_new_threads WHERE team_id = ? AND channel_id = ?) AS threads`,
      ...Array.from({ length: 7 }, () => [teamId, channelId]).flat(),
    );
    const model = typeof row?.model === 'string' ? row.model : null;
    const planningModel = typeof row?.planning === 'string' ? row.planning : null;
    const codingModel = typeof row?.coding === 'string' ? row.coding : null;
    const effort = typeof row?.effort === 'string' ? row.effort : null;
    const prompt = typeof row?.prompt === 'string' ? row.prompt : null;
    const autoReplies = row?.replies == null ? true : row.replies === 1;
    const newThreads = Number(row?.threads ?? 0) > 0;
    return {
      model,
      planningModel,
      codingModel,
      effort,
      prompt,
      autoReplies,
      newThreads,
      fingerprint: createHash('sha256')
        .update(
          JSON.stringify([
            model,
            prompt,
            autoReplies,
            newThreads,
            effort,
            codingModel,
            planningModel,
          ]),
        )
        .digest('hex'),
    };
  }

  /** One compare-and-set for both surfaces; omitted fields remain unchanged inside the transaction. */
  async setChannelSettings(
    actor: string,
    teamId: string,
    channelId: string,
    expected: unknown,
    change: {
      model?: string | null;
      planningModel?: string | null;
      codingModel?: string | null;
      effort?: string | null;
      prompt?: unknown;
      autoReplies?: boolean;
      newThreads?: boolean;
    },
    allowed: readonly string[] | null,
  ): Promise<{ document: CompiledDocument; changed: boolean }> {
    return await this.transaction(async () => {
      await this.requireInstallation(teamId);
      if ((await this.channel(teamId, channelId)) === null)
        throw new StoreError('register the channel before changing settings', 409);
      const before = await this.channelSettings(teamId, channelId);
      if (typeof expected !== 'string' || expected !== before.fingerprint) {
        throw new StoreError(
          'Channel settings changed or the fingerprint is missing; reopen the editor.',
          409,
        );
      }
      const models = CHANNEL_MODEL_ROLES.map(([field, table]) => ({
        field,
        table,
        key: change[field] === undefined ? before[field] : change[field],
      })).filter(({ field, key }) => key !== before[field]);
      const effort = change.effort === undefined ? before.effort : change.effort;
      const prompt = change.prompt === undefined ? before.prompt : checkPrompt(change.prompt);
      const autoReplies = change.autoReplies ?? before.autoReplies;
      if (typeof autoReplies !== 'boolean')
        throw new StoreError('Automatic thread replies must be on or off.');
      const newThreads = change.newThreads ?? before.newThreads;
      if (typeof newThreads !== 'boolean')
        throw new StoreError('Answer new threads must be on or off.');
      for (const { key } of models) checkModelKey(key, allowed);
      if (effort !== before.effort) checkEffort(effort);
      if (
        models.length === 0 &&
        effort === before.effort &&
        prompt === before.prompt &&
        autoReplies === before.autoReplies &&
        newThreads === before.newThreads
      )
        return { document: (await this.currentDocument())!, changed: false };
      for (const { table, key } of models)
        await this.storeModelAssignment(teamId, channelId, key, table);
      if (effort !== before.effort) await this.storeEffortAssignment(teamId, channelId, effort);
      if (prompt !== before.prompt) await this.storePromptAssignment(teamId, channelId, prompt);
      // An explicit save stores the choice, so a later default change never flips it.
      if (autoReplies !== before.autoReplies)
        await this.run(
          `INSERT INTO channel_reply_settings (team_id, channel_id, auto_replies, updated_at)
           VALUES (?, ?, ?, ?)
           ON CONFLICT (team_id, channel_id) DO UPDATE SET auto_replies = excluded.auto_replies,
             updated_at = excluded.updated_at`,
          teamId,
          channelId,
          autoReplies ? 1 : 0,
          Date.now(),
        );
      if (newThreads && !before.newThreads)
        await this.run(
          'INSERT INTO channel_new_threads (team_id, channel_id, updated_at) VALUES (?, ?, ?)',
          teamId,
          channelId,
          Date.now(),
        );
      if (!newThreads && before.newThreads)
        await this.run(
          'DELETE FROM channel_new_threads WHERE team_id = ? AND channel_id = ?',
          teamId,
          channelId,
        );
      const document = await this.recompile(actor);
      if (newThreads !== before.newThreads)
        await this.audit(
          actor,
          'channel.newThreads',
          `${teamId}/${channelId}`,
          { newThreads },
          document.version,
        );
      if (autoReplies !== before.autoReplies)
        await this.audit(
          actor,
          'channel.autoReplies',
          `${teamId}/${channelId}`,
          { autoReplies },
          document.version,
        );
      for (const { field, key } of models)
        await this.audit(
          actor,
          `channel.${field}`,
          `${teamId}/${channelId}`,
          { key },
          document.version,
        );
      if (effort !== before.effort)
        await this.audit(
          actor,
          'channel.effort',
          `${teamId}/${channelId}`,
          { effort },
          document.version,
        );
      if (prompt !== before.prompt)
        await this.audit(
          actor,
          'channel.prompt',
          `${teamId}/${channelId}`,
          promptAuditDetail(prompt),
          document.version,
        );
      return { document, changed: true };
    });
  }

  /** Nested callers participate in the same atomic commit (settings + session + receipt). */
  transaction<T>(change: () => T | Promise<T>): Promise<T> {
    return this.database.transaction(change);
  }

  private async storeModelAssignment(
    teamId: string,
    channelId: string,
    key: string | null,
    table: ModelTable = 'model_assignments',
  ): Promise<void> {
    if (key === null) {
      await this.run(
        `DELETE FROM ${table} WHERE team_id = ? AND channel_id = ?`,
        teamId,
        channelId,
      );
      return;
    }
    await this.run(
      `INSERT INTO ${table} (team_id, channel_id, model_key, updated_at)
       VALUES (?, ?, ?, ?)
       ON CONFLICT (team_id, channel_id) DO UPDATE SET model_key = excluded.model_key,
         updated_at = excluded.updated_at`,
      teamId,
      channelId,
      key,
      Date.now(),
    );
  }

  private async storeEffortAssignment(
    teamId: string,
    channelId: string,
    effort: string | null,
  ): Promise<void> {
    if (effort === null) {
      await this.run(
        'DELETE FROM effort_assignments WHERE team_id = ? AND channel_id = ?',
        teamId,
        channelId,
      );
      return;
    }
    await this.run(
      `INSERT INTO effort_assignments (team_id, channel_id, effort, updated_at)
       VALUES (?, ?, ?, ?)
       ON CONFLICT (team_id, channel_id) DO UPDATE SET effort = excluded.effort,
         updated_at = excluded.updated_at`,
      teamId,
      channelId,
      effort,
      Date.now(),
    );
  }

  // -- automatic thread replies -------------------------------------

  /** Channels that saved the setting; a channel without a row has it on. */
  async listReplySettings(): Promise<ReplySettingRow[]> {
    return (
      await this.all('SELECT * FROM channel_reply_settings ORDER BY team_id, channel_id')
    ).map((row) => ({
      teamId: String(row.team_id),
      channelId: String(row.channel_id),
      autoReplies: Number(row.auto_replies) === 1,
    }));
  }

  /** Whether an admin turned cross-posting (`slack_cross_post`) on for the workspace. */
  async workspaceCrossPost(teamId: string): Promise<boolean> {
    return (
      (await this.get('SELECT 1 AS on_ FROM workspace_cross_posts WHERE team_id = ?', teamId)) !==
      undefined
    );
  }

  /**
   * Turns cross-posting on or off for a whole workspace (a row means on): on, it
   * applies to every enabled public channel of the workspace; off, to none.
   */
  async setWorkspaceCrossPost(
    actor: string,
    teamId: string,
    crossPost: boolean,
  ): Promise<{ document: CompiledDocument; changed: boolean }> {
    return await this.transaction(async () => {
      await this.requireInstallation(teamId);
      if ((await this.workspaceCrossPost(teamId)) === crossPost)
        return { document: (await this.currentDocument())!, changed: false };
      if (crossPost)
        await this.run(
          'INSERT INTO workspace_cross_posts (team_id, updated_at) VALUES (?, ?)',
          teamId,
          Date.now(),
        );
      else await this.run('DELETE FROM workspace_cross_posts WHERE team_id = ?', teamId);
      const document = await this.recompile(actor);
      // Live `/config` subscribers see the switch as they see any other change.
      this.notify(['config']);
      await this.audit(actor, 'workspace.crossPost', teamId, { crossPost }, document.version);
      return { document, changed: true };
    });
  }

  async listCrossPostWorkspaces(): Promise<string[]> {
    return (await this.all('SELECT team_id FROM workspace_cross_posts ORDER BY team_id')).map(
      (row) => String(row.team_id),
    );
  }

  async listNewThreadChannels(): Promise<Array<{ teamId: string; channelId: string }>> {
    return (
      await this.all(
        'SELECT team_id, channel_id FROM channel_new_threads ORDER BY team_id, channel_id',
      )
    ).map((row) => ({ teamId: String(row.team_id), channelId: String(row.channel_id) }));
  }

  // -- prompts ---------------------------------------------------------------

  /** Admin channel prompts; `channel_id = ''` stores the workspace default. */
  async listPromptAssignments(teamId?: string): Promise<PromptAssignmentRow[]> {
    const rows =
      teamId === undefined
        ? await this.all('SELECT * FROM prompt_assignments ORDER BY team_id, channel_id')
        : await this.all(
            'SELECT * FROM prompt_assignments WHERE team_id = ? ORDER BY channel_id',
            teamId,
          );
    return rows.map((row) => ({
      teamId: String(row.team_id),
      channelId: row.channel_id === '' ? null : String(row.channel_id),
      text: String(row.text),
    }));
  }

  /** The stored prompt of a channel, or with `channelId` null the workspace default. */
  async promptAssignment(teamId: string, channelId: string | null): Promise<string | null> {
    const row = await this.get(
      'SELECT text FROM prompt_assignments WHERE team_id = ? AND channel_id = ?',
      teamId,
      channelId ?? '',
    );
    return row === undefined ? null : String(row.text);
  }

  /** Sets (or with null or whitespace clears) a workspace's default prompt. */
  async setWorkspacePrompt(
    actor: string,
    teamId: string,
    value: unknown,
  ): Promise<CompiledDocument> {
    const text = checkPrompt(value);
    return (
      await this.mutate(actor, 'workspace.prompt', teamId, promptAuditDetail(text), async () => {
        await this.requireInstallation(teamId);
        await this.storePromptAssignment(teamId, '', text);
      })
    ).document;
  }

  private async storePromptAssignment(
    teamId: string,
    channelId: string,
    text: string | null,
  ): Promise<void> {
    if (text === null) {
      await this.run(
        'DELETE FROM prompt_assignments WHERE team_id = ? AND channel_id = ?',
        teamId,
        channelId,
      );
      return;
    }
    await this.run(
      `INSERT INTO prompt_assignments (team_id, channel_id, text, updated_at)
       VALUES (?, ?, ?, ?)
       ON CONFLICT (team_id, channel_id) DO UPDATE SET text = excluded.text,
         updated_at = excluded.updated_at`,
      teamId,
      channelId,
      text,
      Date.now(),
    );
  }

  /**
   * The decrypted credential of an enabled instance, for the internal secret
   * endpoint only (the caller audits the read). Null for unknown or disabled
   * instances and instances without a credential.
   */
  async toolSecret(id: string): Promise<{ credential: string; credentialVersion: number } | null> {
    if (!TOOL_INSTANCE_ID.test(id)) return null;
    const row = await this.get(`${TOOL_INSTANCE_SELECT} WHERE t.id = ?`, id);
    if (row === undefined || row.status !== 'enabled' || !isToolKind(row.kind)) return null;
    // A Slack instance reads its workspace's bot token (never a stored credential).
    if (row.kind === 'slack') {
      const instance = toolInstanceFromRow(row);
      if (!instance.hasCredential) return null;
      return {
        credential: this.decryptToken(instance.teamId, String(row.ws_token_enc)),
        credentialVersion: instance.credentialVersion,
      };
    }
    if (row.credential_enc === null) return null;
    return {
      credential: this.decryptToken(id, String(row.credential_enc)),
      credentialVersion: Number(row.credential_ver),
    };
  }

  /**
   * Stores runtime readiness reports. Reports for unknown instances or for a
   * credential version other than the current one (stale probes) are
   * ignored. A report that changes the effective readiness recompiles the
   * document (audited as `tool.status`); a repeat only refreshes its time.
   */
  async recordToolStatus(reporter: string, statuses: ToolStatusReport[]): Promise<void> {
    await this.transaction(async () => {
      for (const report of statuses) {
        const instance = await this.toolInstance(report.instanceId);
        if (instance === null || report.credentialVersion !== instance.credentialVersion) continue;
        const detail = sanitizeDetail(report.detail ?? '');
        const toolsCount = report.toolsCount ?? null;
        const existing = await this.toolStatus(instance.id);
        const now = Date.now();
        const effective = (state: string, text: string, version: number): string =>
          `${state === 'ready' ? 'ready' : `${state}:${text}`}@${version}`;
        if (
          existing !== null &&
          effective(existing.state, existing.detail, existing.credentialVersion) ===
            effective(report.state, detail, report.credentialVersion)
        ) {
          await this.run(
            `UPDATE tool_instance_status SET detail = ?, tools_count = ?, reporter = ?, reported_at = ?
             WHERE instance_id = ?`,
            detail,
            toolsCount,
            reporter,
            now,
            instance.id,
          );
          continue;
        }
        await this.mutate(
          reporter,
          'tool.status',
          instance.id,
          { state: report.state, credentialVersion: report.credentialVersion },
          async () => {
            await this.run(
              `INSERT INTO tool_instance_status (instance_id, state, detail, tools_count, credential_ver,
                 reporter, reported_at)
               VALUES (?, ?, ?, ?, ?, ?, ?)
               ON CONFLICT (instance_id) DO UPDATE SET state = excluded.state, detail = excluded.detail,
                 tools_count = excluded.tools_count, credential_ver = excluded.credential_ver,
                 reporter = excluded.reporter, reported_at = excluded.reported_at`,
              instance.id,
              report.state,
              detail,
              toolsCount,
              report.credentialVersion,
              reporter,
              now,
            );
          },
        );
      }
    });
  }

  private async requireToolInstance(id: string): Promise<ToolInstance> {
    const existing = await this.toolInstance(id);
    if (existing === null) throw new StoreError('unknown tool instance', 404);
    return existing;
  }

  // -- cost ledger -----------------

  /**
   * Stores one validated batch from the runner in one transaction. Rows
   * already stored (a retried post) are ignored, so nothing is counted
   * twice. Telemetry, not configuration: no audit row.
   */
  async recordCostRows(batch: {
    requests: CostRequestRow[];
    steps?: CostStepRow[];
  }): Promise<{ requests: number }> {
    const now = Date.now();
    const insertRequest = `INSERT INTO provider_requests (id, instance, day, completed_at, received_at, team_id,
         channel_id, root_ts, run_id, run_seq, attempt, mode, requester_user_id, model, route,
         connection, status, duration_ms, outcome, input_tokens, output_tokens)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT (id) DO NOTHING`;
    return await this.transaction(async () => {
      let requests = 0;
      for (const row of batch.requests) {
        requests += await this.run(
          insertRequest,
          row.id,
          row.instance,
          utcDay(row.completedAt),
          row.completedAt,
          now,
          row.teamId,
          row.channelId,
          row.rootTs,
          row.runId,
          row.runSeq,
          row.attempt,
          row.mode,
          row.requesterUserId,
          row.model,
          row.route,
          row.connection,
          row.status,
          row.durationMs,
          row.outcome,
          row.inputTokens,
          row.outputTokens,
        );
      }
      let steps = 0;
      for (const row of batch.steps ?? []) {
        steps += await this.run(
          `INSERT INTO agent_step_estimates (id, day, instance, team_id, channel_id, requester_user_id, run_id, mode, route, model, connection, estimate_usd)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT (id) DO NOTHING`,
          row.id,
          utcDay(row.completedAt),
          row.instance,
          row.teamId,
          row.channelId,
          row.requesterUserId,
          row.runId,
          row.mode,
          row.route,
          row.model,
          row.connection,
          row.estimateUsd,
        );
      }
      if (requests + steps > 0) this.notify(['costs']);
      return { requests };
    });
  }

  /**
   * Sums per group over the UTC days `from`..`to` (inclusive), computed by
   * query. Request sums and step sums are grouped separately and joined
   * on the group key.
   */
  async costSums(range: { from: string; to: string }, group: CostGroup): Promise<CostSums[]> {
    const columns = COST_GROUPS[group];
    const keyOf = (row: Row): string => columns.map((column) => String(row[column])).join('\u0000');
    const select = columns.join(', ');
    const merged = new Map<string, CostSums>();
    const entry = (row: Row): CostSums => {
      const key = keyOf(row);
      let sums = merged.get(key);
      if (sums === undefined) {
        sums = {
          key: Object.fromEntries(
            columns.map((column) => [column, row[column] === null ? null : row[column]]),
          ) as CostSums['key'],
          ...EMPTY_COST_SUMS,
        };
        merged.set(key, sums);
      }
      return sums;
    };
    for (const row of await this.all(
      `SELECT ${select}, COUNT(*) AS requests,
         SUM(CASE WHEN outcome = 'completed' THEN 1 ELSE 0 END) AS completed,
         SUM(CASE WHEN outcome = 'failed' THEN 1 ELSE 0 END) AS failed,
         SUM(CASE WHEN outcome = 'interrupted' THEN 1 ELSE 0 END) AS interrupted,
         COALESCE(SUM(input_tokens), 0) AS input_tokens,
         COALESCE(SUM(output_tokens), 0) AS output_tokens
       FROM provider_requests WHERE day BETWEEN ? AND ? GROUP BY ${select}`,
      range.from,
      range.to,
    )) {
      const sums = entry(row);
      sums.requests = Number(row.requests);
      sums.completedRequests = Number(row.completed);
      sums.failedRequests = Number(row.failed);
      sums.interruptedRequests = Number(row.interrupted);
      sums.inputTokens = Number(row.input_tokens);
      sums.outputTokens = Number(row.output_tokens);
    }
    for (const row of await this.all(
      `SELECT ${select}, COUNT(*) AS steps, COUNT(estimate_usd) AS priced_steps, COALESCE(SUM(estimate_usd),0) AS step_usd FROM agent_step_estimates WHERE day BETWEEN ? AND ? GROUP BY ${select}`,
      range.from,
      range.to,
    )) {
      const sums = entry(row);
      sums.steps = Number(row.steps);
      sums.pricedSteps = Number(row.priced_steps);
      sums.stepUsd = Number(row.step_usd);
    }
    return [...merged.values()];
  }

  async analyticsRows(filter: AnalyticsFilter): Promise<AnalyticsRows> {
    const where = (alias: string): string =>
      [
        `${alias}.mode = 'answer' AND ${alias}.day BETWEEN ? AND ?`,
        ...(filter.channel !== null
          ? [`${alias}.team_id = ? AND ${alias}.channel_id = ?`]
          : filter.includeTests
            ? []
            : [
                `NOT EXISTS (SELECT 1 FROM channels c WHERE c.team_id = ${alias}.team_id
                   AND c.channel_id = ${alias}.channel_id AND c.is_test = 1)`,
              ]),
      ].join(' AND ');
    const params = [
      filter.from,
      filter.to,
      ...(filter.channel === null ? [] : [filter.channel.teamId, filter.channel.channelId]),
    ];
    const text = (value: unknown): string | null => (value == null ? null : String(value));
    const channel = (row: Row) => ({ teamId: text(row.team_id), channelId: text(row.channel_id) });
    const model = (row: Row) => ({
      route: String(row.route),
      model: String(row.model),
      connection: String(row.connection),
    });
    const stepSums = (row: Row) => ({
      steps: Number(row.steps),
      pricedSteps: Number(row.priced_steps),
      usd: Number(row.usd),
    });
    const STEP_SUMS = `COUNT(*) AS steps, COUNT(s.estimate_usd) AS priced_steps,
      COALESCE(SUM(s.estimate_usd), 0) AS usd`;
    const runs = await this.all(
      `SELECT g.*, (SELECT MAX(r.root_ts) FROM provider_requests r WHERE r.run_id = g.run_id) AS root_ts
       FROM (SELECT p.run_id, MIN(p.day) AS first_day, MIN(p.completed_at) AS first_at,
               COUNT(*) AS calls, MIN(p.team_id) AS team_id, MIN(p.channel_id) AS channel_id
             FROM provider_requests p WHERE ${where('p')} AND p.run_id IS NOT NULL
             GROUP BY p.run_id) g`,
      ...params,
    );
    const runSteps = await this.all(
      `SELECT s.run_id, ${STEP_SUMS} FROM agent_step_estimates s WHERE ${where('s')}
       GROUP BY s.run_id`,
      ...params,
    );
    const models = await this.all(
      `SELECT p.route, p.model, p.connection, COUNT(*) AS calls,
         SUM(CASE WHEN p.outcome IN ('failed', 'interrupted') THEN 1 ELSE 0 END) AS not_completed,
         COUNT(DISTINCT p.run_id) AS runs, COALESCE(SUM(p.output_tokens), 0) AS output_tokens
       FROM provider_requests p WHERE ${where('p')} GROUP BY p.route, p.model, p.connection`,
      ...params,
    );
    const channels = await this.all(
      `SELECT p.team_id, p.channel_id, COUNT(DISTINCT p.day) AS active_days, MAX(p.day) AS last_day,
         COUNT(DISTINCT p.requester_user_id) AS requesters
       FROM provider_requests p WHERE ${where('p')} GROUP BY p.team_id, p.channel_id`,
      ...params,
    );
    const requesters = await this.get(
      `SELECT COUNT(*) AS n FROM (SELECT DISTINCT p.team_id, p.requester_user_id
         FROM provider_requests p WHERE ${where('p')} AND p.requester_user_id IS NOT NULL) d`,
      ...params,
    );
    const steps = await this.all(
      `SELECT s.day, s.team_id, s.channel_id, s.route, s.model, s.connection, ${STEP_SUMS}
       FROM agent_step_estimates s WHERE ${where('s')}
       GROUP BY s.day, s.team_id, s.channel_id, s.route, s.model, s.connection`,
      ...params,
    );
    const callTimes = await this.all(
      `SELECT p.route, p.model, p.connection, p.duration_ms FROM provider_requests p
       WHERE ${where('p')}`,
      ...params,
    );
    return {
      runs: runs.map((row) => ({
        runId: String(row.run_id),
        firstDay: String(row.first_day),
        firstAt: Number(row.first_at),
        calls: Number(row.calls),
        ...channel(row),
        rootTs: text(row.root_ts),
      })),
      runSteps: runSteps.map((row) => ({ runId: String(row.run_id), ...stepSums(row) })),
      models: models.map((row) => ({
        ...model(row),
        calls: Number(row.calls),
        notCompleted: Number(row.not_completed),
        runs: Number(row.runs),
        outputTokens: Number(row.output_tokens),
      })),
      channels: channels.map((row) => ({
        ...channel(row),
        activeDays: Number(row.active_days),
        lastDay: String(row.last_day),
        requesters: Number(row.requesters),
      })),
      requesters: Number(requesters?.n ?? 0),
      steps: steps.map((row) => ({
        day: String(row.day),
        ...channel(row),
        ...model(row),
        ...stepSums(row),
      })),
      callTimes: callTimes.map((row) => ({ ...model(row), durationMs: Number(row.duration_ms) })),
    };
  }

  /** Deletes ledger rows of UTC days older than `retentionDays`; audited when it deleted any. */
  async pruneCosts(retentionDays: number, now = Date.now()): Promise<{ requests: number }> {
    return this.transaction(async () => {
      const before = utcDay(now - retentionDays * 86_400_000);
      const requests = await this.run('DELETE FROM provider_requests WHERE day < ?', before);
      await this.run('DELETE FROM agent_step_estimates WHERE day < ?', before);
      await this.run('DELETE FROM cost_runs WHERE day < ?', before);
      if (requests > 0) {
        await this.audit('system', 'costs.prune', 'costs', { before, requests });
      }
      return { requests };
    });
  }

  async recordFeedback(vote: AnswerVote): Promise<void> {
    await this.run(
      `INSERT INTO answer_feedback (run_id, user_id, team_id, channel_id, root_ts, answer_ts, vote, updated_at, reason)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT (run_id, user_id) DO UPDATE SET vote = excluded.vote, updated_at = excluded.updated_at,
         reason = CASE WHEN excluded.vote = 'up' THEN NULL ELSE COALESCE(excluded.reason, answer_feedback.reason) END`,
      vote.runId,
      vote.userId,
      vote.teamId,
      vote.channelId,
      vote.rootTs,
      vote.answerTs,
      vote.vote,
      Date.now(),
      vote.reason ?? null,
    );
  }

  async answerFeedback(limit = 50): Promise<AnswerFeedback[]> {
    const rows = await this.all(
      `SELECT channel_id, root_ts, answer_ts, run_id,
         SUM(CASE WHEN vote = 'up' THEN 1 ELSE 0 END) AS up,
         SUM(CASE WHEN vote = 'down' THEN 1 ELSE 0 END) AS down,
         MAX(updated_at) AS last
       FROM answer_feedback GROUP BY channel_id, root_ts, answer_ts, run_id
       ORDER BY last DESC LIMIT ?`,
      limit,
    );
    const reasons = rows.length
      ? await this.all(
          `SELECT run_id, reason, COUNT(*) AS n FROM answer_feedback
           WHERE reason IS NOT NULL AND run_id IN (${rows.map(() => '?').join(', ')})
           GROUP BY run_id, reason ORDER BY n DESC, reason`,
          ...rows.map((row) => String(row.run_id)),
        )
      : [];
    const byRun = new Map<string, AnswerFeedback['reasons']>();
    for (const r of reasons) {
      const list = byRun.get(String(r.run_id)) ?? [];
      list.push({ reason: String(r.reason) as FeedbackReason, count: Number(r.n) });
      byRun.set(String(r.run_id), list);
    }
    return rows.map((row) => ({
      channelId: String(row.channel_id),
      rootTs: String(row.root_ts),
      answerTs: String(row.answer_ts),
      runId: String(row.run_id),
      up: Number(row.up),
      down: Number(row.down),
      lastAt: Number(row.last),
      reasons: byRun.get(String(row.run_id)) ?? [],
    }));
  }

  /** Deletes expired feedback grants, and with them unsent drafts. */
  async pruneFeedbackGrants(now = Date.now()): Promise<number> {
    return await this.run('DELETE FROM feedback_grants WHERE expires_at <= ?', now);
  }

  /** Written feedback reports of every workspace and channel, newest first. */
  async feedbackReports(limit = 50, offset = 0): Promise<FeedbackReport[]> {
    const rows = await this.all(
      `SELECT f.id, f.team_id, f.channel_id, f.thread_ts, f.user_id, f.body, f.created_at,
         c.name AS channel_name, c.is_test
       FROM feedback_reports f
       LEFT JOIN channels c ON c.team_id = f.team_id AND c.channel_id = f.channel_id
       ORDER BY f.created_at DESC, f.id LIMIT ? OFFSET ?`,
      limit,
      offset,
    );
    return rows.map((row) => ({
      id: String(row.id),
      teamId: String(row.team_id),
      channelId: String(row.channel_id),
      channelName: row.channel_name ? String(row.channel_name) : null,
      isTest: Number(row.is_test ?? 0) === 1,
      threadTs: row.thread_ts === null ? null : String(row.thread_ts),
      userId: String(row.user_id),
      text: String(row.body),
      createdAt: Number(row.created_at),
    }));
  }

  /** Deletes one report, audited without its text; false when the ID is unknown. */
  async deleteFeedbackReport(actor: string, id: string): Promise<boolean> {
    return await this.transaction(async () => {
      const removed = await this.run('DELETE FROM feedback_reports WHERE id = ?', id);
      if (removed === 0) return false;
      await this.audit(actor, 'feedback.delete', id);
      return true;
    });
  }

  /** Upstream attempts grouped by the route and connection that executed each one. */
  async costRequestsForRun(runId: string) {
    const rows = await this.all(
      `SELECT route, model, connection, COUNT(*) AS n FROM provider_requests WHERE run_id = ?
       GROUP BY route, model, connection ORDER BY route, model, connection`,
      runId,
    );
    return rows.map((row) => ({
      route: row.route,
      model: row.model,
      connection: row.connection,
      requests: Number(row.n),
    }));
  }

  /** Ledger health for the page: last row received, row counts, instances seen. */
  async costLedgerStatus(): Promise<CostLedgerStatus> {
    const requests = await this.get(
      'SELECT COUNT(*) AS n, MAX(received_at) AS last, MIN(day) AS first FROM provider_requests',
    );
    return {
      requestRows: Number(requests?.n ?? 0),
      lastReceivedAt: requests?.last == null ? null : Number(requests.last),
      firstDay: requests?.first == null ? null : String(requests.first),
      instances: (
        await this.all('SELECT DISTINCT instance FROM provider_requests ORDER BY instance')
      ).map((row) => String(row.instance)),
    };
  }

  // -- admin accounts, sessions, tokens ---------------------------------------

  async adminCount(): Promise<number> {
    return Number(
      (await this.get('SELECT COUNT(*) AS n FROM admin_users WHERE admin = 1'))?.n ?? 0,
    );
  }

  async adminByName(name: string): Promise<AdminUser | null> {
    const row = await this.get('SELECT * FROM admin_users WHERE name = ?', name);
    return row === undefined ? null : adminFromRow(row);
  }

  async adminById(id: number): Promise<AdminUser | null> {
    const row = await this.get('SELECT * FROM admin_users WHERE id = ?', id);
    return row === undefined ? null : adminFromRow(row);
  }

  async listAdmins(): Promise<AdminUser[]> {
    return (
      await this.all(
        'SELECT * FROM admin_users ORDER BY admin DESC, COALESCE(last_login_at, 0) DESC, name',
      )
    ).map(adminFromRow);
  }

  async ssoAccount(email: string): Promise<AdminUser> {
    const now = Date.now();
    await this.run(
      `INSERT INTO admin_users (name, password_hash, created_at, updated_at, admin)
       VALUES (?, '', ?, ?, 0) ON CONFLICT (name) DO NOTHING`,
      email,
      now,
      now,
    );
    return (await this.adminByName(email))!;
  }

  async setAdminRole(actor: string, id: number, admin: boolean): Promise<void> {
    await this.transaction(async () => {
      const account = await this.adminById(id);
      if (account === null) throw new StoreError('unknown account', 404);
      if (!account.sso) throw new StoreError('only single sign-on accounts can change role', 400);
      await this.run(
        'UPDATE admin_users SET admin = ?, updated_at = ? WHERE id = ?',
        admin ? 1 : 0,
        Date.now(),
        id,
      );
      await this.audit(actor, admin ? 'admin.grant' : 'admin.revoke', account.name);
    });
  }

  async createAdmin(actor: string, name: string, passwordHash: string): Promise<void> {
    await this.transaction(async () => {
      if ((await this.adminByName(name)) !== null)
        throw new StoreError('an admin with that name exists', 409);
      const now = Date.now();
      await this.run(
        'INSERT INTO admin_users (name, password_hash, created_at, updated_at) VALUES (?, ?, ?, ?)',
        name,
        passwordHash,
        now,
        now,
      );
      await this.audit(actor, 'admin.create', name);
    });
  }

  async setAdminPassword(actor: string, name: string, passwordHash: string): Promise<void> {
    await this.transaction(async () => {
      await this.run(
        'UPDATE admin_users SET password_hash = ?, updated_at = ? WHERE name = ?',
        passwordHash,
        Date.now(),
        name,
      );
      await this.run(
        'DELETE FROM sessions WHERE user_id = (SELECT id FROM admin_users WHERE name = ?)',
        name,
      );
      const changed = await this.get('SELECT id FROM admin_users WHERE name = ?', name);
      if (changed !== undefined && changed !== null) this.revoked({ adminId: Number(changed.id) });
      await this.audit(actor, 'admin.password', name);
    });
  }

  async setAdminDisabled(actor: string, id: number, disabled: boolean): Promise<void> {
    await this.transaction(async () => {
      const admin = await this.adminById(id);
      if (admin === null) throw new StoreError('unknown admin', 404);
      await this.run(
        'UPDATE admin_users SET disabled = ?, updated_at = ? WHERE id = ?',
        disabled ? 1 : 0,
        Date.now(),
        id,
      );
      if (disabled) {
        await this.run('DELETE FROM sessions WHERE user_id = ?', id);
        this.revoked({ adminId: id });
      }
      await this.audit(actor, disabled ? 'admin.disable' : 'admin.enable', admin.name);
    });
  }

  async recentLoginFailures(name: string, sinceMs: number): Promise<number> {
    return Number(
      (
        await this.get(
          'SELECT COUNT(*) AS n FROM login_failures WHERE name = ? AND at >= ?',
          name,
          sinceMs,
        )
      )?.n ?? 0,
    );
  }

  /** Records a (provisional) failed attempt; returns its row ID. */
  async recordLoginFailure(name: string): Promise<number> {
    const now = Date.now();
    await this.run('DELETE FROM login_failures WHERE at < ?', now - 24 * 3_600_000);
    const result = await this.get(
      `INSERT INTO login_failures (name, at) VALUES (?, ?) RETURNING ${this.database.loginFailureId} AS id`,
      name,
      now,
    );
    return Number(result?.id);
  }

  /** Withdraws a provisional failure after a successful sign-in. */
  async clearLoginFailure(id: number): Promise<void> {
    await this.run(`DELETE FROM login_failures WHERE ${this.database.loginFailureId} = ?`, id);
  }

  async createSession(id: string, userId: number, csrf: string, expiresAt: number): Promise<void> {
    await this.run('DELETE FROM sessions WHERE expires_at < ?', Date.now());
    await this.run('UPDATE admin_users SET last_login_at = ? WHERE id = ?', Date.now(), userId);
    await this.run(
      'INSERT INTO sessions (id, user_id, csrf, expires_at, updated_at) VALUES (?, ?, ?, ?, ?)',
      id,
      userId,
      csrf,
      expiresAt,
      Date.now(),
    );
  }

  async session(id: string): Promise<{ admin: AdminUser; csrf: string } | null> {
    const row = await this.get(
      `SELECT u.*, s.csrf FROM sessions s JOIN admin_users u ON u.id = s.user_id
       WHERE s.id = ? AND s.expires_at >= ? AND u.disabled = 0`,
      id,
      Date.now(),
    );
    return row === undefined ? null : { admin: adminFromRow(row), csrf: String(row.csrf) };
  }

  async deleteSession(id: string): Promise<void> {
    await this.run('DELETE FROM sessions WHERE id = ?', id);
    this.revoked({ sessionId: id });
  }

  async createApiToken(actor: string, name: string, hash: string): Promise<void> {
    await this.transaction(async () => {
      await this.run(
        'INSERT INTO api_tokens (name, hash, created_by, updated_at) VALUES (?, ?, ?, ?)',
        name,
        hash,
        actor,
        Date.now(),
      );
      await this.audit(actor, 'token.create', name);
    });
  }

  async apiTokenByHash(hash: string): Promise<{ id: number; name: string } | null> {
    const row = await this.get('SELECT id, name FROM api_tokens WHERE hash = ?', hash);
    return row === undefined ? null : { id: Number(row.id), name: String(row.name) };
  }

  async listApiTokens(): Promise<
    Array<{ id: number; name: string; createdBy: string; createdAt: number }>
  > {
    return (await this.all('SELECT * FROM api_tokens ORDER BY id')).map((row) => ({
      id: Number(row.id),
      name: String(row.name),
      createdBy: String(row.created_by),
      createdAt: Number(row.updated_at),
    }));
  }

  async deleteApiToken(actor: string, id: number): Promise<void> {
    await this.transaction(async () => {
      const row = await this.get('SELECT name FROM api_tokens WHERE id = ?', id);
      if (row === undefined) throw new StoreError('unknown token', 404);
      await this.run('DELETE FROM api_tokens WHERE id = ?', id);
      await this.audit(actor, 'token.delete', String(row.name));
    });
  }

  async saveOauthState(nonce: string, expiresAt: number): Promise<void> {
    await this.run('DELETE FROM oauth_states WHERE expires_at < ?', Date.now());
    await this.run(
      'INSERT INTO oauth_states (nonce, expires_at, updated_at) VALUES (?, ?, ?)',
      nonce,
      expiresAt,
      Date.now(),
    );
  }

  /** Single use: true once for a known, unexpired nonce. */
  async consumeOauthState(nonce: string): Promise<boolean> {
    const row = await this.get(
      'DELETE FROM oauth_states WHERE nonce = ? RETURNING expires_at',
      nonce,
    );
    return row !== undefined && Number(row.expires_at) >= Date.now();
  }

  async listAudit(limit: number): Promise<AuditEntry[]> {
    return (await this.all('SELECT * FROM audit ORDER BY id DESC LIMIT ?', limit)).map((row) => ({
      id: Number(row.id),
      at: Number(row.at),
      actor: String(row.actor),
      action: String(row.action),
      target: String(row.target),
      detail: JSON.parse(String(row.detail_json)) as unknown,
      configVersion: row.config_version === null ? null : Number(row.config_version),
    }));
  }

  // -- secret encryption (bot tokens: AAD = team ID; tool credentials: AAD = instance ID)

  private encryptToken(aad: string, token: string): string {
    const iv = randomBytes(12);
    const cipher = createCipheriv('aes-256-gcm', this.storeKey, iv);
    cipher.setAAD(Buffer.from(aad));
    const ciphertext = Buffer.concat([cipher.update(token, 'utf8'), cipher.final()]);
    return ['v1', iv, cipher.getAuthTag(), ciphertext]
      .map((part) => (typeof part === 'string' ? part : part.toString('base64')))
      .join(':');
  }

  private decryptToken(aad: string, stored: string): string {
    const [version, iv, tag, ciphertext] = stored.split(':');
    if (version !== 'v1' || iv === undefined || tag === undefined || ciphertext === undefined) {
      throw new StoreError('stored secret has an unknown format', 500);
    }
    const decipher = createDecipheriv('aes-256-gcm', this.storeKey, Buffer.from(iv, 'base64'));
    decipher.setAAD(Buffer.from(aad));
    decipher.setAuthTag(Buffer.from(tag, 'base64'));
    return Buffer.concat([
      decipher.update(Buffer.from(ciphertext, 'base64')),
      decipher.final(),
    ]).toString('utf8');
  }
}

type ModelTable = 'model_assignments' | 'coding_model_assignments' | 'planning_model_assignments';

const CHANNEL_MODEL_ROLES = [
  ['model', 'model_assignments'],
  ['codingModel', 'coding_model_assignments'],
  ['planningModel', 'planning_model_assignments'],
] as const satisfies ReadonlyArray<readonly [string, ModelTable]>;

/**
 * A new choice must be a valid key of the deployment allowlist (when one is
 * configured). Stored keys are never re-checked: a key the operator removes
 * later stays visible and falls back per run.
 */

function checkModelKey(key: string | null, allowed: readonly string[] | null): void {
  if (key === null) return;
  if (!validModelKey(key)) {
    throw new StoreError('the model key must match ^[a-z][a-z0-9-]{0,23}$ and not be "default"');
  }
  if (allowed === null) {
    throw new StoreError('this deployment has no model allowlist (MODEL_CATALOG)', 409);
  }
  if (!allowed.includes(key)) {
    throw new StoreError(`unknown model ${key}; choose one of ${allowed.join(', ')}`);
  }
}

function checkEffort(effort: string | null): asserts effort is ModelEffort | null {
  if (effort !== null && !isModelEffort(effort))
    throw new StoreError(`the effort must be one of ${MODEL_EFFORTS.join(', ')}`);
}

/** A prompt body value, normalized; a malformed one is a 400. */
function checkPrompt(value: unknown): string | null {
  try {
    return normalizeChannelPrompt(value);
  } catch (err) {
    if (err instanceof ChannelPromptError) throw new StoreError(err.message);
    throw err;
  }
}

function installationFromRow(row: Row): Installation {
  return {
    teamId: String(row.team_id),
    teamName: String(row.team_name),
    botUserId: String(row.bot_user_id),
    botId: String(row.bot_id),
    trustedBotSenders: (JSON.parse(String(row.trusted_bot_senders_json)) as TrustedBotSender[]).map(
      ({ botId, channelIds, allChannels }) =>
        allChannels === true ? { botId, channelIds, allChannels } : { botId, channelIds },
    ),
    scopes: String(row.scopes),
    installedBy: String(row.installed_by),
    installedAt: row.installed_at === null ? null : Number(row.installed_at),
  };
}

function channelFromRow(row: Row): Channel {
  return {
    teamId: String(row.team_id),
    channelId: String(row.channel_id),
    name: String(row.name),
    isPrivate: Number(row.is_private) === 1,
    enabled: Number(row.enabled) === 1,
    botMember: Number(row.bot_member) === 1,
    isTest: Number(row.is_test) === 1,
  };
}

/**
 * Tool instances with their workspace's installation: a Slack instance's
 * credential is the workspace's bot token, so its presence and version come
 * from the installation (a reinstall rotates the token and bumps the version).
 */
const TOOL_INSTANCE_SELECT = `SELECT t.*, i.bot_token_enc AS ws_token_enc,
  i.installed_at AS ws_installed_at
  FROM tool_instances t LEFT JOIN installations i ON i.team_id = t.team_id`;

function toolInstanceFromRow(row: Row): ToolInstance {
  const kind = String(row.kind) as ToolKind;
  const slack = kind === 'slack';
  return {
    id: String(row.id),
    teamId: String(row.team_id),
    kind,
    label: String(row.label),
    host: row.host === null ? null : String(row.host),
    settings: JSON.parse(String(row.settings_json)) as ToolSettings,
    hasCredential: slack
      ? row.ws_token_enc !== null && row.ws_token_enc !== undefined
      : row.credential_enc !== null,
    credentialVersion: slack
      ? row.ws_installed_at === null || row.ws_installed_at === undefined
        ? 0
        : Number(row.ws_installed_at)
      : Number(row.credential_ver),
    status: String(row.status) as ToolInstance['status'],
    note: row.note === null || row.note === undefined ? null : String(row.note),
    createdAt: Number(row.created_at),
    updatedAt: Number(row.updated_at),
  };
}

function toolStatusFromRow(row: Row): ToolStatus {
  return {
    instanceId: String(row.instance_id),
    state: String(row.state) as ToolInstanceState,
    detail: String(row.detail),
    toolsCount: row.tools_count === null ? null : Number(row.tools_count),
    credentialVersion: Number(row.credential_ver),
    reporter: String(row.reporter),
    reportedAt: Number(row.reported_at),
  };
}

/** Readiness details come from runtimes: printable text, bounded. */
export function sanitizeDetail(value: string): string {
  return toUSVString(
    value
      // eslint-disable-next-line no-control-regex -- control characters are what is stripped
      .replace(/[\u0000-\u001f\u007f-\u009f]+/g, ' ')
      .trim()
      .slice(0, MAX_STATUS_DETAIL_CHARS),
  );
}

function adminFromRow(row: Row): AdminUser {
  return {
    id: Number(row.id),
    name: String(row.name),
    passwordHash: String(row.password_hash),
    disabled: Number(row.disabled) === 1,
    admin: Number(row.admin) === 1,
    sso: String(row.name).includes('@'),
    lastLoginAt: row.last_login_at == null ? null : Number(row.last_login_at),
  };
}
