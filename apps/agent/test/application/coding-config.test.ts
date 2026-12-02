/**
 * One case table for the agent's startup configuration, the coding switches
 * first. Every case runs through startup and through `admin-cli config-check
 * --role agent`, so both always accept and refuse the same configurations
 * with the same reason. Each case starts from a complete agent environment.
 */
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { startNativeAnswerProcess } from '../../src/bootstrap/application.js';
import { runConfigCheck } from '../../src/bootstrap/config-check.js';
import { codingConfiguration } from '../../src/bootstrap/configuration.js';
import { RuntimeConfigurationError } from '../../src/infrastructure/configuration-error.js';

const root = mkdtempSync(join(tmpdir(), 'coding-config-'));
const store = join(root, 'store');
const file = join(root, 'file');
const readonly = join(root, 'readonly');
writeFileSync(file, '');
mkdirSync(store);
mkdirSync(readonly);
chmodSync(readonly, 0o500);
afterAll(() => {
  chmodSync(readonly, 0o700);
  rmSync(root, { recursive: true, force: true });
});

/** Every other setting startup requires; PostgreSQL on a closed loopback port. */
const service: Record<string, string> = {
  SERVICE_TOKEN: 'fixture-service-token',
  ADMIN_URL: 'http://admin:9883',
  ADMIN_INTERNAL_TOKEN: 'fixture-admin-token',
  NATIVE_ADAPTER_URL: 'http://adapter:9881',
  MODEL_CATALOG: JSON.stringify([{ key: 'primary', route: 'anthropic', model: 'fixture' }]),
  MODEL_DEFAULT_KEY: 'primary',
  NATIVE_ANTHROPIC_API_KEY: 'synthetic-key',
  SUPPORT_AGENT_INSTANCE: 'fixture',
  NATIVE_PG_HOST: '127.0.0.1',
  NATIVE_PG_PORT: '1',
  NATIVE_PG_PASSWORD: 'fixture-password',
  NATIVE_APPLICATION_PORT: '9880',
};

const cli = { CLI_RUNTIME_URL: 'http://cli-runtime:9877', CLI_RUNTIME_TOKEN: 'fixture' };
const explore = { ...cli, CODING_MODE: 'explore', NATIVE_CODING_STORE: store };

interface Case {
  name: string;
  env: Record<string, string>;
  /** Refusal reason; `undefined` means accepted with this coding mode. */
  refused?: string;
  mode?: 'off' | 'explore';
  /** Only the store's filesystem check differs offline. */
  offline?: { refused?: string; mode?: 'off' | 'explore' };
}

