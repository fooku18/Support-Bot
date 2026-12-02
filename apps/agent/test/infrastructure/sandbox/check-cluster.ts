/**
 * A simulated cluster for the `sandbox-check` tests: the Kubernetes provider
 * over the fake API, and behind every pod the **real** sandbox daemon
 * (`apps/sandbox`, its test harness with a fake dockerd). One daemon workspace
 * per claim, so a resumed pod starts a new daemon on the same files; the
 * pod's own `SANDBOX_TOKEN` is the daemon's token. The daemons' commands get
 * the egress proxy, a `node` with the test DNS and CA, and a fake `docker`
 * whose images live on the claim. For the develop level, a Docker CLI in
 * front of it (`check-docker.mjs`) runs imported images' containers and
 * Compose stacks as host processes, and the browser records "videos".
 */
import fs from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { Daemon } from '../../../../sandbox/src/daemon.js';
import { harness as daemonHarness } from '../../../../sandbox/test/helpers.js';
import { KubeClient } from '../../../src/infrastructure/sandbox/kube-client.js';
import { KubernetesPodsProvider } from '../../../src/infrastructure/sandbox/kubernetes-pods.js';
import { SandboxRecordStore } from '../../../src/infrastructure/sandbox/records.js';
import { fakeBin, tempDir, type DnsMap } from './check-fixtures.js';
import { FakeClock, FakeKube, NAMESPACE, SA_TOKEN } from './fake-kube.js';
import { LIMITS, TEMPLATES } from './harness.js';

const CHECK_DOCKER = path.join(path.dirname(fileURLToPath(import.meta.url)), 'check-docker.mjs');

/** The start of an MP4 file (an `ftyp` box): the fake ffmpeg copies the "recording". */
const MP4_HEAD = Buffer.from('000000186674797069736f6d0000020069736f6d69736f32', 'hex');

/** A 1×1 PNG: what the test browser returns for a page it could load. */
const PNG_1x1 =
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==';

interface Claim {
  sandbox: ReturnType<typeof daemonHarness>;
  bin: string;
  /** `check-docker.mjs`'s state and switches. */
  docker: string;
  uid: string | null;
  daemon: Promise<Daemon> | null;
}

export interface CheckCluster {
  clock: FakeClock;
  kube: FakeKube;
  /** Requests to the daemons, by pod UID (the provider's and the check's). */
  daemonRequests: string[];
  /**
   * Sees every request to a daemon first: answers it itself (status and
   * body), or resolves null to forward it (after any delay it chose).
   */
  intercept: ((method: string, route: string) => Promise<Intercepted | null>) | null;
  /** The images `docker import` made, with their tar entries, across all claims. */
  importedImages(): Record<string, { entries: string[] }>;
  provider(owner: string): KubernetesPodsProvider;
  stop(): Promise<void>;
}

export interface Intercepted {
  status: number;
  body: string;
}

