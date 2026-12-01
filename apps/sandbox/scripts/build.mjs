import { build } from 'esbuild';
// One file, `dist/main.js`: the daemon plus the shared tree-transfer module it
// imports by relative path. playwright-core stays a runtime dependency.
await build({
  entryPoints: { main: 'src/main.ts' },
  bundle: true,
  packages: 'external',
  platform: 'node',
  format: 'esm',
  target: 'node26',
  outdir: 'dist',
});
