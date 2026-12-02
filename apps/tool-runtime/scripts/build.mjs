import { build } from 'esbuild';
// Domain HTTP service only: no generic runner, SDK executor or Code Mode child.
await build({
  entryPoints: {
    'cli-runtime-service': 'src/main.ts',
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
