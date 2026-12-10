import { afterEach, expect, it, vi } from 'vitest';
import { createStageLogger } from '../../src/infrastructure/logger.js';

afterEach(() => {
  vi.restoreAllMocks();
});

it('writes warnings to stderr', () => {
  const log = vi.spyOn(console, 'log').mockImplementation(() => {});
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
  createStageLogger('scope').warn('careful');
  expect(log).not.toHaveBeenCalled();
  expect(warn).toHaveBeenCalledOnce();
  expect(warn.mock.calls[0]?.[0]).toMatch(/ warn {2}\[scope\] careful$/);
});

it.each([
  ['info', 'log'],
  ['warn', 'warn'],
  ['error', 'error'],
] as const)('keeps %s diagnostics in a single log record', (level, method) => {
  const sink = vi.spyOn(console, method).mockImplementation(() => {});
  createStageLogger('scope')[level]('first\r\nsecond\u001b\u0085\u2028\u2029\u202ecafé');

  expect(sink).toHaveBeenCalledExactlyOnceWith(
    expect.stringContaining(
      '[scope] first\\u000d\\u000asecond\\u001b\\u0085\\u2028\\u2029\\u202ecafé',
    ),
  );
});
