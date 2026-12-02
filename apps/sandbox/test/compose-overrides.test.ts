/**
 * `PUT /v1/compose-overrides/<id>` (B2-R4-01): the generated Compose
 * override stored outside every checkout, in the daemon's directory. The
 * daemon here runs as the test's user, so a "command" can write where the
 * image's root-owned directory would refuse it (the image contract test
 * checks that refusal as uid 1000): these tests show that what it plants
 * is never followed, never used and never keeps a stored override from
 * being exactly the bytes the agent sent.
 */
import fs from 'node:fs';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  COMPOSE_OVERRIDE_MEDIA_TYPE,
  SANDBOX_COMPOSE_OVERRIDE_MAX_BYTES,
  SANDBOX_COMPOSE_OVERRIDES_KEPT,
  type ComposeOverrideResult,
} from '../src/protocol.js';
import type { Daemon } from '../src/daemon.js';
import { call, cleanupHarnesses, harness, run } from './helpers.js';

afterEach(cleanupHarnesses);

const YAML = 'services:\n  web:\n    network_mode: host\n';

const put = (
  daemon: Daemon,
  id: string,
  body: string | Buffer,
  type = COMPOSE_OVERRIDE_MEDIA_TYPE,
) =>
  call(daemon, 'PUT', `/v1/compose-overrides/${id}`, {
    raw: Buffer.isBuffer(body) ? body : Buffer.from(body),
    type,
  });

