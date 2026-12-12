import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, describe, expect, it } from 'vitest';
import { SlackApi, SlackDirectory } from '../src/slack.js';

describe('Slack listings', () => {
  let server: http.Server | undefined;
  afterEach(async () => {
    await new Promise<void>((resolve) => (server ? server.close(() => resolve()) : resolve()));
    server = undefined;
  });

  const endlessSlack = async (): Promise<{ url: string; calls: string[] }> => {
    const calls: string[] = [];
    server = http.createServer((req, res) => {
      const method = (req.url ?? '').split('/').pop() ?? '';
      calls.push(method);
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(
        JSON.stringify({
          ok: true,
          channels: [{ id: `C0CHAN${calls.length}`, name: `chan${calls.length}` }],
          response_metadata: { next_cursor: `cursor-${calls.length}` },
        }),
      );
    });
    await new Promise<void>((resolve) => server!.listen(0, '127.0.0.1', resolve));
    return { url: `http://127.0.0.1:${(server.address() as AddressInfo).port}/api/`, calls };
  };

  it('reports a listing that still has pages after the page limit instead of a partial one', async () => {
    const { url, calls } = await endlessSlack();
    const slack = new SlackApi({ apiUrl: url });
    await expect(slack.listChannels('xoxb-token')).rejects.toMatchObject({
      method: 'users.conversations',
      code: 'pagination_limit',
    });
    expect(calls).toHaveLength(20);
    const directory = new SlackDirectory(slack);
    const listing = await directory.channels('T0TEAM1', 'xoxb-token');
    expect(listing).toMatchObject({ rows: null, error: 'pagination_limit' });
    expect(calls).toHaveLength(40);
    expect(await directory.channels('T0TEAM1', 'xoxb-token')).toMatchObject({
      rows: null,
      error: 'pagination_limit',
    });
    expect(calls).toHaveLength(40);
  });

  it('caches bot names for an hour and failed lookups for ten minutes, sharing one call', async () => {
    const calls: string[] = [];
    let failing = false;
    server = http.createServer(async (req, res) => {
      let raw = '';
      for await (const chunk of req) raw += String(chunk);
      const bot = new URLSearchParams(raw).get('bot') ?? '';
      calls.push(bot);
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(
        JSON.stringify(
          failing
            ? { ok: false, error: 'bot_not_found' }
            : { ok: true, bot: { name: `${bot} name` } },
        ),
      );
    });
    await new Promise<void>((resolve) => server!.listen(0, '127.0.0.1', resolve));
    const slack = new SlackApi({
      apiUrl: `http://127.0.0.1:${(server.address() as AddressInfo).port}/api/`,
    });
    let now = 0;
    const directory = new SlackDirectory(slack, { now: () => now });
    const [first, second] = await Promise.all([
      directory.botName('T0TEAM1', 'xoxb-token', 'B0123456789'),
      directory.botName('T0TEAM1', 'xoxb-token', 'B0123456789'),
    ]);
    expect([first, second]).toEqual(['B0123456789 name', 'B0123456789 name']);
    expect(calls).toEqual(['B0123456789']);
    now = 59 * 60_000;
    expect(await directory.botName('T0TEAM1', 'xoxb-token', 'B0123456789')).toBe(
      'B0123456789 name',
    );
    expect(calls).toHaveLength(1);
    now = 60 * 60_000;
    failing = true;
    expect(await directory.botName('T0TEAM1', 'xoxb-token', 'B0123456789')).toBeNull();
    expect(calls).toHaveLength(2);
    now += 9 * 60_000;
    expect(await directory.botName('T0TEAM1', 'xoxb-token', 'B0123456789')).toBeNull();
    expect(calls).toHaveLength(2);
    now += 60_000;
    failing = false;
    expect(await directory.botName('T0TEAM1', 'xoxb-token', 'B0123456789')).toBe(
      'B0123456789 name',
    );
    expect(await directory.botName('T0TEAM2', 'xoxb-token', 'B0123456789')).toBe(
      'B0123456789 name',
    );
    expect(calls).toHaveLength(4);
    directory.forget('T0TEAM1');
    expect(await directory.botName('T0TEAM2', 'xoxb-token', 'B0123456789')).toBe(
      'B0123456789 name',
    );
    expect(calls).toHaveLength(4);
    expect(await directory.botName('T0TEAM1', 'xoxb-token', 'B0123456789')).toBe(
      'B0123456789 name',
    );
    expect(calls).toHaveLength(5);
  });
});
