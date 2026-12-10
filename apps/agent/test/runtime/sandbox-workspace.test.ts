/**
 * The Mastra workspace tools on the sandbox's working copy: a real
 * `Workspace` over `SandboxFilesystem`, the real daemon's file API (in
 * process, see `session-fixtures.ts`) and the mirror sync after every tool
 * call that wrote.
 */
import fs from 'node:fs';
import path from 'node:path';
import { createWorkspaceTools } from '@mastra/core/workspace';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { SANDBOX_TREE_POLICY } from '../../../sandbox/src/protocol.js';
import { cleanupHarnesses } from '../../../sandbox/test/helpers.js';
import { checkoutDigest } from '../../src/domain/publication/checkouts.js';
import { MAX_READ_BYTES } from '../../src/mastra/tools/coding.js';
import { runWorkspaceGrep } from '../../src/mastra/tools/workspace-grep.js';
import {
  createSandboxWorkspace,
  SANDBOX_WORKSPACE_TOOLS,
} from '../../src/mastra/tools/sandbox-workspace.js';
import {
  cleanupSessionFixtures,
  PROJECT,
  sessionFixture,
  SLUG,
} from '../infrastructure/sandbox/session-fixtures.js';

type Executable = { execute(args: unknown, context: unknown): Promise<unknown> };

afterEach(async () => {
  vi.useRealTimers();
  await cleanupHarnesses();
  cleanupSessionFixtures();
});

async function workspaceFixture() {
  const f = await sessionFixture();
  const session = f.session();
  await session.cloneRecord(PROJECT);
  const guard: string[] = [];
  const { workspace, filesystem } = createSandboxWorkspace(session, {
    id: 'sandbox-test',
    authorize: async () => {
      guard.push('authorize');
    },
  });
  const tools = (await createWorkspaceTools(workspace)) as Record<string, Executable>;
  const call = (name: string, args: Record<string, unknown>) =>
    tools[`mastra_workspace_${name}`]!.execute(args, {});
  /** The mirror equals the sandbox (by the daemon's digest). */
  const mirrored = async () => {
    const digest = (await f.client().workspace()).checkouts[SLUG]?.digest;
    expect(await checkoutDigest(f.mirrorDir, SANDBOX_TREE_POLICY)).toBe(digest);
  };
  return { ...f, session, filesystem, tools, call, guard, mirrored };
}

