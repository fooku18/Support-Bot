/**
 * Golden test: the restored module must produce byte for byte what
 * `79f4c4a:apps/agent/src/domain/publication/transfer.ts` produced, so the
 * daemon, `sandbox-check` and the agent's mirror agree on the wire format.
 *
 * Every expected value below was printed by that commit's code, not by the
 * restored copy (Node v26.12.0, the repository's pinned esbuild 0.28.2):
 *
 *   git show 79f4c4a:apps/agent/src/domain/publication/transfer.ts > "$GEN/transfer.ts"
 *   node_modules/.bin/esbuild "$GEN/transfer.ts" --format=esm --target=esnext \
 *     --outfile="$GEN/transfer.js"
 *   node "$GEN/generate.ts"
 *
 * esbuild only transpiles (Node's type stripping refuses the decoder's
 * parameter properties). `$GEN` is any scratch directory; the throwaway
 * `generate.ts` there imports `$GEN/transfer.js` and this directory's
 * `golden-fixture.ts`, runs the same calls as the tests below on the same
 * inputs and prints the results as JSON. A quicker check: copy the 79f4c4a
 * file over `src/transfer.ts`; this test still passes.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';
import {
  TransferError,
  buildTreeManifest,
  buildTreeManifestAsync,
  canonicalManifestJson,
  decodeTreeStream,
  encodeTreeStream,
  manifestDigest,
} from '../src/transfer.js';
import {
  BINARY_BODY,
  GOLDEN_POLICY,
  NON_ASCII_NAME,
  writeGoldenFixture,
} from './golden-fixture.js';

const GOLDEN_DIGEST = 'a8e89e39402315f7f114f4fc436c395cf0f3684f1fad18b94da2918a0c372ea9';

const GOLDEN_CANONICAL_JSON =
  '{"version":2,"root":"checkout","totalBytes":630,"files":[' +
  '{"kind":"file","mode":"100644","path":"README.md","sha256":"c894fff846491ebeb99372cb999ee3a9d8627d3a7ba755e7b50983a951957f24","size":17},' +
  '{"kind":"file","mode":"100644","path":"assets/blob.bin","sha256":"1c7454fdb5783a77693d566de1ea54b3f3ba558f48aae8f782c199c84e355143","size":512},' +
  '{"kind":"file","mode":"100755","path":"bin/run.sh","sha256":"823c5909efd8d73239bdcd64fce67ff79f43c7b36de8d921194b7e4e3cf0fb04","size":22},' +
  '{"kind":"symlink","mode":"120000","path":"docs/future","sha256":"16fc7068892145463ac2a1383c9c38219f2dbd5e2f42d47bb92c7e8e05756726","size":23,"target":"../generated/report.txt"},' +
  '{"kind":"symlink","mode":"120000","path":"docs/lib","sha256":"bf073bd67efa94372e6d3dc32f697d4ee7832c7b7c5b0b632e923decb950f284","size":10,"target":"../src/lib"},' +
  '{"kind":"file","mode":"100644","path":"empty.txt","sha256":"e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855","size":0},' +
  '{"kind":"file","mode":"100644","path":"src/lib/deep/nested.txt","sha256":"370a8c04b8a65bb4494275eec227f1b694db04c76da6b0b8ae88ed1ab19790a3","size":7},' +
  '{"kind":"file","mode":"100644","path":"src/lib/index.js","sha256":"a2098bd92b10bf8b816d24b7556b1ce8c49a879d130489065ef1051c17e042f6","size":26},' +
  '{"kind":"file","mode":"100644","path":"src/na\u00efve-\u65e5\u672c.txt","sha256":"f682a5ef26796a5f98678d3a028d07c8853e6c5fc01005b55bd95852d00fc917","size":13}' +
  ']}';

/** The encoded tree-v2 stream: header, bodies in manifest order, completion frame. */
const GOLDEN_STREAM = {
  length: 2010,
  headerLength: 1395,
  sha256: '7b9327eab580c432a897d5f3e697868da4a487da987dbf632154ca8944365266',
};

/** The digest once `bin/run.sh` loses its executable bits. */
const EXEC_CLEARED_DIGEST = 'c67dc03057d3483cda718239a1812949a0aa3f51a7af43efe954f190054ce445';

const sha = (bytes: string | Buffer) => createHash('sha256').update(bytes).digest('hex');

async function* replay(chunks: readonly Buffer[]): AsyncGenerator<Uint8Array> {
  yield* chunks;
}

async function encode(manifest: Parameters<typeof encodeTreeStream>[0], root: string) {
  const chunks: Buffer[] = [];
  for await (const chunk of encodeTreeStream(manifest, root)) chunks.push(Buffer.from(chunk));
  return chunks;
}

/** A hand-made stream: manifest line from `files`, the given bodies, completion frame. */
function crafted(files: ReadonlyArray<Record<string, unknown>>, bodies: string[]): Buffer {
  const totalBytes = files.reduce((total, entry) => total + (entry.size as number), 0);
  return Buffer.from(
    `${JSON.stringify({ version: 2, root: 'checkout', files, totalBytes })}\n${bodies.join('')}{"complete":true}\n`,
  );
}

