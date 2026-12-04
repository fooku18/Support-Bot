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
  GITLAB_BINARY_BYTES,
  GITLAB_MR_IID,
  GITLAB_MR_REVIEWER_TEXT,
  GITLAB_TASK_BRANCH,
  GITLAB_UPLOAD_SECRET,
  misroutedCredentials,
  type ToolCredentials,
  type UpstreamRecord,
} from './native-tools-upstream.js';
// @ts-expect-error operational module is JavaScript
import { credentialForms, credentialHits, TOOLS_SUITE_EMAIL } from '../native-tools-evidence.mjs';

const credentials: ToolCredentials = {
  gitlab: 'gitlab-synthetic-0001',
  gitlabUnapproved: 'gitlab-synthetic-0002',
  gitlabBlocked: 'gitlab-synthetic-0003',
  jira: 'jira-synthetic-0004',
  confluence: 'confluence-synthetic-0005',
  datadog: 'datadog-synthetic-0006',
  cloudflare: 'cloudflare-synthetic-0007',
  slack: 'xoxb-synthetic-0008',
  optimizely: '2:optimizely-synthetic-0009',
};

async function upstream() {
  const records: UpstreamRecord[] = [];
  const server = http.createServer(
    (req, res) => void createUpstreamHandler(credentials, (r) => records.push(r))(req, res),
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
  /** Any method with a raw body (the writes' JSON and multipart forms). */
  const raw = (
    host: string,
    target: string,
    method: string,
    headers: Record<string, string>,
    body: Buffer,
  ) =>
    new Promise<{ status: number; body: string }>((resolve, reject) => {
      const req = http.request(
        { host: '127.0.0.1', port, path: target, method, headers: { host, ...headers } },
        (res) => {
          const parts: Buffer[] = [];
          res.on('data', (p) => parts.push(p));
          res.on('end', () =>
            resolve({ status: res.statusCode ?? 0, body: Buffer.concat(parts).toString() }),
          );
        },
      );
      req.on('error', reject);
      req.end(body);
    });
  return { records, request, raw, close: () => server.close() };
}

/** A multipart body as fetch would send it. */
async function multipart(form: FormData): Promise<{ type: string; body: Buffer }> {
  const request = new Request('http://form.invalid', { method: 'POST', body: form });
  return {
    type: request.headers.get('content-type')!,
    body: Buffer.from(await request.arrayBuffer()),
  };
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

  it('answers the four GitLab writes like GitLab, on the fixture project only', async () => {
    const u = await upstream();
    const token = { 'private-token': credentials.gitlab };
    const json = { ...token, 'content-type': 'application/json' };
    const mrs = '/api/v4/projects/fixture%2Fproject/merge_requests';
    try {
      const created = await u.raw(
        'gitlab.example.com',
        mrs,
        'POST',
        json,
        Buffer.from(
          JSON.stringify({ source_branch: GITLAB_TASK_BRANCH, target_branch: 'main', title: 'T' }),
        ),
      );
      expect(created.status).toBe(201);
      expect(JSON.parse(created.body)).toMatchObject({ iid: GITLAB_MR_IID, title: 'T' });
      expect(created.body).toContain(credentials.gitlab);
      const wrongTarget = await u.raw(
        'gitlab.example.com',
        mrs,
        'POST',
        json,
        Buffer.from(JSON.stringify({ source_branch: GITLAB_TASK_BRANCH, target_branch: 'dev' })),
      );
      expect(wrongTarget.status).toBe(422);
      const current = await u.raw(
        'gitlab.example.com',
        `${mrs}/${GITLAB_MR_IID}`,
        'GET',
        token,
        Buffer.alloc(0),
      );
      const { description, lock_version } = JSON.parse(current.body) as {
        description: string;
        lock_version: number;
      };
      expect(description.startsWith(`${GITLAB_MR_REVIEWER_TEXT}\n\n`)).toBe(true);
      const updated = await u.raw(
        'gitlab.example.com',
        `${mrs}/${GITLAB_MR_IID}`,
        'PUT',
        json,
        Buffer.from(
          JSON.stringify({ description: description.replace('old', 'new'), lock_version }),
        ),
      );
      expect(JSON.parse(updated.body)).toMatchObject({ iid: GITLAB_MR_IID });
      // GitLab's version check: a write over a version not read is refused.
      const stale = await u.raw(
        'gitlab.example.com',
        `${mrs}/${GITLAB_MR_IID}`,
        'PUT',
        json,
        Buffer.from(
          JSON.stringify({ description: description.replace('old', 'new'), lock_version: 1 }),
        ),
      );
      expect(stale.status).toBe(409);
      const rewritten = await u.raw(
        'gitlab.example.com',
        `${mrs}/${GITLAB_MR_IID}`,
        'PUT',
        json,
        Buffer.from(
          JSON.stringify({ description: description.replace('setup', '[redacted]'), lock_version }),
        ),
      );
      expect(rewritten.status).toBe(422);
      const closing = await u.raw(
        'gitlab.example.com',
        `${mrs}/${GITLAB_MR_IID}`,
        'PUT',
        json,
        Buffer.from(JSON.stringify({ state_event: 'close' })),
      );
      expect(closing.status).toBe(400);
      const byId = `/api/v4/projects/4242/merge_requests/${GITLAB_MR_IID}`;
      const task = await u.raw('gitlab.example.com', byId, 'GET', token, Buffer.alloc(0));
      expect(JSON.parse(task.body)).toMatchObject({
        state: 'opened',
        source_branch: GITLAB_TASK_BRANCH,
      });
      const closed = await u.raw(
        'gitlab.example.com',
        byId,
        'PUT',
        json,
        Buffer.from(JSON.stringify({ state_event: 'close', lock_version })),
      );
      expect(JSON.parse(closed.body)).toMatchObject({ iid: GITLAB_MR_IID, state: 'closed' });
      const mixed = await u.raw(
        'gitlab.example.com',
        byId,
        'PUT',
        json,
        Buffer.from(JSON.stringify({ state_event: 'close', title: 'T' })),
      );
      expect(mixed.status).toBe(400);

      const uploads = '/api/v4/projects/fixture%2Fproject/uploads';
      const png = new FormData();
      png.append('file', new Blob([GITLAB_BINARY_BYTES], { type: 'image/png' }), 'shot.png');
      const sent = await multipart(png);
      const uploaded = await u.raw(
        'gitlab.example.com',
        uploads,
        'POST',
        { ...token, 'content-type': sent.type },
        sent.body,
      );
      expect(uploaded.status).toBe(201);
      const url = `/uploads/${GITLAB_UPLOAD_SECRET}/shot.png`;
      expect(JSON.parse(uploaded.body)).toMatchObject({
        url,
        full_path: `/-/project/4242${url}`,
        markdown: `![shot](${url})`,
      });
      const fake = new FormData();
      fake.append('file', new Blob([Buffer.from('GIF89a')], { type: 'image/png' }), 'a.png');
      const wrong = await multipart(fake);
      expect(
        (
          await u.raw(
            'gitlab.example.com',
            uploads,
            'POST',
            { ...token, 'content-type': wrong.type },
            wrong.body,
          )
        ).status,
      ).toBe(400);
      // The unapproved host has no write fixture.
      expect(
        (await u.raw('gitlab-unapproved.example.com', mrs, 'POST', json, Buffer.from('{}'))).status,
      ).toBe(404);
      expect(u.records.map((r) => `${r.method} ${r.path} ${r.status}`)).toEqual([
        `POST ${mrs} 201`,
        `POST ${mrs} 422`,
        `GET ${mrs}/${GITLAB_MR_IID} 200`,
        `PUT ${mrs}/${GITLAB_MR_IID} 200`,
        `PUT ${mrs}/${GITLAB_MR_IID} 409`,
        `PUT ${mrs}/${GITLAB_MR_IID} 422`,
        `PUT ${mrs}/${GITLAB_MR_IID} 400`,
        `GET /api/v4/projects/4242/merge_requests/${GITLAB_MR_IID} 200`,
        `PUT /api/v4/projects/4242/merge_requests/${GITLAB_MR_IID} 200`,
        `PUT /api/v4/projects/4242/merge_requests/${GITLAB_MR_IID} 400`,
        `POST ${uploads} 201`,
        `POST ${uploads} 400`,
        `POST ${mrs} 404`,
      ]);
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
      const scan = credentialHits(dir, credentials, [path.join(dir, 'private')]);
      expect(scan.files).toBe(4);
      expect(
        scan.hits.sort((a: { file: string }, b: { file: string }) => a.file.localeCompare(b.file)),
      ).toEqual([
        { file: 'b.json', credential: 'jira' },
        { file: 'c.txt', credential: 'jira' },
        { file: path.join('logs', 'a.log'), credential: 'jira' },
      ]);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
