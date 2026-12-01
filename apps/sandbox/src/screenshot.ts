import { chromium } from 'playwright-core';
import { RequestError } from './errors.js';
import type { ScreenshotRequest, ScreenshotResult } from './protocol.js';

/** A validated `POST /v1/screenshot` request. */
export type ScreenshotJob = Required<ScreenshotRequest>;

/** The browser behind `POST /v1/screenshot`; package tests use a fake. */
export interface Browser {
  screenshot(job: ScreenshotJob): Promise<ScreenshotResult>;
}

const MAX_CONSOLE_ERRORS = 50;
const PAGE_TIMEOUT_MS = 60_000;

function dimension(raw: unknown, fallback: number, name: string): number {
  if (raw === undefined) return fallback;
  if (typeof raw !== 'number' || !Number.isInteger(raw) || raw < 64 || raw > 4096) {
    throw new RequestError(400, 'invalid-screenshot', `${name} must be an integer of 64–4096`);
  }
  return raw;
}

export function validateScreenshot(body: unknown): ScreenshotJob {
  if (body === null || typeof body !== 'object' || Array.isArray(body)) {
    throw new RequestError(400, 'invalid-request', 'the body must be a JSON object');
  }
  const request = body as Partial<Record<keyof ScreenshotRequest, unknown>>;
  let url: URL | null;
  try {
    url =
      typeof request.url === 'string' && request.url.length <= 4096 ? new URL(request.url) : null;
  } catch {
    url = null;
  }
  if (url === null || (url.protocol !== 'http:' && url.protocol !== 'https:')) {
    throw new RequestError(400, 'invalid-screenshot', 'url must be an http or https URL');
  }
  return {
    url: url.href,
    width: dimension(request.width, 1280, 'width'),
    height: dimension(request.height, 800, 'height'),
  };
}

/**
 * Headless Chromium through Playwright, one browser per screenshot. The
 * image installs the browser; Playwright passes `--no-sandbox` by default,
 * which gVisor needs. `env` is the command environment without the proxy:
 * screenshots are of the sandbox's own stacks (`localhost` and Compose
 * `extra_hosts` names the proxy would refuse).
 */
export function playwrightBrowser(env: () => Record<string, string>): Browser {
  return {
    async screenshot(job) {
      const browser = await chromium.launch({ env: env(), timeout: PAGE_TIMEOUT_MS });
      try {
        const page = await browser.newPage({ viewport: { width: job.width, height: job.height } });
        const consoleErrors: string[] = [];
        const note = (text: string) => {
          if (consoleErrors.length < MAX_CONSOLE_ERRORS) consoleErrors.push(text.slice(0, 2000));
        };
        page.on('console', (message) => {
          if (message.type() === 'error') note(message.text());
        });
        page.on('pageerror', (error) => note(error.message));
        await page.goto(job.url, { waitUntil: 'load', timeout: PAGE_TIMEOUT_MS });
        const png = await page.screenshot({ type: 'png' });
        return { pngB64: png.toString('base64'), consoleErrors };
      } finally {
        await browser.close();
      }
    },
  };
}
