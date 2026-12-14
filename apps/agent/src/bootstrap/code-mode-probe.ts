/**
 * `admin-cli code-mode-probe [--url <origin>] [--callbacks 100] [--hold-mb 48]
 * [--hold-ms 3000] [--expect-capacity 8]`, run inside the agent container:
 * measures the `code-mode` worker at `CODE_MODE_URL` (or `--url`) through the
 * agent's own transport.
 *
 * 1. Callback overhead: one script makes `--callbacks` sequential calls to a
 *    synthetic `echo` read and times each round trip inside the isolate (the
 *    agent answers at once, so the time is the transport's). Reports p50, p95
 *    and max; passes when p95 is at most 25 ms.
 * 2. Concurrency cap: the worker's `/healthz` must advertise
 *    `--expect-capacity` slots (default 8). From an idle worker the probe
 *    starts that many scripts that each hold `--hold-mb` MiB for `--hold-ms`,
 *    waits until `/healthz` shows every slot taken, then starts one more.
 *    Passes when every held script succeeds and the extra one is refused as
 *    busy (the worker's HTTP 503 at the upgrade) within 1 s; a timeout or a
 *    network error is no busy refusal. Reports the worker's peak RSS seen on
 *    `/healthz`.
 *
 * Synthetic scripts and data only; it needs no credential. Prints one JSON
 * document and exits 0 when both checks pass, 1 when one fails, 64 on usage.
 * The report names a failed script's error class only, never text the worker
 * sent.
 */
import { parseArgs } from 'node:util';
import { createTool } from '@mastra/core/tools';
import { z } from 'zod';
import { CODE_MODE_LIMITS, createNativeCodeMode } from '../mastra/tools/code-mode.js';
import {
  CODE_MODE_DEFAULT_MAX_CONCURRENT,
  loggedErrorName,
} from '../../../code-mode/src/protocol.js';
import { serviceUrl } from './settings.js';
import { RuntimeConfigurationError } from '../infrastructure/configuration-error.js';

const USAGE =
  'code-mode-probe: usage: admin-cli code-mode-probe [--url <origin>] [--callbacks <n>] [--hold-mb <n>] [--hold-ms <n>] [--expect-capacity <n>]';
/** D2 of the rollout: p95 callback overhead at most 25 ms. */
const P95_TARGET_MS = 25;
/** How soon the extra script must be refused as busy. */
const BUSY_DEADLINE_MS = 1000;
/** How long the probe waits for an idle, then a saturated worker. */
const IDLE_DEADLINE_MS = 20_000;
const SATURATION_DEADLINE_MS = 5000;
/** The transport's log line for a busy refusal (HTTP 503 at the upgrade). */
const BUSY_LINE = 'code mode unavailable reason=busy';

type Outcome = {
  success: boolean;
  result?: unknown;
  error?: { name?: string; message: string };
};
type Health = { active: number; capacity: number; rssBytes?: number };

/** A failure the probe words itself; any other error is reported by class,
 * since its message may quote what the worker sent. */
class ProbeFailure extends Error {}

const percentile = (sorted: number[], p: number) =>
  sorted[Math.min(sorted.length - 1, Math.ceil((p / 100) * sorted.length) - 1)] ?? NaN;
const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

async function health(url: string): Promise<Health> {
  const response = await fetch(new URL('/healthz', url), { signal: AbortSignal.timeout(3000) });
  if (!response.ok) throw new ProbeFailure(`worker health returned ${response.status}`);
  return (await response.json()) as Health;
}

/** The first health answer that satisfies `check` before `ms` pass; a health
 * read that fails or times out meanwhile is retried. */
async function healthUntil(url: string, check: (h: Health) => boolean, ms: number) {
  for (const end = Date.now() + ms; Date.now() <= end; await pause(50)) {
    try {
      const current = await health(url);
      if (check(current)) return current;
    } catch {
      // A busy worker may answer late; try again until the deadline.
    }
  }
  return undefined;
}

