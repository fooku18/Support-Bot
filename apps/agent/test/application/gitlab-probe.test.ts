/**
 * `admin-cli gitlab-probe` against a loopback CLI runtime fixture: its
 * readiness report and its Git broker route, which the probe asks as the
 * agent's git does (the runtime bearer and the instance's pins). The probe
 * reads no credential from anywhere. At the end, both services through the
 * real broker in front of a synthetic Smart HTTP GitLab.
 */
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, beforeEach, expect, it } from 'vitest';
import { runGitlabProbe } from '../../src/bootstrap/gitlab-probe.js';
import { GITLAB_CONTRACT_VERSION } from '../../src/integrations/gitlab/gitlab-operations.js';
import {
  SYNTHETIC_GITLAB_CREDENTIAL,
  SYNTHETIC_HOST,
  SYNTHETIC_INSTANCE,
  SYNTHETIC_RUNTIME_TOKEN,
  SYNTHETIC_TEAM,
  seedProject,
  startBroker,
  startSmartHttpUpstream,
} from '../integrations/helpers/git-smart-http.js';

const CLI_TOKEN = 'fixture-cli-token';
const GITLAB_HOST = 'gitlab.example.test';
const ONE = 'ti_1150000000000001';
const TWO = 'ti_1150000000000002';

let server: http.Server;
let base = '';
/** Requests to anything but readiness and the broker route (a credential read would be one). */
let elsewhere: string[] = [];
/** The broker headers of each probe request. */
let brokerRequests: Array<Record<string, string | undefined>> = [];
let instances: string[] = [ONE];
/** How the git endpoint answers, per service. */
let git: Record<
  string,
  'ok' | 'forbidden' | 'redirect' | 'html' | 'other' | 'malformed' | 'buried' | 'large' | 'short'
> = {};

