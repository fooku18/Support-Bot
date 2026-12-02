import fs from 'node:fs';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type { Daemon } from '../src/daemon.js';
import {
  SANDBOX_VIDEO_MAX_BYTES,
  type ScreenshotResult,
  type VideoResult,
} from '../src/protocol.js';
import { call, cleanupHarnesses, finalLine, harness, ndjsonLines, TOKEN } from './helpers.js';

afterEach(cleanupHarnesses);

const NAME = /^(screenshot|video)-\d{8}T\d{6}Z-[0-9a-f]{8}\.(png|mp4)$/;

async function media(
  daemon: Daemon,
  name: string,
): Promise<{ status: number; type: string | null; bytes: Buffer }> {
  const response = await fetch(`http://127.0.0.1:${daemon.port}/v1/media/${name}`, {
    headers: { authorization: `Bearer ${TOKEN}` },
  });
  return {
    status: response.status,
    type: response.headers.get('content-type'),
    bytes: Buffer.from(await response.arrayBuffer()),
  };
}

describe('the media directory', () => {
  it("is created on start, the daemon's, and kept as it is across starts", async () => {
    const h = harness();
    const mediaDir = path.join(h.workspace, '.media');
    // A link a command left in its place is replaced by a real directory.
    fs.mkdirSync(h.workspace, { recursive: true });
    fs.symlinkSync(h.root, mediaDir);
    const first = await h.start();
    const stat = fs.lstatSync(mediaDir);
    expect(stat.isDirectory()).toBe(true);
    expect(stat.mode & 0o777).toBe(0o755);
    const shot = finalLine(
      await call(first, 'POST', '/v1/screenshot', { json: { url: 'http://localhost:3000/' } }),
    ).result as ScreenshotResult;
    await first.shutdown();
    await h.start();
    expect(fs.readdirSync(mediaDir)).toEqual([shot.name]);
  });

  it('keeps a copy of every screenshot and answers it', async () => {
    const h = harness();
    const daemon = await h.start();
    const reply = await call(daemon, 'POST', '/v1/screenshot', {
      json: { url: 'http://localhost:3000/a' },
    });
    const result = finalLine(reply).result as ScreenshotResult;
    expect(result.name).toMatch(NAME);
    const png = Buffer.from(result.pngB64, 'base64');
    expect(fs.readFileSync(path.join(h.workspace, '.media', result.name))).toEqual(png);
    expect(await media(daemon, result.name)).toEqual({
      status: 200,
      type: 'image/png',
      bytes: png,
    });
  });

  it('is emptied by DELETE /v1/media, which counts the screenshots and videos', async () => {
    const h = harness();
    const daemon = await h.start();
    const shot = finalLine(
      await call(daemon, 'POST', '/v1/screenshot', { json: { url: 'http://localhost:3000/' } }),
    ).result as ScreenshotResult;
    const video = finalLine(
      await call(daemon, 'POST', '/v1/video', {
        json: { url: 'http://localhost:3000/', seconds: 1 },
      }),
    ).result as VideoResult;
    const mediaDir = path.join(h.workspace, '.media');
    expect(fs.readdirSync(mediaDir).sort()).toEqual([shot.name, video.name].sort());
    // A staged leftover goes too, uncounted; a link goes, never its target.
    fs.writeFileSync(path.join(mediaDir, '.staged-0123456789abcdef'), '');
    const outside = path.join(h.root, 'secret.png');
    fs.writeFileSync(outside, 'secret');
    fs.symlinkSync(outside, path.join(mediaDir, 'screenshot-20260101T000000Z-0badc0de.png'));
    const reply = await call(daemon, 'DELETE', '/v1/media');
    expect([reply.status, reply.body]).toEqual([200, { removed: 3 }]);
    expect(fs.readdirSync(mediaDir)).toEqual([]);
    expect(fs.readFileSync(outside, 'utf8')).toBe('secret');
    expect(fs.lstatSync(mediaDir).mode & 0o777).toBe(0o755);
    expect((await media(daemon, shot.name)).status).toBe(404);
    expect((await call(daemon, 'DELETE', '/v1/media')).body).toEqual({ removed: 0 });
  });

  it('refuses anything but a stored media name, and never follows a link', async () => {
    const h = harness();
    const daemon = await h.start();
    const outside = path.join(h.root, 'secret.png');
    fs.writeFileSync(outside, 'secret');
    const planted = 'screenshot-20260101T000000Z-0badc0de.png';
    fs.symlinkSync(outside, path.join(h.workspace, '.media', planted));
    expect((await media(daemon, planted)).status).toBe(404);
    expect((await media(daemon, 'screenshot-20260101T000000Z-00000000.png')).status).toBe(404);
    for (const bad of ['..%2Fsecret.png', 'x.png', '.staged-00', 'screenshot-1.png%00']) {
      const reply = await call(daemon, 'GET', `/v1/media/${bad}`);
      expect([reply.status, reply.body], bad).toMatchObject([
        400,
        { error: { code: 'invalid-media-name' } },
      ]);
    }
  });
});

