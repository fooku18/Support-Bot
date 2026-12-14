import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, afterEach, describe, expect, it } from 'vitest';
import { DockerStore } from '../src/docker/store.js';
import { DockerStartError } from '../src/docker/supervisor.js';
import { prepareWorkspace, workspaceLayout } from '../src/layout.js';
import { Processes } from '../src/processes.js';
import type { WorkspaceReport } from '../src/protocol.js';
import { call, cleanupHarnesses, harness, run } from './helpers.js';

afterEach(async () => {
  delete process.env.SANDBOX_TOKEN;
  await cleanupHarnesses();
});

const PROXY = {
  http: 'http://proxy.example.com:3128',
  https: 'http://proxy.example.com:3128',
  no: '.svc,localhost',
};

describe('docker supervisor', () => {
  it('runs dockerd without iptables, on the claim, with the proxy and DOCKER_CONFIG', async () => {
    process.env.SANDBOX_TOKEN = 'token-in-the-daemon-environment-0123456789';
    const h = harness();
    await h.start({ settings: { proxy: PROXY } });
    const [start] = h.starts();
    expect(start?.args).toEqual([
      '--iptables=false',
      '--ip6tables=false',
      '--data-root',
      path.join(h.workspace, 'docker'),
      '--host',
      `unix://${path.join(h.root, 'docker.sock')}`,
    ]);
    expect(start?.env).toMatchObject({
      HTTP_PROXY: PROXY.http,
      http_proxy: PROXY.http,
      HTTPS_PROXY: PROXY.https,
      https_proxy: PROXY.https,
      NO_PROXY: PROXY.no,
      no_proxy: PROXY.no,
      DOCKER_CONFIG: path.join(h.workspace, '.home', '.docker'),
    });
    expect(start?.env.SANDBOX_TOKEN).toBeUndefined();
    expect(h.starts().length).toBe(1);
  });

  it('moves the stored network state aside before every start', async () => {
    const h = harness();
    const first = await h.start();
    let report = (await call(first, 'GET', '/v1/workspace')).body as WorkspaceReport;
    expect(report.networkStateReset).toBe(false);
    await first.shutdown();
    const second = await h.start();
    report = (await call(second, 'GET', '/v1/workspace')).body as WorkspaceReport;
    expect(report.networkStateReset).toBe(true);
    await second.shutdown();
    await h.start();
    // The fake writes the state on every start, like dockerd; it never sees it at start.
    expect(h.starts().map((start) => start.kvDbPresent)).toEqual([false, false, false]);
    const files = path.join(h.workspace, 'docker', 'network', 'files');
    expect(fs.existsSync(path.join(files, 'local-kv.db.aside'))).toBe(true);
  });

  it('deletes docker0 and retries once after a bridge error, without touching the data root', async () => {
    const h = harness('docker0-once');
    fs.mkdirSync(path.join(h.workspace, 'docker', 'image'), { recursive: true });
    fs.writeFileSync(path.join(h.workspace, 'docker', 'image', 'keep'), 'layers');
    const daemon = await h.start();
    expect(h.starts().length).toBe(2);
    expect(fs.readFileSync(path.join(h.record, 'ip.log'), 'utf8')).toBe('link delete docker0\n');
    expect(fs.readFileSync(path.join(h.workspace, 'docker', 'image', 'keep'), 'utf8')).toBe(
      'layers',
    );
    expect((await call(daemon, 'GET', '/v1/health')).status).toBe(200);
  });

  it('gives up after one retry without moving the root, and never retries an unrelated error as a network one', async () => {
    const bridge = harness('docker0-always');
    await expect(bridge.start()).rejects.toThrow(DockerStartError);
    expect(bridge.starts().length).toBe(2);
    expect(bridge.events()).not.toContain('listening');
    // A network error never resets the data root.
    expect(bridge.events()).not.toContain('docker-reset-requested');
    expect(fs.existsSync(path.join(bridge.workspace, '.sandbox', 'docker-reset.json'))).toBe(false);

    // An unrelated error is no bridge problem (it resets the root instead; see reset.test.ts).
    const other = harness('fail');
    await expect(other.start()).rejects.toThrow(/containerd/);
    expect(other.events()).toContain('docker-reset-requested');
    expect(fs.existsSync(path.join(other.record, 'ip.log'))).toBe(false);
  });

  it('accepts commands until it stops, and then the process table refuses them', async () => {
    const h = harness();
    const logs: string[] = [];
    const options = h.options();
    const layout = workspaceLayout(h.workspace);
    prepareWorkspace(layout, null);
    const store = new DockerStore({
      ...options.docker,
      socketGroup: 1000,
      env: { PATH: process.env.PATH ?? '' },
      sentinelTar: options.settings.sentinelTar,
      onFatal: () => undefined,
      layout,
      log: (event) => logs.push(event),
    });
    await store.start('new');
    // As root the socket's group is the command account's, so commands reach dockerd.
    expect(h.starts()[0]?.args.slice(-2)).toEqual(['--group', '1000']);
    expect(store.commandRefusal()).toBeNull();
    expect(await store.stop()).toBe(true);
    expect(store.commandRefusal()).toMatchObject({ status: 503, code: 'stopping' });
    expect(logs.filter((event) => event.startsWith('dockerd'))).toEqual([
      'dockerd-ready',
      'dockerd-stopped',
    ]);
    const processes = new Processes({
      workspace: h.root,
      runAs: null,
      environment: () => ({
        path: process.env.PATH ?? '',
        home: h.root,
        tmp: h.root,
        gitConfig: '/dev/null',
        dockerConfig: h.root,
        proxy: { http: null, https: null, no: null },
      }),
      killGraceMs: 100,
      commandRefusal: () => store.commandRefusal(),
      log: () => undefined,
    });
    expect(() => processes.start({ command: 'true' })).toThrow(
      expect.objectContaining({ status: 503, code: 'stopping' }),
    );
  });
});

