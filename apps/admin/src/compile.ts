/**
 * Compiles the admin tables into the configuration document the agent and the
 * adapter pull. The v2 authorization policy uses enabled-channel grants
 * (support-agent-app/src/authorization-policy.ts). The second section, `toolAssignments`,
 * lists per enabled channel the assigned tool instances with their non-secret
 * settings and readiness, its effective model key and its effective system
 * prompt. Bot tokens and tool credentials never enter the document.
 */

import { longestMcpDetail } from './mcp-readiness.js';
import { createHash } from 'node:crypto';
import {
  AuthorizationPolicyError,
  parseAuthorizationPolicy,
} from './generated/authorization-policy.js';
import {
  ATLASSIAN_READ_OPERATIONS,
  CHANNEL_NAME,
  kindNeedsProbe,
  MCP_KINDS,
  TOOL_KIND_CODES,
  TOOL_KINDS,
  type AssignedTool,
  type AtlassianSettings,
  type ChannelToolAssignment,
  type CloudflareSettings,
  type DatadogSettings,
  type ToolInstanceState,
  type ToolKind,
  type ToolSettings,
} from './generated/tool-kinds.js';

export interface TrustedBotSender {
  botId: string;
  channelIds: string[];
  allChannels?: true;
}

export interface InstallationRow {
  teamId: string;
  teamName: string;
  botUserId: string;
  botId: string;
  trustedBotSenders: TrustedBotSender[];
  /** Last OAuth install; a reinstall (new bot token) changes the document. */
  installedAt?: number | null;
}

export interface ChannelRow {
  teamId: string;
  channelId: string;
  enabled: boolean;
  name?: string;
}

export interface CompiledInstallation {
  teamId: string;
  teamName: string;
  botUserId: string;
  botId: string;
  trustedBotSenders: TrustedBotSender[];
  /** Consumers refetch the bot token when this changes. */
  installedAt: number | null;
}

/** A stored tool instance without its credential (the compiler never sees a secret). */
export interface ToolInstanceRow {
  id: string;
  teamId: string;
  kind: ToolKind;
  label: string;
  host: string | null;
  settings: ToolSettings;
  hasCredential: boolean;
  credentialVersion: number;
  status: 'enabled' | 'disabled';
  note?: string | null;
}

/** The latest readiness a runtime reported for an instance. */
export interface ToolStatusRow {
  instanceId: string;
  state: ToolInstanceState;
  detail: string;
  toolsCount: number | null;
  /** The credential version the runtime probed. */
  credentialVersion: number;
  reporter: string;
  reportedAt: number;
}

export interface ChannelToolRow {
  teamId: string;
  channelId: string;
  kind: ToolKind;
  instanceId: string;
}

/** An admin model choice: a channel's, or with `channelId` null the workspace default. */
export interface ModelAssignmentRow {
  teamId: string;
  channelId: string | null;
  modelKey: string;
}

export interface EffortAssignmentRow {
  teamId: string;
  channelId: string | null;
  effort: string;
}

/** a channel's saved "Automatic thread replies" choice. */
export interface ReplySettingRow {
  teamId: string;
  channelId: string;
  autoReplies: boolean;
}

/** An admin channel prompt: a channel's, or with `channelId` null the workspace default. */
export interface PromptAssignmentRow {
  teamId: string;
  channelId: string | null;
  text: string;
}

export interface CompileRows {
  mcpAssignments?: Map<string, NonNullable<ChannelToolAssignment['mcpServers']>> | undefined;
  installations: InstallationRow[];
  channels: ChannelRow[];
  toolInstances?: ToolInstanceRow[];
  toolStatuses?: ToolStatusRow[];
  channelTools?: ChannelToolRow[];
  modelAssignments?: ModelAssignmentRow[];
  codingModelAssignments?: ModelAssignmentRow[];
  planningModelAssignments?: ModelAssignmentRow[];
  effortAssignments?: EffortAssignmentRow[];
  promptAssignments?: PromptAssignmentRow[];
  /** channels that saved "Automatic thread replies" (absent: on). */
  replySettings?: ReplySettingRow[];
  newThreadChannels?: Array<{ teamId: string; channelId: string }>;
}