describe('POST /v1/video', () => {
  const video = (daemon: Daemon, json: Record<string, unknown>) =>
    call(daemon, 'POST', '/v1/video', { json });

  it('records, converts to H.264 MP4 and keeps it in the media directory', async () => {
    const h = harness();
    const daemon = await h.start();
    const reply = await video(daemon, { url: 'http://localhost:3000/', seconds: 2, width: 641 });
    expect(reply.status).toBe(200);
    // Keep-alives while it records (300 ms in the fake; the interval is 50 ms).
    expect(
      ndjsonLines(reply).filter((line) => JSON.stringify(line) === '{}').length,
    ).toBeGreaterThan(2);
    const result = finalLine(reply).result as VideoResult;
    const content = 'webm of http://localhost:3000/ for 2 s';
    expect(result).toEqual({
      name: expect.stringMatching(/^video-.*\.mp4$/),
      bytes: content.length,
      durationMs: 2000,
      consoleErrors: ['an error'],
    });
    expect(result.name).toMatch(NAME);
    const args = fs.readFileSync(path.join(h.record, 'ffmpeg-args'), 'utf8').trim().split('\n');
    expect(args.join(' ')).toContain(
      '-c:v libx264 -preset veryfast -pix_fmt yuv420p -vf scale=trunc(iw/2)*2:trunc(ih/2)*2 -movflags +faststart',
    );
    expect(await media(daemon, result.name)).toEqual({
      status: 200,
      type: 'video/mp4',
      bytes: Buffer.from(content),
    });
    // Nothing is left in staging.
    expect(fs.readdirSync(path.join(h.workspace, '.sandbox', 'staging'))).toEqual([]);
  });

  it('cuts the page load and never encodes more than the requested seconds', async () => {
    const h = harness();
    const daemon = await h.start();
    // The fake's page under /slow took 7 s to load, more than the 2 s requested.
    const reply = await video(daemon, { url: 'http://localhost:3000/slow', seconds: 2 });
    const result = finalLine(reply).result as VideoResult;
    expect(result.durationMs).toBe(2000);
    const args = fs.readFileSync(path.join(h.record, 'ffmpeg-args'), 'utf8').trim().split('\n');
    const input = args.indexOf('-i');
    // Output options (after the input): the cut is exact, and the MP4 stops after 2 s.
    expect(args.slice(input + 2, input + 6)).toEqual(['-ss', '7.000', '-t', '2']);
    expect(h.lines).toContainEqual(
      expect.objectContaining({ event: 'video-saved', durationMs: 2000, loadMs: 7000 }),
    );
  });

  it('reports the length ffprobe measures in the MP4, not the requested seconds (B2-R2-09)', async () => {
    const h = harness();
    const daemon = await h.start();
    // The encoder ended a frame early.
    fs.writeFileSync(path.join(h.record, 'ffprobe-duration'), '1.966667\n');
    const reply = await video(daemon, { url: 'http://localhost:3000/', seconds: 2 });
    const result = finalLine(reply).result as VideoResult;
    expect(result.durationMs).toBe(1967);
    const args = fs.readFileSync(path.join(h.record, 'ffprobe-args'), 'utf8').trim().split('\n');
    expect(args.slice(0, -1)).toEqual([
      '-v',
      'error',
      '-show_entries',
      'format=duration',
      '-of',
      'default=nw=1:nk=1',
    ]);
    // It measured the converted MP4 (in staging, before it was kept).
    expect(args.at(-1)).toMatch(/\/\.sandbox\/staging\/video-[^/]+\/video\.mp4$/);
    expect(h.lines).toContainEqual(
      expect.objectContaining({ event: 'video-saved', name: result.name, durationMs: 1967 }),
    );
  });

  it('fails when ffprobe cannot measure the MP4, and leaves no file (B2-R2-09)', async () => {
    const h = harness();
    const daemon = await h.start();
    fs.writeFileSync(path.join(h.record, 'ffprobe-fails'), '');
    const failed = await video(daemon, { url: 'http://localhost:3000/', seconds: 1 });
    expect(finalLine(failed).error).toEqual({
      code: 'video-failed',
      message: 'ffprobe failed: moov atom not found',
    });
    fs.rmSync(path.join(h.record, 'ffprobe-fails'));
    fs.writeFileSync(path.join(h.record, 'ffprobe-duration'), 'N/A\n');
    const unknown = await video(daemon, { url: 'http://localhost:3000/', seconds: 1 });
    expect(finalLine(unknown).error).toEqual({
      code: 'video-failed',
      message: 'ffprobe failed: no duration (N/A)',
    });
    expect(fs.readdirSync(path.join(h.workspace, '.media'))).toEqual([]);
    expect(fs.readdirSync(path.join(h.workspace, '.sandbox', 'staging'))).toEqual([]);
  });

  it(`fails above ${SANDBOX_VIDEO_MAX_BYTES} bytes, or when ffmpeg fails, and leaves no file`, async () => {
    const h = harness();
    const daemon = await h.start();
    const huge = await video(daemon, { url: 'http://localhost:3000/huge', seconds: 1 });
    expect(finalLine(huge).error).toMatchObject({ code: 'too-large' });
    fs.writeFileSync(path.join(h.record, 'ffmpeg-fails'), '');
    const failed = await video(daemon, { url: 'http://localhost:3000/', seconds: 1 });
    expect(finalLine(failed).error).toEqual({
      code: 'video-failed',
      message: 'ffmpeg failed: Invalid data found when processing input',
    });
    expect(fs.readdirSync(path.join(h.workspace, '.media'))).toEqual([]);
    expect(fs.readdirSync(path.join(h.workspace, '.sandbox', 'staging'))).toEqual([]);
  });

  it('refuses a length or viewport out of bounds, and a URL that is not http', async () => {
    const daemon = await harness().start();
    for (const json of [
      { url: 'http://localhost:3000/' },
      { url: 'http://localhost:3000/', seconds: 0 },
      { url: 'http://localhost:3000/', seconds: 31 },
      { url: 'http://localhost:3000/', seconds: 1.5 },
      { url: 'http://localhost:3000/', seconds: 1, width: 63 },
      { url: 'file:///etc/passwd', seconds: 1 },
    ]) {
      const reply = await video(daemon, json);
      expect([reply.status, reply.body], JSON.stringify(json)).toMatchObject([
        400,
        { error: { code: 'invalid-video' } },
      ]);
    }
  });
});