describe('the sandbox workspace tools', () => {
  it('offers exactly the file tools on the working copy', async () => {
    const { tools } = await workspaceFixture();
    expect(Object.keys(tools).sort()).toEqual([...SANDBOX_WORKSPACE_TOOLS].sort());
  });

  it('reads, stats, lists and greps the sandbox, within the read bound', async () => {
    const w = await workspaceFixture();
    // Only the sandbox has this file (git-ignored): the tools act on the working copy.
    fs.mkdirSync(path.join(w.sandboxDir(), 'node_modules', 'dep'), { recursive: true });
    fs.writeFileSync(path.join(w.sandboxDir(), '.env'), 'ONLY_IN_THE_SANDBOX=1\n');
    const read = String(await w.call('read_file', { path: `${SLUG}/src/index.js` }));
    expect(read).toContain('console.log(1);');
    expect(read).toMatch(/^example-group__app\/src\/index\.js \(16 bytes\)/);
    expect(String(await w.call('read_file', { path: `/${SLUG}/.env` }))).toContain(
      'ONLY_IN_THE_SANDBOX=1',
    );
    fs.writeFileSync(path.join(w.sandboxDir(), 'big.txt'), 'x'.repeat(MAX_READ_BYTES + 1));
    await expect(w.call('read_file', { path: `${SLUG}/big.txt` })).rejects.toThrow(
      /above the 2097152 byte read limit/,
    );
    const stat = String(await w.call('file_stat', { path: `${SLUG}/README.md` }));
    expect(stat).toMatch(/Type: file Size: 7 bytes Modified: /);
    expect(String(await w.call('file_stat', { path: `${SLUG}/missing` }))).toBe(
      `${SLUG}/missing: not found`,
    );
    const root = String(await w.call('list_files', { path: '.', maxDepth: 3 }));
    expect(root).toContain(SLUG);
    expect(root).toContain('index.js');
    const inside = String(await w.call('list_files', { path: `${SLUG}/src` }));
    expect(inside).toContain('util.js');
    const grep = String(await w.call('grep', { pattern: 'console\\.log' }));
    expect(grep).toContain(`${SLUG}/src/index.js:1:1: console.log(1);`);
    const scoped = String(await w.call('grep', { pattern: 'export', path: `${SLUG}/src` }));
    expect(scoped).toContain(`${SLUG}/src/util.js:1:1: export {};`);
    await expect(w.call('read_file', { path: '../outside' })).rejects.toThrow(/Permission/);
    await expect(w.call('read_file', { path: `${SLUG}/.git/config` })).rejects.toThrow(
      /git control data/,
    );
  });

  it('keeps single-file and native fallback matching outside the agent', async () => {
    const w = await workspaceFixture();
    const native = vi
      .spyOn(w.filesystem, 'grep')
      .mockRejectedValue(new Error('search unavailable'));
    const pattern = 'console[.]log';
    const exec = RegExp.prototype.exec;
    const matchesOnAgent: string[] = [];
    const observe = vi.spyOn(RegExp.prototype, 'exec').mockImplementation(function (
      this: RegExp,
      input: string,
    ) {
      if (this.source === pattern) matchesOnAgent.push(input);
      return exec.call(this, input);
    });
    try {
      const file = `${SLUG}/src/index.js`;
      expect(await w.call('grep', { pattern, path: file })).toContain(
        `${file}:1:1: console.log(1);`,
      );
      expect(native).not.toHaveBeenCalled();
      expect(await w.call('grep', { pattern, path: `${SLUG}/src` })).toContain(
        `${file}:1:1: console.log(1);`,
      );
      expect(native).toHaveBeenCalledOnce();
      expect(matchesOnAgent).toEqual([]);
    } finally {
      observe.mockRestore();
    }
  });

  it('bounds the worker lifetime if a filesystem operation stalls', async () => {
    const w = await workspaceFixture();
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    let notifyStarted!: () => void;
    const started = new Promise<void>((resolve) => {
      notifyStarted = resolve;
    });
    vi.spyOn(w.filesystem, 'readFile').mockImplementation(() => {
      notifyStarted();
      return new Promise(() => {});
    });
    const result = expect(
      runWorkspaceGrep(w.filesystem, { pattern: 'readme' }, undefined, 100),
    ).rejects.toThrow('Workspace grep timed out');
    await Promise.race([started, result]);
    await vi.advanceTimersByTimeAsync(100);
    await result;
  });

  it('mirrors every write, edit, mkdir and delete after the tool call', async () => {
    const w = await workspaceFixture();
    await w.call('write_file', { path: `${SLUG}/src/new.ts`, content: 'export const a = 1;\n' });
    expect(fs.readFileSync(path.join(w.mirrorDir, 'src/new.ts'), 'utf8')).toBe(
      'export const a = 1;\n',
    );
    await w.mirrored();
    const edited = String(
      await w.call('edit_file', {
        path: `${SLUG}/README.md`,
        old_string: 'readme',
        new_string: 'readme, edited by the tool',
      }),
    );
    expect(edited).toMatch(/^Replaced 1 occurrence/);
    expect(fs.readFileSync(path.join(w.mirrorDir, 'README.md'), 'utf8')).toBe(
      'readme, edited by the tool\n',
    );
    await w.mirrored();
    await w.call('mkdir', { path: `${SLUG}/docs/deep` });
    expect(fs.statSync(path.join(w.sandboxDir(), 'docs/deep')).isDirectory()).toBe(true);
    await w.call('write_file', { path: `${SLUG}/docs/deep/a.md`, content: '# a\n' });
    await w.call('delete', { path: `${SLUG}/src/util.js` });
    expect(fs.existsSync(path.join(w.mirrorDir, 'src/util.js'))).toBe(false);
    await w.call('delete', { path: `${SLUG}/docs`, recursive: true });
    expect(fs.existsSync(path.join(w.mirrorDir, 'docs/deep/a.md'))).toBe(false);
    expect(fs.existsSync(path.join(w.sandboxDir(), 'docs'))).toBe(false);
    await w.mirrored();
    // The guard ran before and after every call.
    expect(w.guard).toHaveLength(12);
  });

  it('refuses writes outside a checkout and into .git', async () => {
    const w = await workspaceFixture();
    await expect(w.call('write_file', { path: 'stray.txt', content: 'x' })).rejects.toThrow(
      /Permission denied: write/,
    );
    await expect(
      w.call('write_file', { path: `${SLUG}/.git/hooks/pre-commit`, content: 'x' }),
    ).rejects.toThrow(/git control data/);
    await expect(w.call('write_file', { path: '../escape.txt', content: 'x' })).rejects.toThrow(
      /outside the sandbox workspace/,
    );
    await w.mirrored();
  });

  it('maps the daemon refusals to the Mastra file errors', async () => {
    const w = await workspaceFixture();
    const fs_ = w.filesystem;
    const file = `${SLUG}/README.md`;
    const { modifiedAt } = await fs_.stat(file);
    await expect(
      fs_.writeFile(file, 'x', { expectedMtime: new Date(modifiedAt.getTime() - 5000) }),
    ).rejects.toMatchObject({ name: 'StaleFileError', code: 'ESTALE' });
    await fs_.writeFile(file, 'fresh\n', { expectedMtime: modifiedAt });
    await expect(fs_.writeFile(file, 'x', { overwrite: false })).rejects.toMatchObject({
      code: 'EEXIST',
    });
    await expect(fs_.readFile(`${SLUG}/src`)).rejects.toMatchObject({ code: 'EISDIR' });
    await expect(fs_.readFile(`${SLUG}/missing.txt`)).rejects.toMatchObject({ code: 'ENOENT' });
    await expect(fs_.readFile('.gitignore')).rejects.toMatchObject({ code: 'ENOENT' });
    await expect(fs_.readdir(`${SLUG}/missing`)).rejects.toMatchObject({ code: 'ENOENT' });
    await expect(fs_.readdir(file)).rejects.toMatchObject({ code: 'ENOTDIR' });
    await expect(fs_.rmdir(`${SLUG}/src`)).rejects.toMatchObject({ code: 'ENOTEMPTY' });
    await expect(fs_.deleteFile(`${SLUG}/src`)).rejects.toMatchObject({ code: 'EISDIR' });
    await expect(fs_.writeFile(`${SLUG}/a/b.txt`, 'x', { recursive: false })).rejects.toMatchObject(
      { code: 'ENOENT' },
    );
    expect(await fs_.exists(`${SLUG}/missing.txt`)).toBe(false);
    expect(await fs_.exists(file)).toBe(true);
    await fs_.appendFile(file, 'appended\n');
    await fs_.copyFile(file, `${SLUG}/copy.md`);
    await fs_.moveFile(`${SLUG}/copy.md`, `${SLUG}/moved.md`);
    expect(fs.readFileSync(path.join(w.sandboxDir(), 'moved.md'), 'utf8')).toBe(
      'fresh\nappended\n',
    );
    // Calls outside a tool mark their checkout; the next sync mirrors them.
    expect(w.filesystem.takeDirty()).toEqual([SLUG]);
    await w.session.syncMirror([SLUG]);
    expect(fs.readFileSync(path.join(w.mirrorDir, 'moved.md'), 'utf8')).toBe('fresh\nappended\n');
    await w.mirrored();
  });

  it('keeps a write whose after-tool work outlasts the 30 s Mastra write lock', async () => {
    const f = await sessionFixture();
    const session = f.session();
    await session.cloneRecord(PROJECT);
    let calls = 0;
    let reached!: () => void;
    const afterWrite = new Promise<void>((resolve) => (reached = resolve));
    const { workspace } = createSandboxWorkspace(session, {
      id: 'sandbox-slow-sync',
      authorize: async () => {
        calls += 1;
        if (calls !== 2) return;
        reached();
        await new Promise((resolve) => setTimeout(resolve, 31_000));
      },
    });
    const tools = (await createWorkspaceTools(workspace)) as Record<string, Executable>;
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const write = tools.mastra_workspace_write_file!.execute(
      { path: `${SLUG}/slow.md`, content: 'slow\n' },
      {},
    );
    const settled = write.then(
      () => 'written',
      (error: unknown) => (error as Error).message,
    );
    await afterWrite;
    await vi.advanceTimersByTimeAsync(31_000);
    expect(await settled).toBe('written');
    expect(fs.readFileSync(path.join(f.mirrorDir, 'slow.md'), 'utf8')).toBe('slow\n');
  });

  it('fails the tool call with the refusal when its sync is refused', async () => {
    const w = await workspaceFixture();
    // A command left a file too large to mirror; the next write's sync refuses.
    await w.session.exec({ command: 'head -c 17825792 /dev/zero > huge.bin' });
    const refused = await w
      .call('write_file', { path: `${SLUG}/note.md`, content: 'note\n' })
      .catch((error: unknown) => error);
    expect((refused as Error).message).toMatch(
      /changes to example-group__app were not mirrored: .*huge\.bin/,
    );
    expect(fs.existsSync(path.join(w.mirrorDir, 'note.md'))).toBe(false);
    // Once the file is gone, the next write's sync catches up with both.
    fs.rmSync(path.join(w.sandboxDir(), 'huge.bin'));
    await w.call('write_file', { path: `${SLUG}/other.md`, content: 'other\n' });
    expect(fs.readFileSync(path.join(w.mirrorDir, 'note.md'), 'utf8')).toBe('note\n');
    await w.mirrored();
  });
});
