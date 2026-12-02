/**
 * B2-R5-01: before it listens, the daemon makes the claim's root and its own
 * directories (`.sandbox`, `compose-overrides`, `.media`) its own, 0755, and
 * verifies the path to the Compose overrides; a claim it can't make safe
 * ends the start with `workspace-unsafe: …` in the termination message. The
 * daemon here runs as the test's user, so "another uid" is simulated by
 * making the daemon believe it runs as one; the image contract test (check
 * 9b) does the same as root with a claim root uid 1000 could write.
 */
import fs from 'node:fs';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanupHarnesses, harness } from './helpers.js';

afterEach(async () => {
  vi.restoreAllMocks();
  await cleanupHarnesses();
});

const mode = (target: string) => fs.lstatSync(target).mode & 0o7777;
const ownUid = process.geteuid?.() ?? -1;
/** As root the daemon can take any root over; these refusals need another account. */
const asRoot = ownUid === 0;

describe('the claim root and the daemon’s directories', () => {
  it('makes a root others could write the daemon’s 0755 before it listens, and its own directories too', async () => {
    const h = harness();
    const state = path.join(h.workspace, '.sandbox');
    const overrides = path.join(state, 'compose-overrides');
    // As a provisioner may hand it over, with a previous start's directories opened up.
    fs.mkdirSync(overrides, { recursive: true });
    fs.mkdirSync(path.join(h.workspace, '.media'));
    for (const dir of [state, overrides, path.join(h.workspace, '.media')])
      fs.chmodSync(dir, 0o777);
    fs.chmodSync(h.workspace, 0o2777);
    await h.start();
    expect(mode(h.workspace)).toBe(0o755);
    for (const dir of [state, overrides, path.join(h.workspace, '.media')])
      expect([dir, mode(dir)]).toEqual([dir, 0o755]);
    const events = h.events();
    expect(events.indexOf('workspace-prepared')).toBeGreaterThan(-1);
    expect(events.indexOf('workspace-prepared')).toBeLessThan(events.indexOf('listening'));
    expect(events).not.toContain('workspace-unsafe');
  });

  it('replaces a .sandbox that is a link with a directory of its own, never following it', async () => {
    const h = harness();
    await (await h.start()).shutdown();
    const state = path.join(h.workspace, '.sandbox');
    const planted = path.join(h.root, 'planted');
    fs.renameSync(state, planted);
    fs.symlinkSync(planted, state);
    await h.start();
    expect(fs.lstatSync(state).isDirectory()).toBe(true);
    expect(mode(state)).toBe(0o755);
    expect(fs.lstatSync(path.join(state, 'compose-overrides')).isDirectory()).toBe(true);
  });

  it.skipIf(asRoot)(
    'refuses to start on a root it can’t take over: termination message, no dockerd, never listens',
    async () => {
      const h = harness();
      fs.mkdirSync(h.workspace);
      fs.chmodSync(h.workspace, 0o777);
      // The daemon "runs as" another uid: the test's user can't hand the root to it.
      vi.spyOn(process, 'geteuid').mockReturnValue(ownUid + 1);
      await expect(h.start()).rejects.toThrow(
        `workspace-unsafe: ${h.workspace} belongs to uid ${ownUid} and the daemon (uid ${ownUid + 1}) can't take it over (EPERM)`,
      );
      expect(fs.readFileSync(h.terminationLog, 'utf8')).toBe(
        `workspace-unsafe: ${h.workspace} belongs to uid ${ownUid} and the daemon (uid ${ownUid + 1}) can't take it over (EPERM)`,
      );
      expect(h.events()).toEqual(['workspace-unsafe']);
      expect(h.starts()).toEqual([]);
      expect(fs.existsSync(path.join(h.workspace, '.sandbox'))).toBe(false);
    },
  );

  /** The error a root-squashed volume answers a change of owner or mode with. */
  const refused = (syscall: string) => () => {
    throw Object.assign(new Error(`EPERM: operation not permitted, ${syscall}`), {
      code: 'EPERM',
      errno: -1,
      syscall,
    });
  };

  /** A start that ends before dockerd and before it listens, with `message` as the termination message. */
  async function expectUnsafeStart(h: ReturnType<typeof harness>, message: string) {
    await expect(h.start()).rejects.toThrow(message);
    expect(fs.readFileSync(h.terminationLog, 'utf8')).toBe(message);
    expect(h.events()).toEqual(['workspace-unsafe']);
    expect(h.starts()).toEqual([]);
  }

  it('ends the start with workspace-unsafe when the root is the daemon’s but its mode can’t be set (B2-R6-01)', async () => {
    const h = harness();
    fs.mkdirSync(h.workspace);
    fs.chmodSync(h.workspace, 0o777);
    // A root-squashed volume whose root is the daemon's already: no fchown, a refused fchmod.
    const fchown = vi.spyOn(fs, 'fchownSync');
    vi.spyOn(fs, 'fchmodSync').mockImplementation(refused('fchmod'));
    await expectUnsafeStart(
      h,
      `workspace-unsafe: ${h.workspace} has mode 0777 and the daemon (uid ${ownUid}) can't make it 0755 (EPERM)`,
    );
    expect(fchown).not.toHaveBeenCalled();
    expect(fs.existsSync(path.join(h.workspace, '.sandbox'))).toBe(false);
  });

  it('ends the start with workspace-unsafe when the root’s owner can’t be set (B2-R6-01)', async () => {
    const h = harness();
    fs.mkdirSync(h.workspace);
    // Another daemon uid, so the root needs an owner change; the volume refuses it, as for root too.
    vi.spyOn(process, 'geteuid').mockReturnValue(ownUid + 1);
    vi.spyOn(fs, 'fchownSync').mockImplementation(refused('fchown'));
    const fchmod = vi.spyOn(fs, 'fchmodSync');
    await expectUnsafeStart(
      h,
      `workspace-unsafe: ${h.workspace} belongs to uid ${ownUid} and the daemon (uid ${ownUid + 1}) can't take it over (EPERM)`,
    );
    expect(fchmod).not.toHaveBeenCalled();
    expect(fs.existsSync(path.join(h.workspace, '.sandbox'))).toBe(false);
  });

  it.each(['.sandbox', '.sandbox/staging', '.sandbox/compose-overrides', '.media'])(
    'ends the start with workspace-unsafe when the mode of %s can’t be set (B2-R6-01)',
    async (name) => {
      const h = harness();
      const dir = path.join(h.workspace, name);
      fs.mkdirSync(dir, { recursive: true });
      fs.chmodSync(dir, 0o777);
      fs.writeFileSync(path.join(dir, 'kept'), '');
      const chmod = fs.chmodSync.bind(fs);
      vi.spyOn(fs, 'chmodSync').mockImplementation((target, to) => {
        if (target === dir) refused('chmod')();
        chmod(target, to);
      });
      await expectUnsafeStart(
        h,
        `workspace-unsafe: ${dir} has mode 0777 and the daemon (uid ${ownUid}) can't make it 0755 (EPERM)`,
      );
      // Not even staging, emptied at a start, is emptied when it couldn't be made the daemon's.
      expect(fs.existsSync(path.join(dir, 'kept'))).toBe(true);
    },
  );

  it('refuses to start on a root that is a link', async () => {
    const h = harness();
    const real = path.join(h.root, 'real-workspace');
    fs.mkdirSync(real);
    fs.symlinkSync(real, h.workspace);
    await expect(h.start()).rejects.toThrow(
      // O_DIRECTORY | O_NOFOLLOW on a link: Linux answers ENOTDIR.
      `workspace-unsafe: ${h.workspace} is not a real directory (ENOTDIR)`,
    );
    expect(fs.readFileSync(h.terminationLog, 'utf8')).toMatch(/^workspace-unsafe: /);
    expect(h.events()).not.toContain('listening');
    expect(fs.readdirSync(real)).toEqual([]);
  });

  it('refuses to start on a .sandbox of another uid: its contents can’t be trusted', async () => {
    const h = harness();
    await (await h.start()).shutdown();
    // The daemon "runs as" another uid that the root was handed to (as root
    // would do); `.sandbox` still belongs to the test's user, as one a
    // command made in a root it could write would belong to uid 1000.
    vi.spyOn(process, 'geteuid').mockReturnValue(ownUid + 1);
    vi.spyOn(fs, 'fchownSync').mockImplementation(() => undefined);
    const state = path.join(h.workspace, '.sandbox');
    await expect(h.start()).rejects.toThrow(
      `workspace-unsafe: ${state} belongs to uid ${ownUid}, not the daemon's uid ${ownUid + 1}`,
    );
    expect(fs.readFileSync(h.terminationLog, 'utf8')).toMatch(/^workspace-unsafe: /);
    expect(h.events().slice(-1)).toEqual(['workspace-unsafe']);
    expect(h.events().filter((event) => event === 'listening')).toHaveLength(1);
  });
});
