import { afterEach, expect, it, vi } from 'vitest';
import { createStageLogger } from '../../src/infrastructure/logger.js';

afterEach(() => {
  vi.restoreAllMocks();
});

it.each([
  ['info', 'log'],
  ['warn', 'warn'],
  ['error', 'error'],
] as const)('writes %s to console.%s only, in a single log record', (level, method) => {
  const sinks = {
    log: vi.spyOn(console, 'log').mockImplementation(() => {}),
    warn: vi.spyOn(console, 'warn').mockImplementation(() => {}),
    error: vi.spyOn(console, 'error').mockImplementation(() => {}),
  };
  createStageLogger('scope')[level]('first\r\nsecond\u001b\u0085  ‮café');

  expect(sinks[method]).toHaveBeenCalledExactlyOnceWith(
    expect.stringMatching(
      new RegExp(
        ` ${level.padEnd(5)} \\[scope\\] first\\\\u000d\\\\u000asecond\\\\u001b\\\\u0085\\\\u2028\\\\u2029\\\\u202ecafé$`,
      ),
    ),
  );
  for (const [name, sink] of Object.entries(sinks))
    if (name !== method) expect(sink, name).not.toHaveBeenCalled();
});
