import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { parse } from 'yaml';
import { randomUUID } from 'node:crypto';
import { describe, expect, it, vi } from 'vitest';
import {
  MODEL_SETTING_NAMES,
  parseModelCatalog,
} from '../../apps/agent/src/contracts/model-catalog.js';
// @ts-expect-error operational JavaScript
import { parseModelCatalog as deploymentCatalog } from '../../deploy/lib/model-catalog.mjs';
// @ts-expect-error operational JavaScript
import { deployment } from '../../deploy/lib/native-deployment.mjs';
// @ts-expect-error operational JavaScript
import { checkEnvParity } from '../../scripts/env-parity.mjs';
import { fakeDockerImport } from './fake-docker.js';

const repo = process.cwd();
const root = path.join(repo, 'artifacts', 'native-deployment', randomUUID());
fs.mkdirSync(root, { recursive: true });
function fixture() {
  const dir = path.join(root, randomUUID());
  fs.mkdirSync(dir);
  fs.mkdirSync(path.join(dir, 'admin-store'));
  fs.writeFileSync(path.join(dir, 'runtime'), 'synthetic');
  fs.writeFileSync(path.join(dir, 'gateway'), 'synthetic');
  const env: Record<string, string> = {
    COMPOSE_PROJECT_NAME: 'native-test',
    SUPPORT_AGENT_INSTANCE: 'test',
    NATIVE_IMAGE_TAG: 'test',
    NATIVE_FRONTEND_SUBNET: '172.30.10.0/24',
    NATIVE_TOOLS_SUBNET: '172.30.11.0/24',
    NATIVE_MCP_SUBNET: '172.30.13.0/24',
    NATIVE_MCP_ADMIN_SUBNET: '172.30.14.0/24',
    NATIVE_DB_SUBNET: '172.30.12.0/24',
    SUPPORT_AGENT_SERVICE_TOKEN: 'synthetic-service',
    ADMIN_INTERNAL_TOKEN: 'synthetic-admin',
    CLI_RUNTIME_TOKEN: 'synthetic-tool',
    SLACK_APP_TOKEN: 'synthetic-slack',
    MODEL_CATALOG: JSON.stringify([{ key: 'small', route: 'anthropic', model: 'model' }]),
    MODEL_DEFAULT_KEY: 'small',
    GITLAB_HOSTS: 'gitlab.test.invalid',
    ADMIN_PUBLIC_URL: 'https://admin.test.invalid',
    ADMIN_HOST_PORT: '9883',
    ADMIN_STORE_DIR: path.join(dir, 'admin-store'),
    ADMIN_STORE_KEY: 'a'.repeat(64),
    ADMIN_SESSION_KEY: 'b'.repeat(64),
    SLACK_CLIENT_ID: 'synthetic-client',
    SLACK_CLIENT_SECRET: 'synthetic-secret',
    NATIVE_RUNTIME_PASSWORD_FILE: path.join(dir, 'runtime'),
    NATIVE_ANTHROPIC_API_KEY_FILE: path.join(dir, 'gateway'),
  };
  const save = () =>
    fs.writeFileSync(
      path.join(dir, '.env.testing'),
      Object.entries(env)
        .map(([k, v]) => `${k}=${v}`)
        .join('\n'),
    );
  save();
  fs.writeFileSync(
    path.join(dir, 'state.json'),
    JSON.stringify({ runtime: 'native-answer', idle: true, admitted: 0, waits: [] }),
  );
  fs.writeFileSync(
    path.join(dir, 'services.json'),
    JSON.stringify([
      {
        Id: 'owned',
        Config: { Labels: { 'com.docker.compose.service': 'native-answer' } },
        State: { Running: true },
      },
    ]),
  );
  fs.writeFileSync(
    path.join(dir, 'docker.cjs'),
    `const fs=require('fs'),root=__dirname,a=process.argv.slice(2);
fs.appendFileSync(root+'/calls.jsonl',JSON.stringify({args:a,env:Object.keys(process.env),stub:process.env.NATIVE_MODEL_STUB,coding:process.env.NATIVE_TEST_CODING_MODE,publish:process.env.NATIVE_TEST_CODING_PUBLISH,ciFix:process.env.NATIVE_TEST_CI_FIX_MAX_ATTEMPTS,draft:process.env.NATIVE_TEST_CODING_MR_DRAFT,status:process.env.NATIVE_TEST_CODING_MR_STATUS,review:process.env.NATIVE_TEST_CODING_REVIEW})+String.fromCharCode(10));
if(a[0]==='ps') console.log('owned');
else if(a[0]==='inspect') console.log(fs.readFileSync(root+'/services.json','utf8'));
else if(a.includes('exec')) {
  const once=root+'/busy-once.json';
  if(fs.existsSync(once)){console.log(fs.readFileSync(once,'utf8'));fs.unlinkSync(once);}
  else console.log(fs.readFileSync(root+'/state.json','utf8'));
}
if(a.includes('up')&&fs.existsSync(root+'/up-stderr.txt')){process.stderr.write(fs.readFileSync(root+'/up-stderr.txt','utf8'));process.exit(1);}
`,
  );
  const run = (script: string, args: string[], preload?: string) =>
    spawnSync(
      process.execPath,
      [
        '--import',
        fakeDockerImport,
        ...(preload ? ['--import', preload] : []),
        path.join(repo, 'scripts', script),
        ...args,
      ],
      {
        env: {
          FAKE_DOCKER: path.join(dir, 'docker.cjs'),
          DOCKER_HOST: process.env.DOCKER_HOST,
          PATH: process.env.PATH,
          NATIVE_IMAGE_TAG: 'ambient-wrong',
          SUPPORT_AGENT_SERVICE_TOKEN: 'ambient-private',
          Compose_File: 'ambient-compose',
          native_model_stub: '1',
          SERVICE_TOKEN: 'ambient-passthrough',
          HOST_TOOLING_DIR: 'ambient-host',
        },
        encoding: 'utf8',
      },
    );
  const calls = (): Array<{
    args: string[];
    env: string[];
    stub?: string;
    coding?: string;
    publish?: string;
    ciFix?: string;
    draft?: string;
    status?: string;
    review?: string;
  }> =>
    fs.existsSync(path.join(dir, 'calls.jsonl'))
      ? fs
          .readFileSync(path.join(dir, 'calls.jsonl'), 'utf8')
          .trim()
          .split('\n')
          .map((l) => JSON.parse(l))
      : [];
  return {
    dir,
    env,
    save,
    run,
    calls,
    marker: path.join(dir, 'artifacts/deploy-drain/native-test.json'),
  };
}
describe('native deployment conversion', () => {
  it('selects only active connection overlays and mounts them in execution only', () => {
    const f = fixture();
    f.env.MODEL_CATALOG = JSON.stringify([
      { key: 'gpt', route: 'openai', model: 'gpt-5' },
      { key: 'gcp-claude', route: 'vertex-claude', model: 'claude-sonnet@20250514' },
      { key: 'gemini', route: 'vertex-gemini', model: 'gemini-2.5-pro' },
    ]);
    f.env.MODEL_DEFAULT_KEY = 'gpt';
    f.env.NATIVE_ANTHROPIC_API_KEY_FILE = '';
    f.env.NATIVE_OPENAI_API_KEY_FILE = path.join(f.dir, 'synthetic-openai');
    f.env.NATIVE_VERTEX_CREDENTIALS_FILE = path.join(f.dir, 'synthetic-vertex');
    f.env.NATIVE_VERTEX_PROJECT = 'fixture-project';
    f.env.NATIVE_VERTEX_LOCATION = 'europe-west1';
    for (const file of [f.env.NATIVE_OPENAI_API_KEY_FILE, f.env.NATIVE_VERTEX_CREDENTIALS_FILE])
      fs.writeFileSync(file, 'synthetic');
    f.save();
    expect(deploymentCatalog(f.env.MODEL_CATALOG, f.env.MODEL_DEFAULT_KEY)).toEqual(
      parseModelCatalog(f.env.MODEL_CATALOG, f.env.MODEL_DEFAULT_KEY),
    );
    const result = f.run('test-stack.mjs', ['ps', '--instance-dir', f.dir]);
    expect(result.status, result.stderr).toBe(0);
    const args = f.calls().find((call) => call.args[0] === 'compose')!.args;
    for (const route of ['openai', 'vertex'])
      expect(args).toContain(path.join(repo, `deploy/compose.model-${route}.yaml`));
    expect(args).not.toContain(path.join(repo, 'deploy/compose.model-anthropic.yaml'));
    for (const connection of ['anthropic', 'openai', 'vertex']) {
      const overlay = parse(
        fs.readFileSync(path.join(repo, `deploy/compose.model-${connection}.yaml`), 'utf8'),
      );
      expect(Object.keys(overlay.services)).toEqual(['native-answer']);
      expect(overlay.services['native-answer'].secrets).toHaveLength(1);
      expect(Object.keys(overlay.secrets)).toEqual(overlay.services['native-answer'].secrets);
    }
    const base = parse(fs.readFileSync(path.join(repo, 'deploy/compose.yaml'), 'utf8'));
    for (const [service, config] of Object.entries<Record<string, unknown>>(base.services)) {
      for (const name of Object.keys(config.environment ?? {})) {
        if (!MODEL_SETTING_NAMES.some((setting) => setting === name)) continue;
        expect(['native-answer', 'admin', 'egress']).toContain(service);
        expect(name.endsWith('_FILE')).toBe(false);
      }
    }
    for (const service of ['native-answer', 'egress'])
      expect(base.services[service].environment.NATIVE_ANTHROPIC_BASE_URL).toBe(
        '${NATIVE_ANTHROPIC_BASE_URL:-}',
      );
  });

  it('requires complete isolated fetch transport configuration and selects its private overlay', () => {
    const f = fixture();
    f.env.NATIVE_WEB_RUNTIME_URL = 'http://test-web-runtime:9876';
    f.save();
    expect(f.run('test-stack.mjs', ['ps', '--instance-dir', f.dir]).status).toBe(2);
    expect(f.calls()).toHaveLength(0);
    f.env.WEB_RUNTIME_TOKEN = 'synthetic-test-web';
    f.env.NATIVE_WEB_NETWORK = 'test-webapi';
    f.save();
    const result = f.run('test-stack.mjs', ['ps', '--instance-dir', f.dir]);
    expect(result.status, result.stderr).toBe(0);
    expect(
      f
        .calls()
        .filter((c) => c.args[0] === 'compose')
        .every((c) => c.args.includes(path.join(repo, 'deploy/compose.web-fetch.yaml'))),
    ).toBe(true);
    const c = parse(fs.readFileSync('deploy/compose.web-fetch.yaml', 'utf8'));
    expect(c.services['native-answer'].networks).toEqual({ webapi: {} });
    expect(c.networks.webapi.external).toBe(true);
  });
  it('selects the page reader overlay only with the reader and in gateway mode', () => {
    const overlay = path.join(repo, 'deploy/compose.web-reader.yaml');
    const composeArgs = (f: ReturnType<typeof fixture>) =>
      f.calls().filter((c) => c.args[0] === 'compose');
    const off = fixture();
    expect(off.run('test-stack.mjs', ['ps', '--instance-dir', off.dir]).status).toBe(0);
    expect(composeArgs(off).some((c) => c.args.includes(overlay))).toBe(false);

    const f = fixture();
    f.env.NATIVE_WEB_FETCH_MODEL = 'gemini-test-flash';
    f.env.NATIVE_WEB_FETCH_API_KEY_FILE = path.join(f.dir, 'web-reader');
    f.env.NATIVE_WEB_FETCH_BASE_URL = '';
    fs.writeFileSync(f.env.NATIVE_WEB_FETCH_API_KEY_FILE, 'synthetic-reader-key', { mode: 0o644 });
    f.save();
    const result = f.run('test-stack.mjs', ['ps', '--instance-dir', f.dir]);
    expect(result.status, result.stderr).toBe(0);
    expect(composeArgs(f).length).toBeGreaterThan(0);
    expect(composeArgs(f).every((c) => c.args.includes(overlay))).toBe(true);
    expect(
      composeArgs(f).some((c) => c.args.includes(path.join(repo, 'deploy/compose.web-fetch.yaml'))),
    ).toBe(false);
    expect(deployment(path.join(f.dir, '.env.testing')).webFetch).toBe('reader');
    // Stub mode mounts no model credentials: no reader, and no key file check.
    expect(deployment(path.join(f.dir, '.env.testing'), { modelMode: 'stub' }).webFetch).toBeNull();
    fs.rmSync(f.env.NATIVE_WEB_FETCH_API_KEY_FILE);
    expect(() => deployment(path.join(f.dir, '.env.testing'), { modelMode: 'stub' })).not.toThrow();

    // The key reaches the agent only, as a Compose secret from the host path;
    // the egress proxy gets the model and base URL to admit the reader's host.
    const c = parse(fs.readFileSync(overlay, 'utf8'));
    expect(Object.keys(c.services).sort()).toEqual(['egress', 'native-answer']);
    const required = (name: string) => new RegExp(`^\\$\\{${name}:\\?.+\\}$`);
    const [secret] = Object.keys(c.secrets);
    expect(Object.keys(c.secrets)).toEqual([secret]);
    expect(c.secrets[secret!].file).toMatch(required('NATIVE_WEB_FETCH_API_KEY_FILE'));
    expect(c.services['native-answer'].secrets).toEqual([secret]);
    expect(c.services['native-answer'].environment.NATIVE_WEB_FETCH_MODEL).toMatch(
      required('NATIVE_WEB_FETCH_MODEL'),
    );
    expect(c.services['native-answer'].environment.NATIVE_WEB_FETCH_API_KEY_FILE).toBe(
      `/run/secrets/${secret}`,
    );
    expect(c.services.egress.environment.NATIVE_WEB_FETCH_MODEL).toMatch(
      required('NATIVE_WEB_FETCH_MODEL'),
    );
    expect(Object.keys(c.services.egress.environment).sort()).toEqual([
      'NATIVE_WEB_FETCH_BASE_URL',
      'NATIVE_WEB_FETCH_MODEL',
    ]);
    expect(c.services.egress.secrets).toBeUndefined();
    const base = parse(fs.readFileSync(path.join(repo, 'deploy/compose.yaml'), 'utf8'));
    for (const service of Object.values<{ environment?: object }>(base.services))
      expect(Object.keys(service.environment ?? {}).join(' ')).not.toMatch(/NATIVE_WEB_FETCH_/);
  });

  it('refuses incomplete, plain-key, placeholder and mixed page reader settings before Docker', () => {
    const cases: Array<[Record<string, string>, string]> = [
      [
        { NATIVE_WEB_FETCH_MODEL: 'gemini-test-flash' },
        'NATIVE_WEB_FETCH_API_KEY_FILE is required',
      ],
      [{ NATIVE_WEB_FETCH_API_KEY_FILE: 'KEY' }, 'NATIVE_WEB_FETCH_MODEL is required'],
      [
        { NATIVE_WEB_FETCH_BASE_URL: 'https://reader.example.org/v1beta' },
        'NATIVE_WEB_FETCH_MODEL is required',
      ],
      [
        { NATIVE_WEB_FETCH_MODEL: '<operator: model>', NATIVE_WEB_FETCH_API_KEY_FILE: 'KEY' },
        'NATIVE_WEB_FETCH_MODEL is required',
      ],
      [
        {
          NATIVE_WEB_FETCH_MODEL: 'gemini-test-flash',
          NATIVE_WEB_FETCH_API_KEY_FILE: 'KEY',
          NATIVE_WEB_FETCH_BASE_URL: '<operator: gateway>',
        },
        'NATIVE_WEB_FETCH_BASE_URL is required',
      ],
      [{ NATIVE_WEB_FETCH_API_KEY: 'synthetic' }, 'NATIVE_WEB_FETCH_API_KEY is forbidden'],
      [
        {
          NATIVE_WEB_FETCH_MODEL: 'gemini-test-flash',
          NATIVE_WEB_FETCH_API_KEY_FILE: 'KEY',
          NATIVE_WEB_FETCH_API_KEY: 'synthetic',
        },
        'NATIVE_WEB_FETCH_API_KEY is forbidden',
      ],
      [
        { NATIVE_WEB_FETCH_MODEL: 'gemini test', NATIVE_WEB_FETCH_API_KEY_FILE: 'KEY' },
        'NATIVE_WEB_FETCH_MODEL must name a Gemini model',
      ],
      ...[
        'http://reader.example.org/v1beta',
        'https://user:pw@reader.example.org/v1beta',
        'https://reader/v1beta',
        'https://192.0.2.1/v1beta',
        'https://reader.example.org/v1beta?key=x',
      ].map((url): [Record<string, string>, string] => [
        {
          NATIVE_WEB_FETCH_MODEL: 'gemini-test-flash',
          NATIVE_WEB_FETCH_API_KEY_FILE: 'KEY',
          NATIVE_WEB_FETCH_BASE_URL: url,
        },
        'NATIVE_WEB_FETCH_BASE_URL must name an HTTPS API',
      ]),
      ...['https://reader.example.org:8443/v1beta', 'https://reader.example.org:80/v1beta'].map(
        (url): [Record<string, string>, string] => [
          {
            NATIVE_WEB_FETCH_MODEL: 'gemini-test-flash',
            NATIVE_WEB_FETCH_API_KEY_FILE: 'KEY',
            NATIVE_WEB_FETCH_BASE_URL: url,
          },
          `NATIVE_WEB_FETCH_BASE_URL must use the default HTTPS port 443, not ${new URL(url).port}`,
        ],
      ),
      [
        {
          NATIVE_WEB_FETCH_MODEL: 'gemini-test-flash',
          NATIVE_WEB_FETCH_API_KEY_FILE: 'relative/key',
        },
        'NATIVE_WEB_FETCH_API_KEY_FILE must name an existing secret file',
      ],
      [
        { NATIVE_WEB_FETCH_MODEL: 'gemini-test-flash', NATIVE_WEB_FETCH_API_KEY_FILE: 'MISSING' },
        'NATIVE_WEB_FETCH_API_KEY_FILE must name an existing secret file',
      ],
      [
        {
          NATIVE_WEB_FETCH_MODEL: 'gemini-test-flash',
          NATIVE_WEB_FETCH_API_KEY_FILE: 'KEY',
          NATIVE_WEB_RUNTIME_URL: 'http://test-web-runtime:9876',
          WEB_RUNTIME_TOKEN: 'synthetic-test-web',
          NATIVE_WEB_NETWORK: 'test-webapi',
        },
        'configure either NATIVE_WEB_FETCH_* or the web runtime, not both',
      ],
      [
        {
          NATIVE_WEB_FETCH_MODEL: 'gemini-test-flash',
          NATIVE_WEB_FETCH_API_KEY_FILE: 'KEY',
          NATIVE_WEB_NETWORK: 'test-webapi',
        },
        'is required for direct web fetch',
      ],
    ];
    for (const [settings, message] of cases) {
      const f = fixture();
      const key = path.join(f.dir, 'web-reader');
      fs.writeFileSync(key, 'synthetic-reader-key', { mode: 0o644 });
      for (const [name, value] of Object.entries(settings))
        f.env[name] = value.replace(/^KEY$/, key).replace(/^MISSING$/, key + '-missing');
      f.save();
      expect(() => deployment(path.join(f.dir, '.env.testing')), message).toThrow(message);
      const r = f.run('test-stack.mjs', ['ps', '--instance-dir', f.dir]);
      expect(r.status, message).toBe(2);
      expect(f.calls()).toEqual([]);
    }
  });

  it('tells the operator before startup that a reader gateway port other than 443 cannot pass the proxy', () => {
    const f = fixture();
    const key = path.join(f.dir, 'web-reader');
    fs.writeFileSync(key, 'synthetic-reader-key', { mode: 0o644 });
    f.env.NATIVE_WEB_FETCH_MODEL = 'gemini-test-flash';
    f.env.NATIVE_WEB_FETCH_API_KEY_FILE = key;
    f.env.NATIVE_WEB_FETCH_BASE_URL = 'https://reader.example.org:8443/v1beta';
    f.save();
    const refused = f.run('test-stack.mjs', ['up', '--instance-dir', f.dir]);
    expect(refused.status).toBe(2);
    expect(refused.stderr).toContain(
      'NATIVE_WEB_FETCH_BASE_URL must use the default HTTPS port 443, not 8443: the egress proxy admits no other port',
    );
    expect(f.calls()).toEqual([]);

    // The default port, written out, is the same URL.
    f.env.NATIVE_WEB_FETCH_BASE_URL = 'https://reader.example.org:443/v1beta';
    f.save();
    expect(deployment(path.join(f.dir, '.env.testing')).webFetch).toBe('reader');
  });

  it('refuses a page reader key the agent image user (UID/GID 1000) cannot read', () => {
    const f = fixture();
    const key = path.join(f.dir, 'web-reader');
    fs.writeFileSync(key, 'synthetic-reader-key');
    f.env.NATIVE_WEB_FETCH_MODEL = 'gemini-test-flash';
    f.env.NATIVE_WEB_FETCH_API_KEY_FILE = key;
    f.save();
    const stat = fs.statSync.bind(fs);
    const metadata = { uid: 0, gid: 0, mode: 0o100640 };
    const spy = vi.spyOn(fs, 'statSync').mockImplementation(((
      file: fs.PathLike,
      options?: object,
    ) => {
      const value = stat(file, options);
      return String(file) === key ? Object.assign(value!, metadata) : value;
    }) as typeof fs.statSync);
    const check = () => deployment(path.join(f.dir, '.env.testing'));
    try {
      // Root-owned without group 1000: the image user falls to the other bits.
      expect(check).toThrow('page reader key is unreadable by the selected container user');
      Object.assign(metadata, { uid: 1000, gid: 1000, mode: 0o100040 });
      expect(check).toThrow('page reader key is unreadable');
      // The instance's secrets folder convention: root:1000, mode 0640.
      Object.assign(metadata, { uid: 0, gid: 1000, mode: 0o100640 });
      expect(check().webFetch).toBe('reader');
      Object.assign(metadata, { uid: 1000, gid: 0, mode: 0o100400 });
      expect(check().webFetch).toBe('reader');
      expect(f.calls()).toEqual([]);
    } finally {
      spy.mockRestore();
    }
  });
  it('validates subnets, the settings store and the public settings origin before Docker', () => {
    for (const [key, value] of [
      ['NATIVE_TOOLS_SUBNET', '172.30.10.0/24'],
      ['NATIVE_DB_SUBNET', 'not-a-subnet'],
      ['NATIVE_MCP_ADMIN_SUBNET', '192.0.2.0/24'],
      ['NATIVE_MCP_SUBNET', '172.16.0.0/8'],
      ['ADMIN_STORE_DIR', '/synthetic/missing-store'],
      ['ADMIN_PUBLIC_URL', 'http://admin.test.invalid'],
      ['ADMIN_HOST_PORT', '70000'],
      ['SLACK_CLIENT_SECRET', '<operator: client secret>'],
    ] as Array<[string, string]>) {
      const f = fixture();
      f.env[key] = value;
      f.save();
      const r = f.run('test-stack.mjs', ['up', '--instance-dir', f.dir]);
      expect(r.status, key).toBe(2);
      expect(r.stderr, key).toContain(key);
      expect(f.calls()).toEqual([]);
    }
  });
  it('names both native subnets when one contains the other', () => {
    const f = fixture();
    f.env.NATIVE_MCP_ADMIN_SUBNET = '172.30.11.128/25';
    f.save();
    const result = f.run('test-stack.mjs', ['up', '--instance-dir', f.dir]);
    expect(result.status).toBe(2);
    expect(result.stderr).toContain('NATIVE_MCP_ADMIN_SUBNET overlaps NATIVE_TOOLS_SUBNET');
    expect(f.calls()).toEqual([]);
  });
  it('requires the Socket Mode app token unless Socket Mode is off, and refuses it when off', () => {
    const f = fixture();
    for (const [mode, token, error] of [
      ['', '', 'SLACK_APP_TOKEN is required'],
      ['on', '', 'SLACK_APP_TOKEN is required'],
      ['off', 'synthetic-slack', 'SLACK_APP_TOKEN must be empty'],
      ['disabled', 'synthetic-slack', 'SLACK_SOCKET_MODE is invalid'],
    ] as Array<[string, string, string]>) {
      f.env.SLACK_SOCKET_MODE = mode;
      f.env.SLACK_APP_TOKEN = token;
      f.save();
      expect(() => deployment(path.join(f.dir, '.env.testing')), mode).toThrow(error);
    }
    const r = f.run('test-stack.mjs', ['up', '--instance-dir', f.dir]);
    expect(r.status).toBe(2);
    expect(r.stderr).toContain('SLACK_SOCKET_MODE');
    expect(f.calls()).toEqual([]);
    f.env.SLACK_SOCKET_MODE = 'off';
    f.env.SLACK_APP_TOKEN = '';
    f.save();
    expect(deployment(path.join(f.dir, '.env.testing')).socketMode).toBe('off');
    const preflight = f.run('deploy-preflight.mjs', [
      '--env-file',
      path.join(f.dir, '.env.testing'),
      '--no-docker',
    ]);
    expect(preflight.status).toBe(2);
    expect(preflight.stderr).toContain('test instances only');
  });

  it('keeps maintenance and the stub opt-in, the networks internal and egress the only way out', () => {
    const c = parse(fs.readFileSync('deploy/compose.yaml', 'utf8'));
    expect(new URL(c.services.adapter.environment.NATIVE_APPLICATION_URL).hostname).toBe(
      'native-answer',
    );
    expect(c.services['native-provision'].profiles).toEqual(['maintenance']);
    expect(c.services['native-upgrade']).toMatchObject({
      profiles: ['maintenance'],
      command: ['upgrade'],
      network_mode: 'none',
      depends_on: { 'native-postgres': { condition: 'service_healthy' } },
    });
    expect(c.services['native-upgrade'].secrets).toBeUndefined();
    expect(c.services['native-upgrade'].image).toBe(c.services['native-provision'].image);
    // The model stub: tools network only, no route out, no ports, no secrets.
    const stub = c.services['model-stub'];
    expect(stub.profiles).toEqual(['stub']);
    expect(stub.networks).toEqual(['tools']);
    expect(stub.read_only).toBe(true);
    expect(stub.cap_drop).toEqual(['ALL']);
    expect(stub.ports).toBeUndefined();
    expect(stub.secrets).toBeUndefined();
    expect(JSON.stringify(stub.healthcheck.test)).toContain('/healthz');
    // Coding is off unless test:stack:up --coding-mode asks for it; env files can't select it.
    expect(c.services['native-answer'].environment.CODING_MODE).toBe(
      '${NATIVE_TEST_CODING_MODE:-off}',
    );
    // Publication too, with the same value on the agent and the CLI runtime (its GitLab writes).
    for (const name of ['native-answer', 'native-cli-runtime'])
      expect(c.services[name].environment.CODING_PUBLISH, name).toBe(
        '${NATIVE_TEST_CODING_PUBLISH:-off}',
      );
    // The pipeline watch's repair budget is 0 (report only) unless --coding-mode babysit asks for fix runs.
    expect(c.services['native-answer'].environment.CI_FIX_MAX_ATTEMPTS).toBe(
      '${NATIVE_TEST_CI_FIX_MAX_ATTEMPTS:-0}',
    );
    expect(c.services['native-cli-runtime'].environment.CI_FIX_MAX_ATTEMPTS).toBeUndefined();
    expect(c.services['native-answer'].environment.CODING_MR_DRAFT).toBe(
      '${NATIVE_TEST_CODING_MR_DRAFT:-off}',
    );
    expect(c.services['native-cli-runtime'].environment.CODING_MR_DRAFT).toBeUndefined();
    expect(c.services['native-answer'].environment.CODING_MR_STATUS).toBe(
      '${NATIVE_TEST_CODING_MR_STATUS:-off}',
    );
    expect(c.services['native-cli-runtime'].environment.CODING_MR_STATUS).toBeUndefined();
    expect(c.networks.nativedb.internal).toBe(true);
    expect(c.networks.frontend.internal).toBe(true);
    expect(c.networks.tools.internal).toBe(true);
    const members = (network: string) =>
      Object.entries(c.services)
        .filter(([, service]) => {
          const nets =
            (service as { networks?: string[] | Record<string, unknown> }).networks ?? {};
          return (Array.isArray(nets) ? nets : Object.keys(nets)).includes(network);
        })
        .map(([name]) => name)
        .sort();
    expect(c.networks.mcp.internal).toBe(true);
    expect(c.networks['mcp-admin'].internal).toBe(true);
    expect(members('mcp')).toEqual(['mcp-egress', 'native-cli-runtime']);
    expect(members('mcp-admin')).toEqual(['admin', 'mcp-egress']);
    expect(Object.keys(c.services['mcp-egress'].networks).sort()).toEqual([
      'mcp',
      'mcp-admin',
      'outbound',
    ]);
    expect(c.services['mcp-egress'].environment.ADMIN_SECRET_TOKEN).toBeUndefined();
    expect(c.services['native-cli-runtime'].environment.MCP_EGRESS_PROXY_URL).toBe(
      'http://mcp-egress:3128',
    );
    // Built-in tools retain their own egress proxy; the agent and CLI runtime
    // tunnel through its tools-only alias, the adapter through its frontend alias.
    expect(c.services.egress.networks.outbound).toEqual({});
    for (const name of ['native-answer', 'native-cli-runtime', 'adapter', 'native-postgres'])
      expect(JSON.stringify(c.services[name].networks)).not.toContain('outbound');
    expect(c.services['native-answer'].environment.EGRESS_PROXY_URL).toBe(
      'http://egress-tools:3128',
    );
    expect(c.services['native-cli-runtime'].environment.EGRESS_PROXY_URL).toBe(
      'http://egress-tools:3128',
    );
    // The CLI runtime needs no privilege: every tool is an HTTPS call from Node.
    expect(c.services['native-cli-runtime'].cap_drop).toEqual(['ALL']);
    expect(c.services['native-cli-runtime'].cap_add).toBeUndefined();
    expect(c.services['native-cli-runtime'].security_opt).toEqual(['no-new-privileges:true']);
    expect(c.services['native-cli-runtime'].user).toBeUndefined();
    expect(c.services.adapter.environment.EGRESS_PROXY_URL).toBe('http://egress:3128');
    expect(c.services.egress.networks.tools.aliases).toEqual(['egress-tools']);
    expect(c.services.admin.ports).toHaveLength(1);
    expect(c.services.admin.ports[0]).toMatch(/^127\.0\.0\.1:/);
  });
  it('validates config without Docker, startup, or a drain marker', () => {
    const f = fixture(),
      r = f.run('deploy-preflight.mjs', [
        '--env-file',
        path.join(f.dir, '.env.testing'),
        '--no-docker',
      ]);
    expect(r.status, r.stderr).toBe(0);
    expect(f.calls()).toEqual([]);
    expect(fs.existsSync(f.marker)).toBe(false);
  });
  it('runs the agent from the unprivileged native-answer image with only the coding store', () => {
    const f = fixture();
    const r = f.run('deploy-preflight.mjs', ['--env-file', path.join(f.dir, '.env.testing')]);
    expect(r.status, r.stderr).toBe(0);
    const compose = f.calls().filter((c) => c.args[0] === 'compose');
    expect(compose.length).toBeGreaterThan(0);
    expect(compose.every((c) => c.args.includes(path.join(repo, 'deploy/compose.yaml')))).toBe(
      true,
    );
    const c = parse(fs.readFileSync('deploy/compose.yaml', 'utf8'));
    const agent = c.services['native-answer'];
    expect(agent.build.target).toBe('native-answer');
    expect(agent.environment.CLI_RUNTIME_URL).toBe('http://native-cli-runtime:9877');
    expect(agent.cap_drop).toEqual(['ALL']);
    expect(agent.cap_add).toBeUndefined();
    expect(agent.user).toBeUndefined();
    expect(agent.privileged).toBeUndefined();
    expect(agent.security_opt).toEqual(['no-new-privileges:true']);
    // Only the coding store: no workspace or socket mounts.
    expect(agent.volumes).toEqual(['native-coding:/var/lib/native-coding']);
    expect(agent.read_only).toBe(true);
  });
  it.each(['deploy-preflight.mjs', 'test-stack.mjs'])(
    '%s waits out an in-flight sweep',
    (script) => {
      const f = fixture();
      fs.writeFileSync(
        path.join(f.dir, 'busy-once.json'),
        JSON.stringify({ runtime: 'native-answer', idle: false, admitted: 1, waits: [] }),
      );
      const args =
        script === 'test-stack.mjs'
          ? ['up', '--instance-dir', f.dir]
          : ['--env-file', path.join(f.dir, '.env.testing')];
      const result = f.run(script, args);
      expect(result.status, result.stderr).toBe(0);
      expect(f.calls().filter((call) => call.args.includes('exec')).length).toBeGreaterThan(1);
    },
  );
  it('writes a native drain marker only for authenticated idle status', () => {
    const f = fixture(),
      args = ['--env-file', path.join(f.dir, '.env.testing')];
    fs.writeFileSync(
      path.join(f.dir, 'state.json'),
      JSON.stringify({
        runtime: 'native-answer',
        idle: false,
        admitted: 2,
        active: ['run-1'],
        waits: [],
      }),
    );
    const clock = path.join(f.dir, 'clock.mjs');
    const elapsed = path.join(f.dir, 'elapsed.json');
    fs.writeFileSync(
      clock,
      `import { writeFileSync } from 'node:fs';
const file = ${JSON.stringify(elapsed)};
let now = Date.now();
const start = now;
writeFileSync(file, JSON.stringify({ start, end: start }));
Date.now = () => now;
globalThis.setTimeout = (callback, ms) => { now += ms; writeFileSync(file, JSON.stringify({ start, end: now })); return setImmediate(callback); };
`,
    );
    const refused = f.run('deploy-preflight.mjs', args, clock);
    expect(refused.status, refused.stderr).toBe(2);
    expect(refused.stderr).toContain('admitted=2 active=1');
    expect(f.calls().filter((call) => call.args.includes('exec')).length).toBeGreaterThan(1);
    const { start, end } = JSON.parse(fs.readFileSync(elapsed, 'utf8'));
    expect(end - start).toBeGreaterThanOrEqual(90_000);
    expect(fs.existsSync(f.marker)).toBe(false);
    fs.writeFileSync(
      path.join(f.dir, 'state.json'),
      JSON.stringify({
        runtime: 'native-answer',
        idle: true,
        admitted: 0,
        waits: [{ taskKey: 'retained' }],
      }),
    );
    expect(f.run('deploy-preflight.mjs', args).status).toBe(0);
    expect(JSON.parse(fs.readFileSync(f.marker, 'utf8'))).toMatchObject({
      runtime: 'native-answer',
      activeRuns: 0,
      waits: 1,
    });
    expect(
      f
        .calls()
        .every(
          (c) =>
            !c.env.includes('SUPPORT_AGENT_SERVICE_TOKEN') &&
            !c.env.includes('NATIVE_IMAGE_TAG') &&
            !c.env.includes('Compose_File') &&
            !c.env.includes('native_model_stub') &&
            !c.env.includes('SERVICE_TOKEN') &&
            c.env.includes('HOST_TOOLING_DIR'),
        ),
    ).toBe(true);
  });
  it('refuses legacy projects before runtime calls or mutations', () => {
    const f = fixture();
    fs.writeFileSync(
      path.join(f.dir, 'services.json'),
      JSON.stringify([
        {
          Id: 'legacy',
          Config: { Labels: { 'com.docker.compose.service': 'legacy-coordinator' } },
          State: { Running: true },
        },
      ]),
    );
    const r = f.run('test-stack.mjs', ['up', '--instance-dir', f.dir]);
    expect(r.status).toBe(2);
    expect(r.stderr).toContain('automatic adoption refused');
    expect(f.calls().some((c) => c.args.includes('up') || c.args.includes('exec'))).toBe(false);
  });
  it('names a subnet held by another network without printing Docker output', () => {
    const f = fixture();
    fs.writeFileSync(path.join(f.dir, 'services.json'), '[]');
    fs.writeFileSync(
      path.join(f.dir, 'up-stderr.txt'),
      'failed to create network leaked-project_frontend: Error response from daemon: invalid pool request: Pool overlaps with other one on this address space\n',
    );
    const r = f.run('test-stack.mjs', ['up', '--instance-dir', f.dir]);
    expect(r.status).not.toBe(0);
    expect(r.stderr).toContain('an instance subnet is already used by another Docker network');
    expect(r.stderr).not.toContain('leaked-project');
  });
  it('stops intake, drains, then stops native writers without deleting evidence', () => {
    const f = fixture(),
      r = f.run('test-stack.mjs', ['down', '--instance-dir', f.dir]);
    expect(r.status, r.stderr).toBe(0);
    const calls = f.calls().map((c) => c.args);
    expect(calls.filter((a) => a.includes('stop')).map((a) => a.slice(a.indexOf('stop')))).toEqual([
      ['stop', 'adapter'],
      [
        'stop',
        'native-answer',
        'native-cli-runtime',
        'native-postgres',
        'admin',
        'egress',
        'mcp-egress',
      ],
    ]);
    expect(calls.findIndex((a) => a.includes('exec'))).toBeGreaterThan(
      calls.findIndex((a) => a.includes('stop')),
    );
    expect(calls.flat()).not.toContain('down');
    expect(calls.flat()).not.toContain('rm');
  });
  it('refuses telemetry secrets unreadable by the selected capability-restricted image user', () => {
    const f = fixture();
    const secret = path.join(f.dir, 'telemetry');
    fs.writeFileSync(secret, 'synthetic-telemetry-password-only');
    f.env.NATIVE_OBSERVABILITY_SOURCE = 'native';
    f.env.NATIVE_OBSERVABILITY_PASSWORD_FILE = secret;
    const stat = fs.statSync.bind(fs);
    const metadata = { uid: 1234, gid: 1234, mode: 0o100600 };
    const spy = vi.spyOn(fs, 'statSync').mockImplementation(((
      file: fs.PathLike,
      options?: object,
    ) => {
      const value = stat(file, options);
      return String(file) === secret ? Object.assign(value!, metadata) : value;
    }) as typeof fs.statSync);
    try {
      f.save();
      expect(() => deployment(path.join(f.dir, '.env.testing'))).toThrow(
        'telemetry secret is unreadable by the selected container user',
      );
      // The image runs as UID/GID 1000, not root: a root-only file is unreadable.
      Object.assign(metadata, { uid: 0, gid: 0, mode: 0o100600 });
      expect(() => deployment(path.join(f.dir, '.env.testing'))).toThrow(
        'telemetry secret is unreadable by the selected container user',
      );
      Object.assign(metadata, { uid: 0, gid: 1000, mode: 0o100640 });
      expect(() => deployment(path.join(f.dir, '.env.testing'))).not.toThrow();
      expect(f.calls()).toEqual([]);
    } finally {
      spy.mockRestore();
    }
  });
  it('drains and flushes the application before stopping shared telemetry and PostgreSQL', () => {
    const f = fixture();
    f.env.NATIVE_OBSERVABILITY_SOURCE = 'native';
    f.env.NATIVE_OBSERVABILITY_PASSWORD_FILE = path.join(f.dir, 'telemetry');
    fs.writeFileSync(f.env.NATIVE_OBSERVABILITY_PASSWORD_FILE, 'synthetic-telemetry-password-only');
    f.save();
    const r = f.run('test-stack.mjs', ['down', '--instance-dir', f.dir]);
    expect(r.status, r.stderr).toBe(0);
    const calls = f.calls().map((c) => c.args);
    const stops = calls.filter((a) => a.includes('stop'));
    expect(stops.map((a) => a.slice(a.indexOf('stop')))).toEqual([
      ['stop', 'adapter'],
      [
        'stop',
        'native-answer',
        'native-cli-runtime',
        'native-observability',
        'native-postgres',
        'admin',
        'egress',
        'mcp-egress',
      ],
    ]);
    expect(calls.indexOf(stops[1]!)).toBeGreaterThan(calls.findIndex((a) => a.includes('exec')));
    const c = parse(fs.readFileSync('deploy/compose.observability.yaml', 'utf8'));
    expect(c.services['native-answer'].depends_on['native-observability']).toEqual({
      condition: 'service_healthy',
    });
    expect(c.services['native-observability'].depends_on['native-postgres']).toEqual({
      condition: 'service_healthy',
    });
    expect(c.services['native-observability'].network_mode).toBe('none');
    expect(c.services['native-observability'].volumes).toEqual([
      'native-pg-socket:/run/native-postgres',
    ]);
    expect(calls.flat()).not.toContain('native-provision');
    expect(calls.flat()).not.toContain('rm');
  });
  it('requires every key of .env.example in every env file (env parity)', () => {
    const f = fixture();
    const reference = path.join(repo, '.env.example');
    const testing = path.join(f.dir, '.env.testing');
    const names = (file: string) =>
      fs
        .readFileSync(file, 'utf8')
        .split('\n')
        .filter((l) => /^[A-Z_]+=/.test(l))
        .map((l) => l.slice(0, l.indexOf('=') + 1));
    fs.writeFileSync(testing, names(reference).join('\n'));
    expect(checkEnvParity([reference, testing])).toEqual({ missing: [], differences: [] });
    fs.writeFileSync(
      testing,
      names(reference)
        .filter((n) => n !== 'MODEL_CATALOG=')
        .join('\n'),
    );
    expect(checkEnvParity([reference, testing]).differences).toEqual([
      { name: 'MODEL_CATALOG', missingIn: [testing] },
    ]);
  });
  it('refuses legacy and synthetic settings in deployment env files', () => {
    for (const key of ['AI_GATEWAY_URL', 'NATIVE_MODEL_STUB']) {
      const f = fixture();
      f.env[key] = '1';
      f.save();
      const r = f.run('test-stack.mjs', ['up', '--instance-dir', f.dir]);
      expect(r.status).toBe(2);
      expect(r.stderr).toContain('obsolete or synthetic model settings');
      expect(f.calls()).toEqual([]);
    }
    const f = fixture();
    for (const args of [
      ['up', '--model-mode', 'mock'],
      ['ps', '--model-mode', 'stub'],
      ['down', '--model-mode', 'gateway'],
    ]) {
      const r = f.run('test-stack.mjs', [...args, '--instance-dir', f.dir]);
      expect(r.status, args.join(' ')).toBe(2);
      expect(r.stderr, args.join(' ')).toMatch(/--model-mode/);
    }
    expect(f.calls()).toEqual([]);
    expect(fs.existsSync(path.join(f.dir, 'model-mode'))).toBe(false);
  });
  it('starts the model stub by flag, records the mode and leaves the env file unchanged', () => {
    const f = fixture();
    const envFile = path.join(f.dir, '.env.testing');
    const original = fs.readFileSync(envFile, 'utf8');
    fs.writeFileSync(path.join(f.dir, 'services.json'), '[]');
    const up = f.run('test-stack.mjs', ['up', '--instance-dir', f.dir, '--model-mode', 'stub']);
    expect(up.status, up.stderr).toBe(0);
    expect(fs.readFileSync(path.join(f.dir, 'model-mode'), 'utf8')).toBe('stub\n');
    expect(fs.readFileSync(envFile, 'utf8')).toBe(original);
    const compose = f.calls().filter((c) => c.args[0] === 'compose');
    expect(compose.every((c) => c.args.join(' ').includes('--profile stub'))).toBe(true);
    // The overrides reach Compose interpolation only, for this command only.
    expect(compose.every((c) => c.stub === '1')).toBe(true);
    expect(compose.every((c) => !c.args.some((arg) => /compose\.model-/.test(arg)))).toBe(true);
    const steps = compose.map((c) => c.args);
    const start = steps.find((a) => a.includes('up'))!;
    expect(start.slice(start.indexOf('egress'))).toEqual([
      'egress',
      'mcp-egress',
      'admin',
      'native-postgres',
      'model-stub',
      'native-answer',
      'adapter',
    ]);
    const upgrade = steps.findIndex((a) => a.at(-1) === 'native-upgrade');
    expect(upgrade).toBeGreaterThan(-1);
    expect(steps[upgrade]).toContain('--rm');
    expect(upgrade).toBeLessThan(steps.indexOf(start));

    fs.writeFileSync(
      path.join(f.dir, 'services.json'),
      JSON.stringify(
        ['native-answer', 'model-stub'].map((service) => ({
          Id: service,
          Config: { Labels: { 'com.docker.compose.service': service } },
          State: { Running: true },
        })),
      ),
    );
    // Switching needs down first.
    const refused = f.run('test-stack.mjs', ['up', '--instance-dir', f.dir]);
    expect(refused.status).toBe(2);
    expect(refused.stderr).toContain('test:stack:down');
    const before = f.calls().length;
    const down = f.run('test-stack.mjs', ['down', '--instance-dir', f.dir]);
    expect(down.status, down.stderr).toBe(0);
    const stops = f
      .calls()
      .slice(before)
      .map((c) => c.args)
      .filter((a) => a.includes('stop'))
      .map((a) => a.slice(a.indexOf('stop')));
    expect(stops).toEqual([
      ['stop', 'adapter'],
      [
        'stop',
        'native-answer',
        'model-stub',
        'native-cli-runtime',
        'native-postgres',
        'admin',
        'egress',
        'mcp-egress',
      ],
    ]);
    // down keeps the recorded mode.
    expect(fs.readFileSync(path.join(f.dir, 'model-mode'), 'utf8')).toBe('stub\n');

    // The default is gateway: no profile, no override, the env file's Gateway.
    fs.writeFileSync(path.join(f.dir, 'services.json'), '[]');
    const mark = f.calls().length;
    const gateway = f.run('test-stack.mjs', ['up', '--instance-dir', f.dir]);
    expect(gateway.status, gateway.stderr).toBe(0);
    expect(fs.readFileSync(path.join(f.dir, 'model-mode'), 'utf8')).toBe('gateway\n');
    const later = f.calls().slice(mark);
    expect(later.flatMap((c) => c.args)).not.toContain('model-stub');
    expect(later.flatMap((c) => c.args)).not.toContain('--profile');
    expect(later.every((c) => c.stub === undefined)).toBe(true);
  });
  it('always stops a running stub on down, even without a recorded stub mode', () => {
    const f = fixture();
    fs.writeFileSync(
      path.join(f.dir, 'services.json'),
      JSON.stringify(
        ['native-answer', 'model-stub'].map((service) => ({
          Id: service,
          Config: { Labels: { 'com.docker.compose.service': service } },
          State: { Running: true },
        })),
      ),
    );
    const down = f.run('test-stack.mjs', ['down', '--instance-dir', f.dir]);
    expect(down.status, down.stderr).toBe(0);
    const last = f.calls().at(-1)!.args;
    expect(last).toContain('model-stub');
    expect(last.join(' ')).toContain('--profile stub');
  });
});

