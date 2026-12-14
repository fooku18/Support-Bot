import { defineConfig } from 'vitest/config';

// Real framework/PG behavior runs separately via test:native:integration.
export default defineConfig({
  test: {
    include: ['tests/integration/**/*.test.ts'],
    env: { DOCKER_HOST: 'tcp://127.0.0.1:9' },
    testTimeout: 30000,
    hookTimeout: 30000,
  },
});