beforeAll(async () => {
  server = http.createServer((req, res) => {
    const url = new URL(req.url ?? '/', 'http://fixture');
    if (url.pathname === '/readyz') {
      res.setHeader('content-type', 'application/json');
      res.end(
        JSON.stringify({
          service: 'cli-runtime',
          configVersion: 1,
          syncError: null,
          instances: instances.map((instanceId) => ({
            instanceId,
            teamId: 'TTEAM',
            kind: 'gitlab',
            label: 'GitLab',
            credentialVersion: 1,
            state: 'ready',
            detail: '',
            gitlab: {
              ready: true,
              status: 'ready',
              detail: '',
              host: GITLAB_HOST,
              contractVersion: GITLAB_CONTRACT_VERSION,
            },
          })),
        }),
      );
      return;
    }
    const route = /^\/git\/(ti_[0-9a-f]{16})\/group\/app\.git\/info\/refs$/.exec(url.pathname);
    if (route) {
      brokerRequests.push({
        instance: route[1],
        authorization: req.headers.authorization,
        team: req.headers['x-support-agent-team'] as string | undefined,
        credentialVersion: req.headers['x-support-agent-credential-version'] as string | undefined,
        host: req.headers['x-support-agent-gitlab-host'] as string | undefined,
        workspace: req.headers['x-support-agent-workspace'] as string | undefined,
        userAgent: req.headers['user-agent'],
      });
      const service = url.searchParams.get('service') ?? '';
      const mode = git[service] ?? 'ok';
      if (mode === 'forbidden') {
        res.statusCode = 403;
        res.end('GitLab refused the request (HTTP 403)\n');
      } else if (mode === 'redirect') {
        res.statusCode = 302;
        res.setHeader('location', 'http://elsewhere.invalid/login');
        res.end();
      } else if (mode === 'html') {
        res.setHeader('content-type', 'text/html');
        res.end('<html>sign in</html>');
      } else {
        res.setHeader('content-type', `application/x-${service}-advertisement`);
        const advertised = mode === 'other' ? 'git-upload-pack' : service;
        const line = `# service=${advertised}\n`;
        const packet = `${(line.length + 4).toString(16).padStart(4, '0')}${line}0000`;
        if (mode === 'malformed') res.end(`zzzz${line}`);
        // A header declaring more than the body holds: the packet is cut short.
        else if (mode === 'short')
          res.end(`${(line.length + 40).toString(16).padStart(4, '0')}${line}`);
        // The service name further in, not as the first packet.
        else if (mode === 'buried') res.end(`0009junk\n${packet}`);
        // A large advertisement: the probe reads its first packet only.
        else if (mode === 'large') {
          res.write(packet);
          const chunk = 'x'.repeat(64 * 1024);
          let sent = 0;
          const more = () => {
            while (sent < 256 && res.write(chunk)) sent += 1;
            if (sent < 256) res.once('drain', more);
            else res.end();
          };
          res.on('error', () => {});
          more();
        } else res.end(packet);
      }
      return;
    }
    elsewhere.push(url.pathname);
    res.statusCode = 404;
    res.end();
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
afterAll(() => new Promise<void>((resolve) => server.close(() => resolve())));
beforeEach(() => {
  elsewhere = [];
  brokerRequests = [];
  instances = [ONE];
  git = {};
});

// No admin settings: the probe needs only the CLI runtime.
const env = () => ({
  CLI_RUNTIME_URL: base,
  CLI_RUNTIME_TOKEN: CLI_TOKEN,
});

async function probe(args: string[], extra: Record<string, string> = {}) {
  const lines: string[] = [];
  const code = await runGitlabProbe(args, { ...env(), ...extra }, (line) => lines.push(line));
  return { code, lines };
}

const through = 'through the CLI runtime';

it.each(['upload-pack', 'receive-pack'])(
  'passes on an advertisement of %s through the broker',
  async (service) => {
    const { code, lines } = await probe(['--project', 'group/app', '--service', service]);
    expect(code).toBe(0);
    expect(lines).toEqual([
      `gitlab-probe: ${service} group/app on instance ${ONE} ${through}: HTTP 200: pass`,
    ]);
    // The runtime bearer and the pins; no workspace (both are reads).
    expect(brokerRequests).toEqual([
      {
        instance: ONE,
        authorization: `Bearer ${CLI_TOKEN}`,
        team: 'TTEAM',
        credentialVersion: '1',
        host: GITLAB_HOST,
        workspace: undefined,
        // One token, as the broker's user-agent filter (`git/<printable>`) passes it on.
        userAgent: 'git/support-agent-gitlab-probe',
      },
    ]);
    expect(brokerRequests[0]?.userAgent).toMatch(/^git\/[\x21-\x7e]{1,100}$/);
    expect(elsewhere).toEqual([]);
  },
);

it('ignores the removed coding secret token and reads no credential', async () => {
  const { code } = await probe(['--project', 'group/app', '--service', 'upload-pack'], {
    ADMIN_CODING_SECRET_TOKEN: 'fixture-coding-token-fixture-coding-token',
  });
  expect(code).toBe(0);
  expect(elsewhere).toEqual([]);
});

it.each([
  ['forbidden', 'HTTP 403: fail (refused: GitLab refused the request (HTTP 403))'],
  ['redirect', 'HTTP 302: fail (redirect refused)'],
  ['html', 'HTTP 200: fail (not a git service advertisement)'],
  ['other', 'HTTP 200: fail (advertisement for another service)'],
  ['malformed', 'HTTP 200: fail (malformed advertisement)'],
  ['buried', 'HTTP 200: fail (malformed advertisement)'],
  ['short', 'HTTP 200: fail (malformed advertisement)'],
] as const)('fails on %s', async (mode, result) => {
  git = { 'git-receive-pack': mode };
  const { code, lines } = await probe(['--project', 'group/app', '--service', 'receive-pack']);
  expect(code).toBe(1);
  expect(lines).toEqual([
    `gitlab-probe: receive-pack group/app on instance ${ONE} ${through}: ${result}`,
  ]);
});

it('passes a large advertisement on its first packet', async () => {
  git = { 'git-upload-pack': 'large' };
  const { code, lines } = await probe(['--project', 'group/app', '--service', 'upload-pack']);
  expect(code).toBe(0);
  expect(lines).toEqual([
    `gitlab-probe: upload-pack group/app on instance ${ONE} ${through}: HTTP 200: pass`,
  ]);
});

it('refuses several ready instances without --instance and selects one with it', async () => {
  instances = [ONE, TWO];
  const ambiguous = await probe(['--project', 'group/app', '--service', 'upload-pack']);
  expect(ambiguous.code).toBe(1);
  expect(ambiguous.lines).toEqual([
    `gitlab-probe: refused: ambiguous: 2 ready GitLab instances (${ONE}, ${TWO}); pass --instance <id>`,
  ]);
  expect(brokerRequests).toEqual([]);
  const chosen = await probe([
    '--project',
    'group/app',
    '--service',
    'upload-pack',
    '--instance',
    TWO,
  ]);
  expect(chosen.code).toBe(0);
  expect(chosen.lines).toEqual([
    `gitlab-probe: upload-pack group/app on instance ${TWO} ${through}: HTTP 200: pass`,
  ]);
  expect(brokerRequests.map((request) => request.instance)).toEqual([TWO]);
  const unknown = await probe([
    '--project',
    'group/app',
    '--service',
    'upload-pack',
    '--instance',
    'ti_1150000000000009',
  ]);
  expect(unknown.lines).toEqual([
    'gitlab-probe: refused: instance ti_1150000000000009 is not a ready GitLab instance',
  ]);
  instances = [];
  expect((await probe(['--project', 'group/app', '--service', 'upload-pack'])).lines).toEqual([
    'gitlab-probe: refused: no ready GitLab instance',
  ]);
});

it('refuses usage errors before any request', async () => {
  for (const args of [
    [],
    ['--project', 'group/app'],
    ['--project', 'group/app', '--service', 'push'],
    ['--project', 'single', '--service', 'upload-pack'],
    ['--project', '../group/app', '--service', 'upload-pack'],
    ['--project', 'group/app', '--service', 'upload-pack', 'extra'],
  ])
    expect((await probe(args)).code).toBe(64);
  expect(brokerRequests).toEqual([]);
});

it('never prints the runtime bearer', async () => {
  const outputs: string[] = [];
  for (const mode of ['ok', 'forbidden', 'redirect', 'html'] as const) {
    git = { 'git-upload-pack': mode };
    outputs.push(...(await probe(['--project', 'group/app', '--service', 'upload-pack'])).lines);
  }
  expect(outputs.join('\n')).not.toContain(CLI_TOKEN);
});

it('probes both services through the real broker, with the credential added there', async () => {
  const upstream = await startSmartHttpUpstream();
  seedProject(upstream.root, 'group/app', { 'README.md': 'synthetic\n' });
  upstream.projects.set('group/app', 42);
  // The broker's server answers readiness as the CLI runtime does.
  const broker = await startBroker(upstream, {
    other: (_req, res) => {
      res.setHeader('content-type', 'application/json');
      res.end(
        JSON.stringify({
          service: 'cli-runtime',
          configVersion: 1,
          syncError: null,
          instances: [
            {
              instanceId: SYNTHETIC_INSTANCE,
              teamId: SYNTHETIC_TEAM,
              kind: 'gitlab',
              label: 'GitLab',
              credentialVersion: 3,
              state: 'ready',
              detail: '',
              gitlab: {
                ready: true,
                status: 'ready',
                detail: '',
                host: SYNTHETIC_HOST,
                contractVersion: GITLAB_CONTRACT_VERSION,
              },
            },
          ],
        }),
      );
    },
  });
  try {
    for (const service of ['upload-pack', 'receive-pack']) {
      const lines: string[] = [];
      const code = await runGitlabProbe(
        ['--project', 'group/app', '--service', service],
        { CLI_RUNTIME_URL: broker.url, CLI_RUNTIME_TOKEN: SYNTHETIC_RUNTIME_TOKEN },
        (line) => lines.push(line),
      );
      expect(lines).toEqual([
        `gitlab-probe: ${service} group/app on instance ${SYNTHETIC_INSTANCE} ${through}: HTTP 200: pass`,
      ]);
      expect(code).toBe(0);
    }
    const basic = `Basic ${Buffer.from(`oauth2:${SYNTHETIC_GITLAB_CREDENTIAL}`).toString('base64')}`;
    const advertisements = upstream.requests.filter((r) => r.url.includes('/info/refs'));
    expect(advertisements.map((r) => r.url)).toEqual([
      '/group/app.git/info/refs?service=git-upload-pack',
      '/group/app.git/info/refs?service=git-receive-pack',
    ]);
    for (const request of advertisements) expect(request.authorization).toBe(basic);
  } finally {
    await broker.close();
    await upstream.close();
  }
});
