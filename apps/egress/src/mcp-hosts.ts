/**
 * A failed admin poll can use a previous list for at most 10 seconds after the
 * last success. At that deadline the list expires on its own timer, whether or
 * not a poll is running: it admits nothing and its expiry listeners close every
 * open tunnel until a fresh list arrives.
 */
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

/**
 * The admitted MCP hosts, polled from the admin service. The listener logs a
 * line when the list changes (`mcp-hosts-loaded`, with `enabled` and the
 * sorted host names, never endpoint paths) and once when polling starts to
 * fail (`mcp-hosts-unavailable`, with the reason: `status <code>`,
 * `invalid response` or `request failed`); a later success logs the list
 * again.
 */
export class McpHosts {
  private hosts = new Map<string, string[]>();
  private validUntil = 0;
  private expiry?: ReturnType<typeof setTimeout>;
  private readonly expiryListeners: (() => void)[] = [];
  private pending?: Promise<void>;
  private loaded?: string;
  private failing = false;
  constructor(
    private readonly config: ReturnType<typeof mcpAdminConfig>,
    private readonly request = fetch,
    private readonly now = Date.now,
    private readonly log = (line: Record<string, unknown>) => console.log(JSON.stringify(line)),
  ) {}
  /** Runs `listener` each time the cached list reaches its deadline without a fresh one. */
  onExpiry(listener: () => void) {
    this.expiryListeners.push(listener);
  }
  private scheduleExpiry() {
    clearTimeout(this.expiry);
    this.expiry = setTimeout(() => this.expire(), Math.max(0, this.validUntil - this.now()));
    this.expiry.unref?.();
  }
  private expire() {
    clearTimeout(this.expiry);
    this.expiry = undefined;
    this.hosts = new Map();
    this.validUntil = 0;
    for (const listener of this.expiryListeners) listener();
  }
  private unavailable(reason: string) {
    if (!this.failing) this.log({ event: 'mcp-hosts-unavailable', reason });
    this.failing = true;
  }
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
        this.unavailable(`status ${response.status}`);
        return;
      }
      const list = (await response.json()) as {
        enabled: boolean;
        servers: { endpoint: string; id?: string }[];
      };
      if (typeof list.enabled !== 'boolean' || !Array.isArray(list.servers))
        return this.unavailable('invalid response');
      const hosts = new Map<string, string[]>();
      for (const { endpoint, id } of list.enabled ? list.servers : []) {
        const host = new URL(endpoint).hostname.toLowerCase().replace(/\.$/, '');
        const ids = hosts.get(host) ?? [];
        if (id && /^[0-9a-f]{24}$/.test(id)) ids.push(id);
        hosts.set(host, ids);
      }
      for (const ids of hosts.values()) ids.sort();
      // A list that reached its deadline before its timer ran still expires, and
      // closes its tunnels, before the new list replaces it.
      if (this.validUntil && this.now() >= this.validUntil) this.expire();
      this.hosts = hosts;
      this.validUntil = started + MAX_HOST_AGE_MS;
      this.scheduleExpiry();
      const names = [...hosts.keys()].sort();
      const loaded = JSON.stringify([list.enabled, names]);
      if (this.failing || loaded !== this.loaded)
        this.log({ event: 'mcp-hosts-loaded', enabled: list.enabled, hosts: names });
      this.loaded = loaded;
      this.failing = false;
    } catch {
      // Expiry is enforced on every admission, including during an in-flight refresh.
      this.unavailable('request failed');
    }
  }
  require(host: string) {
    if (this.now() >= this.validUntil) throw new Error('Admin host list unavailable');
    if (!this.hosts.has(host)) throw new Error('Endpoint host is not listed');
    return this.hosts.get(host);
  }
}
