import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { randomBytes } from 'node:crypto';
import { RequestError } from './errors.js';
import type { Logger } from './log.js';
import {
  SANDBOX_MEDIA_MAX_BYTES,
  SANDBOX_MEDIA_NAME as MEDIA_NAME_RE,
  SANDBOX_IMPORT_MAX_SECONDS,
  SANDBOX_VIDEO_MAX_BYTES,
  type MediaImportResult,
  type RemoveMediaResult,
  type ScreenshotResult,
  type VideoResult,
} from './protocol.js';
import type { Browser, ScreenshotJob, VideoJob } from './screenshot.js';

const FFMPEG_TIMEOUT_MS = 180_000;
const FFPROBE_TIMEOUT_MS = 30_000;
const MAX_STDERR = 4000;
/** More than one `format=duration` line (a number) ever has. */
const MAX_STDOUT = 4000;

const CONTENT_TYPES = { png: 'image/png', mp4: 'video/mp4' } as const;

/**
 * The media directory `/workspace/.media` (README "Media"): screenshots and
 * videos the daemon wrote, under generated names. It belongs to the daemon
 * (root, 0755 in the image), so a command can't put a link or anything else
 * there; the daemon only adds files, and only `DELETE /v1/media` (the
 * `static` provider's close) empties it.
 */
export class Media {
  constructor(
    private readonly deps: {
      dir: string;
      staging: string;
      ffmpeg: string;
      ffprobe: string;
      log: Logger;
    },
  ) {}

  private generate(kind: 'screenshot' | 'video'): string {
    const stamp = new Date()
      .toISOString()
      .replace(/[-:]/g, '')
      .replace(/\.\d+Z$/, 'Z');
    return `${kind}-${stamp}-${randomBytes(4).toString('hex')}.${kind === 'video' ? 'mp4' : 'png'}`;
  }

  /** Moves `file` (on the same volume) into the media directory under a new name. */
  private keep(file: string, kind: 'screenshot' | 'video'): string {
    const name = this.generate(kind);
    const target = path.join(this.deps.dir, name);
    // A hard link fails rather than replace anything; then the staged name goes.
    fs.linkSync(file, target);
    fs.rmSync(file, { force: true });
    return name;
  }

  /** Stores a screenshot's PNG; answers its name. */
  savePng(png: Buffer): string {
    if (png.length > SANDBOX_MEDIA_MAX_BYTES) {
      throw new RequestError(
        413,
        'too-large',
        `the screenshot has ${png.length} bytes, more than ${SANDBOX_MEDIA_MAX_BYTES}`,
      );
    }
    const staged = path.join(this.deps.dir, `.staged-${randomBytes(8).toString('hex')}`);
    fs.writeFileSync(staged, png, { mode: 0o644, flag: 'wx' });
    try {
      return this.keep(staged, 'screenshot');
    } finally {
      fs.rmSync(staged, { force: true });
    }
  }

  /** `POST /v1/screenshot`: the PNG answered and kept. */
  async screenshot(browser: Browser, job: ScreenshotJob): Promise<ScreenshotResult> {
    const { png, consoleErrors } = await browser.screenshot(job);
    const name = this.savePng(png);
    this.deps.log('screenshot-saved', { name, bytes: png.length });
    return { pngB64: png.toString('base64'), consoleErrors, name };
  }

  /**
   * `POST /v1/video`: records in a staging directory, converts to H.264
   * MP4 (the recording's last `seconds`, the loaded page), and keeps it only
   * if it is within `SANDBOX_VIDEO_MAX_BYTES`; the staging directory goes in
   * every case. `durationMs` is the MP4's length as `ffprobe` measures it
   * (the encoder may end a frame or two before `seconds`).
   */
  async video(browser: Browser, job: VideoJob): Promise<VideoResult> {
    const staging = fs.mkdtempSync(path.join(this.deps.staging, 'video-'));
    try {
      const recorded = await browser.record(job, staging);
      const mp4 = path.join(staging, 'video.mp4');
      await this.convert(recorded.webm, mp4, job.seconds);
      const bytes = fs.statSync(mp4).size;
      if (bytes > SANDBOX_VIDEO_MAX_BYTES) {
        throw new RequestError(
          413,
          'too-large',
          `the video has ${bytes} bytes, more than ${SANDBOX_VIDEO_MAX_BYTES}; record fewer seconds or a smaller viewport`,
        );
      }
      const durationMs = await this.measure(mp4);
      // Staging is on the claim too (`.sandbox/staging`), so the link is a rename.
      const name = this.keep(mp4, 'video');
      this.deps.log('video-saved', { name, bytes, durationMs, loadMs: recorded.loadMs });
      return { name, bytes, durationMs, consoleErrors: recorded.consoleErrors };
    } finally {
      fs.rmSync(staging, { recursive: true, force: true });
    }
  }

