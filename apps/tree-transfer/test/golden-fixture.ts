/**
 * The golden test's fixture tree. It imports only Node built-ins and uses
 * erasable TypeScript, so the generator that produced the pinned values (see
 * `golden.test.ts`) can run it with plain `node` next to `79f4c4a`'s module.
 */
import fs from 'node:fs';
import path from 'node:path';

/** Policy for the golden tree: far above its size, so no bound decides anything. */
export const GOLDEN_POLICY = { maxFiles: 100, maxFileBytes: 1_000_000, maxTotalBytes: 5_000_000 };

/** NFC, written as escapes so no editor can renormalize it. */
export const NON_ASCII_NAME = 'na\u00efve-\u65e5\u672c.txt';

/** 0x00..0xff then 0xff..0x00: NUL, newlines and invalid UTF-8 in one body. */
export const BINARY_BODY = Buffer.from([
  ...Array.from({ length: 256 }, (_, i) => i),
  ...Array.from({ length: 256 }, (_, i) => 255 - i),
]);

const FILES: ReadonlyArray<{ path: string; content: string | Buffer; mode: number }> = [
  { path: 'README.md', content: '# Golden fixture\n', mode: 0o644 },
  { path: 'empty.txt', content: '', mode: 0o644 },
  { path: 'bin/run.sh', content: '#!/bin/sh\necho golden\n', mode: 0o755 },
  { path: 'src/lib/index.js', content: 'export const answer = 42;\n', mode: 0o644 },
  { path: 'src/lib/deep/nested.txt', content: 'nested\n', mode: 0o644 },
  { path: `src/${NON_ASCII_NAME}`, content: 'unicode name\n', mode: 0o644 },
  { path: 'assets/blob.bin', content: BINARY_BODY, mode: 0o644 },
  // Excluded from every manifest: proves the walk skips Git control data.
  { path: '.git/config', content: '[core]\n', mode: 0o644 },
];

const LINKS: ReadonlyArray<{ path: string; target: string }> = [
  // In-tree relative link to a directory.
  { path: 'docs/lib', target: '../src/lib' },
  // Dangling, but it would be created inside the tree.
  { path: 'docs/future', target: '../generated/report.txt' },
];

/**
 * Writes the fixture below `root` (an empty directory). Modes are set
 * explicitly, so the process umask never reaches the manifest.
 */
export function writeGoldenFixture(root: string): void {
  for (const file of FILES) {
    const full = path.join(root, file.path);
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, file.content);
    fs.chmodSync(full, file.mode);
  }
  for (const link of LINKS) {
    const full = path.join(root, link.path);
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.symlinkSync(link.target, full);
  }
}
