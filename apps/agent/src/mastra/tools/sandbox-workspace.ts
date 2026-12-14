/**
 * The sandbox's working copy as a Mastra `WorkspaceFilesystem` (the file
 * tools): every call goes to the daemon's file API
 * (protocol 2) through the run's `SandboxSession`, serialized with uploads
 * and syncs of the workspace. Paths are relative to `/workspace`
 * (`<checkout>/<path>`); the root lists the checkouts. Reads keep the
 * checkouts' bound (`MAX_READ_BYTES`).
 *
 * Mirror sync: a mutating call (write, append, delete, copy, move, mkdir,
 * rmdir) marks its checkouts first, also when it fails (it may have
 * half-happened); the Workspace built by `createSandboxWorkspace` syncs the
 * marked checkouts in its after-tool hook, so a tool call that writes
 * several files (`edit_file` reads, then writes) is mirrored once, and a
 * refused sync becomes the tool's error. The daemon's change sets are
 * cumulative since the last upload, so a sync that did not happen is caught
 * up by the next one.
 */
import path from 'node:path';
import {
  DirectoryNotEmptyError,
  DirectoryNotFoundError,
  FileExistsError,
  FileNotFoundError,
  getMimeType,
  IsDirectoryError,
  MastraFilesystem,
  NotDirectoryError,
  PermissionError,
  StaleFileError,
  UnsupportedGrepPatternError,
  Workspace,
  type CopyOptions,
  type FileContent,
  type FileEntry,
  type FileStat,
  type FilesystemGrepOptions,
  type FilesystemGrepResult,
  type ListOptions,
  type ProviderStatus,
  type ReadOptions,
  type RemoveOptions,
  type WalkEntry,
  type WalkOptions,
  type WriteOptions,
} from '@mastra/core/workspace';
import type { ListEntry } from '../../../../sandbox/src/protocol.js';
import {
  SANDBOX_GREP_MAX_CONTEXT_LINES,
  SANDBOX_LIST_MAX_DEPTH,
} from '../../../../sandbox/src/protocol.js';
import { DaemonError } from '../../infrastructure/sandbox/daemon-client.js';
import type { SandboxSession } from '../../infrastructure/sandbox/session.js';
import { beforeWorkspaceToolCall, MAX_READ_BYTES, readToolConfig } from './coding.js';

/** The Mastra workspace tools the sandbox offers on the working copy. */
export const SANDBOX_WORKSPACE_TOOLS = [
  'mastra_workspace_read_file',
  'mastra_workspace_write_file',
  'mastra_workspace_edit_file',
  'mastra_workspace_list_files',
  'mastra_workspace_grep',
  'mastra_workspace_file_stat',
  'mastra_workspace_mkdir',
  'mastra_workspace_delete',
] as const;

/** A path relative to `/workspace` ('' is the root); `..` out of it is refused. */
function normalize(raw: string): string {
  const relative = raw.replace(/\\/g, '/').replace(/^\/+/, '');
  const normalized = path.posix.normalize(relative === '' ? '.' : relative).replace(/\/+$/, '');
  if (normalized === '..' || normalized.startsWith('../'))
    throw new PermissionError(raw, 'access (path is outside the sandbox workspace)');
  return normalized === '.' ? '' : normalized;
}

const slugOf = (normalized: string) => normalized.split('/')[0] ?? '';

/** A daemon refusal as the matching Mastra error. */
function mastraError(error: unknown, raw: string, operation: string, directory = false): unknown {
  if (!(error instanceof DaemonError)) return error;
  const normalized = (() => {
    try {
      return normalize(raw);
    } catch {
      return raw;
    }
  })();
  switch (error.code) {
    case 'no-such-path':
      return directory ? new DirectoryNotFoundError(raw) : new FileNotFoundError(raw);
    case 'refused':
      // Nothing exists at the root but the checkouts (`.gitignore` there is absent, not refused).
      if (!normalized.includes('/') && operation === 'read') return new FileNotFoundError(raw);
      return new PermissionError(raw, `${operation} (${error.message})`);
    case 'permission-denied':
      return new PermissionError(raw, `${operation} (${error.message})`);
    case 'exists':
      return new FileExistsError(raw);
    case 'is-a-directory':
      return new IsDirectoryError(raw);
    case 'not-a-directory':
      return new NotDirectoryError(raw);
    case 'not-empty':
      return new DirectoryNotEmptyError(raw);
    default:
      return error;
  }
}