describe('the opt-in test sandbox (--coding-mode sandbox)', () => {
  const SANDBOX_ENV = {
    NATIVE_SANDBOX_TOKEN: 's'.repeat(40),
    NATIVE_SANDBOX_EGRESS_HOSTS: 'registry.npmjs.org',
  };
  const running = (dir: string, names: string[]) =>
    fs.writeFileSync(
      path.join(dir, 'services.json'),
      JSON.stringify(
        names.map((service) => ({
          Id: service,
          Config: { Labels: { 'com.docker.compose.service': service } },
          State: { Running: true },
        })),
      ),
    );

  it('runs the sandbox image of the same tag under runc with the 17 capabilities, behind its own proxy', () => {
    const c = parse(fs.readFileSync('deploy/compose.sandbox.yaml', 'utf8'));
    expect(Object.keys(c.services).sort()).toEqual(['native-answer', 'sandbox', 'sandbox-egress']);
    const sandbox = c.services.sandbox;
    expect(sandbox.image).toBe(
      'support-agent/sandbox:${NATIVE_IMAGE_TAG:?explicit image tag required}',
    );
    expect(sandbox.build.target).toBe('sandbox');
    expect(sandbox.runtime).toBe('runc');
    expect(sandbox.privileged).toBeUndefined();
    expect(sandbox.cap_drop).toEqual(['ALL']);
    expect([...sandbox.cap_add].sort()).toEqual(
      [
        'AUDIT_WRITE',
        'CHOWN',
        'DAC_OVERRIDE',
        'FOWNER',
        'FSETID',
        'KILL',
        'MKNOD',
        'NET_BIND_SERVICE',
        'NET_ADMIN',
        'NET_RAW',
        'SETFCAP',
        'SETGID',
        'SETPCAP',
        'SETUID',
        'SYS_ADMIN',
        'SYS_CHROOT',
        'SYS_PTRACE',
      ].sort(),
    );
    expect(sandbox.security_opt).toEqual(['apparmor=unconfined']);
    expect(sandbox.environment.SANDBOX_RUNC_COMPAT).toBe('1');
    expect(sandbox.environment.SANDBOX_TOKEN).toBe(
      '${NATIVE_SANDBOX_TOKEN:?sandbox token required}',
    );
    expect(sandbox.environment.HTTPS_PROXY).toBe('http://sandbox-egress:3128');
    expect(sandbox.volumes).toEqual(['native-sandbox:/workspace']);
    // Its only route is its proxy: the internal sandbox network and nothing else.
    expect(sandbox.networks).toEqual(['sandbox']);
    expect(sandbox.ports).toBeUndefined();
    expect(c.networks.sandbox.internal).toBe(true);
    const egress = c.services['sandbox-egress'];
    expect(egress.image).toBe(
      'support-agent/egress:${NATIVE_IMAGE_TAG:?explicit image tag required}',
    );
    expect(egress.environment.EGRESS_MODE).toBe('sandbox');
    expect(Object.keys(egress.networks).sort()).toEqual(['outbound', 'sandbox']);
    expect(egress.cap_drop).toEqual(['ALL']);
    expect(egress.read_only).toBe(true);
    const agent = c.services['native-answer'];
    expect(agent.environment).toEqual({
      SANDBOX_PROVIDER: 'static',
      SANDBOX_STATIC_URL: 'http://sandbox:8080',
      SANDBOX_STATIC_TOKEN: '${NATIVE_SANDBOX_TOKEN:?sandbox token required}',
    });
    expect(agent.networks).toEqual({ sandbox: {} });
    // The default stack names no sandbox at all.
    const baseCompose = fs.readFileSync('deploy/compose.yaml', 'utf8');
    expect(baseCompose.replaceAll('NATIVE_OUTPUT_TOKENS_SANDBOX', '')).not.toMatch(/sandbox/i);
  });

  it('applies the overlay only with --coding-mode sandbox; the default renders as before', () => {
    const f = fixture();
    Object.assign(f.env, SANDBOX_ENV);
    f.save();
    fs.writeFileSync(path.join(f.dir, 'services.json'), '[]');
    const plain = f.run('test-stack.mjs', ['up', '--instance-dir', f.dir]);
    expect(plain.status, plain.stderr).toBe(0);
    const before = f.calls().filter((c) => c.args[0] === 'compose');
    // Neither the overlay file nor a sandbox service, compared by whole argument: the
    // checkout's own path may contain "sandbox".
    const args = before.flatMap((c) => c.args);
    expect(
      args.filter((arg) => arg.endsWith('compose.sandbox.yaml') || /^sandbox(-|$)/.test(arg)),
    ).toEqual([]);
    expect(before.every((c) => !c.env.includes('NATIVE_TEST_CODING_MODE'))).toBe(true);

    const mark = f.calls().length;
    const up = f.run('test-stack.mjs', ['up', '--instance-dir', f.dir, '--coding-mode', 'sandbox']);
    expect(up.status, up.stderr).toBe(0);
    expect(fs.readFileSync(path.join(f.dir, 'coding-mode'), 'utf8')).toBe('sandbox\n');
    const compose = f
      .calls()
      .slice(mark)
      .filter((c) => c.args[0] === 'compose');
    const overlay = path.join(repo, 'deploy/compose.sandbox.yaml');
    expect(compose.every((c) => c.args.includes(overlay))).toBe(true);
    expect(compose.every((c) => c.env.includes('NATIVE_TEST_CODING_MODE'))).toBe(true);
    const start = compose.map((c) => c.args).find((a) => a.includes('up'))!;
    expect(start.slice(start.indexOf('egress'))).toEqual([
      'egress',
      'mcp-egress',
      'admin',
      'native-postgres',
      'sandbox-egress',
      'sandbox',
      'native-answer',
      'adapter',
    ]);
  });

  it('--coding-mode publish is sandbox mode with publication on for the agent and the CLI runtime', () => {
    const f = fixture();
    Object.assign(f.env, SANDBOX_ENV);
    f.save();
    fs.writeFileSync(path.join(f.dir, 'services.json'), '[]');
    const up = f.run('test-stack.mjs', ['up', '--instance-dir', f.dir, '--coding-mode', 'publish']);
    expect(up.status, up.stderr).toBe(0);
    expect(up.stdout).toContain('coding publish');
    expect(fs.readFileSync(path.join(f.dir, 'coding-mode'), 'utf8')).toBe('publish\n');
    const compose = f.calls().filter((c) => c.args[0] === 'compose');
    expect(
      compose.every((c) => c.args.includes(path.join(repo, 'deploy/compose.sandbox.yaml'))),
    ).toBe(true);
    expect(compose.every((c) => c.coding === 'sandbox' && c.publish === 'on')).toBe(true);
    const start = compose.map((c) => c.args).find((a) => a.includes('up'))!;
    expect(start).toContain('sandbox');
    expect(compose.every((c) => c.ciFix === undefined)).toBe(true);
    // Every other mode leaves publication off (unset: compose's default is off).
    const mark = f.calls().length;
    for (const mode of ['off', 'explore', 'sandbox']) {
      const other = f.run('test-stack.mjs', ['up', '--instance-dir', f.dir, '--coding-mode', mode]);
      expect(other.status, other.stderr).toBe(0);
    }
    expect(
      f
        .calls()
        .slice(mark)
        .every((c) => c.publish === undefined),
    ).toBe(true);
    // The env file can't switch it on.
    Object.assign(f.env, { NATIVE_TEST_CODING_PUBLISH: 'on' });
    f.save();
    const refused = f.run('test-stack.mjs', ['up', '--instance-dir', f.dir]);
    expect(refused.status).toBe(2);
    expect(refused.stderr).toContain('obsolete or synthetic model settings are forbidden');
  });

  it('--coding-mode review is publish mode with the reviewer in advise; no other mode and no env file sets it', () => {
    const f = fixture();
    Object.assign(f.env, SANDBOX_ENV);
    f.save();
    fs.writeFileSync(path.join(f.dir, 'services.json'), '[]');
    const up = f.run('test-stack.mjs', ['up', '--instance-dir', f.dir, '--coding-mode', 'review']);
    expect(up.status, up.stderr).toBe(0);
    expect(fs.readFileSync(path.join(f.dir, 'coding-mode'), 'utf8')).toBe('review\n');
    const compose = f.calls().filter((c) => c.args[0] === 'compose');
    expect(
      compose.every((c) => c.args.includes(path.join(repo, 'deploy/compose.sandbox.yaml'))),
    ).toBe(true);
    expect(
      compose.every(
        (c) =>
          c.coding === 'sandbox' &&
          c.publish === 'on' &&
          c.review === 'advise' &&
          c.ciFix === undefined &&
          c.draft === undefined &&
          c.status === undefined,
      ),
    ).toBe(true);
    const mark = f.calls().length;
    for (const mode of ['off', 'explore', 'sandbox', 'publish', 'babysit']) {
      const other = f.run('test-stack.mjs', ['up', '--instance-dir', f.dir, '--coding-mode', mode]);
      expect(other.status, other.stderr).toBe(0);
    }
    expect(
      f
        .calls()
        .slice(mark)
        .every((c) => c.review === undefined),
    ).toBe(true);
    f.env.NATIVE_TEST_CODING_REVIEW = 'advise';
    f.save();
    const refused = f.run('test-stack.mjs', ['up', '--instance-dir', f.dir]);
    expect(refused.status).toBe(2);
    expect(refused.stderr).toContain('obsolete or synthetic model settings are forbidden');
  });

  it('--coding-mode babysit is publish mode with one CI fix run per pipeline watch, draft MRs and status messages', () => {
    const f = fixture();
    Object.assign(f.env, SANDBOX_ENV);
    f.save();
    fs.writeFileSync(path.join(f.dir, 'services.json'), '[]');
    const up = f.run('test-stack.mjs', ['up', '--instance-dir', f.dir, '--coding-mode', 'babysit']);
    expect(up.status, up.stderr).toBe(0);
    expect(up.stdout).toContain('coding babysit');
    expect(fs.readFileSync(path.join(f.dir, 'coding-mode'), 'utf8')).toBe('babysit\n');
    const compose = f.calls().filter((c) => c.args[0] === 'compose');
    expect(
      compose.every((c) => c.args.includes(path.join(repo, 'deploy/compose.sandbox.yaml'))),
    ).toBe(true);
    expect(
      compose.every(
        (c) =>
          c.coding === 'sandbox' &&
          c.publish === 'on' &&
          c.ciFix === '1' &&
          c.draft === 'on' &&
          c.status === 'on',
      ),
    ).toBe(true);
    // Every other mode leaves the watch off (unset: compose's default is 0).
    const mark = f.calls().length;
    for (const mode of ['off', 'explore', 'sandbox', 'publish']) {
      const other = f.run('test-stack.mjs', ['up', '--instance-dir', f.dir, '--coding-mode', mode]);
      expect(other.status, other.stderr).toBe(0);
    }
    expect(
      f
        .calls()
        .slice(mark)
        .every((c) => c.ciFix === undefined && c.draft === undefined && c.status === undefined),
    ).toBe(true);
    // The env file can't switch either on.
    for (const [name, value] of [
      ['NATIVE_TEST_CI_FIX_MAX_ATTEMPTS', '3'],
      ['NATIVE_TEST_CODING_MR_DRAFT', 'on'],
      ['NATIVE_TEST_CODING_MR_STATUS', 'on'],
    ] as const) {
      delete f.env.NATIVE_TEST_CI_FIX_MAX_ATTEMPTS;
      delete f.env.NATIVE_TEST_CODING_MR_DRAFT;
      f.env[name] = value;
      f.save();
      const refused = f.run('test-stack.mjs', ['up', '--instance-dir', f.dir]);
      expect(refused.status).toBe(2);
      expect(refused.stderr).toContain('obsolete or synthetic model settings are forbidden');
    }
  });

  it('refuses the sandbox without a token or an allowlist, before Docker', () => {
    const cases: Array<[Record<string, string>, RegExp]> = [
      [{}, /NATIVE_SANDBOX_TOKEN/],
      [{ NATIVE_SANDBOX_TOKEN: 'short' }, /NATIVE_SANDBOX_TOKEN/],
      [{ NATIVE_SANDBOX_TOKEN: 's'.repeat(40) }, /must name a host/],
      [
        {
          NATIVE_SANDBOX_TOKEN: 's'.repeat(40),
          NATIVE_SANDBOX_EGRESS_HOSTS: 'https://x.example.com',
        },
        /must list host names/,
      ],
    ];
    for (const [env, message] of cases) {
      const f = fixture();
      Object.assign(f.env, env);
      f.save();
      const r = f.run('test-stack.mjs', [
        'up',
        '--instance-dir',
        f.dir,
        '--coding-mode',
        'sandbox',
      ]);
      expect(r.status).toBe(2);
      expect(r.stderr).toMatch(message);
      expect(f.calls()).toEqual([]);
      expect(fs.existsSync(path.join(f.dir, 'coding-mode'))).toBe(false);
    }
    // Without the opt-in the keys may stay empty.
    const f = fixture();
    f.env.NATIVE_SANDBOX_TOKEN = '';
    f.save();
    fs.writeFileSync(path.join(f.dir, 'services.json'), '[]');
    expect(f.run('test-stack.mjs', ['up', '--instance-dir', f.dir]).status).toBe(0);
  });

  it('an up outside sandbox mode removes stopped sandbox containers, so a stack without the overlay adopts the project', () => {
    const f = fixture();
    Object.assign(f.env, SANDBOX_ENV);
    f.save();
    fs.writeFileSync(path.join(f.dir, 'coding-mode'), 'sandbox\n');
    // The state a sandbox scenario leaves after its switch back: both sandbox containers stopped.
    fs.writeFileSync(
      path.join(f.dir, 'services.json'),
      JSON.stringify(
        ['native-answer', 'sandbox', 'sandbox-egress'].map((service) => ({
          Id: service,
          Config: { Labels: { 'com.docker.compose.service': service } },
          State: { Running: false },
        })),
      ),
    );
    const mark = f.calls().length;
    const up = f.run('test-stack.mjs', ['up', '--instance-dir', f.dir, '--coding-mode', 'off']);
    expect(up.status, up.stderr).toBe(0);
    const compose = f
      .calls()
      .slice(mark)
      .filter((c) => c.args[0] === 'compose')
      .map((c) => c.args);
    const removal = compose.find((args) => args.includes('rm'))!;
    expect(removal.slice(removal.indexOf('rm'))).toEqual([
      'rm',
      '--stop',
      '--force',
      'sandbox',
      'sandbox-egress',
    ]);
    expect(removal).toContain(path.join(repo, 'deploy/compose.sandbox.yaml'));
    // The removal comes before the start, and the start itself has no overlay.
    const start = compose.findIndex((args) => args.includes('up'));
    expect(compose.indexOf(removal)).toBeLessThan(start);
    expect(compose[start]).not.toContain(path.join(repo, 'deploy/compose.sandbox.yaml'));
    expect(fs.readFileSync(path.join(f.dir, 'coding-mode'), 'utf8')).toBe('off\n');
  });

  it('an up in sandbox mode keeps the sandbox containers', () => {
    const f = fixture();
    Object.assign(f.env, SANDBOX_ENV);
    f.save();
    fs.writeFileSync(path.join(f.dir, 'coding-mode'), 'sandbox\n');
    const mark = f.calls().length;
    const up = f.run('test-stack.mjs', ['up', '--instance-dir', f.dir, '--coding-mode', 'sandbox']);
    expect(up.status, up.stderr).toBe(0);
    expect(
      f
        .calls()
        .slice(mark)
        .some((c) => c.args.includes('rm')),
    ).toBe(false);
  });

  it('down stops the sandbox with the agent, also when the record says another mode', () => {
    for (const recorded of ['sandbox', 'off']) {
      const f = fixture();
      Object.assign(f.env, SANDBOX_ENV);
      f.save();
      fs.writeFileSync(path.join(f.dir, 'coding-mode'), `${recorded}\n`);
      running(f.dir, ['native-answer', 'sandbox', 'sandbox-egress']);
      const down = f.run('test-stack.mjs', ['down', '--instance-dir', f.dir]);
      expect(down.status, down.stderr).toBe(0);
      const last = f.calls().at(-1)!.args;
      expect(last.slice(last.indexOf('stop'))).toEqual([
        'stop',
        'native-answer',
        'sandbox',
        'sandbox-egress',
        'native-cli-runtime',
        'native-postgres',
        'admin',
        'egress',
        'mcp-egress',
      ]);
      expect(last).toContain(path.join(repo, 'deploy/compose.sandbox.yaml'));
      // down keeps the record.
      expect(fs.readFileSync(path.join(f.dir, 'coding-mode'), 'utf8')).toBe(`${recorded}\n`);
    }
  });
});
