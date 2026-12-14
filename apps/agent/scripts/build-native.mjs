import { build } from 'esbuild';
await build({
  entryPoints: {
    main: 'src/bootstrap/main.ts',
    provision: 'src/bootstrap/provision.ts',
    upgrade: 'src/bootstrap/upgrade.ts',
    telemetry: 'src/bootstrap/telemetry.ts',
    'config-check': 'src/bootstrap/config-check.ts',
    'gitlab-probe': 'src/bootstrap/gitlab-probe.ts',
    // Measures the code-mode worker from the agent container (no credential).
    'code-mode-probe': 'src/bootstrap/code-mode-probe.ts',
    'sandbox-check': 'src/bootstrap/sandbox-check.ts',
    // The Compose test instance's reset of its static sandbox (tests/live/run.mjs).
    'sandbox-reset': 'src/bootstrap/sandbox-reset.ts',
  },
  bundle: true,
  packages: 'external',
  platform: 'node',
  format: 'esm',
  target: 'node26',
  banner: {
    js: "import { createRequire } from 'node:module'; const require = createRequire(import.meta.url);",
  },
  outdir: 'dist/native',
  outExtension: { '.js': '.mjs' },
  metafile: true,
});