function toEntry(entry: ListEntry): FileEntry {
  return {
    name: entry.name,
    type: entry.type === 'directory' ? 'directory' : 'file',
    ...(entry.size !== undefined ? { size: entry.size } : {}),
    ...(entry.isSymlink ? { isSymlink: true, symlinkTarget: entry.symlinkTarget } : {}),
  };
}

export class SandboxFilesystem extends MastraFilesystem {
  readonly id: string;
  readonly name = 'SandboxFilesystem';
  readonly provider = 'sandbox';
  status: ProviderStatus = 'pending';
  private readonly dirty = new Set<string>();

  constructor(private readonly session: SandboxSession) {
    super({ name: 'SandboxFilesystem' });
    this.id = 'sandbox-workspace';
  }

  getInstructions(): string {
    return 'The coding sandbox’s working copy. Paths are relative to /workspace: <checkout>/<path>; the root lists the checkouts. Writes are mirrored after each tool call.';
  }

  /** The checkouts written since the last call, for the mirror sync. */
  takeDirty(): string[] {
    const slugs = [...this.dirty];
    this.dirty.clear();
    return slugs;
  }

  private mark(...normalized: string[]): void {
    for (const entry of normalized) {
      const slug = slugOf(entry);
      if (slug !== '' && this.session.isCheckout(slug)) this.dirty.add(slug);
    }
  }

  async readFile(raw: string, options?: ReadOptions): Promise<string | Buffer> {
    await this.ensureReady();
    const target = normalize(raw);
    const info = await this.stat(raw);
    if (info.type === 'directory') throw new IsDirectoryError(raw);
    if (info.size > MAX_READ_BYTES)
      throw new Error(
        `${raw} has ${info.size} bytes, above the ${MAX_READ_BYTES} byte read limit; search it with grep or read it with a command`,
      );
    const { content } = await this.session
      .files((client, signal) => client.readFile(target, signal))
      .catch((error: unknown) => {
        throw mastraError(error, raw, 'read');
      });
    return options?.encoding ? content.toString(options.encoding) : content;
  }

  private async write(
    raw: string,
    content: FileContent,
    options: WriteOptions & { append?: boolean },
  ): Promise<void> {
    await this.ensureReady();
    const target = normalize(raw);
    this.mark(target);
    try {
      await this.session.files((client, signal) =>
        client.writeFile(
          target,
          typeof content === 'string' ? content : Buffer.from(content),
          {
            overwrite: options.overwrite ?? true,
            parents: options.recursive ?? true,
            ...(options.append ? { append: true } : {}),
            ...(options.expectedMtime ? { expectedMtimeMs: options.expectedMtime.getTime() } : {}),
          },
          signal,
        ),
      );
    } catch (error) {
      if (error instanceof DaemonError && error.code === 'stale' && options.expectedMtime) {
        const actual = await this.stat(raw).catch(() => null);
        throw new StaleFileError(raw, options.expectedMtime, actual?.modifiedAt ?? new Date(0));
      }
      throw mastraError(error, raw, 'write', options.recursive === false);
    }
  }

  writeFile(raw: string, content: FileContent, options: WriteOptions = {}): Promise<void> {
    return this.write(raw, content, options);
  }

  appendFile(raw: string, content: FileContent): Promise<void> {
    return this.write(raw, content, { append: true });
  }

  async deleteFile(raw: string, options: RemoveOptions = {}): Promise<void> {
    await this.ensureReady();
    const target = normalize(raw);
    this.mark(target);
    await this.session
      .files((client, signal) =>
        client.remove({ path: target, directory: false, force: options.force ?? false }, signal),
      )
      .catch((error: unknown) => {
        throw mastraError(error, raw, 'delete');
      });
  }

