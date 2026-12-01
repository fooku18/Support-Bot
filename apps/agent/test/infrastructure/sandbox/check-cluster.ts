/**
 * A simulated cluster for the `sandbox-check` tests: the Kubernetes provider
 * over the fake API, and behind every pod the **real** sandbox daemon
 * (`apps/sandbox`, its test harness with a fake dockerd). One daemon workspace
 * per claim, so a resumed pod starts a new daemon on the same files; the
 * pod's own `SANDBOX_TOKEN` is the daemon's token. The daemons' commands get
 * the egress proxy, a `node` with the test DNS and CA, and a fake `docker`
 * whose images live on the claim.
 */
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import type { Daemon } from '../../../../sandbox/src/daemon.js';
import { harness as daemonHarness } from '../../../../sandbox/test/helpers.js';
import { KubeClient } from '../../../src/infrastructure/sandbox/kube-client.js';
import { KubernetesPodsProvider } from '../../../src/infrastructure/sandbox/kubernetes-pods.js';
import { SandboxRecordStore } from '../../../src/infrastructure/sandbox/records.js';
import { fakeBin, tempDir, type DnsMap } from './check-fixtures.js';
import { FakeClock, FakeKube, NAMESPACE, SA_TOKEN } from './fake-kube.js';
import { LIMITS, TEMPLATES } from './harness.js';

/** A 1×1 PNG: what the test browser returns for a page it could load. */
const PNG_1x1 =
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==';

interface Claim {
  sandbox: ReturnType<typeof daemonHarness>;
  bin: string;
  uid: string | null;
  daemon: Promise<Daemon> | null;
}

export interface CheckCluster {
  clock: FakeClock;
  kube: FakeKube;
  /** Requests to the daemons, by pod UID (the provider's and the check's). */
  daemonRequests: string[];
  provider(owner: string): KubernetesPodsProvider;
  stop(): Promise<void>;
}

export async function checkCluster(options: {
  proxy: string;
  ca: string;
  dns: DnsMap;
  /** `node <script>` in the sandbox fails at once (see `fakeBin`). */
  crash?: { script: string; output: string };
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
      claim = {
        sandbox,
        bin: fakeBin({ dns: options.dns, ca: options.ca, crash: options.crash }),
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
      claim.daemon = (async () => {
        if (previous) await (await previous).shutdown();
        return sandbox.start({
          settings: {
            token,
            path: `${bin}:${process.env.PATH}`,
            proxy: { http: options.proxy, https: options.proxy, no: 'localhost,127.0.0.1' },
          },
          browser: () => ({
            async screenshot(job) {
              const page = await fetch(job.url);
              const html = await page.text();
              if (!page.ok || !html.includes('<title>sandbox-check</title>'))
                throw new Error(`page ${page.status}`);
              return { png: Buffer.from(PNG_1x1, 'base64'), consoleErrors: [] };
            },
            async record() {
              throw new Error('sandbox-check records no video');
            },
          }),
        });
      })();
    }
    return claim.daemon;
  }

  const front = http.createServer((req, res) => {
    const match = /^\/pods\/([^/]+)(\/.*)$/.exec(req.url ?? '');
    const fail = () => {
      res.writeHead(502, { 'content-type': 'application/json' });
      res.end('{"error":{"code":"no-pod","message":"no such pod"}}');
    };
    if (!match) return fail();
    const [, uid, rest] = match as unknown as [string, string, string];
    daemonRequests.push(`${uid} ${req.method} ${rest}`);
    void daemonFor(uid).then(
      (daemon) => {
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

  return {
    clock,
    kube,
    daemonRequests,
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
      for (const client of clients) client.close();
      front.closeAllConnections();
      await new Promise((resolve) => front.close(resolve));
      await kube.stop();
    },
  };
}
