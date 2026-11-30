import fs from 'node:fs';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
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

  it('writes the proxies alone when nothing is mounted', async () => {
    const h = harness();
    await h.start({ settings: { proxy: PROXY } });
    const written = path.join(h.workspace, '.home', '.docker', 'config.json');
    expect(JSON.parse(fs.readFileSync(written, 'utf8'))).toEqual({
      proxies: {
        default: { httpProxy: PROXY.http, httpsProxy: PROXY.https, noProxy: PROXY.no },
      },
    });
  });
});
