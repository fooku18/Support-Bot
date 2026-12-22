import { hasInventory, inventoryNames } from './mcp-reviewed.js';
import { MCP_CAPACITY_DETAIL, readinessMessage } from './mcp-readiness.js';
import { createHash, randomBytes } from 'node:crypto';
import type { Row } from './database.js';
import {
  approvedTools,
  bearerValue,
  clientIdValue,
  clientSecretValue,
  endpointUrl,
  exactNames,
  mcpText,
  parseMcpStatus,
  tokenUrl,
  whenToUseTexts,
} from './mcp-data.js';
import {
  MCP_CHANNEL_LIMIT,
  MCP_CHANNEL_SCHEMA_BYTES,
  MCP_SERVER_ID,
  MCP_SLUG,
  type AssignedMcpServer,
  type McpServerConfig,
  type McpServerStatus,
} from './generated/mcp-servers.js';
import { StoreError, type AdminStore } from './store.js';

/** How the runtime authenticates; the secret part is never read back. */
export type McpAuth =
  { kind: 'bearer' } | { kind: 'client_credentials'; tokenUrl: string; clientId: string };
type AuthKind = McpAuth['kind'];
const AUTH_FIELDS: Record<AuthKind, string[]> = {
  bearer: ['token'],
  client_credentials: ['tokenUrl', 'clientId', 'clientSecret'],
};

function auth(row: Row): McpAuth {
  return row.auth_kind === 'client_credentials'
    ? { kind: row.auth_kind, tokenUrl: String(row.token_url), clientId: String(row.client_id) }
    : { kind: 'bearer' };
}

/** A client secret has its own AAD, so it never decrypts as a Bearer. */
function credentialAad(kind: AuthKind, teamId: string, id: string) {
  return `mcp:${kind === 'bearer' ? 'bearer' : 'client-secret'}:${teamId}:${id}`;
}

/** A server with the settings only this service uses. */
export interface McpServer extends McpServerConfig {
  giveToNewChannels: boolean;
  /** Members of a channel add and remove the server there, not only admins. */
  membersCanAssign: boolean;
  whenToUse: Record<string, string>;
}

function config(row: Row): McpServer {
  return {
    id: String(row.id),
    teamId: String(row.team_id),
    slug: String(row.slug),
    label: String(row.label),
    endpoint: String(row.endpoint),
    mode: row.mode as McpServerConfig['mode'],
    allowed: JSON.parse(String(row.allowed_json)),
    denied: JSON.parse(String(row.denied_json)),
    endpointRevision: Number(row.endpoint_revision),
    grantGeneration: Number(row.grant_generation),
    configRevision: Number(row.config_revision),
    giveToNewChannels: Number(row.give_to_new_channels) === 1,
    membersCanAssign: Number(row.members_can_assign) === 1,
    whenToUse: JSON.parse(String(row.when_to_use_json)),
  };
}

function switchValue(
  body: Record<string, unknown>,
  name: 'giveToNewChannels' | 'membersCanAssign',
  current: boolean,
): boolean {
  const value = body[name] === undefined ? current : body[name];
  if (typeof value !== 'boolean') throw new StoreError(`${name} must be a boolean`);
  return value;
}

function sameServers(a: string[], b: string[]): boolean {
  return a.length === b.length && a.every((id) => b.includes(id));
}

function assignmentFingerprint(...parts: unknown[]): string {
  return createHash('sha256').update(JSON.stringify(parts)).digest('hex');
}

function status(row: Row): McpServerStatus | null {
  if (!row.report_json) return null;
  const { configRevision, ready, detail, checks, inventory } = JSON.parse(String(row.report_json));
  return parseMcpStatus({ configRevision, ready, detail, checks, inventory });
}

function fields(body: Record<string, unknown>, allowed: string[]) {
  if (Object.keys(body).some((k) => !allowed.includes(k)))
    throw new StoreError('unsupported MCP server field');
}

export class McpServerStore {
  constructor(
    private readonly db: AdminStore,
    private readonly encrypt: (aad: string, token: string) => string,
    private readonly decrypt: (aad: string, value: string) => string,
    private readonly checkPolicy: () => Promise<void>,
  ) {}