describe('golden tree (pinned by 79f4c4a)', () => {
  let src: string;
  let dest: string;
  beforeEach(() => {
    src = fs.mkdtempSync(path.join(os.tmpdir(), 'golden-src-'));
    dest = fs.mkdtempSync(path.join(os.tmpdir(), 'golden-dest-'));
    writeGoldenFixture(src);
  });
  afterEach(() => {
    fs.rmSync(src, { recursive: true, force: true });
    fs.rmSync(dest, { recursive: true, force: true });
  });

  it('pins the canonical manifest JSON and its digest', async () => {
    const manifest = buildTreeManifest(src, GOLDEN_POLICY);
    expect(canonicalManifestJson(manifest)).toBe(GOLDEN_CANONICAL_JSON);
    expect(manifestDigest(manifest)).toBe(GOLDEN_DIGEST);
    expect(sha(GOLDEN_CANONICAL_JSON)).toBe(GOLDEN_DIGEST);
    expect(manifestDigest(await buildTreeManifestAsync(src, GOLDEN_POLICY))).toBe(GOLDEN_DIGEST);
  });

  it('pins the encoded stream bytes', async () => {
    const wire = Buffer.concat(await encode(buildTreeManifest(src, GOLDEN_POLICY), src));
    // The layout, so a failure shows which part moved; the hash pins every byte.
    const expected = Buffer.concat([
      Buffer.from(`${GOLDEN_CANONICAL_JSON}\n`),
      Buffer.from('# Golden fixture\n'),
      BINARY_BODY,
      Buffer.from('#!/bin/sh\necho golden\n'),
      Buffer.from('nested\n'),
      Buffer.from('export const answer = 42;\n'),
      Buffer.from('unicode name\n'),
      Buffer.from('{"complete":true}\n'),
    ]);
    expect(wire.equals(expected)).toBe(true);
    expect(wire.indexOf(0x0a) + 1).toBe(GOLDEN_STREAM.headerLength);
    expect(wire.length).toBe(GOLDEN_STREAM.length);
    expect(sha(wire)).toBe(GOLDEN_STREAM.sha256);
  });

  it('decodes the stream back into the same tree, however it is chunked', async () => {
    const chunks = await encode(buildTreeManifest(src, GOLDEN_POLICY), src);
    const wire = Buffer.concat(chunks);
    async function* byteWise() {
      const backing = new Uint8Array(3);
      const view = backing.subarray(1, 2);
      for (const byte of wire) {
        view[0] = byte;
        yield view;
      }
    }
    for (const [index, split] of [replay(chunks), replay([wire]), byteWise()].entries()) {
      const target = path.join(dest, String(index));
      const decoded = await decodeTreeStream(split, target, GOLDEN_POLICY, 'checkout');
      expect(manifestDigest(decoded.manifest)).toBe(GOLDEN_DIGEST);
      expect(decoded.bytesReceived).toBe(597);
      expect(manifestDigest(buildTreeManifest(target, GOLDEN_POLICY))).toBe(GOLDEN_DIGEST);
      expect(fs.readFileSync(path.join(target, 'assets/blob.bin')).equals(BINARY_BODY)).toBe(true);
      expect(fs.readFileSync(path.join(target, 'src', NON_ASCII_NAME), 'utf8')).toBe(
        'unicode name\n',
      );
      expect(fs.statSync(path.join(target, 'empty.txt')).size).toBe(0);
      expect(fs.statSync(path.join(target, 'bin/run.sh')).mode & 0o777).toBe(0o755);
      expect(fs.statSync(path.join(target, 'README.md')).mode & 0o111).toBe(0);
      expect(fs.readlinkSync(path.join(target, 'docs/lib'))).toBe('../src/lib');
      expect(fs.readlinkSync(path.join(target, 'docs/future'))).toBe('../generated/report.txt');
      expect(fs.existsSync(path.join(target, '.git'))).toBe(false);
    }
  });

  it('accepts a manifest at the byte limit with the delimiter in the next chunk', async () => {
    const manifest = buildTreeManifest(src, GOLDEN_POLICY);
    const chunks = await encode(manifest, src);
    const header = chunks[0] as Buffer;
    const limit = 64 * 1024 * 1024;
    const padded = Buffer.alloc(limit, 0x20);
    header.copy(padded, 0, 0, header.length - 1);
    const decoded = await decodeTreeStream(
      replay([padded, Buffer.from('\n'), ...chunks.slice(1)]),
      dest,
      GOLDEN_POLICY,
      'checkout',
    );
    expect(manifestDigest(decoded.manifest)).toBe(GOLDEN_DIGEST);
  });

  it('rejects a manifest over the byte limit with or without a delimiter', async () => {
    const limit = 64 * 1024 * 1024;
    const header = Buffer.alloc(limit + 2, 0x20);
    header[header.length - 1] = 0x0a;
    for (const chunk of [header, header.subarray(0, -1)]) {
      await expect(decodeTreeStream(replay([chunk]), dest, GOLDEN_POLICY)).rejects.toThrow(
        'manifest line exceeds the bound',
      );
    }
  });

  it('depends on the executable bit only, never on other mode bits or timestamps', () => {
    fs.chmodSync(path.join(src, 'README.md'), 0o600);
    fs.chmodSync(path.join(src, 'bin/run.sh'), 0o700);
    fs.utimesSync(path.join(src, 'README.md'), 0, 0);
    fs.lutimesSync(path.join(src, 'docs/lib'), 0, 0);
    expect(manifestDigest(buildTreeManifest(src, GOLDEN_POLICY))).toBe(GOLDEN_DIGEST);
    fs.chmodSync(path.join(src, 'bin/run.sh'), 0o644);
    const cleared = buildTreeManifest(src, GOLDEN_POLICY);
    expect(cleared.files.map((entry) => entry.mode)).toEqual([
      '100644',
      '100644',
      '100644',
      '120000',
      '120000',
      '100644',
      '100644',
      '100644',
      '100644',
    ]);
    expect(manifestDigest(cleared)).toBe(EXEC_CLEARED_DIGEST);
  });
});