const cases: Case[] = [
  { name: 'defaults to off', env: {}, mode: 'off' },
  { name: 'off explicitly', env: { CODING_MODE: 'off' }, mode: 'off' },
  {
    name: 'blank values are the defaults',
    env: { CODING_MODE: ' ', CODING_PUBLISH: '', CI_FIX_MAX_ATTEMPTS: ' ' },
    mode: 'off',
  },
  {
    name: 'ignores the coding settings while off',
    env: {
      CODING_MODE: 'off',
      NATIVE_CODING_STORE: 'relative/store',
      CODING_WORKSPACE_TTL_DAYS: 'never',
    },
    mode: 'off',
  },
  {
    name: 'publish off and no babysit are defaults too',
    env: { CODING_PUBLISH: 'off', CI_FIX_MAX_ATTEMPTS: '0' },
    mode: 'off',
  },
  {
    name: 'an unknown mode',
    env: { CODING_MODE: 'native' },
    refused: 'CODING_MODE must be one of off, explore, sandbox',
  },
  {
    name: 'an unknown publish value',
    env: { CODING_PUBLISH: 'yes' },
    refused: 'CODING_PUBLISH must be one of off, on',
  },
  ...['11', '-1', '1.5', 'three'].map((value) => ({
    name: `babysit attempts ${value}`,
    env: { CI_FIX_MAX_ATTEMPTS: value },
    refused: 'CI_FIX_MAX_ATTEMPTS must be an integer from 0 to 10',
  })),
  {
    name: 'publish without sandbox',
    env: { ...explore, CODING_PUBLISH: 'on' },
    refused: 'CODING_PUBLISH=on requires CODING_MODE=sandbox',
  },
  {
    name: 'babysit without publish',
    env: { CI_FIX_MAX_ATTEMPTS: '3' },
    refused: 'CI_FIX_MAX_ATTEMPTS above 0 requires CODING_PUBLISH=on',
  },
  {
    name: 'sandbox before it is available',
    env: { ...explore, CODING_MODE: 'sandbox' },
    refused: 'CODING_MODE=sandbox is not available in this release',
  },
  {
    name: 'sandbox with publish and babysit before they are available',
    env: { ...explore, CODING_MODE: 'sandbox', CODING_PUBLISH: 'on', CI_FIX_MAX_ATTEMPTS: '3' },
    refused: 'CODING_MODE=sandbox is not available in this release',
  },
  {
    name: 'explore without the CLI runtime',
    env: { CODING_MODE: 'explore', NATIVE_CODING_STORE: store },
    refused: 'CODING_MODE=explore requires CLI_RUNTIME_URL and CLI_RUNTIME_TOKEN',
  },
  {
    name: 'explore without a store',
    env: { ...cli, CODING_MODE: 'explore' },
    refused: 'CODING_MODE=explore requires NATIVE_CODING_STORE',
  },
  {
    name: 'explore with a relative store',
    env: { ...explore, NATIVE_CODING_STORE: 'relative/store' },
    refused: 'NATIVE_CODING_STORE must be an absolute path',
  },
  {
    name: 'explore with a missing store',
    env: { ...explore, NATIVE_CODING_STORE: join(root, 'missing') },
    refused: 'NATIVE_CODING_STORE must be a writable directory',
    offline: { mode: 'explore' },
  },
  {
    name: 'explore with a file as the store',
    env: { ...explore, NATIVE_CODING_STORE: file },
    refused: 'NATIVE_CODING_STORE must be a writable directory',
    offline: { mode: 'explore' },
  },
  {
    name: 'explore with a read-only store',
    env: { ...explore, NATIVE_CODING_STORE: readonly },
    refused: 'NATIVE_CODING_STORE must be a writable directory',
    offline: { mode: 'explore' },
  },
  { name: 'explore', env: explore, mode: 'explore' },
  {
    name: 'explore with a retention period',
    env: { ...explore, CODING_WORKSPACE_TTL_DAYS: '30' },
    mode: 'explore',
  },
  ...['0', '366', 'week'].map((value) => ({
    name: `explore with retention ${value}`,
    env: { ...explore, CODING_WORKSPACE_TTL_DAYS: value },
    refused: 'CODING_WORKSPACE_TTL_DAYS must be an integer from 1 to 365',
  })),
  {
    name: 'explore with a coding secret token',
    env: { ...explore, ADMIN_CODING_SECRET_TOKEN: 'c'.repeat(40) },
    mode: 'explore',
  },
  {
    name: 'a placeholder coding secret token',
    env: { ...explore, ADMIN_CODING_SECRET_TOKEN: '<operator: token>' },
    refused: 'ADMIN_CODING_SECRET_TOKEN required',
  },
  {
    name: 'explore holding the CLI runtime secret token',
    env: { ...explore, ADMIN_SECRET_TOKEN: 's'.repeat(40) },
    refused:
      'ADMIN_SECRET_TOKEN must not be set for the agent; coding uses ADMIN_CODING_SECRET_TOKEN',
  },
  {
    // Unchanged while coding is off.
    name: 'coding off with the CLI runtime secret token',
    env: { ...cli, ADMIN_SECRET_TOKEN: 's'.repeat(40) },
    mode: 'off',
  },
  {
    name: 'an incomplete CLI runtime',
    env: { CLI_RUNTIME_URL: 'http://cli-runtime:9877' },
    refused: 'CLI_RUNTIME_URL and CLI_RUNTIME_TOKEN must be configured together',
  },
  {
    name: 'a CLI runtime token without its URL',
    env: { CLI_RUNTIME_TOKEN: 'fixture' },
    refused: 'CLI_RUNTIME_URL and CLI_RUNTIME_TOKEN must be configured together',
  },
  {
    name: 'a placeholder CLI runtime token',
    env: { ...cli, CLI_RUNTIME_TOKEN: '<operator: token>' },
    refused: 'CLI_RUNTIME_TOKEN required',
  },
  ...(
    [
      ['SERVICE_TOKEN', '', 'SERVICE_TOKEN required'],
      ['ADMIN_INTERNAL_TOKEN', '<operator: token>', 'ADMIN_INTERNAL_TOKEN required'],
      ['ADMIN_URL', 'http://admin:9883/api', 'ADMIN_URL must be an http(s) origin'],
      ['ADMIN_URL', 'admin', 'ADMIN_URL must be an http(s) origin'],
      ['NATIVE_ADAPTER_URL', 'ftp://adapter', 'NATIVE_ADAPTER_URL must be an http(s) origin'],
      ['SUPPORT_AGENT_INSTANCE', '', 'SUPPORT_AGENT_INSTANCE required'],
      ['NATIVE_PG_HOST', '', 'NATIVE_PG_HOST required'],
      ['NATIVE_PG_PORT', '70000', 'NATIVE_PG_PORT must be a TCP port'],
      ['NATIVE_PG_PASSWORD', '', 'NATIVE_PG_PASSWORD or NATIVE_PG_PASSWORD_FILE requires a secret'],
      ['NATIVE_ANTHROPIC_AUTH_MODE', 'token', 'NATIVE_ANTHROPIC_AUTH_MODE is invalid'],
      [
        'NATIVE_APPLICATION_PORT',
        '65536',
        'NATIVE_APPLICATION_PORT must be a TCP port from 1 to 65535',
      ],
      [
        'EGRESS_PROXY_URL',
        'ftp://egress:3128',
        'EGRESS_PROXY_URL must be an absolute http(s) URL of the egress proxy',
      ],
      ['NATIVE_OBSERVABILITY_SOURCE', 'remote', 'invalid native observability source'],
      ['WEB_RUNTIME_URL', 'http://web-runtime:9878', 'WEB_RUNTIME_TOKEN required'],
    ] as const
  ).map(([name, value, refused]) => ({
    name: `${name}=${JSON.stringify(value)}`,
    env: { [name]: value },
    refused,
  })),
  {
    name: 'a CLI runtime URL with a path',
    env: { ...cli, CLI_RUNTIME_URL: 'http://cli-runtime:9877/api' },
    refused: 'CLI_RUNTIME_URL must be an http(s) origin',
  },
];