export async function checkCluster(options: {
  proxy: string;
  ca: string;
  dns: DnsMap;
  /** `node <script>` in the sandbox fails at once (see `fakeBin`). */
  crash?: { script: string; output: string };
  /**
   * `check-docker.mjs`'s faults: no `extra_hosts` (their names fail with
   * `ENOTFOUND`), no CLI proxy variables in containers.
   */
  docker?: { ignoreExtraHosts?: boolean; noProxyConfig?: boolean };
  /** The size of a recorded video (default: a small one). */
  videoBytes?: number;
}): Promise<CheckCluster> {
  const clock = new FakeClock();
  const kube = await FakeKube.start(clock);
  const claims = new Map<string, Claim>();
  const daemonRequests: string[] = [];
  const clients: KubeClient[] = [];

  const podByUid = (uid: string) =>
    [...kube.pods.values()].find((pod) => pod.object.metadata.uid === uid);

  async function daemonFor(uid: string): Promise<Daemon | null> {
    const pod = podByUid(uid);
    const token = kube.podToken(uid);
    const claimName = (pod?.object.spec.volumes ?? []).find(
      (v: { name: string }) => v.name === 'workspace',
    )?.persistentVolumeClaim?.claimName as string | undefined;
    if (!pod || !token || !claimName || !kube.claims.has(claimName)) return null;
    let claim = claims.get(claimName);
    if (!claim) {
      const sandbox = daemonHarness();
      const docker = tempDir('check-docker-');
      fs.writeFileSync(path.join(docker, 'config.json'), JSON.stringify(options.docker ?? {}));
      const real = path.join(sandbox.root, 'real-docker');
      fs.writeFileSync(
        path.join(docker, 'docker'),
        `#!/bin/sh\ncase "$1" in import|run|compose) exec ${JSON.stringify(process.execPath)} ${JSON.stringify(CHECK_DOCKER)} ${JSON.stringify(real)} ${JSON.stringify(docker)} "$@" ;; esac\nexec ${JSON.stringify(real)} "$@"\n`,
        { mode: 0o755 },
      );
      claim = {
        sandbox,
        bin: fakeBin({ dns: options.dns, ca: options.ca, crash: options.crash }),
        docker,
        uid: null,
        daemon: null,
      };
      claims.set(claimName, claim);
    }
    if (claim.uid !== uid) {
      // A new pod on the claim: the old pod's daemon is gone, the files stay.
      const previous = claim.daemon;
      claim.uid = uid;
      const bin = claim.bin;
      const sandbox = claim.sandbox;
      const docker = claim.docker;
      claim.daemon = (async () => {
        if (previous) await (await previous).shutdown();
        return sandbox.start({
          settings: {
            token,
            path: `${bin}:${process.env.PATH}`,
            proxy: { http: options.proxy, https: options.proxy, no: 'localhost,127.0.0.1' },
          },
          docker: { cli: path.join(docker, 'docker') },
          browser: () => ({
            async screenshot(job) {
              const page = await fetch(job.url);
              const html = await page.text();
              if (!page.ok || !html.includes('<title>sandbox-check</title>'))
                throw new Error(`page ${page.status}`);
              return { png: Buffer.from(PNG_1x1, 'base64'), consoleErrors: [] };
            },
            async record(job, dir) {
              const page = await fetch(job.url);
              const html = await page.text();
              if (!page.ok || !html.includes('<title>sandbox-check</title>'))
                throw new Error(`page ${page.status}`);
              const webm = path.join(dir, 'page.webm');
              const size = options.videoBytes ?? 4096;
              fs.writeFileSync(
                webm,
                Buffer.concat([MP4_HEAD, Buffer.alloc(Math.max(0, size - MP4_HEAD.length))]),
              );
              return { webm, loadMs: 150, consoleErrors: [] };
            },
          }),
        });
      })();
    }
    return claim.daemon;
  }

  const hooks = { intercept: null as CheckCluster['intercept'] };
  const front = http.createServer((req, res) => {
    const match = /^\/pods\/([^/]+)(\/.*)$/.exec(req.url ?? '');
    const fail = () => {
      res.writeHead(502, { 'content-type': 'application/json' });
      res.end('{"error":{"code":"no-pod","message":"no such pod"}}');
    };
    if (!match) return fail();
    const [, uid, rest] = match as unknown as [string, string, string];
    daemonRequests.push(`${uid} ${req.method} ${rest}`);
    void (hooks.intercept?.(req.method ?? 'GET', rest) ?? Promise.resolve(null))
      .then(async (answer) => {
        if (!answer) return daemonFor(uid);
        req.resume();
        res.writeHead(answer.status, { 'content-type': 'application/x-ndjson' });
        res.end(answer.body);
        return 'answered' as const;
      })
      .then(
        (daemon) => {
          if (daemon === 'answered') return;
          if (!daemon) return fail();
          const upstream = http.request(
            {
              host: '127.0.0.1',
              port: daemon.port,
              method: req.method,
              path: rest,
              headers: req.headers,
            },
            (answer) => {
              res.writeHead(answer.statusCode ?? 502, answer.headers);
              answer.pipe(res);
            },
          );
          upstream.on('error', () => res.destroy());
          req.pipe(upstream);
        },
        () => fail(),
      );
  });
  await new Promise<void>((resolve) => front.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${(front.address() as AddressInfo).port}`;

  const cluster: CheckCluster = {
    clock,
    kube,
    daemonRequests,
    get intercept() {
      return hooks.intercept;
    },
    set intercept(hook) {
      hooks.intercept = hook;
    },
    importedImages() {
      const images: Record<string, { entries: string[] }> = {};
      for (const claim of claims.values()) Object.assign(images, dockerState(claim).images);
      return images;
    },
    provider(owner) {
      const client = new KubeClient({ baseUrl: kube.url, token: () => SA_TOKEN }, NAMESPACE);
      clients.push(client);
      return new KubernetesPodsProvider({
        owner,
        image: 'registry.example.com/sandbox@sha256:1111',
        templates: TEMPLATES,
        limits: LIMITS,
        kube: client,
        records: new SandboxRecordStore(tempDir('check-records-')),
        log: { info: () => undefined, warn: () => undefined, error: () => undefined },
        clock,
        agentRevision: 'rev-agent',
        daemonEndpoint: (pod) => `${base}/pods/${pod.uid}/`,
        pollMs: 1000,
        forceWaitMs: 10_000,
      });
    },
    async stop() {
      // The fixture stacks' services run as detached process groups.
      for (const claim of claims.values())
        for (const project of Object.values(dockerState(claim).projects))
          for (const service of Object.values(project.services))
            try {
              process.kill(-service.pid, 'SIGKILL');
            } catch {
              // already gone
            }
      for (const client of clients) client.close();
      front.closeAllConnections();
      await new Promise((resolve) => front.close(resolve));
      await kube.stop();
    },
  };
  return cluster;
}

interface DockerState {
  images: Record<string, { entries: string[] }>;
  projects: Record<string, { services: Record<string, { pid: number }> }>;
}

function dockerState(claim: Claim): DockerState {
  try {
    return JSON.parse(
      fs.readFileSync(path.join(claim.docker, 'state.json'), 'utf8'),
    ) as DockerState;
  } catch {
    return { images: {}, projects: {} };
  }
}
