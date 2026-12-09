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
import { agentStartupSettings, codingConfiguration } from '../../src/bootstrap/configuration.js';
import { RuntimeConfigurationError } from '../../src/infrastructure/configuration-error.js';
import { POD_YAML, PVC_YAML } from '../infrastructure/sandbox/template-fixtures.js';

const root = mkdtempSync(join(tmpdir(), 'coding-config-'));
const store = join(root, 'store');
const file = join(root, 'file');
const readonly = join(root, 'readonly');
writeFileSync(file, '');
writeFileSync(join(root, 'pod.yaml'), POD_YAML);
writeFileSync(join(root, 'pvc.yaml'), PVC_YAML);
writeFileSync(join(root, 'bad-pod.yaml'), POD_YAML.replace('  runtimeClassName: gvisor\n', ''));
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
/** Every sandbox prerequisite: the explore ones plus the `SANDBOX_*` settings and templates. */
const sandbox = {
  ...explore,
  CODING_MODE: 'sandbox',
  SANDBOX_PROVIDER: 'kubernetes-pods',
  SANDBOX_NAMESPACE: 'agent-ns',
  SANDBOX_IMAGE: 'registry.example.com/sandbox@sha256:0000',
  SANDBOX_TEMPLATE_FILE: join(root, 'pod.yaml'),
  SANDBOX_CLAIM_TEMPLATE_FILE: join(root, 'pvc.yaml'),
};
/** Sandbox settings that would be refused, ignored while their mode is not sandbox. */
const brokenSandboxSettings = {
  SANDBOX_PROVIDER: 'kubernetes-claims',
  SANDBOX_MAX: 'many',
  SANDBOX_TEMPLATE_FILE: join(root, 'missing.yaml'),
};