  async enabled(): Promise<boolean> {
    return (await this.db.get('SELECT enabled FROM mcp_settings WHERE id = 1'))?.enabled === 1;
  }

  async switch(actor: string, enabled: unknown) {
    if (typeof enabled !== 'boolean') throw new StoreError('enabled must be a boolean');
    return (
      await this.db.mutate(actor, 'mcp.switch', 'deployment', { enabled }, () =>
        this.db.run('UPDATE mcp_settings SET enabled = ? WHERE id = 1', Number(enabled)),
      )
    ).document;
  }

  async list(teamId?: string) {
    const rows =
      teamId === undefined
        ? await this.db.all('SELECT * FROM mcp_servers ORDER BY id')
        : await this.db.all('SELECT * FROM mcp_servers WHERE team_id = ? ORDER BY slug', teamId);
    return rows.map(config);
  }

  private async server(teamId: string, id: string) {
    const row = await this.db.get(
      'SELECT * FROM mcp_servers WHERE id = ? AND team_id = ?',
      id,
      teamId,
    );
    if (!row) throw new StoreError('MCP server not found', 404);
    return config(row);
  }

  async detail(teamId: string, id: string) {
    return this.db.transaction(async () => ({
      server: await this.server(teamId, id),
      auth: await this.auth(id),
      reviewedNames: JSON.parse(
        String(
          (
            await this.db.get(
              `SELECT r.names_json FROM mcp_reviewed_inventory r JOIN mcp_servers s ON s.id=r.server_id
          WHERE s.id=? AND s.endpoint_revision=r.endpoint_revision`,
              id,
            )
          )?.names_json ?? 'null',
        ),
      ) as string[] | null,
      status: status(
        (await this.db.get('SELECT report_json FROM mcp_server_status WHERE server_id = ?', id)) ??
          {},
      ),
      channels: (
        await this.db.all(
          'SELECT channel_id FROM channel_mcp_servers WHERE server_id = ? ORDER BY channel_id',
          id,
        )
      ).map((r) => String(r.channel_id)),
    }));
  }

  private async auth(id: string) {
    return auth(
      (await this.db.get(
        'SELECT auth_kind,token_url,client_id FROM mcp_server_credentials WHERE server_id = ?',
        id,
      )) ?? {},
    );
  }

  private async saveCredential(
    server: Pick<McpServerConfig, 'id' | 'teamId'>,
    access: McpAuth,
    secret: string,
  ) {
    const client = access.kind === 'client_credentials' ? access : null;
    await this.db.run(
      `INSERT INTO mcp_server_credentials (server_id,bearer_enc,auth_kind,token_url,client_id) VALUES (?,?,?,?,?)
       ON CONFLICT(server_id) DO UPDATE SET bearer_enc=excluded.bearer_enc,auth_kind=excluded.auth_kind,
       token_url=excluded.token_url,client_id=excluded.client_id`,
      server.id,
      this.encrypt(credentialAad(access.kind, server.teamId, server.id), secret),
      access.kind,
      client?.tokenUrl ?? null,
      client?.clientId ?? null,
    );
  }

