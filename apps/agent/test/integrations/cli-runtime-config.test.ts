/**
 * One case table for the CLI runtime's startup configuration: the server and
 * `admin-cli config-check --role cli-runtime` share `cliRuntimeConfiguration`,
 * and every refusal is checked through both.
 */
import { afterEach, expect, it, vi } from 'vitest';
import { runCliRuntimeConfigCheck } from '../../../tool-runtime/src/config-check.js';
import { startCliRuntimeServer } from '../../../tool-runtime/src/main.js';
import { cliRuntimeConfiguration } from '../../../tool-runtime/src/startup-config.js';
import { FORBIDDEN_CLI_RUNTIME_ENV } from '../../../tool-runtime/src/forbidden-env.js';

afterEach(() => vi.unstubAllEnvs());

const base = { CLI_RUNTIME_TOKEN: 'fixture', GITLAB_HOSTS: 'gitlab.example.com' };

const refused: Array<{ env: Record<string, string>; reason: string }> = [
  { env: {}, reason: 'CLI_RUNTIME_TOKEN is required' },
  { env: { CLI_RUNTIME_TOKEN: '  ' }, reason: 'CLI_RUNTIME_TOKEN is required' },
  {
    env: { ...base, SERVICE_TOKEN: 'x' },
    reason: 'CLI runtime must not receive controller credentials (SERVICE_TOKEN)',
  },
  {
    env: { ...base, SUPPORT_AGENT_SERVICE_TOKEN: 'x' },
    reason: 'CLI runtime must not receive controller credentials (SUPPORT_AGENT_SERVICE_TOKEN)',
  },
  {
    env: { ...base, NATIVE_WEB_FETCH_API_KEY: 'x' },
    reason: 'CLI runtime must not receive controller credentials (NATIVE_WEB_FETCH_API_KEY)',
  },
  {
    env: { ...base, SLACK_BOT_TOKEN: 'xoxb-1', ANTHROPIC_API_KEY: 'x' },
    reason:
      'CLI runtime must not receive controller credentials (SLACK_BOT_TOKEN,ANTHROPIC_API_KEY)',
  },
  {
    env: { ...base, MCP_DENY_CIDRS: '8.8.8.8,' },
    reason: 'MCP_DENY_CIDRS: invalid entry at position 2',
  },
  {
    env: { ...base, MCP_DENY_CIDRS: 'synthetic-pasted-secret' },
    reason: 'MCP_DENY_CIDRS: invalid entry at position 1',
  },
  {
    env: { ...base, MCP_MESH_ROUTED_HOSTS: '*.good.example,synthetic-pasted-secret' },
    reason: 'MCP_MESH_ROUTED_HOSTS: invalid entry at position 2',
  },
  {
    env: { ...base, MCP_EGRESS_PROXY_URL: 'file:///tmp/foo' },
    reason: 'Invalid MCP_EGRESS_PROXY_URL',
  },
  ...['0', '65536', '99999', 'http', '9877x'].map((port) => ({
    env: { ...base, CLI_RUNTIME_PORT: port },
    reason: 'CLI_RUNTIME_PORT must be a TCP port from 1 to 65535',
  })),
  { env: { ...base, EGRESS_PROXY_URL: 'ftp://egress:3128' }, reason: 'EGRESS_PROXY_URL must be' },
  { env: { ...base, EGRESS_PROXY_URL: 'egress:3128:x' }, reason: 'EGRESS_PROXY_URL must be' },
  ...['yes', 'ON', 'true', '1', 'sandbox'].map((value) => ({
    env: { ...base, CODING_PUBLISH: value },
    reason: 'CODING_PUBLISH must be one of off, on',
  })),
];