  /**
   * `POST /v1/media/import`: a recording a command wrote (`content`, read
   * through the file API) is staged, converted like a video (its first
   * `SANDBOX_IMPORT_MAX_SECONDS`) and kept under a new name; the staging
   * directory goes in every case. Only a WebM (EBML) or MP4 (`ftyp`) by its
   * first bytes is converted (`recordingKind`, which the route also checks
   * before its stream starts): ffmpeg never reads anything else.
   */
  static recordingKind(content: Buffer, source: string): 'webm' | 'mp4' {
    if (content.subarray(0, 4).equals(Buffer.from([0x1a, 0x45, 0xdf, 0xa3]))) return 'webm';
    if (content.subarray(4, 8).toString('latin1') === 'ftyp') return 'mp4';
    throw new RequestError(
      400,
      'invalid-video',
      `${source.slice(0, 200)} is not a WebM or MP4 recording`,
    );
  }

  async importVideo(
    content: Buffer,
    source: string,
    signal: AbortSignal,
  ): Promise<MediaImportResult> {
    const webm = Media.recordingKind(content, source) === 'webm';
    const staging = fs.mkdtempSync(path.join(this.deps.staging, 'import-'));
    try {
      const input = path.join(staging, webm ? 'source.webm' : 'source.mp4');
      fs.writeFileSync(input, content, { mode: 0o600, flag: 'wx' });
      const output = path.join(staging, 'video.mp4');
      await this.convert(input, output, SANDBOX_IMPORT_MAX_SECONDS, 'start', signal);
      const bytes = fs.statSync(output).size;
      if (bytes > SANDBOX_VIDEO_MAX_BYTES) {
        throw new RequestError(
          413,
          'too-large',
          `the converted recording has ${bytes} bytes, more than ${SANDBOX_VIDEO_MAX_BYTES}; record a shorter flow or a smaller viewport`,
        );
      }
      const durationMs = await this.measure(output, signal);
      signal.throwIfAborted();
      const name = this.keep(output, 'video');
      this.deps.log('video-imported', { name, bytes, durationMs });
      return { name, bytes, durationMs };
    } finally {
      fs.rmSync(staging, { recursive: true, force: true });
    }
  }

  /**
   * WebM → H.264 MP4 that browsers play: yuv420p, even dimensions,
   * `+faststart`, no audio. The recording holds the page's load, then
   * `seconds` of the loaded page; `-sseof` (an input option) starts
   * `seconds` before the recording's end, so the load is cut by the
   * recording's own timeline. A wall-clock load time can't place the cut: on
   * a slow machine the first frame comes late, the timeline is shorter than
   * the wall clock, and a cut there would start past the end. A recording
   * shorter than `seconds` is kept whole (ffmpeg ignores an `-sseof` before
   * the start); `-t` bounds the MP4 to `seconds` in any case.
   */
  private async convert(
    webm: string,
    mp4: string,
    seconds: number,
    cut: 'end' | 'start' = 'end',
    signal?: AbortSignal,
  ): Promise<void> {
    const args = [
      '-hide_banner',
      '-loglevel',
      'error',
      '-nostdin',
      '-y',
      // An imported recording keeps its start (the interaction from its first step).
      ...(cut === 'end' ? ['-sseof', `-${seconds}`] : []),
      ...(cut === 'start'
        ? ['-threads', '1', '-filter_threads', '1', '-max_pixels', String(4096 * 4096)]
        : []),
      '-i',
      webm,
      '-t',
      String(seconds),
      '-an',
      '-c:v',
      'libx264',
      ...(cut === 'start' ? ['-threads', '1', '-fs', String(SANDBOX_VIDEO_MAX_BYTES + 1)] : []),
      '-preset',
      'veryfast',
      '-pix_fmt',
      'yuv420p',
      '-vf',
      'scale=trunc(iw/2)*2:trunc(ih/2)*2',
      '-movflags',
      '+faststart',
      mp4,
    ];
    await this.tool('ffmpeg', this.deps.ffmpeg, args, FFMPEG_TIMEOUT_MS, signal);
  }

