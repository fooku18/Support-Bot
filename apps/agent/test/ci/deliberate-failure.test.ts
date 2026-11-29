import { expect, it } from 'vitest';

// Throwaway: proves the CI checks job turns red on a failing test; reverted next.
it('fails on purpose', () => {
  expect(1).toBe(2);
});