it.each(refused)(
  'config-check and startup refuse alike: $reason (row %$)',
  async ({ env, reason }) => {
    const lines: string[] = [];
    expect(
      runCliRuntimeConfigCheck(['--offline', '--role', 'cli-runtime'], env, (line) =>
        lines.push(line),
      ),
    ).toBe(1);
    expect(lines).toHaveLength(1);
    expect(lines[0]).not.toContain('synthetic-pasted-secret');
    expect(lines[0]).toContain(`config-check: cli-runtime configuration refused: ${reason}`);
    // Startup reads process.env: replace every variable the rules look at.
    for (const name of [
      'CLI_RUNTIME_TOKEN',
      'CLI_RUNTIME_PORT',
      'EGRESS_PROXY_URL',
      'MCP_DENY_CIDRS',
      'MCP_MESH_ROUTED_HOSTS',
      'MCP_EGRESS_PROXY_URL',
      'CODING_PUBLISH',
      ...FORBIDDEN_CLI_RUNTIME_ENV,
    ])
      vi.stubEnv(name, env[name] ?? '');
    await expect(startCliRuntimeServer()).rejects.toThrow(reason);
  },
);

it('accepts a clean configuration with its admitted hosts and port', () => {
  const lines: string[] = [];
  expect(
    runCliRuntimeConfigCheck(['--role', 'cli-runtime'], base, (line) => lines.push(line)),
  ).toBe(0);
  expect(lines).toEqual(['config-check: cli-runtime configuration accepted']);
  const accepted = cliRuntimeConfiguration({
    ...base,
    CLI_RUNTIME_PORT: '9900',
    ATLASSIAN_SITES: 'example.atlassian.net',
    DATADOG_SITES: 'datadoghq.eu',
    CLOUDFLARE_HOSTS: 'api.cloudflare.com',
    ADMIN_URL: 'http://admin:9883',
    ADMIN_INTERNAL_TOKEN: 'admin-token',
  });
  expect([...accepted.admitted.gitlab]).toEqual(['gitlab.example.com']);
  expect(accepted.port).toBe(9900);
  expect(cliRuntimeConfiguration(base).port).toBe(9877);
  expect(cliRuntimeConfiguration({ ...base, CLI_RUNTIME_PORT: '65535' }).port).toBe(65535);
  expect(cliRuntimeConfiguration(base).proxyUrl).toBeUndefined();
  expect(
    cliRuntimeConfiguration({ ...base, EGRESS_PROXY_URL: 'http://egress:3128' }).proxyUrl,
  ).toBe('http://egress:3128');
});

it('reads CODING_PUBLISH: off by default, on only when set to on', () => {
  expect(cliRuntimeConfiguration(base).codingPublish).toBe(false);
  for (const value of ['', ' ', 'off', ' off '])
    expect(cliRuntimeConfiguration({ ...base, CODING_PUBLISH: value }).codingPublish).toBe(false);
  for (const value of ['on', ' on '])
    expect(cliRuntimeConfiguration({ ...base, CODING_PUBLISH: value }).codingPublish).toBe(true);
  const lines: string[] = [];
  expect(
    runCliRuntimeConfigCheck(
      ['--offline', '--role', 'cli-runtime'],
      { ...base, CODING_PUBLISH: 'on' },
      (line) => lines.push(line),
    ),
  ).toBe(0);
  expect(lines).toEqual(['config-check: cli-runtime configuration accepted']);
});

it('refuses usage errors and the agent role', () => {
  const print = () => undefined;
  expect(runCliRuntimeConfigCheck(['--role', 'cli-runtime', '--bogus'], base, print)).toBe(64);
  expect(runCliRuntimeConfigCheck([], base, print)).toBe(64);
  expect(runCliRuntimeConfigCheck(['--role', 'agent'], base, print)).toBe(64);
});

it('prints no configured value', () => {
  const lines: string[] = [];
  runCliRuntimeConfigCheck(
    ['--role', 'cli-runtime'],
    { CLI_RUNTIME_TOKEN: 'fixture', SERVICE_TOKEN: 'secret-service-token-1234' },
    (line) => lines.push(line),
  );
  expect(lines.join('\n')).not.toContain('secret-service-token-1234');
});
