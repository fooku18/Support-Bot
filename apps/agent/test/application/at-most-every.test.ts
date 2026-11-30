import { describe, expect, it } from 'vitest';
import { atMostEvery } from '../../src/application/agent-support.js';

describe('atMostEvery', () => {
  it('runs at once, skips inside the interval and runs again after it', async () => {
    let clock = 0;
    let runs = 0;
    const every = atMostEvery(60_000, () => clock);
    const run = async () => {
      runs += 1;
    };
    await every(run);
    clock = 59_999;
    await every(run);
    expect(runs).toBe(1);
    clock = 60_000;
    await every(run);
    expect(runs).toBe(2);
  });

  it('runs again on the next call after a failure', async () => {
    const every = atMostEvery(60_000, () => 0);
    await expect(
      every(async () => {
        throw new Error('refused');
      }),
    ).rejects.toThrow('refused');
    let ran = false;
    await every(async () => {
      ran = true;
    });
    expect(ran).toBe(true);
  });
});
