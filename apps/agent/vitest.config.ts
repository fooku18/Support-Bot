import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    include: ['test/**/*.test.ts'],
    testTimeout: 30000,
    hookTimeout: 30000,
    // The Code Mode tests start the code-mode worker in-process; its isolates need this flag.
    pool: 'forks',
    execArgv: ['--no-node-snapshot'],
    taskTitleValueFormatTruncate: 100,
  },
});
