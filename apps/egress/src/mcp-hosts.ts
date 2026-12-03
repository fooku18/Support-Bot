/** A failed admin poll can use a previous list for at most 10 seconds after the last success. */
export const MCP_HOST_REFRESH_MS = 3000;
const MAX_HOST_AGE_MS = 10000;

export function mcpAdminConfig(env: NodeJS.ProcessEnv) {
  const url = URL.parse(env.ADMIN_URL ?? '');
  if (
    !url ||
    !['http:', 'https:'].includes(url.protocol) ||
    url.username ||
    url.password ||
    url.pathname !== '/' ||
    /[?#]/.test(url.href)
  )
    throw new Error('ADMIN_URL must be an HTTP(S) origin');
  const token = env.ADMIN_INTERNAL_TOKEN;
  if (
    !token ||
    token.length < 32 ||
    !/^[\x21-\x7e]+$/.test(token) ||
    token.startsWith('<operator:')
  )
    throw new Error('ADMIN_INTERNAL_TOKEN is missing or invalid');
  return { url: new URL('/internal/mcp-servers', url), token };
}

export class McpHosts {
  private hosts = new Map<string, string | undefined>();
  private validUntil = 0;
  private pending?: Promise<void>;
  constructor(
    private readonly config: ReturnType<typeof mcpAdminConfig>,
    private readonly request = fetch,
    private readonly now = Date.now,
  ) {}
  refresh() {
    this.pending ??= this.load().finally(() => {
      this.pending = undefined;
    });
    return this.pending;
  }
  private async load() {
    const started = this.now();
    try {
      const response = await this.request(this.config.url, {
        headers: { authorization: 'Bearer ' + this.config.token },
        redirect: 'error',
        signal: AbortSignal.timeout(2000),
      });
      if (!response.ok) {
        await response.body?.cancel();
        return;
      }
      const list = (await response.json()) as {
        enabled: boolean;
        servers: { endpoint: string; id?: string }[];
      };
      if (typeof list.enabled !== 'boolean' || !Array.isArray(list.servers)) return;
      const hosts = new Map<string, string | undefined>();
      for (const { endpoint, id } of list.enabled ? list.servers : []) {
        const host = new URL(endpoint).hostname.toLowerCase().replace(/\.$/, '');
        // Multiple servers may share a TLS host. CONNECT cannot identify their paths.
        hosts.set(host, !hosts.has(host) && id && /^[0-9a-f]{24}$/.test(id) ? id : undefined);
      }
      this.hosts = hosts;
      this.validUntil = started + MAX_HOST_AGE_MS;
    } catch {
      // Expiry is enforced on every admission, including during an in-flight refresh.
    }
  }
  require(host: string) {
    if (this.now() >= this.validUntil) throw new Error('Admin host list unavailable');
    if (!this.hosts.has(host)) throw new Error('Endpoint host is not listed');
    return this.hosts.get(host);
  }
}