const asRoot = process.getuid?.() === 0;
const checkable = asRoot
  ? cases.filter((entry) => entry.env.NATIVE_CODING_STORE !== readonly)
  : cases;

describe('the coding switches', () => {
  it.each(checkable)('config-check and startup agree: $name', async (entry) => {
    for (const offline of [false, true]) {
      const expected = offline && entry.offline ? entry.offline : entry;
      const lines: string[] = [];
      const code = runConfigCheck(
        offline ? ['--offline'] : [],
        { ...service, ...entry.env },
        (line) => lines.push(line),
      );
      if (expected.refused !== undefined) {
        expect(code).toBe(1);
        expect(lines).toEqual([`config-check: agent configuration refused: ${expected.refused}`]);
      } else {
        expect(code).toBe(0);
        expect(lines).toEqual([
          `config-check: agent configuration accepted (coding ${expected.mode})`,
        ]);
      }
    }
    // Startup never runs offline. It refuses exactly what the check refuses;
    // an accepted configuration gets past every rule and fails only when it
    // connects to the (closed) database.
    const started = startNativeAnswerProcess({ ...service, ...entry.env });
    if (entry.refused !== undefined) {
      await expect(started).rejects.toThrow(RuntimeConfigurationError);
      await expect(started).rejects.toThrow(entry.refused);
    } else {
      const error = await started.then(
        () => undefined,
        (e: unknown) => e,
      );
      expect(error).toBeInstanceOf(Error);
      expect(error).not.toBeInstanceOf(RuntimeConfigurationError);
    }
  });

  it('reports the resolved explore settings', () => {
    expect(codingConfiguration(explore, { cli: true })).toEqual({
      mode: 'explore',
      storageDir: store,
      workspaceTtlDays: 7,
    });
  });

  it('prints no configured value', () => {
    const secret = 'secret-token-value-1234';
    for (const env of [
      { ...cli, CLI_RUNTIME_TOKEN: secret, CODING_MODE: 'native' },
      { ...explore, CLI_RUNTIME_TOKEN: secret, NATIVE_CODING_STORE: `${root}/${secret}` },
    ]) {
      const lines: string[] = [];
      runConfigCheck([], { ...service, ...env }, (line) => lines.push(line));
      expect(lines.join('\n')).not.toContain(secret);
    }
  });

  it('refuses usage errors and another role', () => {
    const lines: string[] = [];
    expect(runConfigCheck(['--unknown'], {}, (line) => lines.push(line))).toBe(64);
    expect(runConfigCheck(['--role', 'cli-runtime'], {}, (line) => lines.push(line))).toBe(64);
    expect(
      runConfigCheck(['--role', 'agent', '--offline'], service, (line) => lines.push(line)),
    ).toBe(0);
    expect(runConfigCheck(['--role', 'agent', '--offline'], {}, (line) => lines.push(line))).toBe(
      1,
    );
  });
});
