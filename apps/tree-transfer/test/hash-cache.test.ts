import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  FileHashCache,
  buildTreeManifest,
  buildTreeManifestAsync,
  type TransferPolicy,
} from '../src/transfer.js';

const policy: TransferPolicy = { maxFiles: 100, maxFileBytes: 1 << 20, maxTotalBytes: 1 << 22 };

describe('buildTreeManifestAsync with a FileHashCache', () => {
  let dir: string;

  beforeEach(async () => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hash-cache-'));
    fs.mkdirSync(path.join(dir, 'src'));
    fs.writeFileSync(path.join(dir, 'src', 'a.ts'), 'export const a = 1;\n');
    fs.writeFileSync(path.join(dir, 'README.md'), '# readme\n');
    await new Promise((resolve) => setTimeout(resolve, 10));
  });

  afterEach(() => {
    vi.restoreAllMocks();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it('reuses the hashes of unchanged files without opening them', async () => {
    const hashes = new FileHashCache(0);
    const first = await buildTreeManifestAsync(dir, policy, 'checkout', { hashes });
    const open = vi.spyOn(fs, 'openSync');
    const second = await buildTreeManifestAsync(dir, policy, 'checkout', { hashes });
    expect(open).not.toHaveBeenCalled();
    expect(second).toEqual(first);
    expect(second).toEqual(await buildTreeManifestAsync(dir, policy));
  });

  it('hashes a rewritten file again even when its size and mtime are restored', async () => {
    const hashes = new FileHashCache(0);
    const file = path.join(dir, 'src', 'a.ts');
    const mtime = new Date(Math.floor(Date.now() / 1000) * 1000 - 60_000);
    fs.utimesSync(file, mtime, mtime);
    await new Promise((resolve) => setTimeout(resolve, 10));
    await buildTreeManifestAsync(dir, policy, 'checkout', { hashes });
    const primed = fs.statSync(file).mtimeMs;
    await new Promise((resolve) => setTimeout(resolve, 20));
    fs.writeFileSync(file, 'export const b = 2;\n');
    fs.utimesSync(file, mtime, mtime);
    expect(fs.statSync(file).mtimeMs).toBe(primed);
    const open = vi.spyOn(fs, 'openSync');
    const cached = await buildTreeManifestAsync(dir, policy, 'checkout', { hashes });
    expect(open).toHaveBeenCalledTimes(1);
    expect(cached).toEqual(await buildTreeManifestAsync(dir, policy));
  });

  it('does not cache a file changed within the racy window of its read', async () => {
    const hashes = new FileHashCache(60_000);
    await buildTreeManifestAsync(dir, policy, 'checkout', { hashes });
    const open = vi.spyOn(fs, 'openSync');
    await buildTreeManifestAsync(dir, policy, 'checkout', { hashes });
    expect(open).toHaveBeenCalledTimes(2);
  });

  it('gives the event loop a turn while it walks, with the same manifest', async () => {
    let clock = 0;
    vi.spyOn(performance, 'now').mockImplementation(() => (clock += 20));
    let walking = true;
    let turned = false;
    setImmediate(() => {
      turned = walking;
    });
    const manifest = await buildTreeManifestAsync(dir, policy);
    walking = false;
    expect(turned).toBe(true);
    expect(manifest).toEqual(buildTreeManifest(dir, policy));
  });
});