describe('registry config', () => {
  it('copies the mounted config to a writable DOCKER_CONFIG and adds the CLI proxies', async () => {
    const h = harness();
    const mounted = path.join(h.root, 'registry', 'config.json');
    fs.mkdirSync(path.dirname(mounted));
    fs.writeFileSync(
      mounted,
      JSON.stringify({ auths: { 'registry.example.com': { auth: 'dXNlcjpwYXNz' } } }),
    );
    const daemon = await h.start({ settings: { proxy: PROXY } });
    const written = path.join(h.workspace, '.home', '.docker', 'config.json');
    expect(JSON.parse(fs.readFileSync(written, 'utf8'))).toEqual({
      auths: { 'registry.example.com': { auth: 'dXNlcjpwYXNz' } },
      proxies: {
        default: { httpProxy: PROXY.http, httpsProxy: PROXY.https, noProxy: PROXY.no },
      },
    });
    expect(fs.statSync(written).mode & 0o777).toBe(0o600);
    // Commands see it through DOCKER_CONFIG and may write next to it (CLI plugin state).
    const { output } = await run(daemon, {
      command: 'cat "$DOCKER_CONFIG/config.json" >/dev/null && touch "$DOCKER_CONFIG/x" && echo ok',
    });
    expect(output).toBe('ok\n');
  });

  it('refuses a login file that is not JSON without quoting it', async () => {
    const h = harness();
    const mounted = path.join(h.root, 'registry', 'config.json');
    fs.mkdirSync(path.dirname(mounted));
    fs.writeFileSync(
      mounted,
      '{"auths":{"registry.example.com":{"password":synthetic-password-0123456789}}}',
    );
    const failure = await h.start({ settings: { proxy: PROXY } }).then(
      () => null,
      (error: unknown) => (error as Error).message,
    );
    expect(failure).toContain(`${mounted} is not valid JSON`);
    expect(failure).not.toContain('synthetic');
    expect(failure).not.toContain('password');
    expect(fs.existsSync(path.join(h.workspace, '.home', '.docker', 'config.json'))).toBe(false);
  });

  it('writes the proxies alone when nothing is mounted', async () => {
    const h = harness();
    await h.start({ settings: { proxy: PROXY } });
    const written = path.join(h.workspace, '.home', '.docker', 'config.json');
    expect(JSON.parse(fs.readFileSync(written, 'utf8'))).toEqual({
      proxies: {
        default: { httpProxy: PROXY.http, httpsProxy: PROXY.https, noProxy: PROXY.no },
      },
    });
    // No CA mount: dockerd's trust directory stays untouched.
    expect(fs.existsSync(path.join(h.root, 'docker-certs.d'))).toBe(false);
    expect(h.lines.some((l) => l.event === 'registry-trust')).toBe(false);
  });
});

