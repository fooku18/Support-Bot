/**
 * Startup configuration: the policy mode, its policy and the listen port.
 *
 * - `EGRESS_MODE` unset (or blank): the subnet policy of the Compose stack,
 *   exactly as before; an invalid EGRESS_PROXY_PORT falls back to 3128.
 * - `EGRESS_MODE=sandbox`: one allowlist for every client (policy.ts). The
 *   settings are strict, because a misconfigured sandbox proxy must not start:
 *   an invalid host, an empty allowlist, an invalid EGRESS_PROXY_PORT or any
 *   EGRESS_FORWARDS (an inbound relay would give sandboxes a path to its
 *   target) refuses startup.
 * - Any other `EGRESS_MODE` refuses startup.
 */

import {
  policyFromEnv,
  sandboxPolicyFromEnv,
  type Policy,
  type PolicyEnv,
  type SandboxPolicy,
} from './policy.js';

const DEFAULT_PROXY_PORT = 3128;

export type EgressConfig =
  | { mode: 'subnet'; policy: Policy; port: number }
  | { mode: 'sandbox'; policy: SandboxPolicy; port: number };

export function positiveIntOr(raw: string | undefined, fallback: number, max: number): number {
  const parsed = Number.parseInt((raw ?? '').trim(), 10);
  return Number.isFinite(parsed) && parsed > 0 && parsed <= max ? parsed : fallback;
}

function strictPort(raw: string | undefined, name: string): number {
  const trimmed = (raw ?? '').trim();
  if (trimmed.length === 0) return DEFAULT_PROXY_PORT;
  const port = /^\d{1,5}$/.test(trimmed) ? Number.parseInt(trimmed, 10) : 0;
  if (port < 1 || port > 65535) throw new Error(`${name}: not a port (1-65535)`);
  return port;
}

/** Throws with the refusal reason when the proxy must not start. */
export function egressConfigFromEnv(get: PolicyEnv): EgressConfig {
  const mode = (get('EGRESS_MODE') ?? '').trim();
  if (mode.length === 0)
    return {
      mode: 'subnet',
      policy: policyFromEnv(get),
      port: positiveIntOr(get('EGRESS_PROXY_PORT'), DEFAULT_PROXY_PORT, 65535),
    };
  if (mode !== 'sandbox') {
    const shown = /^[a-z0-9-]{1,32}$/i.test(mode) ? ` "${mode}"` : '';
    throw new Error(`EGRESS_MODE: unknown mode${shown}; expected sandbox or unset`);
  }
  if ((get('EGRESS_FORWARDS') ?? '').trim().length > 0)
    throw new Error('EGRESS_FORWARDS: inbound relays are not available with EGRESS_MODE=sandbox');
  return {
    mode: 'sandbox',
    policy: sandboxPolicyFromEnv(get),
    port: strictPort(get('EGRESS_PROXY_PORT'), 'EGRESS_PROXY_PORT'),
  };
}
