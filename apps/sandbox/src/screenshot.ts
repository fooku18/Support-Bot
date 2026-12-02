import { chromium, type Page } from 'playwright-core';
import { RequestError } from './errors.js';
import {
  SANDBOX_VIDEO_MAX_SECONDS,
  type ScreenshotRequest,
  type VideoRequest,
} from './protocol.js';

/** A validated `POST /v1/screenshot` request. */
export type ScreenshotJob = Required<ScreenshotRequest>;
/** A validated `POST /v1/video` request. */
export type VideoJob = Required<VideoRequest>;

/** The browser behind `POST /v1/screenshot` and `POST /v1/video`; package tests use a fake. */
export interface Browser {
  screenshot(job: ScreenshotJob): Promise<{ png: Buffer; consoleErrors: string[] }>;
  /**
   * Records the page into `dir` and stops `seconds` after it loaded, so the
   * recording's last `seconds` show the loaded page; answers the WebM's path
   * there and `loadMs`, the wall-clock time from opening the page until it
   * loaded (only logged: the recording's own timeline can be shorter).
   */
  record(
    job: VideoJob,
    dir: string,
  ): Promise<{ webm: string; loadMs: number; consoleErrors: string[] }>;
}

const MAX_CONSOLE_ERRORS = 50;
const PAGE_TIMEOUT_MS = 60_000;

function dimension(raw: unknown, fallback: number, name: string, code: string): number {
  if (raw === undefined) return fallback;
  if (typeof raw !== 'number' || !Number.isInteger(raw) || raw < 64 || raw > 4096) {
    throw new RequestError(400, code, `${name} must be an integer of 64–4096`);
  }
  return raw;
}

function pageRequest(
  body: unknown,
  code: string,
): { url: string; width: number; height: number; fields: Record<string, unknown> } {
  if (body === null || typeof body !== 'object' || Array.isArray(body)) {
    throw new RequestError(400, 'invalid-request', 'the body must be a JSON object');
  }
  const fields = body as Record<string, unknown>;
  let url: URL | null;
  try {
    url = typeof fields.url === 'string' && fields.url.length <= 4096 ? new URL(fields.url) : null;
  } catch {
    url = null;
  }
  if (url === null || (url.protocol !== 'http:' && url.protocol !== 'https:')) {
    throw new RequestError(400, code, 'url must be an http or https URL');
  }
  return {
    url: url.href,
    width: dimension(fields.width, 1280, 'width', code),
    height: dimension(fields.height, 800, 'height', code),
    fields,
  };
}

export function validateScreenshot(body: unknown): ScreenshotJob {
  const { url, width, height } = pageRequest(body, 'invalid-screenshot');
  return { url, width, height };
}

export function validateVideo(body: unknown): VideoJob {
  const { url, width, height, fields } = pageRequest(body, 'invalid-video');
  const { seconds } = fields;
  if (
    typeof seconds !== 'number' ||
    !Number.isInteger(seconds) ||
    seconds < 1 ||
    seconds > SANDBOX_VIDEO_MAX_SECONDS
  ) {
    throw new RequestError(
      400,
      'invalid-video',
      `seconds must be an integer of 1–${SANDBOX_VIDEO_MAX_SECONDS}`,
    );
  }
  return { url, seconds, width, height };
}

/** The page's console errors and uncaught exceptions, bounded. */
function collectErrors(page: Page): string[] {
  const consoleErrors: string[] = [];
  const note = (text: string) => {
    if (consoleErrors.length < MAX_CONSOLE_ERRORS) consoleErrors.push(text.slice(0, 2000));
  };
  page.on('console', (message) => {
    if (message.type() === 'error') note(message.text());
  });
  page.on('pageerror', (error) => note(error.message));
  return consoleErrors;
}

/**
 * Headless Chromium through Playwright, one browser per call. The image
 * installs the browser; Playwright passes `--no-sandbox` by default, which
 * gVisor needs. `env` is the command environment without the proxy: the
 * pages are the sandbox's own stacks (`localhost` and Compose `extra_hosts`
 * names the proxy would refuse).
 */
export function playwrightBrowser(env: () => Record<string, string>): Browser {
  return {
    async screenshot(job) {
      const browser = await chromium.launch({ env: env(), timeout: PAGE_TIMEOUT_MS });
      try {
        const page = await browser.newPage({ viewport: { width: job.width, height: job.height } });
        const consoleErrors = collectErrors(page);
        await page.goto(job.url, { waitUntil: 'load', timeout: PAGE_TIMEOUT_MS });
        return { png: await page.screenshot({ type: 'png' }), consoleErrors };
      } finally {
        await browser.close();
      }
    },
    async record(job, dir) {
      const browser = await chromium.launch({ env: env(), timeout: PAGE_TIMEOUT_MS });
      try {
        const size = { width: job.width, height: job.height };
        const context = await browser.newContext({ viewport: size, recordVideo: { dir, size } });
        // The recording starts with the page, so it holds the load too.
        const page = await context.newPage();
        const started = Date.now();
        const consoleErrors = collectErrors(page);
        await page.goto(job.url, { waitUntil: 'load', timeout: PAGE_TIMEOUT_MS });
        const loadMs = Date.now() - started;
        // The conversion keeps the recording's last `seconds`: all after the load.
        await page.waitForTimeout(job.seconds * 1000);
        const video = page.video();
        // Closing the context writes the video out.
        await context.close();
        if (video === null) throw new Error('Playwright recorded no video');
        return { webm: await video.path(), loadMs, consoleErrors };
      } finally {
        await browser.close();
      }
    },
  };
}