export async function probeCodeMode(options: {
  url: string;
  callbacks: number;
  holdMb: number;
  holdMs: number;
  expectCapacity: number;
}) {
  const echo = createTool({
    id: 'echo',
    description: 'Returns its input.',
    inputSchema: z.object({ n: z.number() }),
    execute: async ({ n }) => ({ result: { ok: true, data: n } }),
  });
  const lines: string[] = [];
  const runner = (connectTimeoutMs?: number) => {
    const tool = createNativeCodeMode(
      { echo },
      async () => {},
      {
        url: options.url,
        log: (line) => lines.push(line),
        ...(connectTimeoutMs ? { connectTimeoutMs } : {}),
      },
      { ...CODE_MODE_LIMITS, maxReads: options.callbacks },
    );
    return async (code: string) =>
      (await tool.execute!({ code }, {} as never)) as unknown as Outcome;
  };
  const run = runner();

  const before = await health(options.url);
  const timed = await run(`
    const times: number[] = [];
    for (let n = 0; n < ${options.callbacks}; n++) {
      const started = Date.now();
      const reply = await external_echo({ n });
      times.push(Date.now() - started);
      if (reply.data !== n) throw new Error('echo mismatch');
    }
    return times;`);
  const times = Array.isArray(timed.result)
    ? [...(timed.result as number[])].sort((a, b) => a - b)
    : [];
  const overhead = {
    pass:
      timed.success && times.length === options.callbacks && percentile(times, 95) <= P95_TARGET_MS,
    callbacks: times.length,
    p50Ms: percentile(times, 50),
    p95Ms: percentile(times, 95),
    maxMs: times.at(-1) ?? NaN,
    targetP95Ms: P95_TARGET_MS,
    ...(timed.success ? {} : { error: loggedErrorName(timed.error?.name) }),
  };

  const capacity = before.capacity;
  if (!Number.isSafeInteger(capacity) || capacity < 1 || capacity > 64)
    throw new ProbeFailure('the worker advertises no valid capacity');
  // Start from an idle worker: the cap counts every running script.
  if (!(await healthUntil(options.url, (h) => h.active === 0, IDLE_DEADLINE_MS)))
    throw new ProbeFailure('the worker did not become idle');
  let peakRss = 0;
  let polling = true;
  const poller = (async () => {
    while (polling) {
      try {
        peakRss = Math.max(peakRss, (await health(options.url)).rssBytes ?? 0);
      } catch {
        // A busy worker may answer late; the next poll tries again.
      }
      await pause(200);
    }
  })();
  try {
    const hold = `
      const block = new Uint8Array(${options.holdMb} * 1024 * 1024);
      block.fill(1);
      const end = Date.now() + ${options.holdMs};
      let spins = 0;
      while (Date.now() < end) spins++;
      return block.length;`;
    const held = Array.from({ length: capacity }, () => run(hold));
    const saturated =
      (await healthUntil(options.url, (h) => h.active >= capacity, SATURATION_DEADLINE_MS)) !==
      undefined;
    let extra: Outcome | undefined;
    let extraMs: number | undefined;
    let extraLines: string[] = [];
    if (saturated) {
      const seen = lines.length;
      const extraStarted = Date.now();
      // A short connect deadline: a refusal must come at once, not after a hang.
      extra = await runner(BUSY_DEADLINE_MS)('return 1;');
      extraMs = Date.now() - extraStarted;
      extraLines = lines.slice(seen);
    }
    const results = await Promise.all(held);
    const extraRefused =
      extra?.error?.name === 'CodeModeUnavailable' &&
      extraLines.includes(BUSY_LINE) &&
      extraMs !== undefined &&
      extraMs <= BUSY_DEADLINE_MS;
    const concurrency = {
      pass:
        capacity === options.expectCapacity &&
        saturated &&
        results.every((r) => r.success && r.result === options.holdMb * 1024 * 1024) &&
        extraRefused,
      capacity,
      expectedCapacity: options.expectCapacity,
      saturated,
      held: results.filter((r) => r.success).length,
      heldErrors: results.filter((r) => !r.success).map((r) => loggedErrorName(r.error?.name)),
      extraRefused,
      extraRefusal:
        extraLines.at(-1) ??
        (extra?.error ? loggedErrorName(extra.error.name) : saturated ? 'none' : 'not_started'),
      ...(extraMs !== undefined ? { extraRefusedInMs: extraMs } : {}),
      busyDeadlineMs: BUSY_DEADLINE_MS,
      holdMbEach: options.holdMb,
      peakRssMiB: Math.round(peakRss / (1024 * 1024)),
    };
    return { pass: overhead.pass && concurrency.pass, overhead, concurrency, log: lines };
  } finally {
    polling = false;
    await poller;
  }
}

function positive(raw: string | undefined, fallback: number, max: number): number {
  if (raw === undefined) return fallback;
  const value = /^\d{1,6}$/.test(raw) ? Number(raw) : NaN;
  if (!(value >= 1 && value <= max)) throw new RuntimeConfigurationError(USAGE);
  return value;
}

/** The probe's options from its command line and environment; throws
 * `RuntimeConfigurationError` on usage. `--hold-mb` goes up to the isolate's
 * memory limit, so a run can approach the worst case of a script. */
export function probeOptions(args: string[], env: NodeJS.ProcessEnv) {
  let values;
  try {
    ({ values } = parseArgs({
      args,
      options: {
        url: { type: 'string' },
        callbacks: { type: 'string' },
        'hold-mb': { type: 'string' },
        'hold-ms': { type: 'string' },
        'expect-capacity': { type: 'string' },
      },
      strict: true,
      allowPositionals: false,
    }));
  } catch {
    throw new RuntimeConfigurationError(USAGE);
  }
  const raw = values.url ?? env.CODE_MODE_URL?.trim();
  if (!raw) throw new RuntimeConfigurationError('CODE_MODE_URL required');
  return {
    url: serviceUrl(raw, 'CODE_MODE_URL'),
    callbacks: positive(values.callbacks, 100, 1000),
    holdMb: positive(values['hold-mb'], 48, CODE_MODE_LIMITS.memoryLimitMb),
    holdMs: positive(values['hold-ms'], 3000, 10_000),
    expectCapacity: positive(values['expect-capacity'], CODE_MODE_DEFAULT_MAX_CONCURRENT, 64),
  };
}

const invokedAsMain = process.argv[1]?.endsWith('code-mode-probe.mjs') === true;
if (invokedAsMain) {
  try {
    const report = await probeCodeMode(probeOptions(process.argv.slice(2), process.env));
    console.log(JSON.stringify(report, null, 2));
    process.exitCode = report.pass ? 0 : 1;
  } catch (error) {
    console.error(
      error instanceof RuntimeConfigurationError
        ? error.message
        : `code-mode-probe failed: ${error instanceof ProbeFailure ? error.message : loggedErrorName(error instanceof Error ? error.name : undefined)}`,
    );
    process.exitCode = error instanceof RuntimeConfigurationError ? 64 : 1;
  }
}
