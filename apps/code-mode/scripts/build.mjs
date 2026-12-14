import { build } from 'esbuild';
// The worker and its config check. Only the worker loads isolated-vm.
await build({
  entryPoints: {
    main: 'src/main.ts',
    'config-check': 'src/config-check.ts',
  },
  bundle: true,
  packages: 'external',
  platform: 'node',
  format: 'esm',
  target: 'node26',
  banner: {
    js: "import { createRequire } from 'node:module'; const require = createRequire(import.meta.url);",
  },
  outdir: 'dist',
});