  async create(actor: string, teamId: string, body: Record<string, unknown>) {
    const kind = body.authKind ?? 'bearer';
    if (kind !== 'bearer' && kind !== 'client_credentials')
      throw new StoreError('authKind must be bearer or client_credentials');
    fields(body, [
      'slug',
      'label',
      'endpoint',
      'giveToNewChannels',
      'membersCanAssign',
      'authKind',
      ...AUTH_FIELDS[kind],
    ]);
    if (typeof body.slug !== 'string' || !MCP_SLUG.test(body.slug))
      throw new StoreError('invalid server slug');
    const slug = body.slug,
      label = mcpText(body.label, 'label', 80),
      endpoint = endpointUrl(body.endpoint),
      access: McpAuth =
        kind === 'bearer'
          ? { kind }
          : {
              kind,
              tokenUrl: tokenUrl(body.tokenUrl, endpoint),
              clientId: clientIdValue(body.clientId),
            },
      secret = kind === 'bearer' ? bearerValue(body.token) : clientSecretValue(body.clientSecret),
      giveToNewChannels = switchValue(body, 'giveToNewChannels', false),
      membersCanAssign = switchValue(body, 'membersCanAssign', false);
    const id = randomBytes(12).toString('hex');
    return (
      await this.db.mutate(actor, 'mcp.create', id, { teamId, slug }, async () => {
        if (!(await this.db.get('SELECT team_id FROM installations WHERE team_id = ?', teamId)))
          throw new StoreError('workspace not found', 404);
        if (
          await this.db.get(
            'SELECT id FROM mcp_servers WHERE team_id = ? AND slug = ?',
            teamId,
            slug,
          )
        )
          throw new StoreError('server slug already exists', 409);
        const now = Date.now();
        await this.db.run(
          `INSERT INTO mcp_servers (id,team_id,slug,label,endpoint,mode,allowed_json,denied_json,
        endpoint_revision,grant_generation,config_revision,give_to_new_channels,members_can_assign,
        created_at,updated_at,created_by,updated_by)
        VALUES (?,?,?,?,?,'custom','[]','[]',1,1,1,?,?,?,?,?,?)`,
          id,
          teamId,
          slug,
          label,
          endpoint,
          Number(giveToNewChannels),
          Number(membersCanAssign),
          now,
          now,
          actor,
          actor,
        );
        await this.saveCredential({ id, teamId }, access, secret);
        return this.server(teamId, id);
      })
    ).result;
  }

  private async setReviewedNames(
    id: string,
    endpointRevision: number,
    names: string[],
    permissionSave: boolean,
  ) {
    // Discovery seeds each endpoint once. Only an explicit permission Save advances that baseline.
    await this.db.run(
      `INSERT INTO mcp_reviewed_inventory(server_id,endpoint_revision,names_json) VALUES (?,?,?)
       ON CONFLICT(server_id) DO UPDATE SET endpoint_revision=excluded.endpoint_revision,names_json=excluded.names_json
       WHERE mcp_reviewed_inventory.endpoint_revision <> excluded.endpoint_revision OR ?=1`,
      id,
      endpointRevision,
      JSON.stringify(names),
      Number(permissionSave),
    );
  }