export interface CompiledDocument {
  version: number;
  hash: string;
  installations: CompiledInstallation[];
  authorizationPolicy: Record<string, unknown>;
  toolAssignments: ChannelToolAssignment[];
}

export class CompileError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'CompileError';
  }
}

export class CompiledDocumentSizeError extends CompileError {
  constructor(maxBytes: number) {
    super(`the complete compiled document exceeds ${maxBytes} bytes`);
  }
}

// The agent's admin-sync reader caps the full UTF-8 response at one MiB.
export function assertCompiledDocumentSize(json: string): void {
  const maxBytes = 1024 * 1024;
  if (Buffer.byteLength(json) > maxBytes) throw new CompiledDocumentSizeError(maxBytes);
}

// Limits of parseAuthorizationPolicy in the agent: exceeding them would produce
// a document the agent refuses, so the mutation is rejected here instead.
export const MAX_STATUS_DETAIL_CHARS = 200;
// After control stripping and Unicode normalization, a BMP scalar costs at most
// three UTF-8 bytes per code unit. Escaped quotes and backslashes cost two.
const maxProbeDetail = '\ufffd'.repeat(MAX_STATUS_DETAIL_CHARS);
const MAX_POLICY_BYTES = 65_536;
const MAX_BINDINGS = 256;

const MAX_ROLES = 64;

const TASK_ACTIONS = ['task.start', 'task.read', 'task.steer', 'task.cancel'];

/** The policy role of a channel without assigned tools. */
const BASE_ROLE = 'user';

/**
 * There is one kind of user; roles exist only to carry a channel's tool set
 * to the agent's `tool.use`/`mcp.use` check. One role is generated per distinct
 * set of assigned tool kinds: the base role `user` grants task actions
 * and skills only; a channel whose enabled assigned instances have kinds K
 * binds `user-<codes>`, which adds `tool.use` for exactly those kinds and
 * `mcp.use` for the MCP kinds among them. The agent's role pattern
 * (`[a-z][a-z0-9-]*`) rules out per-channel names such as `user@C…`.
 * Readiness never changes the policy, so a flapping probe cannot churn it.
 */
export function policyRoleName(kinds: readonly ToolKind[]): string {
  const ordered = TOOL_KINDS.filter((kind) => kinds.includes(kind));
  return ordered.length === 0
    ? BASE_ROLE
    : `${BASE_ROLE}-${ordered.map((kind) => TOOL_KIND_CODES[kind]).join('-')}`;
}

export function policyRole(kinds: readonly ToolKind[]): Record<string, unknown> {
  const ordered = TOOL_KINDS.filter((kind) => kinds.includes(kind));
  const mcp = ordered.filter((kind) => MCP_KINDS.includes(kind));
  const grants: Array<Record<string, unknown>> = [
    { actions: TASK_ACTIONS },
    { actions: ['skill.use'], resourceType: 'skill', resources: ['*'] },
  ];
  if (ordered.length > 0)
    grants.push({ actions: ['tool.use'], resourceType: 'tool', resources: ordered });
  if (mcp.length > 0) grants.push({ actions: ['mcp.use'], resourceType: 'mcp', resources: mcp });
  return { grants };
}

/**
 * The policy contract needs at least one binding. With nothing configured the
 * document binds a workspace ID Slack never issues, so every request still
 * falls through to the default deny.
 */
export const DENY_ALL_BINDING = {
  workspace: 'T0',
  channels: ['C0'],
  roles: [BASE_ROLE],
};

/** Readiness detail of a stored web search row of the retired provider shape. */
export const LEGACY_WEB_SEARCH_DETAIL = 'legacy search-provider instance: delete and recreate it';

/**
 * A `webSearch` row with a credential or any settings key predates the
 * credential-free kind (search runs within the selected model provider). Stored rows are
 * not re-validated, so such a row is never ready: no migration, fail closed.
 */
