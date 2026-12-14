/**
 * Startup configuration: the policy mode, its policy and the listen port.
 *
 * - `EGRESS_MODE` unset (or blank): the subnet policy of the Compose stack,
 *   exactly as before; an invalid EGRESS_PROXY_PORT falls back to 3128.
 * - `EGRESS_MODE=sandbox`: one allowlist for every client (policy.ts). The
 *   settings are strict, because a misconfigured sandbox proxy must not start:
 *   an invalid host, an empty allowlist or an invalid EGRESS_PROXY_PORT
 *   refuses startup. `EGRESS_MAX_TUNNELS_PER_CLIENT` (default 256) limits
 *   the open tunnels of one client address (one sandbox), `EGRESS_MAX_TUNNELS`
 *   (default 1024) all of them; an invalid value takes the default.
 *   `EGRESS_CONNECT_PASSTHROUGH` splices admitted hosts to fixed upstreams
 *   (policy.ts); an invalid entry refuses startup, and so does the setting
 *   without the sandbox mode.
 * - `EGRESS_MODE=allowlist`: one exact-host allowlist, `EGRESS_ALLOWED_HOSTS`,
 *   for every client of a per-role proxy (policy.ts), such as the agent's or
 *   the CLI runtime's. As strict as the sandbox mode: an invalid host, an
 *   empty allowlist, an invalid EGRESS_PROXY_PORT or a sandbox setting
 *   refuses startup. The tunnel limits are the sandbox mode's.
 * - Any other `EGRESS_MODE` refuses startup, and so does
 *   `EGRESS_ALLOWED_HOSTS` outside the allowlist mode.
 */

import {
  allowlistPolicyFromEnv,
  policyFromEnv,
  type AllowlistPolicy,
  sandboxPolicyFromEnv,
  type Policy,
  type PolicyEnv,
  type SandboxPolicy,
} from './policy.js';

const DEFAULT_PROXY_PORT = 3128;
export const DEFAULT_TUNNELS_PER_CLIENT = 256;
export const DEFAULT_TUNNELS_TOTAL = 1024;
const MAX_TUNNEL_SETTING = 65_535;

export interface TunnelLimits {
  perClient: number;
  total: number;
}

export type EgressConfig =
  | { mode: 'subnet'; policy: Policy; port: number }
  | { mode: 'sandbox'; policy: SandboxPolicy; port: number; tunnels: TunnelLimits }
  | { mode: 'allowlist'; policy: AllowlistPolicy; port: number; tunnels: TunnelLimits };

export function positiveIntOr(raw: string | undefined, fallback: number, max: number): number {
  const trimmed = (raw ?? '').trim();
  const parsed = /^\d{1,16}$/.test(trimmed) ? Number(trimmed) : 0;
  return parsed > 0 && parsed <= max ? parsed : fallback;
}

function strictPort(raw: string | undefined, name: string): number {
  const trimmed = (raw ?? '').trim();
  if (trimmed.length === 0) return DEFAULT_PROXY_PORT;
  const port = /^\d{1,5}$/.test(trimmed) ? Number.parseInt(trimmed, 10) : 0;
  if (port < 1 || port > 65535) throw new Error(`${name}: not a port (1-65535)`);
  return port;
}

function tunnelLimits(get: PolicyEnv): TunnelLimits {
  return {
    perClient: positiveIntOr(
      get('EGRESS_MAX_TUNNELS_PER_CLIENT'),
      DEFAULT_TUNNELS_PER_CLIENT,
      MAX_TUNNEL_SETTING,
    ),
    total: positiveIntOr(get('EGRESS_MAX_TUNNELS'), DEFAULT_TUNNELS_TOTAL, MAX_TUNNEL_SETTING),
  };
}

/** Throws with the refusal reason when the proxy must not start. */
export function egressConfigFromEnv(get: PolicyEnv): EgressConfig {
  const mode = (get('EGRESS_MODE') ?? '').trim();
  if (mode.length > 0 && mode !== 'sandbox' && mode !== 'allowlist') {
    const shown = /^[a-z0-9-]{1,32}$/i.test(mode) ? ` "${mode}"` : '';
    throw new Error(`EGRESS_MODE: unknown mode${shown}; expected sandbox, allowlist or unset`);
  }
  if (mode !== 'allowlist' && (get('EGRESS_ALLOWED_HOSTS') ?? '').trim().length > 0)
    throw new Error('EGRESS_ALLOWED_HOSTS needs EGRESS_MODE=allowlist');
  if (mode.length === 0) {
    if ((get('EGRESS_CONNECT_PASSTHROUGH') ?? '').trim().length > 0)
      throw new Error('EGRESS_CONNECT_PASSTHROUGH needs EGRESS_MODE=sandbox');
    return {
      mode: 'subnet',
      policy: policyFromEnv(get),
      port: positiveIntOr(get('EGRESS_PROXY_PORT'), DEFAULT_PROXY_PORT, 65535),
    };
  }
  if (mode === 'allowlist')
    return {
      mode: 'allowlist',
      policy: allowlistPolicyFromEnv(get),
      port: strictPort(get('EGRESS_PROXY_PORT'), 'EGRESS_PROXY_PORT'),
      tunnels: tunnelLimits(get),
    };
  return {
    mode: 'sandbox',
    policy: sandboxPolicyFromEnv(get),
    port: strictPort(get('EGRESS_PROXY_PORT'), 'EGRESS_PROXY_PORT'),
    tunnels: tunnelLimits(get),
  };
}