  async update(
    actor: string,
    teamId: string,
    id: string,
    body: Record<string, unknown>,
    displayedNames?: string[],
  ) {
    fields(body, [
      'label',
      'endpoint',
      ...Object.values(AUTH_FIELDS).flat(),
      'expectedConfigRevision',
      'expectedEndpointRevision',
      'mode',
      'allowed',
      'denied',
      'giveToNewChannels',
      'membersCanAssign',
      'whenToUse',
    ]);
    const detail: Record<string, unknown> = { teamId, fields: Object.keys(body) };
    return (
      await this.db.mutate(actor, 'mcp.update', id, detail, async () => {
        const current = await this.server(teamId, id);
        if (body.expectedConfigRevision !== current.configRevision)
          throw new StoreError('stale or missing expected configuration revision', 409);
        const access = await this.auth(id);
        if (
          Object.entries(AUTH_FIELDS).some(
            ([kind, names]) =>
              kind !== access.kind && names.some((name) => body[name] !== undefined),
          )
        )
          throw new StoreError(
            `this server authenticates with ${access.kind === 'bearer' ? 'a Bearer token' : 'client credentials'}`,
          );
        const given = access.kind === 'bearer' ? body.token : body.clientSecret;
        const secret =
          given === undefined
            ? undefined
            : access.kind === 'bearer'
              ? bearerValue(given)
              : clientSecretValue(given);
        const permissions = ['mode', 'allowed', 'denied'].some((k) => Object.hasOwn(body, k));
        if (
          (secret !== undefined || permissions) &&
          body.expectedEndpointRevision !== current.endpointRevision
        )
          throw new StoreError('stale or missing expected endpoint revision', 409);
        const endpoint =
          body.endpoint === undefined ? current.endpoint : endpointUrl(body.endpoint);
        const moved = endpoint !== current.endpoint;
        const label = body.label === undefined ? current.label : mcpText(body.label, 'label', 80);
        const giveToNewChannels = switchValue(body, 'giveToNewChannels', current.giveToNewChannels);
        const membersCanAssign = switchValue(body, 'membersCanAssign', current.membersCanAssign);
        const whenToUse =
          body.whenToUse === undefined ? current.whenToUse : whenToUseTexts(body.whenToUse);
        // The runtime has no use for the switches and takes new texts as they are, so a
        // change of these alone keeps the revision and with it the last check.
        const unchecked = ['giveToNewChannels', 'membersCanAssign', 'whenToUse'];
        const uncheckedOnly =
          unchecked.some((k) => body[k] !== undefined) &&
          Object.keys(body).every((k) => unchecked.includes(k) || k.startsWith('expected'));
        const next: McpAuth =
          access.kind === 'bearer'
            ? access
            : {
                kind: access.kind,
                tokenUrl: tokenUrl(body.tokenUrl ?? access.tokenUrl, endpoint),
                clientId: clientIdValue(body.clientId ?? access.clientId),
              };
        // A stored secret never goes to a new destination or with another identity.
        if (secret === undefined && (moved || JSON.stringify(next) !== JSON.stringify(access)))
          throw new StoreError(
            access.kind === 'bearer'
              ? 're-enter the Bearer token for the new endpoint'
              : 're-enter the client secret for a new endpoint, token URL or client ID',
          );
        let { mode, allowed, denied } = current;
        if (moved) {
          mode = 'custom';
          allowed = [];
          denied = [];
        } else if (permissions) {
          if (body.mode !== 'auto' && body.mode !== 'custom')
            throw new StoreError('permissions require a mode');
          mode = body.mode;
          const inventory = (await this.detail(teamId, id)).status?.inventory ?? [];
          allowed = approvedTools(body.allowed ?? [], inventory);
          denied = exactNames(body.denied ?? []);
          if ((mode === 'auto' && allowed.length) || (mode === 'custom' && denied.length))
            throw new StoreError('tool selection does not match mode');
          const names = new Set(allowed.map((tool) => tool.name));
          const nameBlocked = inventory
            .filter((tool) => tool.classification === 'name_blocked' && names.has(tool.name))
            .map((tool) => tool.name);
          if (nameBlocked.length) detail.nameBlockedAllowed = nameBlocked.sort();
        }
        const changedGrant =
          moved ||
          secret !== undefined ||
          current.mode !== mode ||
          JSON.stringify(current.allowed) !== JSON.stringify(allowed) ||
          JSON.stringify(current.denied) !== JSON.stringify(denied);
        if (secret !== undefined) await this.saveCredential(current, next, secret);
        await this.db.run(
          `UPDATE mcp_servers SET label=?,endpoint=?,mode=?,allowed_json=?,denied_json=?,give_to_new_channels=?,members_can_assign=?,when_to_use_json=?,
        endpoint_revision=endpoint_revision+?,grant_generation=grant_generation+?,config_revision=config_revision+?,updated_at=?,updated_by=? WHERE id=?`,
          label,
          endpoint,
          mode,
          JSON.stringify(allowed),
          JSON.stringify(denied),
          Number(giveToNewChannels),
          Number(membersCanAssign),
          JSON.stringify(moved ? {} : whenToUse),
          Number(moved),
          Number(changedGrant),
          Number(!uncheckedOnly),
          Date.now(),
          actor,
          id,
        );
        // The old inventory is still useful for reviewing permissions at the same endpoint.
        // Its revision fences readiness until discovery confirms the new configuration.
        if (moved || secret !== undefined)
          await this.db.run('DELETE FROM mcp_server_status WHERE server_id = ?', id);
        if (moved) await this.db.run('DELETE FROM mcp_reviewed_inventory WHERE server_id=?', id);
        else if (permissions && displayedNames)
          await this.setReviewedNames(id, current.endpointRevision, displayedNames, true);
        if (changedGrant) await this.refreshBlockedOnServerChannels(id);
        await this.checkPolicy();
        return this.server(teamId, id);
      })
    ).result;
  }

