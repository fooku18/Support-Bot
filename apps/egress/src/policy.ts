/**
 * Egress policy: which `host:port` a client may tunnel to, by the network
 * the client connects from. The host sets are derived from the instance's
 * env file (the variables scripts/deploy-preflight.mjs validates) and
 * matched by hostname, never by resolved address; they are the sets the
 * retired host firewall pinned.
 *
 *   frontend: Slack, the operations webhook and reply decider hosts, extra hosts (443)
 *   tools:    the frontend set plus model endpoints (and the Gemini page reader's API host
 *             when NATIVE_WEB_FETCH_MODEL is set), GitLab hosts, api.atlassian.com (when a
 *             site is admitted), mcp.<site> per Datadog site, api.cloudflare.com
 *             (when admitted), api.optimizely.com and api.opsgenie.com (the read-only
 *             Optimizely and Opsgenie tools) and the executor's package registries (443)
 *   web:      any hostname whose resolved addresses are all public (80, 443);
 *             the private-range check happens on the resolved addresses
 *   unknown:  denied
 */

import { modelEgressHosts, parseModelCatalog } from './generated/model-catalog.js';
import { type Cidr, cidrContains, parseCidr, parseIpv4, readsAsIpAddress } from './net.js';

export const SLACK_HOSTS = [
  'slack.com',
  'wss-primary.slack.com',
  'wss-backup.slack.com',
  'files.slack.com',
  // interaction response_url (replacing an ephemeral after a click)
  'hooks.slack.com',
] as const;

const OPTIMIZELY_API_HOST = 'api.optimizely.com';
const OPSGENIE_API_HOST = 'api.opsgenie.com';
/** The agent's web reader default (apps/agent/src/integrations/web/gemini-reader.ts). */
const WEB_READER_DEFAULT_BASE_URL = 'https://generativelanguage.googleapis.com/v1beta';

export const DEFAULT_REGISTRY_HOSTS = [
  'registry.npmjs.org',
  'repo.packagist.org',
  'pypi.org',
  'files.pythonhosted.org',
  'proxy.golang.org',
] as const;

export type Source = 'frontend' | 'tools' | 'web' | 'unknown';

export interface Policy {
  subnets: { frontend: Cidr | null; tools: Cidr | null; web: Cidr | null };
  /** Pinned hosts admitted from the frontend network (port 443). */
  frontendHosts: ReadonlySet<string>;
  /** Pinned hosts admitted from the tools network (port 443); a superset of frontendHosts. */
  toolsHosts: ReadonlySet<string>;
  modelHosts: ReadonlySet<string>;
  /** Problems found while deriving the policy (reported, never fatal: a bad entry is simply not admitted). */
  problems: string[];
}

export type Decision =
  | { allow: true; mode: 'pinned' | 'public' }
  | { allow: false; reason: 'unknown-source' | 'port' | 'host' | 'malformed' };

export interface PolicyEnv {
  (name: string): string | undefined;
}

export function normalizeHost(host: string): string {
  return host.trim().toLowerCase().replace(/\.+$/, '');
}

