import { describe, expect, it } from 'vitest';
import { atMostEvery } from '../../src/application/agent-support.js';

describe('atMostEvery', () => {
  it('runs at once, skips inside the interval and runs again after it', async () => {
    let clock = 0;
    let runs = 0;
    const check = atMostEvery(
      60_000,
      async () => {
        runs += 1;
      },
      () => clock,
    );
    await check();
    clock = 59_999;
    await check();
    expect(runs).toBe(1);
    clock = 60_000;
    await check();
    expect(runs).toBe(2);
  });

  it('runs again on the next call after a failure', async () => {
    let fails = true;
    let runs = 0;
    const check = atMostEvery(
      60_000,
      async () => {
        runs += 1;
        if (fails) throw new Error('refused');
      },
      () => 0,
    );
    await expect(check()).rejects.toThrow('refused');
    fails = false;
    await check();
    expect(runs).toBe(2);
  });
});