  async remove(actor: string, teamId: string, id: string, expectedConfigRevision: unknown) {
    await this.db.mutate(actor, 'mcp.delete', id, { teamId }, async () => {
      const { server, channels } = await this.detail(teamId, id);
      if (expectedConfigRevision !== server.configRevision)
        throw new StoreError('stale or missing expected configuration revision', 409);
      if (channels.length)
        throw new StoreError(
          `switch the server off in these channels first: ${channels.join(', ')}`,
          409,
        );
      await this.db.run('DELETE FROM mcp_servers WHERE id = ?', id);
    });
  }

  async assignments(teamId: string, channelId: string) {
    if (!(await this.db.channel(teamId, channelId))) throw new StoreError('channel not found', 404);
    return (
      await this.db.all(
        'SELECT server_id FROM channel_mcp_servers WHERE team_id=? AND channel_id=? ORDER BY server_id',
        teamId,
        channelId,
      )
    ).map((r) => String(r.server_id));
  }

  async assignedChannels(teamId: string) {
    return (
      await this.db.all(
        'SELECT DISTINCT channel_id FROM channel_mcp_servers WHERE team_id=? ORDER BY channel_id',
        teamId,
      )
    ).map((r) => String(r.channel_id));
  }

  async assignmentView(teamId: string, channelId: string) {
    const serverIds = await this.assignments(teamId, channelId);
    return { serverIds, fingerprint: assignmentFingerprint(teamId, channelId, serverIds) };
  }

  /**
   * What a member's Save makes of a channel's servers: the posted choice for the servers
   * members can add, the current assignment for all others. The fingerprint also covers
   * which servers those are, so one opened after the page was shown is not taken as unticked.
   */
  async memberSelection(teamId: string, channelId: string, posted: string[]) {
    const serverIds = await this.assignments(teamId, channelId);
    const open = (await this.list(teamId)).filter((s) => s.membersCanAssign).map((s) => s.id);
    const ids = [
      ...serverIds.filter((id) => !open.includes(id)),
      ...posted.filter((id) => open.includes(id)),
    ];
    return {
      serverIds,
      ids,
      changed: !sameServers(ids, serverIds),
      fingerprint: assignmentFingerprint(teamId, channelId, serverIds, open),
    };
  }

  async assign(
    actor: string,
    teamId: string,
    channelId: string,
    ids: unknown,
    fingerprint: unknown,
  ) {
    return (await this.db.setChannelTools(actor, teamId, channelId, {}, { ids, fingerprint }))
      .document;
  }

  /** Called inside the channel Save transaction, before either selection is written. */
  async assignmentChange(teamId: string, channelId: string, ids: unknown, fingerprint: unknown) {
    if (
      !Array.isArray(ids) ||
      !ids.every((id): id is string => typeof id === 'string' && MCP_SERVER_ID.test(id)) ||
      new Set(ids).size !== ids.length
    )
      throw new StoreError('invalid server selection');
    if (ids.length > MCP_CHANNEL_LIMIT) throw new StoreError('channel exceeds 16 MCP servers', 409);
    const current = await this.assignmentView(teamId, channelId);
    if (fingerprint !== current.fingerprint)
      throw new StoreError(
        'MCP assignment fingerprint missing or stale; read the assignment again before saving.',
        409,
      );
    if (sameServers(ids, current.serverIds)) return null;
    return { previous: current.serverIds, ids };
  }

  async replaceAssignments(
    teamId: string,
    channelId: string,
    change: { previous: string[]; ids: string[] },
  ) {
    await this.db.run(
      'DELETE FROM channel_mcp_servers WHERE team_id=? AND channel_id=?',
      teamId,
      channelId,
    );
    for (const id of change.ids) {
      await this.server(teamId, id);
      await this.db.run(
        'INSERT INTO channel_mcp_servers(team_id,channel_id,server_id) VALUES (?,?,?)',
        teamId,
        channelId,
        id,
      );
    }
    await this.refreshBlocked(change.previous, new Set([`${teamId}/${channelId}`]));
    await this.checkPolicy();
  }