  /** The MP4's length in whole milliseconds, as `ffprobe` reads it from the container. */
  private async measure(mp4: string, signal?: AbortSignal): Promise<number> {
    const out = await this.tool(
      'ffprobe',
      this.deps.ffprobe,
      ['-v', 'error', '-show_entries', 'format=duration', '-of', 'default=nw=1:nk=1', mp4],
      FFPROBE_TIMEOUT_MS,
      signal,
    );
    const seconds = Number(out.trim());
    if (out.trim() === '' || !Number.isFinite(seconds) || seconds <= 0) {
      throw new RequestError(
        500,
        'video-failed',
        `ffprobe failed: no duration (${out.trim().slice(0, 100)})`,
      );
    }
    return Math.round(seconds * 1000);
  }

  /** Runs ffmpeg or ffprobe (bounded in time and output); resolves its stdout. */
  private tool(
    what: string,
    binary: string,
    args: string[],
    timeoutMs: number,
    signal?: AbortSignal,
  ): Promise<string> {
    return new Promise((resolve, reject) => {
      signal?.throwIfAborted();
      const child = spawn(binary, args, { stdio: ['ignore', 'pipe', 'pipe'] });
      const abort = () => child.kill('SIGKILL');
      signal?.addEventListener('abort', abort, { once: true });
      let stdout = '';
      let stderr = '';
      child.stdout.on('data', (chunk: Buffer) => {
        stdout = (stdout + chunk.toString('utf8')).slice(0, MAX_STDOUT);
      });
      child.stderr.on('data', (chunk: Buffer) => {
        stderr = (stderr + chunk.toString('utf8')).slice(-MAX_STDERR);
      });
      const timer = setTimeout(() => child.kill('SIGKILL'), timeoutMs);
      const fail = (reason: string) =>
        reject(new RequestError(500, 'video-failed', `${what} failed: ${reason}`.slice(0, 1000)));
      child.on('error', (err) => {
        clearTimeout(timer);
        fail(err.message);
      });
      child.on('close', (exitCode, termination) => {
        signal?.removeEventListener('abort', abort);
        clearTimeout(timer);
        if (exitCode === 0) resolve(stdout);
        else fail(stderr.trim() || `exit ${exitCode ?? termination}`);
      });
    });
  }

  /** `DELETE /v1/media`: everything in the directory goes; counts the screenshots and videos. */
  removeAll(): RemoveMediaResult {
    let removed = 0;
    for (const entry of fs.readdirSync(this.deps.dir, { withFileTypes: true })) {
      if (MEDIA_NAME_RE.test(entry.name)) removed += 1;
      fs.rmSync(path.join(this.deps.dir, entry.name), { recursive: true, force: true });
    }
    this.deps.log('media-removed', { removed });
    return { removed };
  }

  /** `GET /v1/media/<name>`: one stored file (never through a link, bounded). */
  read(name: string): { content: Buffer; contentType: string } {
    const match = MEDIA_NAME_RE.exec(name);
    if (match === null) throw new RequestError(400, 'invalid-media-name', 'not a media name');
    let fd: number;
    try {
      fd = fs.openSync(
        path.join(this.deps.dir, name),
        fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK,
      );
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (code === 'ENOENT' || code === 'ELOOP') {
        throw new RequestError(404, 'no-such-media', `no media ${name}`);
      }
      throw err;
    }
    try {
      const stat = fs.fstatSync(fd);
      if (!stat.isFile()) throw new RequestError(404, 'no-such-media', `no media ${name}`);
      if (stat.size > SANDBOX_MEDIA_MAX_BYTES) {
        throw new RequestError(
          413,
          'too-large',
          `${name} exceeds ${SANDBOX_MEDIA_MAX_BYTES} bytes`,
        );
      }
      return {
        content: fs.readFileSync(fd),
        contentType: CONTENT_TYPES[match[2] as keyof typeof CONTENT_TYPES],
      };
    } finally {
      fs.closeSync(fd);
    }
  }
}