describe('golden refusals', () => {
  let src: string;
  let dest: string;
  let wire: Buffer;
  let chunks: Buffer[];
  beforeEach(async () => {
    src = fs.mkdtempSync(path.join(os.tmpdir(), 'golden-src-'));
    dest = fs.mkdtempSync(path.join(os.tmpdir(), 'golden-dest-'));
    writeGoldenFixture(src);
    chunks = await encode(buildTreeManifest(src, GOLDEN_POLICY), src);
    wire = Buffer.concat(chunks);
  });
  afterEach(() => {
    fs.rmSync(src, { recursive: true, force: true });
    fs.rmSync(dest, { recursive: true, force: true });
  });

  const refusal = async (split: readonly Buffer[]) => {
    const failure = await decodeTreeStream(replay(split), dest, GOLDEN_POLICY, 'checkout').then(
      () => null,
      (err: unknown) => err,
    );
    expect(failure).toBeInstanceOf(TransferError);
    return (failure as TransferError).message;
  };

  const file = { kind: 'file', mode: '100644', size: 1, sha256: sha('x') };

  it('closes the staging file if applying executable permissions fails', async () => {
    const wire = crafted([{ ...file, mode: '100755', path: 'run.sh' }], ['x']);
    const failure = new Error('cannot set executable permissions');
    const chmod = vi.spyOn(fs, 'fchmodSync').mockImplementationOnce(() => {
      throw failure;
    });
    const close = vi.spyOn(fs, 'closeSync');
    try {
      await expect(decodeTreeStream(replay([wire]), dest, GOLDEN_POLICY, 'checkout')).rejects.toBe(
        failure,
      );
      expect(chmod).toHaveBeenCalledTimes(1);
      expect(close.mock.calls).toEqual([[chmod.mock.calls[0]?.[0]]]);
    } finally {
      close.mockRestore();
      chmod.mockRestore();
    }
  });

  const link = (entryPath: string, target: string) => ({
    kind: 'symlink',
    path: entryPath,
    mode: '120000',
    target,
    size: Buffer.byteLength(target),
    sha256: sha(target),
  });

  it.each([
    ['a traversal path', () => [crafted([{ ...file, path: '../escape.txt' }], ['x'])], /traversal/],
    [
      'a .git entry',
      () => [crafted([{ ...file, path: '.git/hooks/post-checkout' }], ['x'])],
      /Git control data/,
    ],
    ['an absolute link', () => [crafted([link('docs/passwd', '/etc/passwd')], [])], /absolute/],
    [
      'a link out of the tree',
      () => [crafted([link('docs/escape', '../../outside')], [])],
      /outside the tree/,
    ],
    [
      'a stream cut inside the header',
      () => [wire.subarray(0, GOLDEN_STREAM.headerLength - 1)],
      /before the completion frame/,
    ],
    [
      'a stream cut inside a file',
      () => [wire.subarray(0, wire.length - 25)],
      /before the completion frame/,
    ],
    [
      'a stream cut inside the completion frame',
      () => [wire.subarray(0, wire.length - 1)],
      /before the completion frame/,
    ],
    [
      'a hash mismatch',
      () => {
        const flipped = Buffer.from(wire);
        flipped[GOLDEN_STREAM.headerLength] = flipped[GOLDEN_STREAM.headerLength]! ^ 0x01;
        return [flipped];
      },
      /hash mismatch for README\.md/,
    ],
    ['bytes after the completion frame', () => [...chunks, Buffer.from('x')], /bytes after/],
  ] as const)('refuses %s', async (_name, split, phrase) => {
    expect(await refusal(split())).toMatch(phrase);
  });
});
