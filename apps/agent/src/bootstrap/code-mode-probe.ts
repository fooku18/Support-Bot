/**
 * `admin-cli code-mode-probe [--url <origin>] [--callbacks 100] [--hold-mb 48]
 * [--hold-ms 3000]`, run inside the agent container: measures the `code-mode`
 * worker at `CODE_MODE_URL` (or `--url`) through the agent's own transport.
 *
 * 1. Callback overhead: one script makes `--callbacks` sequential calls to a
 *    synthetic `echo` read and times each round trip inside the isolate (the
 *    agent answers at once, so the time is the transport's). Reports p50, p95
 *    and max; passes when p95 is at most 25 ms.
 * 2. Concurrency cap: reads the worker's capacity from `/healthz`, starts that
 *    many scripts that each hold `--hold-mb` MiB for `--hold-ms`, then one
 *    more. Passes when every held script succeeds and the extra one is
 *    refused at once. Reports the worker's peak RSS seen on `/healthz`.
 *
 * Synthetic scripts and data only; it needs no credential. Prints one JSON
 * document and exits 0 when both checks pass, 1 when one fails, 64 on usage.
 */
import { parseArgs } from 'node:util';
import { createTool } from '@mastra/core/tools';
import { z } from 'zod';
import { CODE_MODE_LIMITS, createNativeCodeMode } from '../mastra/tools/code-mode.js';
import { serviceUrl } from './settings.js';
import { RuntimeConfigurationError } from '../infrastructure/configuration-error.js';

const USAGE =
  'code-mode-probe: usage: admin-cli code-mode-probe [--url <origin>] [--callbacks <n>] [--hold-mb <n>] [--hold-ms <n>]';
/** D2 of the rollout: p95 callback overhead at most 25 ms. */
const P95_TARGET_MS = 25;

type Outcome = {
  success: boolean;
  result?: unknown;
  error?: { name?: string; message: string };
};

const percentile = (sorted: number[], p: number) =>
  sorted[Math.min(sorted.length - 1, Math.ceil((p / 100) * sorted.length) - 1)] ?? NaN;

async function health(url: string) {
  const response = await fetch(new URL('/healthz', url), { signal: AbortSignal.timeout(3000) });
  if (!response.ok) throw new Error(`worker health returned ${response.status}`);
  return (await response.json()) as { active: number; capacity: number; rssBytes?: number };
}

export async function probeCodeMode(options: {
  url: string;
  callbacks: number;
  holdMb: number;
  holdMs: number;
}) {
  const echo = createTool({
    id: 'echo',
    description: 'Returns its input.',
    inputSchema: z.object({ n: z.number() }),
    execute: async ({ n }) => ({ result: { ok: true, data: n } }),
  });
  const lines: string[] = [];
  const tool = createNativeCodeMode(
    { echo },
    async () => {},
    { url: options.url, log: (line) => lines.push(line) },
    { ...CODE_MODE_LIMITS, maxReads: options.callbacks },
  );
  const run = async (code: string) =>
    (await tool.execute!({ code }, {} as never)) as unknown as Outcome;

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
    ...(timed.success ? {} : { error: timed.error }),
  };

  const capacity = before.capacity;
  // Start from an idle worker: the cap counts every running script.
  for (const end = Date.now() + 20_000; (await health(options.url)).active > 0;) {
    if (Date.now() > end) throw new Error('the worker did not become idle');
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  let peakRss = 0;
  let polling = true;
  const poller = (async () => {
    while (polling) {
      try {
        peakRss = Math.max(peakRss, (await health(options.url)).rssBytes ?? 0);
      } catch {
        // A busy worker may answer late; the next poll tries again.
      }
      await new Promise((resolve) => setTimeout(resolve, 200));
    }
  })();
  const hold = `
    const block = new Uint8Array(${options.holdMb} * 1024 * 1024);
    block.fill(1);
    const end = Date.now() + ${options.holdMs};
    let spins = 0;
    while (Date.now() < end) spins++;
    return block.length;`;
  const held = Array.from({ length: capacity }, () => run(hold));
  const deadline = Date.now() + 5000;
  while ((await health(options.url)).active < capacity && Date.now() < deadline)
    await new Promise((resolve) => setTimeout(resolve, 50));
  const extraStarted = Date.now();
  const extra = await run('return 1;');
  const extraMs = Date.now() - extraStarted;
  const results = await Promise.all(held);
  polling = false;
  await poller;
  const concurrency = {
    pass:
      results.every((r) => r.success && r.result === options.holdMb * 1024 * 1024) &&
      extra.error?.name === 'CodeModeUnavailable',
    capacity,
    held: results.filter((r) => r.success).length,
    heldErrors: results.filter((r) => !r.success).map((r) => r.error?.name ?? 'Error'),
    extraRefused: extra.error?.name === 'CodeModeUnavailable',
    extraRefusedInMs: extraMs,
    holdMbEach: options.holdMb,
    peakRssMiB: Math.round(peakRss / (1024 * 1024)),
  };
  return { pass: overhead.pass && concurrency.pass, overhead, concurrency, log: lines };
}

function positive(raw: string | undefined, fallback: number, max: number): number {
  if (raw === undefined) return fallback;
  const value = /^\d{1,6}$/.test(raw) ? Number(raw) : NaN;
  if (!(value >= 1 && value <= max)) throw new RuntimeConfigurationError(USAGE);
  return value;
}

const invokedAsMain = process.argv[1]?.endsWith('code-mode-probe.mjs') === true;
if (invokedAsMain) {
  try {
    let values;
    try {
      ({ values } = parseArgs({
        args: process.argv.slice(2),
        options: {
          url: { type: 'string' },
          callbacks: { type: 'string' },
          'hold-mb': { type: 'string' },
          'hold-ms': { type: 'string' },
        },
        strict: true,
        allowPositionals: false,
      }));
    } catch {
      throw new RuntimeConfigurationError(USAGE);
    }
    const raw = values.url ?? process.env.CODE_MODE_URL?.trim();
    if (!raw) throw new RuntimeConfigurationError('CODE_MODE_URL required');
    const report = await probeCodeMode({
      url: serviceUrl(raw, 'CODE_MODE_URL'),
      callbacks: positive(values.callbacks, 100, 1000),
      holdMb: positive(values['hold-mb'], 48, 60),
      holdMs: positive(values['hold-ms'], 3000, 10_000),
    });
    console.log(JSON.stringify(report, null, 2));
    process.exitCode = report.pass ? 0 : 1;
  } catch (error) {
    console.error(
      error instanceof RuntimeConfigurationError
        ? error.message
        : `code-mode-probe failed: ${error instanceof Error ? error.message : 'unknown error'}`,
    );
    process.exitCode = error instanceof RuntimeConfigurationError ? 64 : 1;
  }
}