  async rmdir(raw: string, options: RemoveOptions = {}): Promise<void> {
    await this.ensureReady();
    const target = normalize(raw);
    this.mark(target);
    await this.session
      .files((client, signal) =>
        client.remove(
          {
            path: target,
            directory: true,
            recursive: options.recursive ?? false,
            force: options.force ?? false,
          },
          signal,
        ),
      )
      .catch((error: unknown) => {
        throw mastraError(error, raw, 'delete', true);
      });
  }

  async copyFile(src: string, dest: string, options: CopyOptions = {}): Promise<void> {
    await this.ensureReady();
    const from = normalize(src);
    const to = normalize(dest);
    this.mark(to);
    await this.session
      .files((client, signal) =>
        client.copy(
          {
            from,
            to,
            overwrite: options.overwrite ?? true,
            recursive: options.recursive ?? false,
          },
          signal,
        ),
      )
      .catch((error: unknown) => {
        throw mastraError(error, src, 'copy');
      });
  }

  async moveFile(src: string, dest: string, options: CopyOptions = {}): Promise<void> {
    await this.ensureReady();
    const from = normalize(src);
    const to = normalize(dest);
    this.mark(from, to);
    await this.session
      .files((client, signal) =>
        client.move({ from, to, overwrite: options.overwrite ?? true }, signal),
      )
      .catch((error: unknown) => {
        throw mastraError(error, src, 'move');
      });
  }

  async mkdir(raw: string, options: { recursive?: boolean } = {}): Promise<void> {
    await this.ensureReady();
    const target = normalize(raw);
    this.mark(target);
    await this.session
      .files((client, signal) =>
        client.mkdir({ path: target, recursive: options.recursive ?? true }, signal),
      )
      .catch((error: unknown) => {
        throw mastraError(error, raw, 'mkdir', true);
      });
  }

  private async list(
    target: string,
    depth: number,
    options: { hidden?: boolean; gitignores?: boolean; skip?: string[] },
    raw: string,
  ): Promise<ListEntry[]> {
    const bounded = Math.max(1, Math.min(depth, SANDBOX_LIST_MAX_DEPTH));
    const entries = await this.session
      .files((client, signal) =>
        client.listFiles(target, { ...options, depth: target === '' ? 1 : bounded }, signal),
      )
      .catch((error: unknown) => {
        throw mastraError(error, raw, 'read', true);
      });
    if (target !== '' || bounded === 1) return entries;
    // The root answers the checkouts only: each one is listed below it.
    const all: ListEntry[] = [];
    for (const checkout of entries) {
      all.push(checkout);
      if (checkout.type !== 'directory') continue;
      for (const entry of await this.list(checkout.name, bounded - 1, options, raw))
        all.push({ ...entry, path: `${checkout.name}/${entry.path}` });
    }
    return all;
  }

  async readdir(raw: string, options: ListOptions = {}): Promise<FileEntry[]> {
    await this.ensureReady();
    const target = normalize(raw);
    const depth = options.recursive ? (options.maxDepth ?? SANDBOX_LIST_MAX_DEPTH) : 1;
    const extensions =
      options.extension === undefined
        ? null
        : (Array.isArray(options.extension) ? options.extension : [options.extension]).map((ext) =>
            ext.startsWith('.') ? ext : `.${ext}`,
          );
    return (await this.list(target, depth, { hidden: true }, raw))
      .filter(
        (entry) =>
          extensions === null ||
          entry.type === 'directory' ||
          extensions.includes(path.posix.extname(entry.name)),
      )
      .map((entry) => ({ ...toEntry(entry), name: options.recursive ? entry.path : entry.name }));
  }

  async walk(raw: string, options: WalkOptions = {}): Promise<WalkEntry[]> {
    await this.ensureReady();
    const target = normalize(raw);
    const entries = await this.list(
      target,
      options.maxDepth ?? SANDBOX_LIST_MAX_DEPTH,
      {
        hidden: options.includeHidden ?? false,
        gitignores: options.includeGitignoreFiles ?? false,
        skip: options.skipDirectoryNames,
      },
      raw,
    );
    return entries.map((entry) => ({ ...toEntry(entry), path: entry.path }));
  }