export function isLegacyWebSearch(
  instance: Pick<ToolInstanceRow, 'kind' | 'hasCredential' | 'settings'>,
): boolean {
  return (
    instance.kind === 'webSearch' &&
    (instance.hasCredential ||
      (instance.settings !== null &&
        typeof instance.settings === 'object' &&
        Object.keys(instance.settings).length > 0))
  );
}

/**
 * Readiness of one instance as the document and the UI show it: kinds
 * without a runtime probe are ready when enabled; the others need a
 * credential and a `ready` report for the current credential version.
 */
export function toolReadiness(
  instance: Pick<
    ToolInstanceRow,
    'kind' | 'hasCredential' | 'credentialVersion' | 'status' | 'settings'
  >,
  status: Pick<ToolStatusRow, 'state' | 'detail' | 'credentialVersion'> | undefined,
): { ready: boolean; detail: string | null } {
  if (instance.status !== 'enabled') return { ready: false, detail: 'instance disabled' };
  if (isLegacyWebSearch(instance)) return { ready: false, detail: LEGACY_WEB_SEARCH_DETAIL };
  if (!kindNeedsProbe(instance.kind)) return { ready: true, detail: null };
  if (!instance.hasCredential) return { ready: false, detail: 'no credential' };
  if (status === undefined || status.credentialVersion !== instance.credentialVersion)
    return { ready: false, detail: 'waiting for runtime readiness' };
  if (status.state === 'ready') return { ready: true, detail: null };
  return { ready: false, detail: status.detail || status.state };
}

function assignedTool(instance: ToolInstanceRow, status: ToolStatusRow | undefined): AssignedTool {
  const { ready, detail } = toolReadiness(instance, status);
  const tool: AssignedTool = {
    kind: instance.kind,
    instanceId: instance.id,
    label: instance.label,
    credentialVersion: instance.credentialVersion,
    ready,
    detail,
  };
  // Only the non-secret settings the runner needs: never a cloud ID, email,
  // endpoint or toolset list (those stay with the runtimes).
  switch (instance.kind) {
    case 'gitlab':
      tool.host = instance.host ?? '';
      break;
    case 'atlassian': {
      const operations = (instance.settings as AtlassianSettings).operations;
      tool.operations = [...(operations ?? ATLASSIAN_READ_OPERATIONS)].sort();
      break;
    }
    case 'datadog':
      tool.denyTools = [...(instance.settings as DatadogSettings).denyTools];
      break;
    case 'cloudflare': {
      const settings = instance.settings as CloudflareSettings;
      tool.accountId = settings.accountId;
      tool.zones = settings.zones === null ? null : [...settings.zones];
      break;
    }
    default:
      break;
  }
  if (instance.note) tool.note = instance.note;
  return tool;
}

