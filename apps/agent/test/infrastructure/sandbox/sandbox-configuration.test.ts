/**
 * `SANDBOX_*` settings (handover section 8, rows Sandbox settings and Owner
 * label): defaults, bounds, the owner, the namespace fallback, the static
 * provider's endpoint and token, and the template files.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { sandboxConfiguration } from '../../../src/bootstrap/sandbox-configuration.js';
import { codingConfiguration } from '../../../src/bootstrap/configuration.js';
import { POD_YAML, PVC_YAML } from './template-fixtures.js';

let dir: string;
let env: NodeJS.ProcessEnv;
let serviceAccountDir: string;

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sandbox-config-'));
  fs.writeFileSync(path.join(dir, 'pod.yaml'), POD_YAML);
  fs.writeFileSync(path.join(dir, 'pvc.yaml'), PVC_YAML);
  serviceAccountDir = path.join(dir, 'sa');
  fs.mkdirSync(serviceAccountDir);
  fs.writeFileSync(path.join(serviceAccountDir, 'namespace'), 'agent-ns\n');
  env = {
    SANDBOX_PROVIDER: 'kubernetes-pods',
    SUPPORT_AGENT_INSTANCE: 'instance-a',
    SANDBOX_IMAGE: 'registry.example.com/sandbox@sha256:0000',
    SANDBOX_TEMPLATE_FILE: path.join(dir, 'pod.yaml'),
    SANDBOX_CLAIM_TEMPLATE_FILE: path.join(dir, 'pvc.yaml'),
  };
});
afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

const parse = (extra: NodeJS.ProcessEnv = {}, owner?: string) =>
  sandboxConfiguration({ ...env, ...extra }, { serviceAccountDir, owner });

it('defaults every limit and the namespace to the pod’s own', () => {
  const config = parse();
  expect(config).toMatchObject({
    provider: 'kubernetes-pods',
    owner: 'instance-a',
    namespace: 'agent-ns',
    image: 'registry.example.com/sandbox@sha256:0000',
    limits: {
      max: 5,
      maxParked: 5,
      idleTtlSeconds: 1800,
      parkTtlDays: 2,
      readyTimeoutSeconds: 300,
      commandTimeoutMs: 600000,
    },
  });
  expect(parse({ SANDBOX_NAMESPACE: 'sandboxes' })).toMatchObject({ namespace: 'sandboxes' });
});

it('reads every limit and refuses values out of range', () => {
  expect(
    parse({
      SANDBOX_MAX: '2',
      SANDBOX_MAX_PARKED: '1',
      SANDBOX_IDLE_TTL_SECONDS: '600',
      SANDBOX_PARK_TTL_DAYS: '7',
      SANDBOX_READY_TIMEOUT_SECONDS: '120',
      SANDBOX_COMMAND_TIMEOUT_MS: '900000',
    }).limits,
  ).toEqual({
    max: 2,
    maxParked: 1,
    idleTtlSeconds: 600,
    parkTtlDays: 7,
    readyTimeoutSeconds: 120,
    commandTimeoutMs: 900000,
  });
  for (const [name, value] of [
    ['SANDBOX_MAX', '0'],
    ['SANDBOX_MAX_PARKED', '0'],
    ['SANDBOX_MAX', 'five'],
    ['SANDBOX_IDLE_TTL_SECONDS', '-1'],
    ['SANDBOX_READY_TIMEOUT_SECONDS', '1.5'],
    ['SANDBOX_COMMAND_TIMEOUT_MS', '99999999999'],
  ] as const)
    expect(() => parse({ [name]: value })).toThrow(name);
});

it('keeps the park TTL at most the workspace TTL', () => {
  expect(() => parse({ SANDBOX_PARK_TTL_DAYS: '8' })).toThrow(
    'SANDBOX_PARK_TTL_DAYS must not exceed CODING_WORKSPACE_TTL_DAYS',
  );
  expect(() => parse({ SANDBOX_PARK_TTL_DAYS: '3', CODING_WORKSPACE_TTL_DAYS: '2' })).toThrow(
    'must not exceed',
  );
  expect(
    parse({ SANDBOX_PARK_TTL_DAYS: '2', CODING_WORKSPACE_TTL_DAYS: '2' }).limits,
  ).toMatchObject({ parkTtlDays: 2 });
});

it('requires the provider, image, both templates and an owner label value', () => {
  for (const name of [
    'SANDBOX_PROVIDER',
    'SANDBOX_IMAGE',
    'SANDBOX_TEMPLATE_FILE',
    'SANDBOX_CLAIM_TEMPLATE_FILE',
    'SUPPORT_AGENT_INSTANCE',
  ])
    expect(() => parse({ [name]: '' })).toThrow(name);
  expect(() => parse({ SANDBOX_PROVIDER: 'kubernetes-claims' })).toThrow(
    'SANDBOX_PROVIDER must be one of kubernetes-pods, static',
  );
  expect(() => parse({ SANDBOX_PROVIDER: 'fake' })).toThrow('SANDBOX_PROVIDER');
  expect(() => parse({ SUPPORT_AGENT_INSTANCE: 'has space' })).toThrow('label value');
  expect(parse({}, 'instance-a-check-0123').owner).toBe('instance-a-check-0123');
  expect(() => parse({}, '-bad')).toThrow('label value');
});

it('refuses an unreadable or rejected template file by setting name', () => {
  expect(() => parse({ SANDBOX_TEMPLATE_FILE: path.join(dir, 'missing.yaml') })).toThrow(
    /^SANDBOX_TEMPLATE_FILE unreadable$/,
  );
  fs.writeFileSync(
    path.join(dir, 'pod.yaml'),
    POD_YAML.replace('spec:\n', 'spec:\n  hostPID: true\n'),
  );
  expect(() => parse()).toThrow(/^SANDBOX_TEMPLATE_FILE must not set hostPID$/);
  fs.writeFileSync(path.join(dir, 'pvc.yaml'), PVC_YAML.replace('20Gi', '{{ size }}'));
  fs.writeFileSync(path.join(dir, 'pod.yaml'), POD_YAML);
  expect(() => parse()).toThrow(/^SANDBOX_CLAIM_TEMPLATE_FILE contains a templating marker/);
});

it('needs SANDBOX_NAMESPACE outside a pod and refuses an invalid one', () => {
  expect(() => sandboxConfiguration(env, { serviceAccountDir: path.join(dir, 'none') })).toThrow(
    'SANDBOX_NAMESPACE required',
  );
  expect(() => parse({ SANDBOX_NAMESPACE: 'Not_A_Namespace' })).toThrow('SANDBOX_NAMESPACE');
});

it('configures the static provider with its endpoint and token (also from a file)', () => {
  const base = {
    SANDBOX_PROVIDER: 'static',
    SUPPORT_AGENT_INSTANCE: 'instance-a',
    SANDBOX_STATIC_URL: 'http://sandbox:8080',
  };
  expect(sandboxConfiguration({ ...base, SANDBOX_STATIC_TOKEN: 'fixture' })).toMatchObject({
    provider: 'static',
    url: 'http://sandbox:8080',
    token: 'fixture',
  });
  const file = path.join(dir, 'token');
  fs.writeFileSync(file, 'from-file\n');
  expect(sandboxConfiguration({ ...base, SANDBOX_STATIC_TOKEN_FILE: file })).toMatchObject({
    token: 'from-file',
  });
  expect(() => sandboxConfiguration(base)).toThrow('SANDBOX_STATIC_TOKEN');
  expect(() =>
    sandboxConfiguration({
      ...base,
      SANDBOX_STATIC_URL: 'http://sandbox:8080/x',
      SANDBOX_STATIC_TOKEN: 't',
    }),
  ).toThrow('SANDBOX_STATIC_URL');
});

it('is part of the coding configuration in sandbox mode, and ignored otherwise', () => {
  const store = path.join(dir, 'store');
  fs.mkdirSync(store);
  const coding = { CODING_MODE: 'sandbox', NATIVE_CODING_STORE: store, SANDBOX_NAMESPACE: 'ns' };
  expect(codingConfiguration({ ...env, ...coding }, { cli: true })).toMatchObject({
    mode: 'sandbox',
    storageDir: store,
    workspaceTtlDays: 7,
    sandbox: { provider: 'kubernetes-pods', owner: 'instance-a', namespace: 'ns' },
  });
  // Offline without SANDBOX_NAMESPACE the pod's own namespace stays unresolved.
  expect(
    codingConfiguration({ ...env, ...coding, SANDBOX_NAMESPACE: '' }, { cli: true, offline: true }),
  ).toMatchObject({ mode: 'sandbox', sandbox: { namespace: '' } });
  expect(
    codingConfiguration(
      { ...env, CODING_MODE: 'explore', NATIVE_CODING_STORE: store },
      { cli: true },
    ),
  ).toEqual({ mode: 'explore', storageDir: store, workspaceTtlDays: 7 });
});