  async listDetails(teamId?: string) {
    const details = [];
    for (const server of await this.list(teamId)) {
      try {
        details.push(await this.detail(server.teamId, server.id));
      } catch (error) {
        if (!(error instanceof StoreError && error.status === 404)) throw error;
      }
    }
    return details;
  }

  async report(id: string, body: Record<string, unknown>) {
    await this.db.mutate('cli-runtime', 'mcp.status', id, {}, async () => {
      if (!(await this.enabled())) throw new StoreError('MCP is switched off', 403);
      const row = await this.db.get(
        `SELECT s.team_id,s.config_revision,s.endpoint_revision,c.bearer_enc,c.auth_kind FROM mcp_servers s
        JOIN mcp_server_credentials c ON c.server_id=s.id WHERE s.id=?`,
        id,
      );
      if (!row) throw new StoreError('MCP server not found', 404);
      const credential = this.decrypt(
        credentialAad(row.auth_kind as AuthKind, String(row.team_id), id),
        String(row.bearer_enc),
      );
      const report = parseMcpStatus(body, credential);
      if (row.config_revision !== report.configRevision)
        throw new StoreError('stale MCP configuration revision', 409);
      await this.db.run(
        `INSERT INTO mcp_server_status(server_id,report_json,reported_at) VALUES (?,?,?)
        ON CONFLICT(server_id) DO UPDATE SET report_json=excluded.report_json,reported_at=excluded.reported_at`,
        id,
        JSON.stringify(report),
        Date.now(),
      );
      if (hasInventory(report))
        await this.setReviewedNames(
          id,
          Number(row.endpoint_revision),
          inventoryNames(report.inventory),
          false,
        );
      await this.refreshCapacity(id, report);
      await this.refreshBlockedOnServerChannels(id);
      await this.checkPolicy();
    });
  }

  private async refreshBlockedOnServerChannels(id: string) {
    const peers = await this.db.all(
      `SELECT p.server_id,p.team_id,p.channel_id FROM channel_mcp_servers r
         JOIN channel_mcp_servers p ON p.team_id=r.team_id AND p.channel_id=r.channel_id
         WHERE r.server_id=? ORDER BY p.server_id`,
      id,
    );
    await this.refreshBlocked(
      new Set(peers.map((r) => String(r.server_id))),
      new Set(peers.map((r) => `${String(r.team_id)}/${String(r.channel_id)}`)),
    );
  }

  private async refreshBlocked(ids: Iterable<string>, affected: Set<string>) {
    for (const id of ids) {
      const row = await this.db.get(
        'SELECT report_json FROM mcp_server_status WHERE server_id=?',
        id,
      );
      if (!row) continue;
      const stored = JSON.parse(String(row.report_json));
      if (stored.capacityChannels?.some((key: string) => affected.has(key)))
        await this.refreshCapacity(id, stored);
    }
  }

  private async refreshCapacity(
    id: string,
    report: McpServerStatus & { capacityChannels?: string[] },
  ) {
    const blocked = new Set<string>();
    await this.compiledAssignments({ id, blocked });
    if (blocked.size || report.capacityChannels?.length)
      await this.db.run(
        'UPDATE mcp_server_status SET report_json=? WHERE server_id=?',
        JSON.stringify({ ...report, capacityChannels: [...blocked] }),
        id,
      );
  }

  /** Releases the credential of one server to the runtime. */
  async accessToken(
    id: string,
    configRevision: unknown,
  ): Promise<{
    id: string;
    endpoint: string;
    configRevision: unknown;
    accessToken?: string;
    clientCredentials?: { tokenUrl: string; clientId: string; clientSecret: string };
  }> {
    return this.db.transaction(async () => {
      if (!(await this.enabled())) throw new StoreError('MCP is switched off', 403);
      const row = await this.db.get(
        `SELECT s.team_id,s.endpoint,s.config_revision,c.* FROM mcp_servers s
        JOIN mcp_server_credentials c ON c.server_id=s.id WHERE s.id=?`,
        id,
      );
      if (!row) throw new StoreError('MCP server not found', 404);
      if (row.config_revision !== configRevision)
        throw new StoreError('stale MCP configuration revision', 409);
      await this.db.audit('cli-runtime', 'mcp.token.read', id);
      const access = auth(row);
      const secret = this.decrypt(
        credentialAad(access.kind, String(row.team_id), id),
        String(row.bearer_enc),
      );
      return {
        id,
        endpoint: String(row.endpoint),
        configRevision,
        ...(access.kind === 'bearer'
          ? { accessToken: secret }
          : {
              clientCredentials: {
                tokenUrl: access.tokenUrl,
                clientId: access.clientId,
                clientSecret: secret,
              },
            }),
      };
    });
  }