describe('registry proxy CA', () => {
  const HOST = 'registry.example.test';
  let pki: { dir: string; ca: string; leaf: string; key: string } | null = null;

  /** A disposable CA and a leaf from it, made once with openssl. */
  function material(): { dir: string; ca: string; leaf: string; key: string } {
    if (pki !== null) return pki;
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sandbox-registry-ca-'));
    const ec = ['-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:P-256', '-nodes'];
    const openssl = (args: string[]) =>
      execFileSync('openssl', args, { cwd: dir, stdio: 'ignore' });
    openssl([
      'req',
      '-x509',
      ...ec,
      '-keyout',
      'ca.key',
      '-out',
      'ca.crt',
      '-days',
      '1',
      '-subj',
      '/CN=test CA',
      '-addext',
      'basicConstraints=critical,CA:TRUE',
    ]);
    openssl([
      'req',
      '-x509',
      ...ec,
      '-keyout',
      'leaf.key',
      '-out',
      'leaf.crt',
      '-days',
      '1',
      '-subj',
      '/CN=leaf',
      '-addext',
      'basicConstraints=critical,CA:FALSE',
      '-addext',
      `subjectAltName=DNS:${HOST}`,
    ]);
    const read = (name: string) => fs.readFileSync(path.join(dir, name), 'utf8');
    pki = { dir, ca: read('ca.crt'), leaf: read('leaf.crt'), key: read('leaf.key') };
    return pki;
  }
  afterAll(() => {
    if (pki !== null) fs.rmSync(pki.dir, { recursive: true, force: true });
  });

  function mount(root: string, files: Record<string, string>): string {
    const source = path.join(root, 'registry', 'certs.d');
    for (const [name, content] of Object.entries(files)) {
      fs.mkdirSync(path.dirname(path.join(source, name)), { recursive: true });
      fs.writeFileSync(path.join(source, name), content);
    }
    fs.mkdirSync(source, { recursive: true });
    return source;
  }

  function mountLogin(
    root: string,
    config: object = { auths: { [HOST]: { auth: 'dXNlcjpwYXNz' } } },
  ): void {
    const mounted = path.join(root, 'registry', 'config.json');
    fs.mkdirSync(path.dirname(mounted), { recursive: true });
    fs.writeFileSync(mounted, JSON.stringify(config));
  }

  it('keeps the logins of other registries and drops every one for the proxied host', async () => {
    const { ca } = material();
    const h = harness();
    mount(h.root, { [`${HOST}/ca.crt`]: ca });
    mountLogin(h.root, {
      auths: {
        [HOST]: { auth: 'cHJveGllZDoxMTE=' },
        [`https://${HOST}`]: { auth: 'cHJveGllZDoyMjI=' },
        [`https://${HOST}/`]: { auth: 'cHJveGllZDozMzM=' },
        [`https://${HOST.toUpperCase()}/v2/`]: { auth: 'cHJveGllZDo0NDQ=' },
        [`${HOST}:443`]: { auth: 'cHJveGllZDo1NTU=' },
        'other.example.com': { auth: 'b3RoZXI6Nzc3' },
      },
      credHelpers: { [HOST]: 'proxied-helper', 'other.example.com': 'other-helper' },
      credsStore: 'desktop',
    });
    const daemon = await h.start({ settings: { proxy: PROXY } });
    const written = path.join(h.workspace, '.home', '.docker', 'config.json');
    expect(JSON.parse(fs.readFileSync(written, 'utf8'))).toEqual({
      auths: { 'other.example.com': { auth: 'b3RoZXI6Nzc3' } },
      credHelpers: { 'other.example.com': 'other-helper' },
      proxies: {
        default: { httpProxy: PROXY.http, httpsProxy: PROXY.https, noProxy: PROXY.no },
      },
    });
    const { output } = await run(daemon, { command: 'cat "$DOCKER_CONFIG/config.json"' });
    expect(output).not.toMatch(/cHJveGllZD|proxied-helper|desktop/);
    expect(h.lines).toContainEqual({
      event: 'registry-trust',
      caHosts: [HOST],
      registryConfig: 'filtered',
    });
  });

  it('copies nothing when only logins for the proxied host are mounted', async () => {
    const { ca } = material();
    const h = harness();
    mount(h.root, { [`${HOST}/ca.crt`]: ca });
    mountLogin(h.root, {
      auths: { [HOST]: { auth: 'cHJveGllZDoxMTE=' }, [`https://${HOST}/`]: {} },
      credHelpers: { [HOST]: 'proxied-helper' },
      credsStore: 'desktop',
    });
    await h.start();
    const written = path.join(h.workspace, '.home', '.docker', 'config.json');
    expect(JSON.parse(fs.readFileSync(written, 'utf8'))).toEqual({});
    expect(h.lines).toContainEqual({
      event: 'registry-trust',
      caHosts: [HOST],
      registryConfig: 'skipped',
    });
  });

  it('installs a mounted CA for dockerd and gives the sandbox no registry login', async () => {
    const { ca } = material();
    const h = harness();
    mount(h.root, { [`${HOST}/ca.crt`]: ca });
    mountLogin(h.root);
    const daemon = await h.start({ settings: { proxy: PROXY } });
    const installed = path.join(h.root, 'docker-certs.d', HOST, 'ca.crt');
    expect(fs.readFileSync(installed, 'utf8')).toBe(ca.endsWith('\n') ? ca : `${ca}\n`);
    expect(fs.statSync(installed).mode & 0o777).toBe(0o644);
    const written = path.join(h.workspace, '.home', '.docker', 'config.json');
    // Only the CLI proxies: the mounted login is not copied.
    expect(JSON.parse(fs.readFileSync(written, 'utf8'))).toEqual({
      proxies: {
        default: { httpProxy: PROXY.http, httpsProxy: PROXY.https, noProxy: PROXY.no },
      },
    });
    const { output } = await run(daemon, { command: 'cat "$DOCKER_CONFIG/config.json"' });
    expect(output).not.toContain('dXNlcjpwYXNz');
    expect(h.lines).toContainEqual({
      event: 'registry-trust',
      caHosts: [HOST],
      registryConfig: 'skipped',
    });
    // dockerd starts after the CA is in place.
    const trust = h.lines.findIndex((l) => l.event === 'registry-trust');
    expect(trust).toBeLessThan(h.lines.findIndex((l) => l.event === 'dockerd-ready'));
  });

  it('reads a Kubernetes volume layout and skips its own entries', async () => {
    const { ca } = material();
    const h = harness();
    const source = mount(h.root, { [`..2026_12_14/${HOST}/ca.crt`]: `${ca}${ca}` });
    fs.symlinkSync('..2026_12_14', path.join(source, '..data'));
    fs.symlinkSync(`..data/${HOST}`, path.join(source, HOST));
    await h.start();
    const installed = path.join(h.root, 'docker-certs.d', HOST, 'ca.crt');
    expect(fs.readFileSync(installed, 'utf8').match(/BEGIN CERTIFICATE/g)).toHaveLength(2);
    expect(fs.readdirSync(path.join(h.root, 'docker-certs.d'))).toEqual([HOST]);
  });

  it('copies the login as before when only the login is mounted', async () => {
    const h = harness();
    mountLogin(h.root);
    await h.start();
    const written = path.join(h.workspace, '.home', '.docker', 'config.json');
    expect(JSON.parse(fs.readFileSync(written, 'utf8'))).toEqual({
      auths: { [HOST]: { auth: 'dXNlcjpwYXNz' } },
    });
    expect(h.lines).toContainEqual({
      event: 'registry-trust',
      caHosts: [],
      registryConfig: 'copied',
    });
  });

  it.each([
    ['an empty mount', () => ({}), 'holds no <host>/ca.crt'],
    ['a wildcard entry', () => ({ '*.example.test/ca.crt': material().ca }), 'not a host name'],
    ['an IP entry', () => ({ '10.0.0.1/ca.crt': material().ca }), 'not a host name'],
    ['a host without ca.crt', () => ({ [`${HOST}/other.crt`]: material().ca }), 'no ca.crt file'],
    [
      'a private key',
      () => ({ [`${HOST}/ca.crt`]: `${material().ca}${material().key}` }),
      'something else',
    ],
    ['a leaf', () => ({ [`${HOST}/ca.crt`]: material().leaf }), 'not a CA'],
    ['no PEM', () => ({ [`${HOST}/ca.crt`]: 'secret-not-pem-5521' }), 'no PEM certificate'],
  ])('refuses to start with %s, without quoting the file', async (_what, files, message) => {
    const h = harness();
    mount(h.root, files());
    mountLogin(h.root);
    const failure = await h.start().then(
      () => null,
      (error: unknown) => (error as Error).message,
    );
    expect(failure).toContain(message);
    expect(failure).not.toContain('secret-not-pem');
    expect(failure).not.toContain('PRIVATE KEY');
    expect(fs.existsSync(path.join(h.workspace, '.home', '.docker', 'config.json'))).toBe(false);
  });
});
