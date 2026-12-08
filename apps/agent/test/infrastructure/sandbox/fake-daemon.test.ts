/**
 * The fake daemon serves protocol 2's file API and media with the daemon's
 * own routes, per pod key and token, so later packages (the remote
 * workspace, the sandbox tools) can test against it without dockerd.
 */
import fs from 'node:fs';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { DaemonClient, DaemonError } from '../../../src/infrastructure/sandbox/daemon-client.js';
import { FakeDaemon } from './fake-daemon.js';

let daemon: FakeDaemon | null = null;
afterEach(async () => {
  await daemon?.stop();
  daemon = null;
});

async function started() {
  daemon = await FakeDaemon.start((key) => (key === 'pod-a' ? 'token-a' : undefined));
  return daemon;
}

describe('the fake daemon, protocol 4', () => {
  it('serves the file API on a checkout the test creates', async () => {
    const fake = await started();
    const checkout = fake.addCheckout('pod-a', 'demo', { 'src/index.ts': 'export {};\n' });
    const client = new DaemonClient(fake.url('pod-a'), 'token-a');
    expect((await client.health()).protocol).toBe(4);
    expect((await client.listFiles('')).map((entry) => entry.path)).toEqual(['demo']);
    await client.writeFile('demo/src/new.ts', 'export const x = 1;\n');
    expect(fs.readFileSync(path.join(checkout, 'src/new.ts'), 'utf8')).toBe(
      'export const x = 1;\n',
    );
    expect((await client.readFile('demo/src/index.ts')).content.toString()).toBe('export {};\n');
    expect((await client.grep({ pattern: 'const', path: 'demo' })).files).toEqual([
      { path: 'src/new.ts', matches: [{ line: 1, column: 7, text: 'export const x = 1;' }] },
    ]);
    const refused = await client.readFile('.media/x').catch((error: DaemonError) => error);
    expect(refused).toMatchObject({ status: 403, code: 'refused' });
    expect(fake.requests.filter((request) => request.path.startsWith('files/'))).toHaveLength(5);
  });

  it("takes screenshots and videos into the pod's media directory", async () => {
    const fake = await started();
    const client = new DaemonClient(fake.url('pod-a'), 'token-a');
    const shot = await client.screenshot({ url: 'http://localhost:3000/' });
    const video = await client.video({ url: 'http://localhost:3000/', seconds: 2 });
    expect(fs.readdirSync(path.join(fake.workspaceDir('pod-a'), '.media')).sort()).toEqual(
      [shot.name, video.name].sort(),
    );
    expect((await client.media(video.name)).content.toString()).toBe(
      'mp4 of http://localhost:3000/ for 2 s',
    );
    expect((await client.media(shot.name)).contentType).toBe('image/png');
    expect(fake.browserCalls).toEqual([
      'screenshot http://localhost:3000/',
      'video http://localhost:3000/',
    ]);
  });

  it("stores a Compose override in the pod's daemon directory, outside the checkouts", async () => {
    const fake = await started();
    fake.addCheckout('pod-a', 'demo');
    const client = new DaemonClient(fake.url('pod-a'), 'token-a');
    const stored = await client.storeComposeOverride('demo-0123abcd', 'services: {}\n');
    expect(stored).toBe(
      path.join(fake.workspaceDir('pod-a'), '.sandbox', 'compose-overrides', 'demo-0123abcd.yml'),
    );
    expect(fs.readFileSync(stored, 'utf8')).toBe('services: {}\n');
    const refused = await client
      .storeComposeOverride('Demo', 'services: {}\n')
      .catch((error: DaemonError) => error);
    expect(refused).toMatchObject({ status: 400, code: 'invalid-override-id', kind: 'refusal' });
    // The client refuses an override above the bound before anything is sent.
    const before = fake.requests.length;
    const big = await client
      .storeComposeOverride('demo', 'x'.repeat(1024 ** 2 + 1))
      .catch((error: DaemonError) => error);
    expect(big).toMatchObject({ kind: 'client', code: 'too-large' });
    expect(fake.requests).toHaveLength(before);
    // The static provider's close empties them.
    expect(await client.removeComposeOverrides()).toBe(1);
    expect(fs.existsSync(stored)).toBe(false);
    expect(await client.removeComposeOverrides()).toBe(0);
  });

  it('refuses a wrong token and an unknown pod', async () => {
    const fake = await started();
    const wrong = new DaemonClient(fake.url('pod-a'), 'other');
    expect(await wrong.stat('').catch((error: DaemonError) => error.status)).toBe(401);
    const unknown = new DaemonClient(fake.url('pod-b'), 'token-a');
    expect(await unknown.stat('').catch((error: DaemonError) => error.status)).toBe(401);
  });
});