  async compiledAssignments(reporting?: { id: string; blocked: Set<string> }) {
    // An inventory can be 512 KB and a server can be shared by every channel.
    // Read each inventory once and retain only the small compiled binding.
    const channels = new Map<string, string[]>();
    for (const row of await this.db.all(
      'SELECT team_id,channel_id,server_id FROM channel_mcp_servers ORDER BY server_id,channel_id',
    )) {
      const id = String(row.server_id);
      const keys = channels.get(id) ?? [];
      keys.push(`${String(row.team_id)}/${String(row.channel_id)}`);
      channels.set(id, keys);
    }
    const assigned = new Map<string, AssignedMcpServer[]>();
    const sizes = new Map<string, number>();
    // Reserve capacity for existing healthy siblings before admitting a refreshed inventory.
    const order = [...channels.keys()].filter((id) => id !== reporting?.id);
    if (reporting && channels.has(reporting.id)) order.push(reporting.id);
    for (const id of order) {
      const keys = channels.get(id)!;
      const row = await this.db.get(
        `SELECT s.*, t.report_json FROM mcp_servers s
        LEFT JOIN mcp_server_status t ON t.server_id=s.id WHERE s.id=?`,
        id,
      );
      if (!row) throw new StoreError('missing assigned MCP server', 500);
      const s = config(row),
        stored = row.report_json ? JSON.parse(String(row.report_json)) : null,
        report: McpServerStatus | null = stored;
      const blocked = new Set<string>(stored?.capacityChannels ?? []);
      const pins = new Map(s.allowed.map((t) => [t.name, t.schemaHash]));
      const denied = new Set(s.denied);
      const schemaBytes = (report?.inventory ?? []).reduce((total, tool) => {
        const selected =
          s.mode === 'auto'
            ? tool.classification === 'read_only' && !denied.has(tool.name)
            : tool.schemaHash !== null && pins.get(tool.name) === tool.schemaHash;
        return total + (selected ? tool.inputSchemaBytes : 0);
      }, 0);
      const current = report?.configRevision === s.configRevision ? report : null;
      const binding: AssignedMcpServer = {
        id,
        slug: s.slug,
        label: s.label,
        endpointDigest: createHash('sha256').update(s.endpoint).digest('hex'),
        endpointRevision: s.endpointRevision,
        grantGeneration: s.grantGeneration,
        ready: current?.ready ?? false,
        detail: readinessMessage(current),
      };
      for (const key of keys) {
        const bytes = (sizes.get(key) ?? 0) + schemaBytes;
        let overCapacity = blocked.has(key);
        if (id === reporting?.id) {
          overCapacity = bytes > MCP_CHANNEL_SCHEMA_BYTES;
          if (overCapacity) reporting.blocked.add(key);
        }
        if (!overCapacity && bytes > MCP_CHANNEL_SCHEMA_BYTES)
          throw new StoreError('channel exceeds 131072 bytes of MCP input schemas', 409);
        if (!overCapacity) sizes.set(key, bytes);
        const servers = assigned.get(key) ?? [];
        servers.push(
          overCapacity ? { ...binding, ready: false, detail: MCP_CAPACITY_DETAIL } : binding,
        );
        if (servers.length > MCP_CHANNEL_LIMIT)
          throw new StoreError('channel exceeds 16 MCP servers', 409);
        assigned.set(key, servers);
      }
    }
    return assigned;
  }
}
