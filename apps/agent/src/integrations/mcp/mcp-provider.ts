import { createHash } from 'node:crypto';
import {
  McpSession,
  classifyMcpError,
  mcpCatalogHash,
  type McpCallResult,
  type McpCatalog,
} from './mcp-client.js';
import { McpArgumentError, validateMcpArguments } from './mcp-schema.js';
import {
  ReadinessGrace,
  probeWithRetry,
  type ReadinessRetryOptions,
} from '../tools/readiness-grace.js';

const PROBE_TIMEOUT_MS = 20_000;

export function mcpFingerprint(salt: string, token: string): string {
  return createHash('sha256').update(`${salt}\0${token}`).digest('hex').slice(0, 16);
}

export interface McpProviderState {
  ready: boolean;
  status: string;
  detail: string;
  protocolVersion: string | null;
  serverName: string | null;
  serverVersion: string | null;
  toolCatalogHash: string | null;
  tools: string[];
  excludedTools: string[];
  credentialFingerprint: string | null;
  checkedAt: string | null;
}

export interface McpProviderRules {
  refreshMs: number;
  validateArguments?: typeof validateMcpArguments;
  requireServedTool?: boolean;
  holdTransientFailures?: boolean;
  hash?(catalog: McpCatalog): string;
  partition(raw: readonly unknown[], redact: (text: string) => string): McpCatalog;
  readyDetail(state: McpProviderState): string;
  failureDetail(category: string): string;
}

export class McpProvider<S extends McpProviderState> {
  protected catalog: McpCatalog = { tools: [], excludedTools: [] };
  private checkedAtMs = 0;
  private probing: Promise<S> | null = null;
  readonly grace: ReadinessGrace;
  private readyDetail = '';

  constructor(
    readonly state: S,
    protected readonly session: McpSession | null,
    private readonly token: string,
    private readonly rules: McpProviderRules,
    protected readonly now: () => number = Date.now,
    private readonly retry: ReadinessRetryOptions = {},
  ) {
    this.grace = new ReadinessGrace(now, retry);
  }

  /** Values this runtime must redact. */
  secrets(): string[] {
    return this.token.length >= 4 ? [this.token] : [];
  }

  get configured(): boolean {
    return this.session !== null;
  }

  /** The pinned read catalog (schemas included) for the runner's registration. */
  snapshotCatalog(): McpCatalog & { toolCatalogHash: string | null } {
    return { ...structuredClone(this.catalog), toolCatalogHash: this.state.toolCatalogHash };
  }

  /** `initialize` + paginated `tools/list`; recomputes the catalog and its hash. */
  async refresh(): Promise<S> {
    if (!this.configured) return this.state;
    this.probing ??= (async () => {
      try {
        // initialize + tools/list, retried on a transient failure.
        const { category: probed, catalog } = await probeWithRetry(
          async (): Promise<{ category: string | null; catalog: McpCatalog | null }> => {
            try {
              return {
                category: null,
                catalog: await this.session!.listCatalog(PROBE_TIMEOUT_MS, this.rules.partition),
              };
            } catch (err) {
              return { category: classifyMcpError(err), catalog: null };
            }
          },
          (o) => o.category,
          this.retry,
        );
        let category = probed;
        if (this.rules.holdTransientFailures && this.grace.hold(category, this.state.ready)) {
          this.state.detail = this.session!.redact(`${this.readyDetail}${this.grace.note()}`);
          this.checkedAtMs = this.now();
          this.state.checkedAt = new Date(this.checkedAtMs).toISOString();
          return this.state;
        }
        this.state.protocolVersion = this.session!.info.protocolVersion;
        this.state.serverName = this.session!.info.serverName;
        this.state.serverVersion = this.session!.info.serverVersion;
        if (catalog) {
          if (this.rules.requireServedTool && catalog.tools.length === 0)
            category = 'empty_catalog';
          else {
            this.catalog = catalog;
            this.state.toolCatalogHash = (this.rules.hash ?? mcpCatalogHash)(catalog);
            this.state.tools = catalog.tools.map((tool) => tool.name);
            this.state.excludedTools = catalog.excludedTools;
          }
        }
        this.state.ready = category === null;
        this.state.status = category ?? 'ready';
        if (category !== null) {
          this.catalog = { tools: [], excludedTools: [] };
          this.state.tools = [];
          this.state.excludedTools = [];
          this.state.toolCatalogHash = null;
        }
        this.state.detail = this.session!.redact(
          category === null
            ? this.rules.readyDetail(this.state)
            : this.rules.failureDetail(category),
        );
        if (category === null) this.readyDetail = this.state.detail;
        this.checkedAtMs = this.now();
        this.state.checkedAt = new Date(this.checkedAtMs).toISOString();
        return this.state;
      } finally {
        this.probing = null;
      }
    })();
    return this.probing;
  }

  /** Readiness is older than the bounded refresh interval (an expired token turns it not-ready). */
  isStale(): boolean {
    return (
      this.configured &&
      this.probing === null &&
      this.now() - this.checkedAtMs >= this.rules.refreshMs
    );
  }

  /** One read call of a pinned catalog tool with arguments re-validated here. */
  async call(
    name: string,
    args: unknown,
    bounds: { timeoutMs: number; maxOutputBytes: number; signal?: AbortSignal },
  ): Promise<McpCallResult> {
    const tool = this.catalog.tools.find((entry) => entry.name === name);
    if (!this.state.ready || !this.session || !tool)
      return { status: 'not_run', output: 'tool not in the pinned catalog', refused: 'catalog' };
    let validated: Record<string, unknown>;
    try {
      validated = (this.rules.validateArguments ?? validateMcpArguments)(tool.inputSchema, args);
    } catch (err) {
      const reason =
        err instanceof McpArgumentError ? this.session.redact(err.message) : 'invalid arguments';
      return { status: 'not_run', output: reason, refused: reason };
    }
    const result = await this.execute(this.session, name, validated, bounds);
    // A rejected credential turns readiness stale at once (next /readyz re-probes).
    if (result.errorCategory === 'invalid_auth') this.checkedAtMs = 0;
    return result;
  }
  protected execute(
    session: McpSession,
    name: string,
    args: Record<string, unknown>,
    bounds: { timeoutMs: number; maxOutputBytes: number; signal?: AbortSignal },
  ): Promise<McpCallResult> {
    return session.callTool(name, args, bounds);
  }
}