describe('PUT /v1/compose-overrides/<id>', () => {
  it('stores the YAML in the daemon’s directory and answers its path; a second store replaces it', async () => {
    const h = harness();
    const daemon = await h.start();
    const dir = path.join(h.workspace, '.sandbox', 'compose-overrides');
    // Created on start, the daemon's: 0755, so the command account reads it.
    expect(fs.lstatSync(dir).isDirectory()).toBe(true);
    expect(fs.lstatSync(dir).mode & 0o777).toBe(0o755);
    const first = await put(daemon, 'stack-0123abcd', YAML);
    expect(first.status).toBe(200);
    const stored = (first.body as ComposeOverrideResult).path;
    expect(stored).toBe(path.join(dir, 'stack-0123abcd.yml'));
    expect(fs.readFileSync(stored, 'utf8')).toBe(YAML);
    expect(fs.lstatSync(stored).mode & 0o777).toBe(0o644);
    const inode = fs.statSync(stored).ino;
    const second = `${YAML}    environment:\n      A: "1"\n`;
    expect((await put(daemon, 'stack-0123abcd', second)).status).toBe(200);
    expect(fs.readFileSync(stored, 'utf8')).toBe(second);
    // Replaced by a rename, never rewritten in place: a reader sees one whole file.
    expect(fs.statSync(stored).ino).not.toBe(inode);
    expect(fs.readdirSync(dir)).toEqual(['stack-0123abcd.yml']);
    // A command can read it.
    const read = await run(daemon, { command: `cat ${stored}` });
    expect(read.output).toBe(second);
  });

  it('refuses a bad id, another media type and a body over the bound, and stores nothing', async () => {
    const h = harness();
    const daemon = await h.start();
    const dir = path.join(h.workspace, '.sandbox', 'compose-overrides');
    for (const id of ['Stack', '-stack', '.hidden', 'a'.repeat(64), 'a%2Fb', 'a.yml']) {
      const reply = await put(daemon, id, YAML);
      expect([reply.status, (reply.body as { error: { code: string } }).error.code], id).toEqual([
        400,
        'invalid-override-id',
      ]);
    }
    const typed = await put(daemon, 'stack', YAML, 'application/octet-stream');
    expect(typed.status).toBe(415);
    const big = await put(
      daemon,
      'stack',
      Buffer.alloc(SANDBOX_COMPOSE_OVERRIDE_MAX_BYTES + 1, 'a'),
    );
    expect([big.status, (big.body as { error: { code: string } }).error.code]).toEqual([
      413,
      'too-large',
    ]);
    expect(fs.readdirSync(dir)).toEqual([]);
    const most = await put(daemon, 'stack', Buffer.alloc(SANDBOX_COMPOSE_OVERRIDE_MAX_BYTES, 'a'));
    expect(most.status).toBe(200);
  });

  it('never follows a link: one planted at the name, or in place of the directory, is replaced', async () => {
    const h = harness();
    const daemon = await h.start();
    const dir = path.join(h.workspace, '.sandbox', 'compose-overrides');
    const outside = path.join(h.root, 'outside.yml');
    fs.writeFileSync(outside, 'theirs\n');
    // At the name: the link itself goes, its target keeps its bytes.
    fs.symlinkSync(outside, path.join(dir, 'stack.yml'));
    expect((await put(daemon, 'stack', YAML)).status).toBe(200);
    expect(fs.lstatSync(path.join(dir, 'stack.yml')).isFile()).toBe(true);
    expect(fs.readFileSync(path.join(dir, 'stack.yml'), 'utf8')).toBe(YAML);
    expect(fs.readFileSync(outside, 'utf8')).toBe('theirs\n');
    // In place of the directory: a real directory again, nothing written through the link.
    const elsewhere = path.join(h.root, 'elsewhere');
    fs.mkdirSync(elsewhere);
    fs.rmSync(dir, { recursive: true });
    fs.symlinkSync(elsewhere, dir);
    expect((await put(daemon, 'stack', YAML)).status).toBe(200);
    expect(fs.lstatSync(dir).isDirectory()).toBe(true);
    expect(fs.lstatSync(dir).mode & 0o777).toBe(0o755);
    expect(fs.readdirSync(elsewhere)).toEqual([]);
    // A directory at the name is replaced too.
    fs.rmSync(path.join(dir, 'stack.yml'));
    fs.mkdirSync(path.join(dir, 'stack.yml', 'sub'), { recursive: true });
    expect((await put(daemon, 'stack', YAML)).status).toBe(200);
    expect(fs.readFileSync(path.join(dir, 'stack.yml'), 'utf8')).toBe(YAML);
  });

  it('keeps the overrides stored last and removes anything else', async () => {
    const h = harness();
    const daemon = await h.start();
    const dir = path.join(h.workspace, '.sandbox', 'compose-overrides');
    const ids = Array.from({ length: SANDBOX_COMPOSE_OVERRIDES_KEPT + 3 }, (_, i) => `stack-${i}`);
    for (const [i, id] of ids.entries()) {
      expect((await put(daemon, id, YAML)).status).toBe(200);
      // Distinct, increasing times: the order of the stores.
      const at = new Date(Date.UTC(2026, 0, 1, 0, 0, i));
      fs.utimesSync(path.join(dir, `${id}.yml`), at, at);
    }
    const kept = fs.readdirSync(dir).sort();
    expect(kept).toEqual(
      ids
        .slice(3)
        .map((id) => `${id}.yml`)
        .sort(),
    );
    // A temporary file a crash left and anything else planted there go with the next store;
    // the oldest override is stored again and stays.
    fs.writeFileSync(path.join(dir, '.writing-0123456789abcdef'), 'partial');
    fs.symlinkSync(h.root, path.join(dir, 'planted'));
    fs.writeFileSync(path.join(dir, 'stack-x.yaml'), 'not ours');
    expect((await put(daemon, 'stack-0', YAML)).status).toBe(200);
    const after = fs.readdirSync(dir);
    expect(after).toHaveLength(SANDBOX_COMPOSE_OVERRIDES_KEPT);
    expect(after).toContain('stack-0.yml');
    expect(after).not.toContain('stack-3.yml');
    expect(after.filter((name) => !/^stack-\d+\.yml$/.test(name))).toEqual([]);
    expect(fs.existsSync(h.root)).toBe(true);
    expect(h.lines.map((line) => line.event)).toContain('compose-overrides-pruned');
  });

  it('is kept across starts', async () => {
    const h = harness();
    const first = await h.start();
    const stored = ((await put(first, 'stack', YAML)).body as ComposeOverrideResult).path;
    await first.shutdown();
    await h.start();
    expect(fs.readFileSync(stored, 'utf8')).toBe(YAML);
  });

  // B2-R5-02: the `static` provider's close and reset.
  it('DELETE /v1/compose-overrides empties the directory and counts the stored overrides', async () => {
    const h = harness();
    const daemon = await h.start();
    const dir = path.join(h.workspace, '.sandbox', 'compose-overrides');
    for (const id of ['stack-a', 'stack-b']) expect((await put(daemon, id, YAML)).status).toBe(200);
    // Anything else there goes too, uncounted; a link is removed, never followed.
    const outside = path.join(h.root, 'outside');
    fs.mkdirSync(outside);
    fs.writeFileSync(path.join(outside, 'kept'), 'x');
    fs.symlinkSync(outside, path.join(dir, 'link.yml'));
    fs.writeFileSync(path.join(dir, '.writing-0123456789abcdef'), 'partial');
    const reply = await call(daemon, 'DELETE', '/v1/compose-overrides');
    expect([reply.status, reply.body]).toEqual([200, { removed: 2 }]);
    expect(fs.readdirSync(dir)).toEqual([]);
    expect(fs.readdirSync(outside)).toEqual(['kept']);
    expect(fs.lstatSync(dir).mode & 0o777).toBe(0o755);
    expect((await call(daemon, 'DELETE', '/v1/compose-overrides')).body).toEqual({ removed: 0 });
    expect(h.events()).toContain('compose-overrides-removed');
    // The parents are checked as for a store.
    fs.chmodSync(h.workspace, 0o777);
    const refused = await call(daemon, 'DELETE', '/v1/compose-overrides');
    expect([refused.status, (refused.body as { error: { code: string } }).error.code]).toEqual([
      500,
      'workspace-unsafe',
    ]);
    fs.chmodSync(h.workspace, 0o755);
  });

  // B2-R6-02: names are read and removed as bytes; decoded, an invalid one names another entry.
  describe('entries whose names aren’t valid UTF-8', () => {
    const setup = async () => {
      const h = harness();
      const daemon = await h.start();
      const dir = path.join(h.workspace, '.sandbox', 'compose-overrides');
      const raw = (...parts: (string | number[])[]) =>
        Buffer.concat([Buffer.from(`${dir}/`), ...parts.map((part) => Buffer.from(part))]);
      return {
        h,
        daemon,
        /** The directory's names as hex, so a bad name can't pass as another. */
        listing: () =>
          fs
            .readdirSync(dir, { encoding: 'buffer' })
            .map((name) => name.toString('hex'))
            .sort(),
        plant: () => {
          fs.writeFileSync(raw([0xff]), 'x');
          // Looks like a stored override, but isn't one: never counted.
          fs.writeFileSync(raw('stack-', [0xfe], '.yml'), 'x');
          fs.mkdirSync(raw('.writing-', [0xc3, 0x28]));
        },
      };
    };
    const hex = (id: string) => Buffer.from(`${id}.yml`).toString('hex');

    it('are pruned by a store, which keeps the override it stored', async () => {
      const { h, daemon, listing, plant } = await setup();
      plant();
      expect((await put(daemon, 'stack-a', YAML)).status).toBe(200);
      expect(listing()).toEqual([hex('stack-a')]);
      expect(h.lines).toContainEqual(
        expect.objectContaining({ event: 'compose-overrides-pruned', removed: 3 }),
      );
    });

    it('are removed by DELETE /v1/compose-overrides, which counts only the stored overrides', async () => {
      const { daemon, listing, plant } = await setup();
      for (const id of ['stack-a', 'stack-b'])
        expect((await put(daemon, id, YAML)).status).toBe(200);
      plant();
      const reply = await call(daemon, 'DELETE', '/v1/compose-overrides');
      expect([reply.status, reply.body]).toEqual([200, { removed: 2 }]);
      expect(listing()).toEqual([]);
    });
  });

  // B2-R5-01: Compose opens the stored path later, so its parents must still be the daemon's.
  it('refuses with 500 workspace-unsafe while /workspace or .sandbox is no longer the daemon’s', async () => {
    const h = harness();
    const daemon = await h.start();
    const state = path.join(h.workspace, '.sandbox');
    const dir = path.join(state, 'compose-overrides');
    const refused = async (reason: string) => {
      const reply = await put(daemon, 'stack', YAML);
      expect([reply.status, reply.body]).toEqual([
        500,
        { error: { code: 'workspace-unsafe', message: `workspace-unsafe: ${reason}` } },
      ]);
      expect(fs.readdirSync(dir)).toEqual([]);
    };
    fs.chmodSync(h.workspace, 0o777);
    await refused(`${h.workspace} has mode 0777, writable by group or others`);
    fs.chmodSync(h.workspace, 0o755);
    fs.chmodSync(state, 0o775);
    await refused(`${state} has mode 0775, writable by group or others`);
    fs.chmodSync(state, 0o755);
    // A .sandbox renamed and replaced by a link to it: refused, not followed or repaired.
    fs.renameSync(state, path.join(h.workspace, 'renamed'));
    fs.symlinkSync(path.join(h.workspace, 'renamed'), state);
    const reply = await put(daemon, 'stack', YAML);
    expect([reply.status, (reply.body as { error: { message: string } }).error.message]).toEqual([
      500,
      `workspace-unsafe: ${state} is a link`,
    ]);
    expect(fs.readdirSync(path.join(h.workspace, 'renamed', 'compose-overrides'))).toEqual([]);
    expect(h.events()).toContain('workspace-unsafe');
    fs.rmSync(state);
    fs.renameSync(path.join(h.workspace, 'renamed'), state);
    expect((await put(daemon, 'stack', YAML)).status).toBe(200);
  });
});
