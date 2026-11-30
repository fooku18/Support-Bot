/**
 * `admin-cli gitlab-probe` against loopback fixtures: an admin service that
 * hands out the credential, a CLI runtime readiness report and a git smart
 * HTTP endpoint. Each run reads the secret once (one admin audit entry).
 */
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, beforeEach, expect, it } from 'vitest';
import { runGitlabProbe } from '../../src/bootstrap/gitlab-probe.js';
import { GITLAB_CONTRACT_VERSION } from '../../src/integrations/gitlab/gitlab-operations.js';

const TOKEN = 'glpat-fixture-credential-0123';
const ONE = 'ti_1150000000000001';
const TWO = 'ti_1150000000000002';

let server: http.Server;
let host = '';
let secretReads: string[] = [];
/** The coding token header of each secret read. */
let codingTokens: Array<string | undefined> = [];
let gitAuth: string[] = [];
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
              host,
              contractVersion: GITLAB_CONTRACT_VERSION,
            },
          })),
        }),
      );
      return;
    }
    const secret = /^\/internal\/tool-instances\/(ti_[a-f0-9]{16})\/secret$/.exec(url.pathname);
    if (secret) {
      secretReads.push(secret[1]!);
      codingTokens.push(req.headers['x-support-agent-coding-token'] as string | undefined);
      res.setHeader('content-type', 'application/json');
      res.end(
        JSON.stringify({
          id: secret[1],
          credential: TOKEN,
          credentialVersion: 1,
          teamId: 'TTEAM',
          kind: 'gitlab',
        }),
      );
      return;
    }
    if (url.pathname === '/group/app.git/info/refs') {
      gitAuth.push(String(req.headers.authorization));
      const service = url.searchParams.get('service') ?? '';
      const mode = git[service] ?? 'ok';
      if (mode === 'forbidden') {
        res.statusCode = 403;
        res.end('HTTP Basic: Access denied');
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
    res.statusCode = 404;
    res.end();
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  host = `127.0.0.1:${(server.address() as AddressInfo).port}`;
});
afterAll(() => new Promise<void>((resolve) => server.close(() => resolve())));
beforeEach(() => {
  secretReads = [];
  codingTokens = [];
  gitAuth = [];
  instances = [ONE];
  git = {};
});

const env = () => ({
  ADMIN_URL: `http://${host}`,
  ADMIN_INTERNAL_TOKEN: 'fixture-admin-token',
  CLI_RUNTIME_URL: `http://${host}`,
  CLI_RUNTIME_TOKEN: 'fixture-cli-token',
});

async function probe(args: string[], extra: Record<string, string> = {}) {
  const lines: string[] = [];
  const code = await runGitlabProbe(args, { ...env(), ...extra }, (line) => lines.push(line));
  return { code, lines };
}

it.each(['upload-pack', 'receive-pack'])('passes on an advertisement of %s', async (service) => {
  const { code, lines } = await probe(['--project', 'group/app', '--service', service]);
  expect(code).toBe(0);
  expect(lines).toEqual([`gitlab-probe: ${service} group/app on instance ${ONE}: HTTP 200: pass`]);
  expect(secretReads).toEqual([ONE]);
  expect(codingTokens).toEqual([undefined]);
  expect(gitAuth).toEqual([`Basic ${Buffer.from(`oauth2:${TOKEN}`).toString('base64')}`]);
});

it('presents the coding token on the credential read when configured', async () => {
  const codingToken = 'fixture-coding-token-fixture-coding-token';
  const { code } = await probe(['--project', 'group/app', '--service', 'upload-pack'], {
    ADMIN_CODING_SECRET_TOKEN: codingToken,
  });
  expect(code).toBe(0);
  expect(codingTokens).toEqual([codingToken]);
});

it.each([
  ['forbidden', 'HTTP 403: fail (refused)'],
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
  expect(lines).toEqual([`gitlab-probe: receive-pack group/app on instance ${ONE}: ${result}`]);
});

it('passes a large advertisement on its first packet', async () => {
  git = { 'git-upload-pack': 'large' };
  const { code, lines } = await probe(['--project', 'group/app', '--service', 'upload-pack']);
  expect(code).toBe(0);
  expect(lines).toEqual([`gitlab-probe: upload-pack group/app on instance ${ONE}: HTTP 200: pass`]);
});

it('refuses several ready instances without --instance and selects one with it', async () => {
  instances = [ONE, TWO];
  const ambiguous = await probe(['--project', 'group/app', '--service', 'upload-pack']);
  expect(ambiguous.code).toBe(1);
  expect(ambiguous.lines).toEqual([
    `gitlab-probe: refused: ambiguous: 2 ready GitLab instances (${ONE}, ${TWO}); pass --instance <id>`,
  ]);
  expect(secretReads).toEqual([]);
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
    `gitlab-probe: upload-pack group/app on instance ${TWO}: HTTP 200: pass`,
  ]);
  expect(secretReads).toEqual([TWO]);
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
  expect(secretReads).toEqual([]);
});

it('never prints the credential', async () => {
  const outputs: string[] = [];
  for (const mode of ['ok', 'forbidden', 'redirect', 'html'] as const) {
    git = { 'git-upload-pack': mode };
    outputs.push(...(await probe(['--project', 'group/app', '--service', 'upload-pack'])).lines);
  }
  const text = outputs.join('\n');
  expect(text).not.toContain(TOKEN);
  expect(text).not.toContain(Buffer.from(`oauth2:${TOKEN}`).toString('base64'));
});