  async grep(options: FilesystemGrepOptions): Promise<FilesystemGrepResult[]> {
    await this.ensureReady();
    const target = normalize(options.path);
    const roots =
      target === ''
        ? (await this.list('', 1, { hidden: false }, options.path))
            .filter((entry) => entry.type === 'directory')
            .map((entry) => entry.name)
        : [target];
    const results: FilesystemGrepResult[] = [];
    for (const root of roots) {
      const answer = await this.session
        .files((client, signal) =>
          client.grep(
            {
              pattern: options.pattern,
              path: root,
              caseSensitive: options.caseSensitive,
              includeHidden: options.includeHidden,
              ...(options.maxCountPerFile !== undefined
                ? { maxCountPerFile: options.maxCountPerFile }
                : {}),
              ...(options.maxTotalMatches !== undefined
                ? { maxTotalMatches: options.maxTotalMatches }
                : {}),
              contextLines: Math.min(options.contextLines ?? 0, SANDBOX_GREP_MAX_CONTEXT_LINES),
              skipDirectoryNames: ['node_modules'],
            },
            signal,
          ),
        )
        .catch((error: unknown) => {
          if (error instanceof DaemonError && error.code === 'invalid-pattern')
            throw new UnsupportedGrepPatternError(options.pattern, error.message);
          throw mastraError(error, options.path, 'read', true);
        });
      const prefix = target === '' ? `${root}/` : '';
      for (const file of answer.files)
        results.push({ path: `${prefix}${file.path}`, matches: file.matches });
    }
    return results;
  }

  private async statInfo(raw: string) {
    await this.ensureReady();
    const target = normalize(raw);
    const info = await this.session
      .files((client, signal) => client.stat(target, signal))
      .catch((error: unknown) => {
        throw mastraError(error, raw, 'read');
      });
    return { target, info };
  }

  async realpath(raw: string): Promise<string> {
    return (await this.statInfo(raw)).info.realPath;
  }

  async exists(raw: string): Promise<boolean> {
    try {
      await this.stat(raw);
      return true;
    } catch (error) {
      if (error instanceof FileNotFoundError || error instanceof DirectoryNotFoundError)
        return false;
      throw error;
    }
  }

  async stat(raw: string): Promise<FileStat> {
    const { target, info } = await this.statInfo(raw);
    const isFile = info.type !== 'directory';
    return {
      name: info.name,
      path: target,
      type: isFile ? 'file' : 'directory',
      size: info.size,
      createdAt: new Date(info.birthtimeMs),
      modifiedAt: new Date(info.mtimeMs),
      ...(isFile ? { mimeType: getMimeType(info.name) } : {}),
    };
  }
}

const WRITE_LOCK_TIMEOUT_MS = 300_000;

/**
 * The Mastra Workspace on the sandbox's working copy with the given tools
 * (default `SANDBOX_WORKSPACE_TOOLS`): after every tool call the checkouts
 * it wrote are synced to the mirror, then the run's guard runs. A refused
 * sync fails the tool call with the refusal (what to do next).
 */
export function createSandboxWorkspace(
  session: SandboxSession,
  options: {
    id: string;
    /** The run's guard; called before and after every tool call. */
    authorize(): Promise<void>;
    tools?: readonly string[];
  },
): { workspace: Workspace; filesystem: SandboxFilesystem } {
  const filesystem = new SandboxFilesystem(session);
  const tools = options.tools ?? SANDBOX_WORKSPACE_TOOLS;
  const workspace = new Workspace({
    id: options.id,
    filesystem,
    tools: {
      enabled: false,
      ...Object.fromEntries(tools.map((name) => [name, { enabled: true }])),
      ...readToolConfig((name) => tools.includes(name)),
      writeLockTimeoutMs: WRITE_LOCK_TIMEOUT_MS,
      hooks: {
        beforeToolCall: beforeWorkspaceToolCall(() => options.authorize()),
        afterToolCall: async () => {
          const slugs = filesystem.takeDirty();
          if (slugs.length > 0) await session.syncMirror(slugs, { singleWalk: true });
          await options.authorize();
        },
      },
    },
  });
  return { workspace, filesystem };
}
