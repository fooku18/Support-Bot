import { expect, it } from 'vitest';
import { parseCallLimit } from '../src/mcp-limits.js';
import { AdminStore } from '../src/store.js';
import { verifyMcpLimits } from './helpers/mcp-limits.js';

it('reads a limit; only null or a blank string removes it', () => {
  for (const [value, calls] of [
    ['', null],
    ['  ', null],
    [null, null],
    ['0', 0],
    [' 25 ', 25],
    [25, 25],
    ['1000000', 1_000_000],
  ])
    expect(parseCallLimit(value)).toBe(calls);
  for (const value of [undefined, '-1', -1, '1.5', 1.5, '1e3', 'ten', '1000001', 1_000_001, [], {}])
    expect(() => parseCallLimit(value), String(value)).toThrow('dailyCalls must be');
});

it('checks, counts and gives back calls on SQLite', async () => {
  const db = await AdminStore.open({ path: ':memory:' }, Buffer.alloc(32, 7));
  try {
    await verifyMcpLimits(db);
  } finally {
    await db.close();
  }
});
