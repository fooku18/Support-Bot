import { createHash } from 'node:crypto';
import type {
  McpInventoryTool,
  McpReservation,
  McpServerConfig,
  McpServerStatus,
  AssignedMcpServer,
} from '../../agent/src/contracts/mcp-servers.js';
import { MCP_STATUS_BYTES } from '../../agent/src/contracts/mcp-servers.js';
import {
  MCP_PROFILE,
  McpSession,
  RESERVED_MCP_ARGUMENT,
  classifyMcpError,
  mcpCatalogHash,
  mutatingToolName,
  partitionMcpCatalog,
  withoutReservedArgument,
  type McpCatalog,
  type McpFetch,
  type McpTokenSource,
} from '../../agent/src/integrations/mcp/mcp-client.js';
import {
  canonicalJson,
  validateMcpArguments,
} from '../../agent/src/integrations/mcp/mcp-schema.js';
import { clientCredentialsTokens, type McpClientCredentials } from './mcp-client-credentials.js';
import { confirmationRequired } from './mcp-confirmation.js';
import { mcpTransport } from './mcp-transport.js';

const digest = (s: string) => createHash('sha256').update(s).digest('hex');
type Admin = <T>(path: string, body?: unknown) => Promise<T>;
type Transport = (endpoint: URL) => Promise<ReturnType<typeof mcpTransport>>;
type Discovery = {
  session: McpSession;
  catalog: McpCatalog;
  hash: string;
  directOnly: ReadonlySet<string>;
  confirmable: ReadonlySet<string>;
};
interface Entry {
  config: McpServerConfig;
  /** A static Bearer, or the source of short-lived ones. */
  token?: string | McpTokenSource;
  checked: number;
  pending?: Promise<void>;
  live?: Discovery;
  dispose?: () => Promise<void>;
  session?: McpSession;
  networkFailure?: 'publicAddress' | 'dns' | 'tls';
}
// Node/OpenSSL peer identity and certificate-chain verification failures.
const tlsVerificationCodes = new Set([
  'UNABLE_TO_GET_ISSUER_CERT',
  'UNABLE_TO_GET_CRL',
  'UNABLE_TO_DECRYPT_CERT_SIGNATURE',
  'UNABLE_TO_DECRYPT_CRL_SIGNATURE',
  'UNABLE_TO_DECODE_ISSUER_PUBLIC_KEY',
  'CERT_SIGNATURE_FAILURE',
  'CRL_SIGNATURE_FAILURE',
  'CERT_NOT_YET_VALID',
  'CERT_HAS_EXPIRED',
  'CRL_NOT_YET_VALID',
  'CRL_HAS_EXPIRED',
  'ERROR_IN_CERT_NOT_BEFORE_FIELD',
  'ERROR_IN_CERT_NOT_AFTER_FIELD',
  'ERROR_IN_CRL_LAST_UPDATE_FIELD',
  'ERROR_IN_CRL_NEXT_UPDATE_FIELD',
  'OUT_OF_MEM',
  'DEPTH_ZERO_SELF_SIGNED_CERT',
  'SELF_SIGNED_CERT_IN_CHAIN',
  'UNABLE_TO_GET_ISSUER_CERT_LOCALLY',
  'UNABLE_TO_VERIFY_LEAF_SIGNATURE',
  'CERT_CHAIN_TOO_LONG',
  'CERT_REVOKED',
  'INVALID_CA',
  'PATH_LENGTH_EXCEEDED',
  'INVALID_PURPOSE',
  'CERT_UNTRUSTED',
  'CERT_REJECTED',
  'HOSTNAME_MISMATCH',
  'ERR_TLS_CERT_ALTNAME_INVALID',
  'CA_MD_TOO_WEAK',
  'EE_KEY_TOO_SMALL',
  'CA_KEY_TOO_SMALL',
  'INVALID_NON_CA',
  'KEYUSAGE_NO_CERTSIGN',
]);
function credentials({ token }: Entry): readonly string[] {
  return typeof token === 'string' ? [token] : (token?.secrets() ?? []);
}
function sessionStage(e: Entry) {
  return e.session?.info.protocolVersion ? 'toolsList' : 'initialize';
}
export function partitionDiscovery(
  raw: readonly unknown[],
  config: McpServerConfig,
  redact: (text: string) => string,
) {
  const hints = new Map<string, boolean>();
  for (const value of raw) {
    const t = value as { name?: unknown; annotations?: { readOnlyHint?: unknown } } | null;
    if (typeof t?.name === 'string') hints.set(t.name, t.annotations?.readOnlyHint === true);
  }
  const eligible = partitionMcpCatalog(
    raw,
    { mode: 'custom', allowed: [...hints.keys()], denied: [] },
    redact,
  );
  const approved = new Map(config.allowed.map((t) => [t.name, t.schemaHash]));
  const denied = new Set(config.denied);
  const inventory: McpInventoryTool[] = (eligible.blockedTools ?? []).map((t) => ({
    ...t,
    name: '!' + t.name.slice(0, 127),
    classification: 'blocked',
    inputSchemaBytes: 0,
    schemaHash: null,
  }));
  // Query tools: a script must not run them, whatever an admin selected.
  const directOnly = new Set<string>();
  // Custom tools with a boolean `confirmed`: one may answer that it ran nothing yet.
  const confirmable = new Set<string>();
  const tools = eligible.tools.flatMap((tool) => {
    const { name, inputSchema, outputSchema } = tool;
    // The pin covers the server's own schema, so a change to a reserved argument needs a review.
    const schemaHash = digest(JSON.stringify(canonicalJson({ inputSchema, outputSchema })));
    const nameBlocked = mutatingToolName(name);
    const readOnly = !nameBlocked && hints.get(name) === true;
    inventory.push({
      name,
      classification: nameBlocked ? 'name_blocked' : readOnly ? 'read_only' : 'unannotated',
      reason: null,
      schemaHash,
      inputSchemaBytes: Buffer.byteLength(JSON.stringify(inputSchema)),
    });
    const admitted =
      config.mode === 'auto' ? readOnly && !denied.has(name) : approved.get(name) === schemaHash;
    const served = withoutReservedArgument(inputSchema);
    if (!admitted || !served) return [];
    if (nameBlocked || served !== inputSchema) directOnly.add(name);
    const reserved = (inputSchema.properties as Record<string, { type?: unknown }> | undefined)?.[
      RESERVED_MCP_ARGUMENT
    ];
    if (config.mode === 'custom' && reserved?.type === 'boolean') confirmable.add(name);
    return [served === inputSchema ? tool : { ...tool, inputSchema: served }];
  });
  return {
    inventory,
    directOnly,
    confirmable,
    catalog: { tools, excludedTools: eligible.excludedTools, blockedTools: eligible.blockedTools },
  };
}

