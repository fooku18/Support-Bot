import { Agent as AdminDispatcher } from 'undici';
import { McpRuntime } from './mcp-runtime.js';
import { mcpTransport } from './mcp-transport.js';
import type { cliRuntimeConfiguration } from './startup-config.js';

export function startMcpRuntime({
  proxyUrl,
  mcpProxyUrl,
  mcpPolicy,
}: ReturnType<typeof cliRuntimeConfiguration>) {
  const directAdmin = new AdminDispatcher();
  const mcp = new McpRuntime(
    async <T>(path: string, body?: unknown): Promise<T> => {
      const headers: Record<string, string> = {
        authorization: 'Bearer ' + process.env.ADMIN_INTERNAL_TOKEN,
      };
      if (body !== undefined) {
        headers['content-type'] = 'application/json';
        headers['x-support-agent-caller'] = 'cli-runtime';
        headers['x-support-agent-secret-token'] = process.env.ADMIN_SECRET_TOKEN ?? '';
      }
      const response = await fetch(new URL(path, process.env.ADMIN_URL), {
        method: body === undefined ? 'GET' : 'POST',
        headers,
        body: body === undefined ? undefined : JSON.stringify(body),
        redirect: 'error',
        dispatcher: directAdmin,
        signal: AbortSignal.timeout(5000),
      });
      if (!response.ok) {
        await response.body?.cancel();
        throw new Error('MCP configuration unavailable');
      }
      return (await response.json()) as T;
    },
    async (endpoint) => {
      if (!process.env.ADMIN_SECRET_TOKEN) throw new Error('MCP credential release disabled');
      if (proxyUrl && !mcpProxyUrl) throw new Error('Dedicated MCP proxy unavailable');
      // In Compose only the CONNECT listener resolves the endpoint. ProxyAgent
      // establishes the checked tunnel and verifies endpoint TLS before sending headers.
      if (!mcpProxyUrl) await mcpPolicy.resolve(endpoint.hostname);
      return mcpTransport(endpoint, mcpPolicy, mcpProxyUrl);
    },
  );
  const refreshMcp = () => {
    if (process.env.ADMIN_URL && process.env.ADMIN_INTERNAL_TOKEN && process.env.ADMIN_SECRET_TOKEN)
      void mcp.tick().catch(() => {});
  };
  refreshMcp();
  const mcpTimer = setInterval(refreshMcp, 60_000);
  mcpTimer.unref();

  return {
    mcp,
    stopMcp() {
      clearInterval(mcpTimer);
      mcp.stop();
      void directAdmin.destroy();
    },
  };
}
