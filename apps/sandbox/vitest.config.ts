import { defineConfig } from 'vitest/config';

// Reset scenarios start the daemon (and its fake dockerd) several times.
export default defineConfig({
  test: {
    testTimeout: 30_000,
    hookTimeout: 30_000,
  },
});