/**
 * The longest the checks before a call may take. They can include a discovery,
 * which has no bound of its own. The agent's deadline for a call counts on it.
 */
const CALL_LOOKUP_MS = 20_000;
const CALL_MS = 20_000;
/** An expensive call that a person approved. Below the 60 s of a response and of an idle tunnel. */
const CONFIRMED_CALL_MS = 50_000;

/** State is owned by an immutable admin revision. Invalidation destroys its transport locally. */
export class McpRuntime {
  private entries = new Map<string, Entry>();
  private syncing?: Promise<void>;
  constructor(
    private readonly admin: Admin,
    private readonly transport: Transport,
    private readonly refreshMs = 60_000,
    private readonly tokenOptions: { retryMs?: number } = {},
  ) {}
  private safeBody(body: unknown, retained?: ReadonlySet<string>) {
    const json = JSON.stringify(body);
    return ![...(retained ?? []), ...[...this.entries.values()].flatMap(credentials)].some(
      (credential) => json.includes(credential),
    );
  }
  responseGuard(retained = new Set<string>()) {
    for (const entry of this.entries.values())
      for (const credential of credentials(entry)) retained.add(credential);
    return (body: unknown) => this.safeBody(body, retained);
  }
  private enabled = false;
  async isEnabled() {
    await this.reconcile();
    return !this.stopped && this.enabled;
  }
  private stopped = false;
  stop() {
    this.stopped = true;
    for (const entry of this.entries.values()) void entry.dispose?.().catch(() => {});
    this.entries.clear();
  }
  private async reconcile() {
    this.syncing ??= this.load().finally(() => {
      this.syncing = undefined;
    });
    return this.syncing;
  }
  private async load() {
    const list = await this.admin<{ enabled: boolean; servers: McpServerConfig[] }>(
      '/internal/mcp-servers',
    );
    if (this.stopped) return;
    this.enabled = list.enabled;
    const active = new Map((list.enabled ? list.servers : []).map((c) => [c.id, c]));
    for (const [id, e] of this.entries)
      if (active.get(id)?.configRevision !== e.config.configRevision) {
        void e.dispose?.().catch(() => {});
        this.entries.delete(id);
      }
    for (const [id, config] of active) {
      const e = this.entries.get(id);
      if (e) e.config.whenToUse = config.whenToUse;
      else this.entries.set(id, { config, checked: 0 });
    }
  }
  async tick() {
    await this.reconcile();
    await Promise.all([...this.entries.values()].map((e) => this.refresh(e)));
  }
  private refresh(e: Entry) {
    if (Date.now() - e.checked < this.refreshMs) return e.pending;
    e.pending ??= this.discover(e).finally(() => {
      e.pending = undefined;
      e.checked = Date.now();
    });
    return e.pending;
  }
  private async connect(e: Entry) {
    const c = e.config;
    const current = () => this.entries.get(c.id) === e;
    const t = await this.transport(new URL(c.endpoint));
    e.dispose = t.close;
    if (!current()) throw new Error('stale');
    const release = { configRevision: c.configRevision };
    if (!this.safeBody(release)) throw new Error('Credential release unavailable');
    const secret = await this.admin<{
      id: string;
      endpoint: string;
      configRevision: number;
      accessToken?: string;
      clientCredentials?: McpClientCredentials;
    }>('/internal/mcp-servers/' + c.id + '/access-token', release);
    if (
      !current() ||
      secret.id !== c.id ||
      secret.endpoint !== c.endpoint ||
      secret.configRevision !== c.configRevision ||
      !(secret.accessToken || secret.clientCredentials)
    )
      throw new Error('stale');
    // A credential only leaves for a destination that is still configured.
    const guarded =
      (send: McpFetch): McpFetch =>
      async (url, init) => {
        await this.reconcile();
        if (!current()) throw new Error('stale');
        try {
          return await send(url, init);
        } catch (err) {
          const cause = (err as { cause?: Error & { code?: string } })?.cause;
          if (cause?.message === 'Endpoint resolves to a denied network')
            e.networkFailure = 'publicAddress';
          else if (tlsVerificationCodes.has(cause?.code ?? '')) e.networkFailure = 'tls';
          else if (['ENOTFOUND', 'EAI_AGAIN'].includes(cause?.code ?? '')) e.networkFailure = 'dns';
          throw err;
        }
      };
    const transports = [t];
    if (secret.clientCredentials) {
      const tokenUrl = new URL(secret.clientCredentials.tokenUrl);
      if (tokenUrl.origin !== new URL(c.endpoint).origin) throw new Error('Invalid token URL');
      const tokens = await this.transport(tokenUrl);
      transports.push(tokens);
      e.token = clientCredentialsTokens(
        secret.clientCredentials,
        guarded(tokens.fetchImpl),
        this.tokenOptions,
      );
    } else e.token = secret.accessToken!;
    const session = new McpSession({
      requestUrl: new URL(c.endpoint),
      endpoint: c.endpoint,
      token: e.token,
      profile: MCP_PROFILE,
      fetchImpl: guarded(t.fetchImpl),
    });
    e.dispose = async () => {
      await Promise.all(transports.map((transport) => transport.close()));
      await session.reset();
    };
    return session;
  }
  private async discover(e: Entry) {
    const c = e.config;
    const path = '/internal/mcp-servers/' + c.id;
    const current = () => this.entries.get(c.id) === e;
    const status: McpServerStatus = {
      configRevision: c.configRevision,
      ready: false,
      detail: null,
      checks: {},
      inventory: [],
    };
    e.live = undefined;
    let live: Discovery | undefined;
    e.networkFailure = undefined;
    try {
      const session = (e.session ??= await this.connect(e));
      if (!current()) throw new Error('stale MCP configuration');
      let directOnly: ReadonlySet<string> = new Set();
      let confirmable: ReadonlySet<string> = new Set();
      const catalog = await session.listCatalog(20000, (tools, redact) => {
        const discovered = partitionDiscovery(tools, c, redact);
        status.inventory = discovered.inventory;
        ({ directOnly, confirmable } = discovered);
        return discovered.catalog;
      });
      status.checks = {
        dns: 'passed',
        publicAddress: 'passed',
        tls: 'passed',
        auth: 'passed',
        initialize: 'passed',
        toolsList: 'passed',
      };
      status.ready = true;
      live = { session, catalog, hash: mcpCatalogHash(catalog), directOnly, confirmable };
    } catch (err) {
      const reason = err instanceof Error ? err.message : '';
      const category = classifyMcpError(err);
      const authFailure =
        category === 'invalid_auth' ||
        category === 'forbidden_scope' ||
        category === 'token_unavailable';
      const detail =
        e.networkFailure ??
        (reason === 'Endpoint routed by the cluster mesh'
          ? 'mesh_routed'
          : reason === 'Endpoint resolves to a denied network'
            ? 'publicAddress'
            : authFailure
              ? category
              : ['ENOTFOUND', 'EAI_AGAIN'].includes((err as NodeJS.ErrnoException)?.code ?? '')
                ? 'dns'
                : sessionStage(e));
      status.detail = detail;
      status.checks[
        detail === 'mesh_routed'
          ? 'publicAddress'
          : detail === 'invalid_auth' ||
              detail === 'forbidden_scope' ||
              detail === 'token_unavailable'
            ? 'auth'
            : detail
      ] = 'failed';
    }
    if (!current()) {
      await e.dispose?.();
      return;
    }
    if (Buffer.byteLength(JSON.stringify(status)) > MCP_STATUS_BYTES) {
      status.inventory = [];
      status.ready = false;
      status.detail = 'toolsList';
      status.checks.toolsList = 'failed';
      live = undefined;
    }
    try {
      if (!this.safeBody(status)) {
        for (const tool of status.inventory)
          if (tool.reason && !this.safeBody(tool.reason)) tool.reason = 'blocked';
        if (!this.safeBody(status)) {
          Object.assign(status, { ready: false, detail: null, inventory: [], checks: {} });
          live = undefined;
        }
      }
      if (!this.safeBody(status)) return;
      await this.admin(path + '/status', status);
      if (current()) e.live = live;
    } finally {
      // With a token source a failed refresh only stops new calls: running ones finish, and the
      // source keeps its token and its backoff for the next refresh.
      if (!e.live && !(e.session && typeof e.token === 'object')) {
        await e.dispose?.();
        e.dispose = undefined;
        e.session = undefined;
      }
    }
  }
  private async binding(teamId: unknown, channelId: unknown, id: unknown, retained?: Set<string>) {
    await this.reconcile();
    const e = typeof id === 'string' ? this.entries.get(id) : undefined;
    if (!e || e.config.teamId !== teamId) return;
    await this.refresh(e);
    for (const credential of credentials(e)) retained?.add(credential);
    const doc = await this.admin<{
      toolAssignments: { teamId: string; channelId: string; mcpServers?: AssignedMcpServer[] }[];
    }>('/internal/config');
    const b = doc.toolAssignments
      .find((c) => c.teamId === teamId && c.channelId === channelId)
      ?.mcpServers?.find((s) => s.id === id);
    if (
      this.entries.get(e.config.id) !== e ||
      !b ||
      b.endpointDigest !== digest(e.config.endpoint) ||
      b.endpointRevision !== e.config.endpointRevision ||
      b.grantGeneration !== e.config.grantGeneration
    )
      return;
    return { binding: b, live: b.ready ? e.live : undefined, whenToUse: e.config.whenToUse };
  }
  async catalog(teamId: unknown, channelId: unknown, id: unknown, retained?: Set<string>) {
    const value = await this.binding(teamId, channelId, id, retained);
    if (!value) return null;
    if (!value.live)
      return {
        ...value.binding,
        ready: false,
        detail: value.binding.detail ?? 'MCP server unavailable',
        toolCatalogHash: null,
        tools: [],
      };
    const texts = new Map(Object.entries(value.whenToUse ?? {}));
    return {
      ...value.binding,
      toolCatalogHash: value.live.hash,
      tools: value.live.catalog.tools.map((tool) => ({ ...tool, whenToUse: texts.get(tool.name) })),
    };
  }
  async call(raw: unknown, signal: AbortSignal, retained?: Set<string>) {
    const refused = { status: 'not_run', refused: 'binding', output: 'MCP binding unavailable' };
    if (!raw || typeof raw !== 'object') return refused;
    const b = raw as Record<string, unknown>;
    const started = performance.now();
    const value = await this.binding(b.teamId, b.channelId, b.serverId, retained);
    if (
      !value?.live ||
      performance.now() - started > CALL_LOOKUP_MS ||
      b.endpointRevision !== value.binding.endpointRevision ||
      b.endpointDigest !== value.binding.endpointDigest ||
      b.grantGeneration !== value.binding.grantGeneration ||
      b.toolCatalogHash !== value.live.hash
    )
      return refused;
    const tool = value.live.catalog.tools.find((t) => t.name === b.name);
    if (!tool) return refused;
    // Refused here whatever the schema says: a server may accept an argument it does not list.
    if (
      b.arguments &&
      typeof b.arguments === 'object' &&
      Object.hasOwn(b.arguments, RESERVED_MCP_ARGUMENT)
    )
      return {
        ...refused,
        refused: 'reserved_argument',
        output: `The argument "${RESERVED_MCP_ARGUMENT}" is reserved: the assistant cannot confirm a call itself`,
      };
    // The requester's approval travels apart from the arguments, and only to a tool that can ask for it.
    const confirmed = b.confirmed !== undefined;
    if (confirmed && (b.confirmed !== true || b.codeMode || !value.live.confirmable.has(tool.name)))
      return { ...refused, refused: 'confirmation', output: 'This MCP call cannot be confirmed' };
    if (b.codeMode && value.live.directOnly.has(tool.name))
      return {
        ...refused,
        refused: 'code_mode',
        output: 'This tool cannot run in Code Mode; call it directly with mcp_call',
      };
    let args;
    try {
      args = validateMcpArguments(tool.inputSchema, b.arguments);
    } catch {
      return { ...refused, refused: 'arguments', output: 'Invalid MCP arguments' };
    }
    // Every call that is sent counts, whatever comes of it, so it is counted before.
    const path = '/internal/mcp-servers/' + value.binding.id;
    const counted = { teamId: b.teamId, channelId: b.channelId, tool: tool.name };
    const abandoned = { ...refused, refused: 'aborted', output: 'MCP call aborted' };
    if (signal.aborted) return abandoned;
    let reservation: McpReservation;
    try {
      reservation = await this.admin<McpReservation>(path + '/reserve-call', counted);
    } catch {
      return { ...refused, refused: 'limits', output: 'MCP call limits unavailable' };
    }
    if (reservation.refused) {
      const scope = reservation.refused === 'limit_channel' ? 'this channel' : 'the workspace';
      return {
        ...refused,
        refused: reservation.refused,
        resetsAt: reservation.resetsAt,
        output:
          reservation.dailyCalls === 0
            ? `An administrator blocked this tool for ${scope} with a daily limit of 0 calls. A new day does not change that; do not retry`
            : `The daily limit for ${scope} of ${reservation.dailyCalls} calls of this tool is reached. It resets at ${reservation.resetsAt}; do not retry before then`,
      };
    }
    // Nothing ran, so the call is given back. If that fails, one call too many is counted.
    const release = () =>
      this.admin(path + '/release-call', { ...counted, day: reservation.day }).catch(() => {});
    // Only here is it certain that nothing was sent: an abort from now on still counts.
    if (signal.aborted) {
      await release();
      return abandoned;
    }
    const result = await value.live.session.callTool(
      tool.name,
      confirmed ? { ...args, [RESERVED_MCP_ARGUMENT]: true } : args,
      { timeoutMs: confirmed ? CONFIRMED_CALL_MS : CALL_MS, maxOutputBytes: 48000, signal },
    );
    const confirmation = value.live.confirmable.has(tool.name) && confirmationRequired(result);
    if (!confirmation) return result;
    // Awaited, so that a confirmed repeat finds the call given back.
    await release();
    return { ...result, confirmation };
  }
}
