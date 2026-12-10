import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import type { Daemon } from '../src/daemon.js';
import {
  SANDBOX_IMPORT_MAX_SECONDS,
  SANDBOX_VIDEO_MAX_BYTES,
  type ScreenshotResult,
  type VideoResult,
} from '../src/protocol.js';
import type { Browser } from '../src/screenshot.js';
import {
  call,
  cleanupHarnesses,
  fakeBrowser,
  finalLine,
  harness,
  ndjsonLines,
  slowBrowser,
  TOKEN,
  upload,
} from './helpers.js';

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
    const daemon = await h.start({ browser: () => slowBrowser });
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

  it('keeps the last seconds of the recording, whatever the measured load time', async () => {
    const h = harness();
    const daemon = await h.start();
    // The fake's page under /slow took 7 s to load, more than the 2 s requested.
    const reply = await video(daemon, { url: 'http://localhost:3000/slow', seconds: 2 });
    const result = finalLine(reply).result as VideoResult;
    expect(result.durationMs).toBe(2000);
    const args = fs.readFileSync(path.join(h.record, 'ffmpeg-args'), 'utf8').trim().split('\n');
    const input = args.indexOf('-i');
    // An input option starts 2 s before the recording's end; the MP4 stops after 2 s.
    expect(args.slice(input - 2, input + 4)).toEqual([
      '-sseof',
      '-2',
      '-i',
      expect.stringMatching(/\/page\.webm$/),
      '-t',
      '2',
    ]);
    // The measured load time places no cut; it is only logged.
    expect(args).not.toContain('-ss');
    expect(h.lines).toContainEqual(
      expect.objectContaining({ event: 'video-saved', durationMs: 2000, loadMs: 7000 }),
    );
  });

  it('reports the length ffprobe measures in the MP4, not the requested seconds', async () => {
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

  it('fails when ffprobe cannot measure the MP4, and leaves no file', async () => {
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

/** Why the system's ffmpeg can't stand in for the image's, or null if it can. */
function missingFfmpeg(): string | null {
  const encoders = spawnSync('ffmpeg', ['-hide_banner', '-encoders'], { encoding: 'utf8' });
  const probe = spawnSync('ffprobe', ['-version']);
  if (encoders.status !== 0 || probe.status !== 0) return 'no ffmpeg or ffprobe';
  for (const encoder of ['libvpx-vp9', 'libx264']) {
    if (!encoders.stdout.includes(` ${encoder} `)) return `ffmpeg lacks ${encoder}`;
  }
  return null;
}

const missing = missingFfmpeg();

describe.skipIf(missing !== null)(
  `POST /v1/video with the real ffmpeg${missing === null ? '' : ` (skipped: ${missing})`}`,
  () => {
    let webm = '';
    beforeAll(() => {
      // Like Playwright's recording (VP9 in Matroska, 25 fps) of a slow page:
      // 1 s of the load (red), then 2 s of the loaded page (blue). The
      // timeline is 3 s, though the load took 7 s by the wall clock: the
      // first frame came late.
      webm = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'sbx-webm-')), 'page.webm');
      const made = spawnSync(
        'ffmpeg',
        [
          ...['-hide_banner', '-loglevel', 'error', '-nostdin', '-y'],
          ...['-f', 'lavfi', '-i', 'color=c=red:s=160x120:r=25:d=1'],
          ...['-f', 'lavfi', '-i', 'color=c=blue:s=160x120:r=25:d=2'],
          ...['-filter_complex', 'concat=n=2:v=1:a=0', '-c:v', 'libvpx-vp9'],
          ...['-deadline', 'realtime', '-cpu-used', '8', webm],
        ],
        { encoding: 'utf8' },
      );
      expect(made.status, made.stderr).toBe(0);
    });
    afterAll(() => {
      if (webm !== '') fs.rmSync(path.dirname(webm), { recursive: true, force: true });
    });

    /** A browser whose recording is that WebM, after a load of 7 s by the wall clock. */
    const slowPage: Browser = {
      screenshot: fakeBrowser.screenshot,
      async record(_job, dir) {
        const copy = path.join(dir, 'page.webm');
        fs.copyFileSync(webm, copy);
        return { webm: copy, loadMs: 7000, consoleErrors: [] };
      },
    };

    /** The colour of the MP4's first or last frame, scaled to one pixel. */
    function colour(mp4: string, frame: 'first' | 'last'): 'red' | 'blue' | 'other' {
      const out = spawnSync(
        'ffmpeg',
        [
          ...['-hide_banner', '-loglevel', 'error', '-nostdin'],
          ...(frame === 'last' ? ['-sseof', '-0.1'] : []),
          ...['-i', mp4, '-frames:v', '1', '-vf', 'scale=1:1'],
          ...['-f', 'rawvideo', '-pix_fmt', 'rgb24', '-'],
        ],
        { maxBuffer: 1024 },
      );
      expect(out.status, String(out.stderr)).toBe(0);
      const [r = 0, g = 0, b = 0] = out.stdout;
      if (r > 200 && g < 60 && b < 60) return 'red';
      if (b > 200 && r < 60 && g < 60) return 'blue';
      return 'other';
    }

    async function record(seconds: number): Promise<{ result: VideoResult; mp4: string }> {
      const h = harness();
      const daemon = await h.start({
        browser: () => slowPage,
        ffmpeg: 'ffmpeg',
        ffprobe: 'ffprobe',
      });
      const line = finalLine(
        await call(daemon, 'POST', '/v1/video', {
          json: { url: 'http://localhost:3000/slow', seconds },
        }),
      );
      expect(line.error).toBeUndefined();
      const result = line.result as VideoResult;
      return { result, mp4: path.join(h.workspace, '.media', result.name) };
    }

    it('keeps the loaded page for the requested seconds of a timeline shorter than the load', async () => {
      const { result, mp4 } = await record(2);
      expect(result.bytes).toBeGreaterThan(0);
      expect(fs.statSync(mp4).size).toBe(result.bytes);
      // The encoder may end a frame early, never later than the request.
      expect(result.durationMs).toBeGreaterThan(1900);
      expect(result.durationMs).toBeLessThanOrEqual(2000);
      expect([colour(mp4, 'first'), colour(mp4, 'last')]).toEqual(['blue', 'blue']);
    });

    it('keeps the whole recording when it is shorter than the requested seconds', async () => {
      const { result, mp4 } = await record(5);
      expect(result.durationMs).toBeGreaterThan(2900);
      expect(result.durationMs).toBeLessThanOrEqual(3000);
      expect([colour(mp4, 'first'), colour(mp4, 'last')]).toEqual(['red', 'blue']);
    });
  },
);

describe('POST /v1/media/import', () => {
  const EBML = Buffer.from([0x1a, 0x45, 0xdf, 0xa3]);
  const importVideo = (daemon: Daemon, json: Record<string, unknown>) =>
    call(daemon, 'POST', '/v1/media/import', { json });

  async function withCheckout() {
    const h = harness();
    const daemon = await h.start();
    const source = fs.mkdtempSync(path.join(os.tmpdir(), 'import-src-'));
    fs.mkdirSync(path.join(source, 'test-results', 'flow'), { recursive: true });
    fs.writeFileSync(
      path.join(source, 'test-results', 'flow', 'video.webm'),
      Buffer.concat([EBML, Buffer.from(' recorded interaction')]),
    );
    fs.writeFileSync(path.join(source, 'notes.txt'), 'not a video');
    expect((await upload(daemon, 'app', source)).status).toBe(200);
    fs.rmSync(source, { recursive: true, force: true });
    return { h, daemon };
  }

  it('admits one import and stops its converter when the requester disconnects', async () => {
    const { h, daemon } = await withCheckout();
    const binary = path.join(h.root, 'ffmpeg');
    const original = fs.readFileSync(binary);
    fs.writeFileSync(binary, '#!/bin/sh\nexec sleep 60\n');
    const controller = new AbortController();
    const json = { path: 'app/test-results/flow/video.webm' };
    try {
      const first = await fetch(`http://127.0.0.1:${daemon.port}/v1/media/import`, {
        method: 'POST',
        headers: { authorization: `Bearer ${TOKEN}`, 'content-type': 'application/json' },
        body: JSON.stringify(json),
        signal: controller.signal,
      });
      expect(first.status).toBe(200);
      expect((await importVideo(daemon, json)).status).toBe(409);
    } finally {
      controller.abort();
      fs.writeFileSync(binary, original);
    }
    await vi.waitFor(() =>
      expect(fs.readdirSync(path.join(h.workspace, '.sandbox', 'staging'))).toEqual([]),
    );
    expect((await importVideo(daemon, json)).status).toBe(200);
  });

  it("converts a command's recording from its start and keeps it as a new video", async () => {
    const { h, daemon } = await withCheckout();
    const reply = await importVideo(daemon, { path: 'app/test-results/flow/video.webm' });
    expect(reply.status).toBe(200);
    const result = finalLine(reply).result as { name: string; bytes: number; durationMs: number };
    expect(result.name).toMatch(NAME);
    expect(result.name.startsWith('video-')).toBe(true);
    expect(result.durationMs).toBe(SANDBOX_IMPORT_MAX_SECONDS * 1000);
    const args = fs.readFileSync(path.join(h.record, 'ffmpeg-args'), 'utf8').trim().split('\n');
    // The interaction's start is kept: no cut from the end, at most the import bound.
    expect(args).not.toContain('-sseof');
    expect(args.slice(args.indexOf('-t'), args.indexOf('-t') + 2)).toEqual([
      '-t',
      String(SANDBOX_IMPORT_MAX_SECONDS),
    ]);
    expect((await media(daemon, result.name)).status).toBe(200);
    // The source stays; nothing is left in staging.
    expect(fs.existsSync(path.join(h.workspace, 'app', 'test-results', 'flow', 'video.webm'))).toBe(
      true,
    );
    expect(fs.readdirSync(path.join(h.workspace, '.sandbox', 'staging'))).toEqual([]);
  });

  it('refuses a file that is no recording, a link out of the checkout and a missing path', async () => {
    const { h, daemon } = await withCheckout();
    const notVideo = await importVideo(daemon, { path: 'app/notes.txt' });
    expect([notVideo.status, notVideo.body]).toMatchObject([
      400,
      { error: { code: 'invalid-video' } },
    ]);
    const outside = path.join(h.root, 'secret.webm');
    fs.writeFileSync(outside, Buffer.concat([EBML, Buffer.from('secret')]));
    fs.symlinkSync(outside, path.join(h.workspace, 'app', 'leak.webm'));
    const leak = await importVideo(daemon, { path: 'app/leak.webm' });
    expect(leak.status).toBe(403);
    const missing = await importVideo(daemon, { path: 'app/none.webm' });
    expect(missing.status).toBe(404);
    const escape = await importVideo(daemon, { path: '../secret.webm' });
    expect(escape.status).toBe(400);
    expect(fs.readdirSync(path.join(h.workspace, '.media'))).toEqual([]);
  });

  it('fails when ffmpeg fails, and leaves no file', async () => {
    const { h, daemon } = await withCheckout();
    fs.writeFileSync(path.join(h.record, 'ffmpeg-fails'), '');
    const failed = await importVideo(daemon, { path: 'app/test-results/flow/video.webm' });
    expect(finalLine(failed).error).toMatchObject({ code: 'video-failed' });
    expect(fs.readdirSync(path.join(h.workspace, '.media'))).toEqual([]);
    expect(fs.readdirSync(path.join(h.workspace, '.sandbox', 'staging'))).toEqual([]);
  });
});