export function compileDocument(version: number, rows: CompileRows): CompiledDocument {
  const paired = [...rows.installations].sort((a, b) => a.teamId.localeCompare(b.teamId));
  const teams = new Set(paired.map((row) => row.teamId));
  const enabledChannels = rows.channels
    .filter((row) => row.enabled && teams.has(row.teamId))
    .sort((a, b) => a.teamId.localeCompare(b.teamId) || a.channelId.localeCompare(b.channelId));
  const enabled = new Set(enabledChannels.map((row) => `${row.teamId}/${row.channelId}`));

  // Tool assignments per enabled channel: enabled instances of the channel's
  // own workspace only, in TOOL_KINDS order.
  const instances = new Map((rows.toolInstances ?? []).map((row) => [row.id, row]));
  const statuses = new Map((rows.toolStatuses ?? []).map((row) => [row.instanceId, row]));
  // Channel choice, else workspace default, else null (deployment default).
  // Keys are stored as chosen: one the operator later removed from
  // MODEL_CATALOG still compiles, and the agent refuses new work until it is corrected.
  const models = new Map(
    (rows.modelAssignments ?? []).map((row) => [
      row.channelId === null ? row.teamId : `${row.teamId}/${row.channelId}`,
      row.modelKey,
    ]),
  );
  const codingModels = new Map(
    (rows.codingModelAssignments ?? []).map((row) => [
      row.channelId === null ? row.teamId : `${row.teamId}/${row.channelId}`,
      row.modelKey,
    ]),
  );
  const planningModels = new Map(
    (rows.planningModelAssignments ?? []).map((row) => [
      row.channelId === null ? row.teamId : `${row.teamId}/${row.channelId}`,
      row.modelKey,
    ]),
  );
  const efforts = new Map(
    (rows.effortAssignments ?? []).map((row) => [
      row.channelId === null ? row.teamId : `${row.teamId}/${row.channelId}`,
      row.effort,
    ]),
  );
  // Workspace and channel prompts are both sent, workspace first.
  const prompts = new Map(
    (rows.promptAssignments ?? []).map((row) => [
      row.channelId === null ? row.teamId : `${row.teamId}/${row.channelId}`,
      row.text,
    ]),
  );
  const replies = new Map(
    (rows.replySettings ?? []).map((row) => [`${row.teamId}/${row.channelId}`, row.autoReplies]),
  );
  const newThreads = new Set(
    (rows.newThreadChannels ?? []).map((row) => `${row.teamId}/${row.channelId}`),
  );
  const assigned = new Map<string, ToolInstanceRow[]>();
  for (const row of rows.channelTools ?? []) {
    const key = `${row.teamId}/${row.channelId}`;
    const instance = instances.get(row.instanceId);
    if (!enabled.has(key) || instance === undefined) continue;
    if (instance.status !== 'enabled' || instance.teamId !== row.teamId) continue;
    if (instance.kind !== row.kind) continue;
    assigned.set(key, [...(assigned.get(key) ?? []), instance]);
  }
  const kindOrder = (kind: ToolKind): number => TOOL_KINDS.indexOf(kind);
  const toolAssignments: ChannelToolAssignment[] = enabledChannels.map((row) => {
    const key = `${row.teamId}/${row.channelId}`;
    const tools = [...(assigned.get(key) ?? [])]
      .sort((a, b) => kindOrder(a.kind) - kindOrder(b.kind))
      .map((instance) => assignedTool(instance, statuses.get(instance.id)));
    const planningKey = planningModels.get(key) ?? planningModels.get(row.teamId);
    return {
      teamId: row.teamId,
      channelId: row.channelId,
      channelName: row.name && CHANNEL_NAME.test(row.name) ? row.name : null,
      modelKey: models.get(key) ?? models.get(row.teamId) ?? null,
      codingModelKey: codingModels.get(key) ?? codingModels.get(row.teamId) ?? null,
      effort: efforts.get(key) ?? efforts.get(row.teamId) ?? null,
      workspacePrompt: prompts.get(row.teamId) ?? null,
      systemPrompt: prompts.get(key) ?? null,
      autoReplies: replies.get(key) ?? true,
      newThreads: newThreads.has(key),
      tools,
      ...(planningKey ? { planningModelKey: planningKey } : {}),
      ...(rows.mcpAssignments?.get(key)?.length
        ? { mcpServers: rows.mcpAssignments.get(key)! }
        : {}),
    };
  });
  const channelKinds = new Map(
    toolAssignments.map((row) => [
      `${row.teamId}/${row.channelId}`,
      row.tools.map((tool) => tool.kind),
    ]),
  );

  const bindings: Array<Record<string, unknown>> = [];
  const roles: Record<string, Record<string, unknown>> = { [BASE_ROLE]: policyRole([]) };
  const bindRole = (key: string): string => {
    const kinds = channelKinds.get(key) ?? [];
    const name = policyRoleName(kinds);
    roles[name] ??= policyRole(kinds);
    return name;
  };
  for (const key of [...enabled].sort()) {
    const [workspace, channel] = key.split('/') as [string, string];
    const bound = [bindRole(key)];
    for (const server of rows.mcpAssignments?.get(key) ?? []) {
      const role = `mcp-${server.id}`;
      roles[role] ??= {
        grants: [{ actions: ['mcp.use'], resourceType: 'mcp', resources: [server.id] }],
      };
      bound.push(role);
    }
    bindings.push({ workspace, channels: [channel], roles: bound });
  }
  if (bindings.length > MAX_BINDINGS) {
    throw new CompileError(
      `the configuration needs ${bindings.length} policy bindings; the agent accepts at most ${MAX_BINDINGS}`,
    );
  }
  const roleCount = Object.keys(roles).length;
  if (roleCount > MAX_ROLES) {
    throw new CompileError(
      `the configuration needs ${roleCount} policy roles (one policy role per distinct set of assigned tool kinds); the agent accepts at most ${MAX_ROLES}. Use fewer distinct tool combinations across channels.`,
    );
  }
  const sortedRoles = Object.fromEntries(
    Object.keys(roles)
      .sort()
      .map((name) => [name, roles[name]]),
  );
  const authorizationPolicy = {
    version: 2,
    policyId: `admin-v${version}`,
    defaults: { decision: 'deny' },
    roles: sortedRoles,
    bindings: bindings.length > 0 ? bindings : [DENY_ALL_BINDING],
  };
  const hasMcp = toolAssignments.some((channel) => channel.mcpServers?.length);
  const maxVersion = Number.MAX_SAFE_INTEGER;
  const admissionPolicy = hasMcp
    ? { ...authorizationPolicy, policyId: `admin-v${maxVersion}` }
    : authorizationPolicy;
  if (Buffer.byteLength(JSON.stringify(admissionPolicy)) > MAX_POLICY_BYTES) {
    throw new CompileError(`the compiled policy exceeds ${MAX_POLICY_BYTES} bytes`);
  }
  // The agent's own parser (a generated verbatim copy): a document the agent would
  // refuse is never stored, so the mutation that produced it rolls back.
  try {
    parseAuthorizationPolicy(JSON.stringify(authorizationPolicy));
  } catch (err) {
    if (err instanceof AuthorizationPolicyError) {
      throw new CompileError(`the agent would refuse the compiled policy: ${err.message}`);
    }
    throw err;
  }
  const installations: CompiledInstallation[] = paired.map((row) => ({
    teamId: row.teamId,
    teamName: row.teamName,
    botUserId: row.botUserId,
    botId: row.botId,
    trustedBotSenders: row.trustedBotSenders,
    installedAt: row.installedAt ?? null,
  }));
  const body = {
    version,
    installations,
    authorizationPolicy,
    toolAssignments,
  };
  const candidate = { ...body, hash: documentHash(body) };
  if (hasMcp) {
    const largest = {
      ...candidate,
      version: maxVersion,
      authorizationPolicy: admissionPolicy,
      toolAssignments: toolAssignments.map((channel) => ({
        ...channel,
        tools: channel.tools.map((tool) =>
          kindNeedsProbe(tool.kind) ? { ...tool, ready: false, detail: maxProbeDetail } : tool,
        ),
        mcpServers: channel.mcpServers?.map((server) => ({
          ...server,
          ready: false,
          detail: longestMcpDetail,
        })),
      })),
    };
    assertCompiledDocumentSize(JSON.stringify(largest));
  }
  return candidate;
}

/**
 * Content hash of everything but the version, so a no-op mutation keeps the
 * document; tool assignments (including readiness) are part of the content.
 */
export function contentHash(document: {
  installations: CompiledInstallation[];
  authorizationPolicy: Record<string, unknown>;
  toolAssignments?: ChannelToolAssignment[];
}): string {
  const policy = { ...document.authorizationPolicy, policyId: undefined };
  return sha256(
    JSON.stringify({
      installations: document.installations,
      policy,
      toolAssignments: document.toolAssignments ?? [],
    }),
  );
}

function documentHash(body: {
  version: number;
  installations: CompiledInstallation[];
  authorizationPolicy: Record<string, unknown>;
  toolAssignments: ChannelToolAssignment[];
}): string {
  return sha256(JSON.stringify(body));
}

function sha256(value: string): string {
  return createHash('sha256').update(value).digest('hex');
}