const HOST_PATTERN =
  /^(?=.{1,253}$)([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?)(\.[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?)+$/;

/**
 * A DNS host name with at least two labels. IP literals, and names a resolver
 * would read as an IPv4 address (decimal, octal, hex or shortened forms such
 * as `192.168.1` or `0xc0.0x00.0x02.0x01`), are not host names.
 */
export function isHostName(host: string): boolean {
  return HOST_PATTERN.test(host) && !readsAsIpAddress(host);
}

function list(value: string | undefined): string[] {
  return (value ?? '')
    .split(',')
    .map((v) => normalizeHost(v))
    .filter((v) => v.length > 0);
}

function urlHost(value: string | undefined, name: string, problems: string[]): string | null {
  const trimmed = (value ?? '').trim();
  if (trimmed.length === 0) return null;
  try {
    const parsed = new URL(trimmed);
    const host = normalizeHost(parsed.hostname);
    // A Compose service name (no dot, such as the model stub) is reached
    // directly on the internal network and never through the proxy.
    if (!host.includes('.') && !host.includes(':')) return null;
    if (parsed.protocol !== 'https:') {
      problems.push(`${name}: not an https URL; its host is not admitted`);
      return null;
    }
    return host;
  } catch {
    problems.push(`${name}: not a URL; its host is not admitted`);
    return null;
  }
}

export function policyFromEnv(get: PolicyEnv): Policy {
  const problems: string[] = [];
  const subnet = (name: string): Cidr | null => {
    const raw = (get(name) ?? '').trim();
    if (raw.length === 0) {
      problems.push(`${name}: unset; clients of that network are treated as unknown`);
      return null;
    }
    const parsed = parseCidr(raw);
    if (parsed === null)
      problems.push(`${name}: not an IPv4 CIDR; clients of that network are treated as unknown`);
    return parsed;
  };
  const subnets = {
    frontend: subnet('SUPPORT_AGENT_FRONTEND_SUBNET'),
    tools: subnet('SUPPORT_AGENT_TOOLS_SUBNET'),
    web: subnet('SUPPORT_AGENT_WEB_SUBNET'),
  };

  const frontend = new Set<string>(SLACK_HOSTS);
  const webhook = urlHost(get('OPERATIONS_WEBHOOK_URL'), 'OPERATIONS_WEBHOOK_URL', problems);
  if (webhook !== null) frontend.add(webhook);
  const decider = urlHost(get('THREAD_REPLY_DECIDER_URL'), 'THREAD_REPLY_DECIDER_URL', problems);
  if (decider !== null) frontend.add(decider);
  for (const host of list(get('SUPPORT_AGENT_EGRESS_EXTRA_HOSTS'))) {
    if (isHostName(host)) frontend.add(host);
    else
      problems.push(`SUPPORT_AGENT_EGRESS_EXTRA_HOSTS: "${host}" is not a host name; not admitted`);
  }

  const modelHosts = new Set<string>();
  const tools = new Set<string>(frontend);
  if (get('MODEL_CATALOG') !== undefined && get('NATIVE_MODEL_STUB') !== '1') {
    try {
      const catalog = parseModelCatalog(get('MODEL_CATALOG'), get('MODEL_DEFAULT_KEY'));
      for (const host of modelEgressHosts(catalog, {
        NATIVE_ANTHROPIC_BASE_URL: get('NATIVE_ANTHROPIC_BASE_URL'),
        NATIVE_OPENAI_BASE_URL: get('NATIVE_OPENAI_BASE_URL'),
        NATIVE_VERTEX_BASE_URL: get('NATIVE_VERTEX_BASE_URL'),
        NATIVE_VERTEX_PROJECT: get('NATIVE_VERTEX_PROJECT'),
        NATIVE_VERTEX_LOCATION: get('NATIVE_VERTEX_LOCATION'),
      })) {
        tools.add(host);
        modelHosts.add(host);
      }
    } catch (error) {
      if (error instanceof Error) problems.push(error.message);
    }
  }
  // The page reader is a model endpoint of the agent, which tunnels from the
  // tools network (egress-tools), like its answering model.
  if ((get('NATIVE_WEB_FETCH_MODEL') ?? '').trim() && get('NATIVE_MODEL_STUB') !== '1') {
    const base = (get('NATIVE_WEB_FETCH_BASE_URL') ?? '').trim() || WEB_READER_DEFAULT_BASE_URL;
    const reader = urlHost(base, 'NATIVE_WEB_FETCH_BASE_URL', problems);
    // Tunnels go to port 443 only: a gateway on another port is unreachable.
    const port = reader === null ? '' : new URL(base).port;
    if (port)
      problems.push(`NATIVE_WEB_FETCH_BASE_URL: port ${port} is not 443; its host is not admitted`);
    else if (reader !== null) {
      tools.add(reader);
      modelHosts.add(reader);
    }
  }
  for (const host of list(get('GITLAB_HOSTS'))) {
    if (isHostName(host)) tools.add(host);
    else problems.push(`GITLAB_HOSTS: "${host}" is not a host name; not admitted`);
  }
  if (list(get('ATLASSIAN_SITES')).length > 0) tools.add('api.atlassian.com');
  for (const site of list(get('DATADOG_SITES'))) {
    const host = `mcp.${site}`;
    if (isHostName(host)) tools.add(host);
    else problems.push(`DATADOG_SITES: "${site}" is not a site; not admitted`);
  }
  for (const host of list(get('CLOUDFLARE_HOSTS'))) {
    if (host === 'api.cloudflare.com') tools.add(host);
    else problems.push(`CLOUDFLARE_HOSTS: "${host}" is not api.cloudflare.com; not admitted`);
  }
  tools.add(OPTIMIZELY_API_HOST);
  tools.add(OPSGENIE_API_HOST);
  const registries = list(get('EXECUTOR_EGRESS_HOSTS'));
  for (const host of registries.length > 0 ? registries : [...DEFAULT_REGISTRY_HOSTS]) {
    if (isHostName(host)) tools.add(host);
    else problems.push(`EXECUTOR_EGRESS_HOSTS: "${host}" is not a host name; not admitted`);
  }

  return { subnets, frontendHosts: frontend, toolsHosts: tools, modelHosts, problems };
}

export function sourceOf(policy: Policy, clientAddress: string): Source {
  const { frontend, tools, web } = policy.subnets;
  if (frontend !== null && cidrContains(frontend, clientAddress)) return 'frontend';
  if (tools !== null && cidrContains(tools, clientAddress)) return 'tools';
  if (web !== null && cidrContains(web, clientAddress)) return 'web';
  return 'unknown';
}

/** The decision for one CONNECT target before resolution (host-level). */
export function decide(policy: Policy, source: Source, hostRaw: string, port: number): Decision {
  const host = normalizeHost(hostRaw);
  if (!isHostName(host)) return { allow: false, reason: 'malformed' };
  switch (source) {
    case 'frontend':
      if (port !== 443) return { allow: false, reason: 'port' };
      return policy.frontendHosts.has(host)
        ? { allow: true, mode: 'pinned' }
        : { allow: false, reason: 'host' };
    case 'tools':
      if (port !== 443) return { allow: false, reason: 'port' };
      return policy.toolsHosts.has(host)
        ? { allow: true, mode: 'pinned' }
        : { allow: false, reason: 'host' };
    case 'web':
      if (port !== 443 && port !== 80) return { allow: false, reason: 'port' };
      return { allow: true, mode: 'public' };
    default:
      return { allow: false, reason: 'unknown-source' };
  }
}

/*
 * Sandbox mode (EGRESS_MODE=sandbox): the proxy in front of the coding
 * sandboxes on Kubernetes. Every client gets the same allowlist; a
 * NetworkPolicy, not the client's subnet, decides who may reach the proxy.
 * The allowlist is the union of two lists, and each decision names the list
 * that admitted the host:
 *
 *   build:   EXECUTOR_EGRESS_HOSTS, the hosts builds fetch from (registries)
 *   runtime: EXECUTOR_EGRESS_RUNTIME_HOSTS, the hosts running apps need
 *
 * Port 443 only. A host on both lists is reported as `build`.
 *
 * EGRESS_CONNECT_PASSTHROUGH maps an admitted host to a fixed upstream:
 * comma-separated `<host>=<upstream>:<port>` entries. A CONNECT to that host
 * (still port 443 only) is spliced to the upstream instead of the host's own
 * addresses, without terminating TLS: the registry proxy, which serves the
 * registry's own name to the sandboxes. The upstream is a host name (a
 * single-label Service name too) or an IPv4 address. Its failures stay
 * failures (502): the proxy never dials the host itself instead.
 */

export type SandboxList = 'build' | 'runtime';

export interface Passthrough {
  /** The upstream host name or IPv4 address. */
  host: string;
  port: number;
}

export interface SandboxPolicy {
  mode: 'sandbox';
  /** Admitted host name to the list that admitted it. */
  hosts: ReadonlyMap<string, SandboxList>;
  /** Admitted host name to the upstream its tunnels are spliced to. */
  passthrough: ReadonlyMap<string, Passthrough>;
}

export type SandboxDecision =
  { allow: true; list: SandboxList } | { allow: false; reason: 'port' | 'host' | 'malformed' };

const SANDBOX_LISTS: ReadonlyArray<[SandboxList, string]> = [
  ['build', 'EXECUTOR_EGRESS_HOSTS'],
  ['runtime', 'EXECUTOR_EGRESS_RUNTIME_HOSTS'],
];

/** Quotes a refused entry only when it cannot carry anything but host-like characters. */
function describeEntry(entry: string, index: number): string {
  return /^[a-z0-9._*-]{1,253}$/.test(entry) ? `"${entry}"` : `entry ${index + 1}`;
}

/** The sandbox allowlist; throws (startup refuses) on an invalid host or an empty union. */
export function sandboxPolicyFromEnv(get: PolicyEnv): SandboxPolicy {
  const hosts = new Map<string, SandboxList>();
  for (const [name, variable] of SANDBOX_LISTS) {
    list(get(variable)).forEach((host, index) => {
      if (!isHostName(host))
        throw new Error(`${variable}: ${describeEntry(host, index)} is not a host name`);
      if (!hosts.has(host)) hosts.set(host, name);
    });
  }
  if (hosts.size === 0)
    throw new Error(
      'EGRESS_MODE=sandbox needs at least one host in EXECUTOR_EGRESS_HOSTS or EXECUTOR_EGRESS_RUNTIME_HOSTS',
    );
  return { mode: 'sandbox', hosts, passthrough: passthroughFromEnv(get, hosts) };
}

const UPSTREAM_LABEL = /^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?$/;

/** A passthrough upstream: an IPv4 address or a host name of one or more labels. */
function isUpstreamHost(host: string): boolean {
  if (parseIpv4(host) !== null) return true;
  if (host.length > 253 || /^[\d.]+$/.test(host)) return false;
  return host.split('.').every((label) => UPSTREAM_LABEL.test(label));
}

/**
 * EGRESS_CONNECT_PASSTHROUGH; throws (startup refuses) on an entry that is
 * not `<host>=<upstream>:<port>`, a host that is not on the allowlist or is
 * mapped twice, or an invalid upstream or port.
 */
function passthroughFromEnv(
  get: PolicyEnv,
  hosts: ReadonlyMap<string, SandboxList>,
): ReadonlyMap<string, Passthrough> {
  const name = 'EGRESS_CONNECT_PASSTHROUGH';
  const passthrough = new Map<string, Passthrough>();
  const entries = (get(name) ?? '')
    .split(',')
    .map((entry) => entry.trim())
    .filter((entry) => entry.length > 0);
  entries.forEach((entry, index) => {
    const match = /^([^=\s]+)=([^:=\s]+):(\d{1,5})$/.exec(entry);
    const shown = `entry ${index + 1}`;
    if (match === null) throw new Error(`${name}: ${shown} is not <host>=<upstream>:<port>`);
    const host = normalizeHost(match[1] ?? '');
    const upstream = normalizeHost(match[2] ?? '');
    const port = Number.parseInt(match[3] ?? '', 10);
    if (!isHostName(host)) throw new Error(`${name}: ${shown} does not name a host`);
    if (!hosts.has(host))
      throw new Error(
        `${name}: ${describeEntry(host, index)} is not in EXECUTOR_EGRESS_HOSTS or EXECUTOR_EGRESS_RUNTIME_HOSTS`,
      );
    if (passthrough.has(host)) throw new Error(`${name}: "${host}" is mapped twice`);
    if (!isUpstreamHost(upstream))
      throw new Error(`${name}: ${shown} has no valid upstream host name or IPv4 address`);
    if (port < 1 || port > 65535) throw new Error(`${name}: ${shown} has no valid port (1-65535)`);
    passthrough.set(host, { host: upstream, port });
  });
  return passthrough;
}

/** The sandbox decision for one CONNECT target before resolution. */
export function decideSandbox(
  policy: SandboxPolicy,
  hostRaw: string,
  port: number,
): SandboxDecision {
  const host = normalizeHost(hostRaw);
  if (!isHostName(host)) return { allow: false, reason: 'malformed' };
  if (port !== 443) return { allow: false, reason: 'port' };
  const matched = policy.hosts.get(host);
  return matched === undefined ? { allow: false, reason: 'host' } : { allow: true, list: matched };
}

/*
 * Allowlist mode (EGRESS_MODE=allowlist): the per-role proxy in front of a
 * non-sandbox caller on Kubernetes, such as the agent or the CLI runtime.
 * Every client gets the same allowlist, EGRESS_ALLOWED_HOSTS, matched by
 * exact host name on port 443 only; a NetworkPolicy, not the client's
 * address, decides who may reach the proxy. There is no passthrough and no
 * list name: one proxy serves one caller role.
 */

export interface AllowlistPolicy {
  mode: 'allowlist';
  /** Admitted host names, exact. */
  hosts: ReadonlySet<string>;
}

export type AllowlistDecision =
  { allow: true } | { allow: false; reason: 'port' | 'host' | 'malformed' };

/** Settings of the other modes; set in allowlist mode they refuse startup. */
const NOT_IN_ALLOWLIST_MODE = [
  'EXECUTOR_EGRESS_HOSTS',
  'EXECUTOR_EGRESS_RUNTIME_HOSTS',
  'EGRESS_CONNECT_PASSTHROUGH',
] as const;

/** The allowlist; throws (startup refuses) on an invalid host, an empty list or a setting of another mode. */
export function allowlistPolicyFromEnv(get: PolicyEnv): AllowlistPolicy {
  for (const name of NOT_IN_ALLOWLIST_MODE)
    if ((get(name) ?? '').trim().length > 0)
      throw new Error(`${name} is a sandbox mode setting; EGRESS_MODE=allowlist does not use it`);
  const hosts = new Set<string>();
  list(get('EGRESS_ALLOWED_HOSTS')).forEach((host, index) => {
    if (!isHostName(host))
      throw new Error(`EGRESS_ALLOWED_HOSTS: ${describeEntry(host, index)} is not a host name`);
    hosts.add(host);
  });
  if (hosts.size === 0)
    throw new Error('EGRESS_MODE=allowlist needs at least one host in EGRESS_ALLOWED_HOSTS');
  return { mode: 'allowlist', hosts };
}

/** The allowlist decision for one CONNECT target before resolution. */
export function decideAllowlist(
  policy: AllowlistPolicy,
  hostRaw: string,
  port: number,
): AllowlistDecision {
  const host = normalizeHost(hostRaw);
  if (!isHostName(host)) return { allow: false, reason: 'malformed' };
  if (port !== 443) return { allow: false, reason: 'port' };
  return policy.hosts.has(host) ? { allow: true } : { allow: false, reason: 'host' };
}
