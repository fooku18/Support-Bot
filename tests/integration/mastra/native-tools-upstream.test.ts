import { describe, it, expect } from 'vitest';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import type { AddressInfo } from 'node:net';
import {
  ATLASSIAN_CLOUD_ID,
  ATLASSIAN_EMAIL,
  createUpstreamHandler,
  misroutedCredentials,
  type ToolCredentials,
  type UpstreamRecord,
} from './native-tools-upstream.js';
import {
  credentialForms,
  credentialHits,
  oauthClientCredentials,
  TOOLS_SUITE_EMAIL,
  // @ts-expect-error operational module is JavaScript
} from '../native-tools-evidence.mjs';

const credentials: ToolCredentials = {
  gitlab: 'gitlab-synthetic-0001',
  gitlabUnapproved: 'gitlab-synthetic-0002',
  gitlabBlocked: 'gitlab-synthetic-0003',
  jira: 'jira-synthetic-0004',
  confluence: 'confluence-synthetic-0005',
  datadog: 'datadog-synthetic-0006',
  cloudflare: 'cloudflare-synthetic-0007',
  slack: 'xoxb-synthetic-0008',
  slackAction: 'action-synthetic-0011',
  optimizely: '2:optimizely-synthetic-0009',
  opsgenie: 'opsgenie-synthetic-0010',
};

async function upstream() {
  const records: UpstreamRecord[] = [];
  const server = http.createServer(
    (req, res) =>
      void createUpstreamHandler(credentials, (r) => {
        // A check reads the log right after the answer, so the entry must come first.
        expect(res.headersSent).toBe(false);
        records.push(r);
      })(req, res),
  );
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = (server.address() as AddressInfo).port;
  const request = (host: string, target: string, headers: Record<string, string>, body?: unknown) =>
    new Promise<{ status: number; body: string }>((resolve, reject) => {
      const req = http.request(
        {
          host: '127.0.0.1',
          port,
          path: target,
          method: body === undefined ? 'GET' : 'POST',
          headers: { host, ...headers, ...(body ? { 'content-type': 'application/json' } : {}) },
        },
        (res) => {
          const parts: Buffer[] = [];
          res.on('data', (p) => parts.push(p));
          res.on('end', () =>
            resolve({ status: res.statusCode ?? 0, body: Buffer.concat(parts).toString() }),
          );
        },
      );
      req.on('error', reject);
      req.end(body === undefined ? undefined : JSON.stringify(body));
    });
  return { records, request, close: () => server.close() };
}

describe('native tools suite harness', () => {
  it('records which credential each request carried, never the value', async () => {
    const u = await upstream();
    try {
      const verify = await u.request('api.cloudflare.com', '/client/v4/user/tokens/verify', {
        authorization: `Bearer ${credentials.cloudflare}`,
      });
      expect(verify.status).toBe(200);
      expect(JSON.parse(verify.body).result.status).toBe('active');
      const basic = Buffer.from(`${ATLASSIAN_EMAIL}:${credentials.jira}`).toString('base64');
      // A Jira token sent to a Confluence path is misrouted.
      await u.request(
        'api.atlassian.com',
        `/ex/confluence/${ATLASSIAN_CLOUD_ID}/wiki/api/v2/spaces`,
        {
          authorization: `Basic ${basic}`,
        },
      );
      // A GitLab token sent to Slack is misrouted; an unknown path has no fixture.
      await u.request('slack.com', '/api/auth.test', { 'private-token': credentials.gitlab });
      const missing = await u.request('api.cloudflare.com', '/client/v4/accounts', {});
      expect(missing.status).toBe(404);
      expect(u.records.map((r) => r.credentials)).toEqual([
        ['cloudflare'],
        ['jira'],
        ['gitlab'],
        [],
      ]);
      expect(misroutedCredentials(u.records).map((r) => `${r.host}${r.path}`)).toEqual([
        `api.atlassian.com/ex/confluence/${ATLASSIAN_CLOUD_ID}/wiki/api/v2/spaces`,
        'slack.com/api/auth.test',
      ]);
      expect(JSON.stringify(u.records)).not.toContain('synthetic-000');
      expect(JSON.stringify(u.records)).not.toContain(basic);
    } finally {
      u.close();
    }
  });

  it('finds every credential form in retained files and skips private files and links', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tools-evidence-'));
    try {
      fs.mkdirSync(path.join(dir, 'private'));
      fs.mkdirSync(path.join(dir, 'logs'));
      fs.writeFileSync(path.join(dir, 'private/credentials.json'), JSON.stringify(credentials));
      fs.writeFileSync(path.join(dir, 'clean.log'), 'nothing here [redacted]');
      const [raw, base64, basic] = credentialForms(credentials.jira);
      expect(basic).toBe(
        Buffer.from(`${TOOLS_SUITE_EMAIL}:${credentials.jira}`).toString('base64'),
      );
      fs.writeFileSync(path.join(dir, 'logs/a.log'), `x ${raw} y`);
      fs.writeFileSync(path.join(dir, 'b.json'), `{"h":"${base64}"}`);
      fs.writeFileSync(path.join(dir, 'c.txt'), `Basic ${basic}`);
      fs.symlinkSync(path.join(dir, 'private/credentials.json'), path.join(dir, 'link.json'));
      const client = { clientId: 'reader', clientSecret: 'synthetic-client-secret' };
      const clientBasic = Buffer.from('reader:synthetic-client-secret').toString('base64');
      fs.writeFileSync(path.join(dir, 'd.log'), `authorization: Basic ${clientBasic}`);
      const scan = credentialHits(
        dir,
        { ...credentials, ...oauthClientCredentials('mcpClient', client) },
        [path.join(dir, 'private')],
      );
      expect(scan.files).toBe(5);
      expect(
        scan.hits.sort((a: { file: string }, b: { file: string }) => a.file.localeCompare(b.file)),
      ).toEqual([
        { file: 'b.json', credential: 'jira' },
        { file: 'c.txt', credential: 'jira' },
        { file: 'd.log', credential: 'mcpClientBasic' },
        { file: path.join('logs', 'a.log'), credential: 'jira' },
      ]);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