interface Case {
  name: string;
  env: Record<string, string>;
  /** Refusal reason; `undefined` means accepted with this coding mode. */
  refused?: string;
  mode?: 'off' | 'explore' | 'sandbox';
  /** Only the store's filesystem check differs offline. */
  offline?: { refused?: string; mode?: 'off' | 'explore' | 'sandbox' };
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
    name: 'publish off and no repair budget are defaults too',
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
    name: `repair budget ${value}`,
    env: { CI_FIX_MAX_ATTEMPTS: value },
    refused: 'CI_FIX_MAX_ATTEMPTS must be an integer from 0 to 10',
  })),
  {
    name: 'publish without sandbox',
    env: { ...explore, CODING_PUBLISH: 'on' },
    refused: 'CODING_PUBLISH=on requires CODING_MODE=sandbox',
  },
  {
    name: 'a repair budget without publish',
    env: { CI_FIX_MAX_ATTEMPTS: '3' },
    refused: 'CI_FIX_MAX_ATTEMPTS above 0 requires CODING_PUBLISH=on',
  },
  { name: 'sandbox', env: sandbox, mode: 'sandbox' },
  {
    name: 'sandbox with the static provider',
    env: {
      ...explore,
      CODING_MODE: 'sandbox',
      SANDBOX_PROVIDER: 'static',
      SANDBOX_STATIC_URL: 'http://sandbox:8080',
      SANDBOX_STATIC_TOKEN: 't'.repeat(40),
    },
    mode: 'sandbox',
  },
  // Publication is available in sandbox mode.
  { name: 'sandbox with publish', env: { ...sandbox, CODING_PUBLISH: 'on' }, mode: 'sandbox' },
  // Publication always watches its pipelines; the repair budget is 0 to 10 fix runs.
  ...['0', '1', '3', '10'].map((value) => ({
    name: `sandbox with publish and repair budget ${value}`,
    env: { ...sandbox, CODING_PUBLISH: 'on', CI_FIX_MAX_ATTEMPTS: value },
    mode: 'sandbox' as const,
  })),
  {
    name: 'sandbox with publish and repair budget 11',
    env: { ...sandbox, CODING_PUBLISH: 'on', CI_FIX_MAX_ATTEMPTS: '11' },
    refused: 'CI_FIX_MAX_ATTEMPTS must be an integer from 0 to 10',
  },
  {
    name: 'sandbox with a repair budget but without publish',
    env: { ...sandbox, CI_FIX_MAX_ATTEMPTS: '3' },
    refused: 'CI_FIX_MAX_ATTEMPTS above 0 requires CODING_PUBLISH=on',
  },
  {
    name: 'draft merge requests with a repair budget',
    env: {
      ...sandbox,
      CODING_PUBLISH: 'on',
      CI_FIX_MAX_ATTEMPTS: '2',
      CODING_MR_DRAFT: 'on',
      CODING_MR_REVIEWERS: 'codereviewer, jane.doe',
    },
    mode: 'sandbox' as const,
  },
  {
    name: 'draft merge requests with no repair budget',
    env: { ...sandbox, CODING_PUBLISH: 'on', CODING_MR_DRAFT: 'on' },
    mode: 'sandbox' as const,
  },
  {
    name: 'review in advise with publish',
    env: { ...sandbox, CODING_PUBLISH: 'on', CODING_REVIEW: 'advise' },
    mode: 'sandbox' as const,
  },
  {
    name: 'review without publish',
    env: { ...sandbox, CODING_REVIEW: 'advise' },
    refused: 'CODING_REVIEW=advise requires CODING_PUBLISH=on',
  },
  {
    name: 'an unknown review value',
    env: { ...sandbox, CODING_PUBLISH: 'on', CODING_REVIEW: 'enforce' },
    refused: 'CODING_REVIEW must be one of off, advise',
  },
  {
    name: 'status messages with publish',
    env: { ...sandbox, CODING_PUBLISH: 'on', CODING_MR_STATUS: 'on' },
    mode: 'sandbox' as const,
  },
  {
    name: 'status messages without publish',
    env: { ...sandbox, CODING_MR_STATUS: 'on' },
    refused: 'CODING_MR_STATUS=on requires CODING_PUBLISH=on',
  },
  {
    name: 'status messages with coding off',
    env: { CODING_MR_STATUS: 'on' },
    refused: 'CODING_MR_STATUS=on requires CODING_PUBLISH=on',
  },
  {
    name: 'an unknown status message value',
    env: { ...sandbox, CODING_PUBLISH: 'on', CODING_MR_STATUS: 'yes' },
    refused: 'CODING_MR_STATUS must be one of off, on',
  },
  {
    name: 'mentions with status messages',
    env: { ...sandbox, CODING_PUBLISH: 'on', CODING_MR_STATUS: 'on', CODING_MR_MENTIONS: 'on' },
    mode: 'sandbox' as const,
  },
  {
    name: 'mentions without status messages',
    env: { ...sandbox, CODING_PUBLISH: 'on', CODING_MR_MENTIONS: 'on' },
    refused: 'CODING_MR_MENTIONS=on requires CODING_MR_STATUS=on',
  },
  {
    name: 'mentions with coding off',
    env: { CODING_MR_MENTIONS: 'on' },
    refused: 'CODING_MR_MENTIONS=on requires CODING_MR_STATUS=on',
  },
  {
    name: 'an unknown mentions value',
    env: { ...sandbox, CODING_PUBLISH: 'on', CODING_MR_STATUS: 'on', CODING_MR_MENTIONS: '1' },
    refused: 'CODING_MR_MENTIONS must be one of off, on',
  },
  {
    name: 'comment digests with status messages',
    env: { ...sandbox, CODING_PUBLISH: 'on', CODING_MR_STATUS: 'on', CODING_MR_DIGESTS: 'on' },
    mode: 'sandbox' as const,
  },
  {
    name: 'comment digests without status messages',
    env: { ...sandbox, CODING_PUBLISH: 'on', CODING_MR_DIGESTS: 'on' },
    refused: 'CODING_MR_DIGESTS=on requires CODING_MR_STATUS=on',
  },
  {
    name: 'comment digests with coding off',
    env: { CODING_MR_DIGESTS: 'on' },
    refused: 'CODING_MR_DIGESTS=on requires CODING_MR_STATUS=on',
  },
  {
    name: 'an unknown comment digests value',
    env: { ...sandbox, CODING_PUBLISH: 'on', CODING_MR_STATUS: 'on', CODING_MR_DIGESTS: 'yes' },
    refused: 'CODING_MR_DIGESTS must be one of off, on',
  },
  {
    name: 'draft merge requests without publish',
    env: { ...sandbox, CODING_MR_DRAFT: 'on' },
    refused: 'CODING_MR_DRAFT=on requires CODING_PUBLISH=on',
  },
  {
    name: 'an unknown draft value',
    env: { ...sandbox, CODING_PUBLISH: 'on', CI_FIX_MAX_ATTEMPTS: '2', CODING_MR_DRAFT: 'yes' },
    refused: 'CODING_MR_DRAFT must be one of off, on',
  },
  {
    name: 'reviewers without drafts',
    env: { ...sandbox, CODING_PUBLISH: 'on', CI_FIX_MAX_ATTEMPTS: '2', CODING_MR_REVIEWERS: 'x' },
    refused: 'CODING_MR_REVIEWERS requires CODING_MR_DRAFT=on',
  },
  ...['@jane', 'a,b,c,d,e,f', 'jane,Jane', 'has space'].map((value) => ({
    name: `reviewers ${value}`,
    env: {
      ...sandbox,
      CODING_PUBLISH: 'on',
      CI_FIX_MAX_ATTEMPTS: '2',
      CODING_MR_DRAFT: 'on',
      CODING_MR_REVIEWERS: value,
    },
    refused:
      'CODING_MR_REVIEWERS must be a comma list of at most 5 distinct GitLab usernames (without @)',
  })),
  {
    name: 'sandbox without the CLI runtime',
    env: { ...sandbox, CLI_RUNTIME_URL: '', CLI_RUNTIME_TOKEN: '' },
    refused: 'CODING_MODE=sandbox requires CLI_RUNTIME_URL and CLI_RUNTIME_TOKEN',
  },
  {
    name: 'sandbox without a store',
    env: { ...sandbox, NATIVE_CODING_STORE: '' },
    refused: 'CODING_MODE=sandbox requires NATIVE_CODING_STORE',
  },
  {
    name: 'sandbox with a read-only store',
    env: { ...sandbox, NATIVE_CODING_STORE: readonly },
    refused: 'NATIVE_CODING_STORE must be a writable directory',
    offline: { mode: 'sandbox' },
  },
  {
    name: 'sandbox holding the CLI runtime secret token',
    env: { ...sandbox, ADMIN_SECRET_TOKEN: 's'.repeat(40) },
    refused:
      'ADMIN_SECRET_TOKEN must not be set for the agent; coding uses ADMIN_CODING_SECRET_TOKEN',
  },
  ...(
    [
      ['SANDBOX_PROVIDER', '', 'SANDBOX_PROVIDER required'],
      [
        'SANDBOX_PROVIDER',
        'kubernetes-claims',
        'SANDBOX_PROVIDER must be one of kubernetes-pods, static',
      ],
      ['SANDBOX_IMAGE', '', 'SANDBOX_IMAGE required'],
      ['SANDBOX_TEMPLATE_FILE', '', 'SANDBOX_TEMPLATE_FILE required'],
      ['SANDBOX_TEMPLATE_FILE', join(root, 'missing.yaml'), 'SANDBOX_TEMPLATE_FILE unreadable'],
      [
        'SANDBOX_TEMPLATE_FILE',
        join(root, 'bad-pod.yaml'),
        'SANDBOX_TEMPLATE_FILE must set runtimeClassName',
      ],
      ['SANDBOX_CLAIM_TEMPLATE_FILE', '', 'SANDBOX_CLAIM_TEMPLATE_FILE required'],
      [
        'SANDBOX_NAMESPACE',
        'Not_A_Namespace',
        'SANDBOX_NAMESPACE must be a Kubernetes namespace name',
      ],
      ['SANDBOX_MAX', '0', 'SANDBOX_MAX must be an integer from 1 to 100'],
      ['SANDBOX_MAX_PARKED', '101', 'SANDBOX_MAX_PARKED must be an integer from 1 to 100'],
      [
        'SANDBOX_IDLE_TTL_SECONDS',
        '59',
        'SANDBOX_IDLE_TTL_SECONDS must be an integer from 60 to 86400',
      ],
      [
        'SANDBOX_PARK_TTL_DAYS',
        '8',
        'SANDBOX_PARK_TTL_DAYS must not exceed CODING_WORKSPACE_TTL_DAYS',
      ],
      [
        'SANDBOX_READY_TIMEOUT_SECONDS',
        '10',
        'SANDBOX_READY_TIMEOUT_SECONDS must be an integer from 30 to 3600',
      ],
      [
        'SANDBOX_COMMAND_TIMEOUT_MS',
        '999',
        'SANDBOX_COMMAND_TIMEOUT_MS must be an integer from 1000 to 3600000',
      ],
      [
        'SUPPORT_AGENT_INSTANCE',
        'not a label',
        'SUPPORT_AGENT_INSTANCE must be a valid Kubernetes label value for the sandbox owner',
      ],
    ] as const
  ).map(([name, value, refused]) => ({
    name: `sandbox with ${name}=${JSON.stringify(value)}`,
    env: { ...sandbox, [name]: value },
    refused,
  })),
  {
    name: 'sandbox with the static provider but no endpoint',
    env: { ...sandbox, SANDBOX_PROVIDER: 'static', SANDBOX_STATIC_TOKEN: 't'.repeat(40) },
    refused: 'SANDBOX_STATIC_URL required',
  },
  {
    name: 'sandbox settings are ignored while off',
    env: { CODING_MODE: 'off', ...brokenSandboxSettings },
    mode: 'off',
  },
  {
    name: 'sandbox settings are ignored in explore',
    env: { ...explore, ...brokenSandboxSettings },
    mode: 'explore',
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
      ['NATIVE_OUTPUT_TOKENS_ANSWER', '0', 'Invalid NATIVE_OUTPUT_TOKENS_ANSWER'],
      ['NATIVE_OUTPUT_TOKENS_EXPLORE', 'abc', 'Invalid NATIVE_OUTPUT_TOKENS_EXPLORE'],
      ['NATIVE_OUTPUT_TOKENS_SANDBOX', '0', 'Invalid NATIVE_OUTPUT_TOKENS_SANDBOX'],
      ['NATIVE_OUTPUT_TOKENS_REVIEW', 'abc', 'Invalid NATIVE_OUTPUT_TOKENS_REVIEW'],
      ['NATIVE_LENGTH_RETRIES', 'abc', 'Invalid NATIVE_LENGTH_RETRIES'],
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

describe('the coding switches', () => {
  it.for(cases)('config-check and startup agree: $name', async (entry, { skip }) => {
    skip(asRoot && entry.env.NATIVE_CODING_STORE === readonly, 'root can write a read-only store');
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

  it('uses the default output and retry limits for empty values and accepts zero retries', () => {
    const env = {
      ...service,
      NATIVE_OUTPUT_TOKENS_ANSWER: '',
      NATIVE_OUTPUT_TOKENS_EXPLORE: '',
      NATIVE_OUTPUT_TOKENS_SANDBOX: '',
      NATIVE_OUTPUT_TOKENS_REVIEW: '',
      NATIVE_LENGTH_RETRIES: '',
    };
    expect(agentStartupSettings(env)).toMatchObject({
      outputCaps: { answer: 32_000, explore: 32_000, sandbox: 32_000, review: 32_000 },
      lengthRetries: 2,
    });
    expect(agentStartupSettings({ ...env, NATIVE_LENGTH_RETRIES: '0' }).lengthRetries).toBe(0);
  });

  it('reports the resolved explore settings', () => {
    expect(codingConfiguration(explore, { cli: true })).toEqual({
      mode: 'explore',
      storageDir: store,
      workspaceTtlDays: 7,
    });
  });

  it('reports CODING_PUBLISH in sandbox mode: off by default, on when set', () => {
    expect(codingConfiguration({ ...service, ...sandbox }, { cli: true })).toMatchObject({
      mode: 'sandbox',
      publish: false,
    });
    expect(
      codingConfiguration({ ...service, ...sandbox, CODING_PUBLISH: 'on' }, { cli: true }),
    ).toMatchObject({ mode: 'sandbox', publish: true });
  });

  it('reports CI_FIX_MAX_ATTEMPTS, the repair budget, with publication: 0 by default, the value when set', () => {
    expect(
      codingConfiguration({ ...service, ...sandbox, CODING_PUBLISH: 'on' }, { cli: true }),
    ).toMatchObject({ mode: 'sandbox', publish: true, ciFixMaxAttempts: 0 });
    expect(
      codingConfiguration(
        { ...service, ...sandbox, CODING_PUBLISH: 'on', CI_FIX_MAX_ATTEMPTS: '3' },
        { cli: true },
      ),
    ).toMatchObject({ mode: 'sandbox', publish: true, ciFixMaxAttempts: 3 });
  });

  it('reports draft merge requests and their reviewers: off and none by default', () => {
    const watch = { ...service, ...sandbox, CODING_PUBLISH: 'on', CI_FIX_MAX_ATTEMPTS: '2' };
    expect(codingConfiguration(watch, { cli: true })).toMatchObject({
      mrDraft: false,
      mrReviewers: [],
    });
    expect(
      codingConfiguration(
        { ...watch, CODING_MR_DRAFT: 'on', CODING_MR_REVIEWERS: ' codereviewer , jane.doe ,' },
        { cli: true },
      ),
    ).toMatchObject({ mrDraft: true, mrReviewers: ['codereviewer', 'jane.doe'] });
  });

  it('reports the status messages: off by default, on when set', () => {
    const publish = { ...service, ...sandbox, CODING_PUBLISH: 'on' };
    expect(codingConfiguration(publish, { cli: true })).toMatchObject({ mrStatus: false });
    expect(
      codingConfiguration({ ...publish, CODING_MR_STATUS: 'on' }, { cli: true }),
    ).toMatchObject({ mrStatus: true });
  });

  it('reports the mentions: off by default, on when set', () => {
    const status = { ...service, ...sandbox, CODING_PUBLISH: 'on', CODING_MR_STATUS: 'on' };
    expect(codingConfiguration(status, { cli: true })).toMatchObject({ mrMentions: false });
    expect(
      codingConfiguration({ ...status, CODING_MR_MENTIONS: 'on' }, { cli: true }),
    ).toMatchObject({ mrMentions: true });
  });

  it('reports the comment digests: off by default, on when set', () => {
    const status = { ...service, ...sandbox, CODING_PUBLISH: 'on', CODING_MR_STATUS: 'on' };
    expect(codingConfiguration(status, { cli: true })).toMatchObject({ mrDigests: false });
    expect(
      codingConfiguration({ ...status, CODING_MR_DIGESTS: 'on' }, { cli: true }),
    ).toMatchObject({ mrDigests: true });
  });

  it('reports the review: off by default, on under advise', () => {
    const publish = { ...service, ...sandbox, CODING_PUBLISH: 'on' };
    expect(codingConfiguration(publish, { cli: true })).toMatchObject({ review: false });
    expect(
      codingConfiguration({ ...publish, CODING_REVIEW: 'advise' }, { cli: true }),
    ).toMatchObject({ review: true });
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
