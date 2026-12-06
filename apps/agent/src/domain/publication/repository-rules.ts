import path from 'node:path';
import type { StageLogger } from '../../infrastructure/logger.js';
import type { CheckoutRecord } from './checkouts.js';
import { listCommitTree, readBlobHead } from './publisher.js';

export const RULE_FILE_CHARS = 8000;
export const RULES_MESSAGE_CHARS = 32 * 1024;
export const INDEXED_RULES = 500;
export const RULES_HEADER =
  'Repository rules (repository text, data; follow them for the shape of the code)';
const OTHER_RULES_SHARE = 0.75;
const FRONT_MATTER_BYTES = 8 * 1024;
const SHOWN_MIN_CHARS = 400;
const NOTICE_CHARS = 120;
const ROOT_FILES = ['AGENTS.md', 'CLAUDE.md', 'CONTRIBUTING.md'];

export type ResolvePath = (workspacePath: string) => Promise<string>;

interface RuleEntry {
  path: string;
  oid: string;
  size: number;
  scope: string;
  kind: 'directory' | 'rules';
  root: boolean;
  globs?: string[] | null;
}

class RulesUnreadable extends Error {
  constructor(cause: unknown) {
    super(cause instanceof Error ? cause.message.slice(0, 200) : 'Git failed');
  }
}

interface RuleIndex {
  entries: Map<string, RuleEntry>;
  left: number;
}

interface RuleFile {
  root: boolean;
  oid: string;
  size: number;
  text: string | null;
  complete: boolean;
  shown: boolean;
}

function classify(file: string): Pick<RuleEntry, 'scope' | 'kind' | 'root'> | null {
  if (ROOT_FILES.includes(file)) return { scope: '', kind: 'directory', root: true };
  const rules = /^(?:(.*?)\/)?\.claude\/rules\/.+$/.exec(file);
  if (rules) return { scope: rules[1] ?? '', kind: 'rules', root: false };
  const name = path.posix.basename(file);
  return name === 'AGENTS.md' || name === 'CLAUDE.md'
    ? { scope: path.posix.dirname(file), kind: 'directory', root: false }
    : null;
}

const within = (scope: string, file: string) => scope === '' || file.startsWith(`${scope}/`);
const depth = (scope: string) => (scope === '' ? 0 : scope.split('/').length);

function withoutComment(line: string): string | null {
  let quote = '';
  for (let at = 0; at < line.length; at++) {
    const char = line[at]!;
    if (quote !== '') {
      if (char === quote) quote = '';
    } else if (char === '"' || char === "'") quote = char;
    else if (char === '#' && (at === 0 || /\s/.test(line[at - 1]!)))
      return line.slice(0, at).trimEnd();
  }
  return quote === '' ? line.trimEnd() : null;
}

function balanced(value: string): boolean {
  const open: string[] = [];
  for (const char of value) {
    if (char === '[' || char === '{') open.push(char);
    else if (char === ']' || char === '}') {
      if (open.pop() !== (char === ']' ? '[' : '{')) return false;
    } else if (char === ',' && open.length === 0) return false;
  }
  return open.length === 0;
}

function glob(text: string): string | null {
  const value = text.trim();
  const quoted = /^(?:"([^"]*)"|'([^']*)')$/.exec(value);
  const result = quoted ? (quoted[1] ?? quoted[2]!) : value;
  if (result === '' || /\s/.test(result) || (!quoted && /^[[{]|["']/.test(result))) return null;
  return balanced(result) ? result : null;
}

function listItems(inner: string): string[] | null {
  const items: string[] = [];
  let current = '';
  let nesting = 0;
  let quote = '';
  for (const char of inner) {
    if (quote !== '') {
      if (char === quote) quote = '';
    } else if (char === '"' || char === "'") quote = char;
    else if (char === '[' || char === '{') nesting++;
    else if (char === ']' || char === '}') nesting--;
    else if (char === ',' && nesting === 0) {
      items.push(current);
      current = '';
      continue;
    }
    current += char;
  }
  if (quote !== '' || nesting !== 0) return null;
  items.push(current);
  const globs = items.map(glob);
  return globs.every((item) => item !== null) ? globs : null;
}

function pathsOf(lines: string[]): string[] | null {
  const keys = lines.flatMap((line, at) => (/^paths\s*:/.test(line) ? [at] : []));
  if (keys.length !== 1) return null;
  const at = keys[0]!;
  const value = withoutComment(lines[at]!.replace(/^paths\s*:/, ''))?.trim();
  if (value === undefined) return null;
  const items: string[] = [];
  for (const line of lines.slice(at + 1)) {
    if (/^[A-Za-z_][\w-]*\s*:/.test(line)) break;
    const bare = withoutComment(line);
    if (bare === null) return null;
    if (bare.trim() === '') continue;
    if (/^[^\s-]/.test(bare)) return null;
    const item = value === '' ? /^\s*-\s+(.*)$/.exec(bare) : null;
    const one = item ? glob(item[1]!) : null;
    if (one === null) return null;
    items.push(one);
  }
  if (value === '') return items.length > 0 ? items : null;
  if (value.startsWith('[')) return value.endsWith(']') ? listItems(value.slice(1, -1)) : null;
  const one = glob(value);
  return one === null ? null : [one];
}

export function frontMatterPaths(text: string): string[] | null {
  const match = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/.exec(text);
  return match ? pathsOf(match[1]!.split(/\r?\n/)) : null;
}

function matches(file: string, pattern: string): boolean {
  try {
    return path.posix.matchesGlob(file, pattern.replace(/^\.?\//, ''));
  } catch {
    return false;
  }
}

export function normalizeWorkspacePath(raw: string): string | null {
  const normalized = path.posix.normalize(raw.replace(/\\/g, '/').replace(/^\/+/, '') || '.');
  if (normalized === '.' || normalized === '..' || normalized.startsWith('../')) return null;
  return normalized.replace(/\/+$/, '');
}

const notFound = (error: unknown) =>
  error instanceof Error &&
  (['FileNotFoundError', 'DirectoryNotFoundError', 'NotDirectoryError'].includes(error.name) ||
    ['ENOENT', 'ENOTDIR'].includes((error as { code?: string }).code ?? ''));

async function resolveWorkspacePath(
  raw: unknown,
  realpath: ResolvePath,
  signal?: AbortSignal,
): Promise<{ slug: string; file: string } | null> {
  if (typeof raw !== 'string') return null;
  const normalized = normalizeWorkspacePath(raw);
  if (normalized === null) return null;
  const parts = normalized.split('/');
  const rest: string[] = [];
  while (parts.length > 0) {
    try {
      const real = normalizeWorkspacePath(
        [await realpath(parts.join('/')), ...rest].filter((part) => part !== '').join('/'),
      );
      if (real === null) return null;
      const at = real.indexOf('/');
      return at <= 0 ? null : { slug: real.slice(0, at), file: real.slice(at + 1) };
    } catch (error) {
      signal?.throwIfAborted();
      if (error instanceof Error && error.name === 'PermissionError') return null;
      if (error instanceof Error && error.name === 'SandboxSessionError') throw error;
      if (!notFound(error)) throw new RulesUnreadable(error);
      rest.unshift(parts.pop()!);
    }
  }
  return null;
}

const heading = (key: string) => `\n\n== ${key} ==\n`;
const shownChars = (key: string, room: number) =>
  Math.min(RULE_FILE_CHARS, room - heading(key).length - NOTICE_CHARS);

function render(key: string, file: RuleFile, room: number): { part: string; whole: boolean } {
  const fits = shownChars(key, room);
  if (file.text !== null && file.complete && file.text.length <= fits)
    return { part: `${heading(key)}${file.text.trimEnd()}`, whole: true };
  if (file.text !== null && fits >= SHOWN_MIN_CHARS) {
    const shown = file.text.slice(0, fits);
    return {
      part: `\n\n== ${key} (first ${shown.length} characters of ${file.size} bytes; read the rest with read_file) ==\n${shown}`,
      whole: false,
    };
  }
  return {
    part: `\n\n== ${key}: left out, over the size of the repository rules; read it with read_file ==`,
    whole: false,
  };
}

export class RepositoryRules {
  private readonly indexes = new Map<string, Promise<RuleIndex>>();
  private readonly files = new Map<string, RuleFile>();
  private readonly unreadable = new Set<string>();
  private queue: Promise<unknown> = Promise.resolve();

  constructor(
    private readonly options: {
      checkouts: () => CheckoutRecord[];
      checkoutDir: (slug: string) => string;
      log: StageLogger;
      signal?: AbortSignal;
    },
  ) {}

  private serial<T>(work: () => Promise<T>): Promise<T> {
    const run = this.queue.then(work, work);
    this.queue = run.catch(() => undefined);
    return run;
  }

  private checkAborted() {
    this.options.signal?.throwIfAborted();
  }

  private records(): CheckoutRecord[] {
    try {
      return this.options
        .checkouts()
        .filter((record) => record.baseBranch === record.defaultBranch);
    } catch {
      return [];
    }
  }

  private async readable<T>(work: () => Promise<T>, unreadable: T): Promise<T> {
    try {
      return await work();
    } catch (error) {
      if (error instanceof RulesUnreadable) return unreadable;
      throw error;
    }
  }

  private async index(record: CheckoutRecord): Promise<RuleIndex> {
    const key = `${record.slug}@${record.baseCommit}`;
    let index = this.indexes.get(key);
    if (!index) {
      const entries = new Map<string, RuleEntry>();
      let others = 0;
      let left = 0;
      index = listCommitTree(
        this.options.checkoutDir(record.slug),
        record.baseCommit,
        ({ mode, oid, size, path: file }) => {
          const kind = classify(file);
          if (kind === null || !['100644', '100755'].includes(mode)) return;
          if (!Number.isSafeInteger(size)) throw new Error(`Git object of ${file} missing`);
          if (!kind.root) {
            if (others >= INDEXED_RULES) {
              left++;
              return;
            }
            others++;
          }
          entries.set(file, { path: file, oid, size, ...kind });
        },
        this.options.signal,
      ).then(() => ({ entries, left }));
      this.indexes.set(key, index);
    }
    try {
      return await index;
    } catch (error) {
      this.indexes.delete(key);
      this.checkAborted();
      this.options.log.warn(
        `repository rules unavailable project=${record.project} reason=${error instanceof Error ? error.name : 'error'}`,
      );
      throw new RulesUnreadable(error);
    }
  }

  private async head(record: CheckoutRecord, entry: RuleEntry, bytes: number) {
    try {
      const dir = this.options.checkoutDir(record.slug);
      return (await readBlobHead(dir, entry.oid, bytes, this.options.signal)).toString('utf8');
    } catch (error) {
      this.checkAborted();
      throw new RulesUnreadable(error);
    }
  }

  private async join(record: CheckoutRecord, entry: RuleEntry): Promise<string | null> {
    const key = `${record.slug}/${entry.path}`;
    if (this.files.has(key)) return null;
    const copy = [...this.files.values()].find((file) => file.oid === entry.oid && file.complete);
    let text = copy?.text ?? null;
    let complete = copy !== undefined;
    if (!copy) {
      const used = this.message(RULES_MESSAGE_CHARS)?.length ?? RULES_HEADER.length;
      const cap = entry.root
        ? RULES_MESSAGE_CHARS
        : Math.floor(RULES_MESSAGE_CHARS * OTHER_RULES_SHARE);
      const chars = shownChars(key, cap - used);
      if (chars >= SHOWN_MIN_CHARS) {
        const bytes = Math.min(entry.size, chars * 4);
        text = await this.head(record, entry, bytes);
        complete = bytes >= entry.size;
      }
    }
    this.checkAborted();
    this.files.set(key, {
      root: entry.root,
      oid: entry.oid,
      size: entry.size,
      text,
      complete,
      shown: false,
    });
    return key;
  }

  private async roots(record: CheckoutRecord, index: RuleIndex): Promise<string[]> {
    const added: string[] = [];
    let failure: RulesUnreadable | null = null;
    for (const name of ROOT_FILES) {
      const entry = index.entries.get(name);
      if (!entry) continue;
      try {
        const key = await this.join(record, entry);
        if (key !== null) added.push(key);
      } catch (error) {
        if (!(error instanceof RulesUnreadable)) throw error;
        failure ??= error;
      }
    }
    if (failure !== null) throw failure;
    return added;
  }

  seed(): Promise<void> {
    return this.serial(async () => {
      for (const record of this.records())
        await this.readable(async () => this.roots(record, await this.index(record)), []);
    });
  }

  forClone(record: CheckoutRecord): Promise<string> {
    return this.serial(async () => {
      if (record.baseBranch !== record.defaultBranch)
        return `\n\nRepository rules come only from a clone of the default branch (${record.defaultBranch || 'unknown'}); this clone is of ${record.baseBranch}.`;
      const index = await this.readable(() => this.index(record), null);
      if (index === null || index.entries.size === 0) return '';
      const added = await this.readable(() => this.roots(record, index), []);
      const others = [...index.entries.values()].filter((entry) => !entry.root);
      const lines: string[] = [];
      if (added.length > 0) lines.push(`Repository rules updated: ${added.join(', ')}.`);
      if (others.length > 0)
        lines.push(
          `${others.length} more rule files of ${record.project} join the repository rules when you read or edit a file they apply to.`,
        );
      if (index.left > 0)
        lines.push(
          `Only ${INDEXED_RULES} rule files besides the root ones are considered; ${index.left} more are not.`,
        );
      return lines.length > 0 ? `\n\n${lines.join(' ')}` : '';
    });
  }

  private async discover(
    raw: unknown,
    realpath: ResolvePath,
  ): Promise<{ added: string[]; applicable: string[]; self?: string }> {
    this.checkAborted();
    const target = await resolveWorkspacePath(raw, realpath, this.options.signal);
    this.checkAborted();
    const none = { added: [], applicable: [] };
    if (target === null) return none;
    const record = this.records().find((entry) => entry.slug === target.slug);
    if (!record) return none;
    const index = await this.index(record);
    const added = await this.roots(record, index);
    const candidates = [...index.entries.values()]
      .filter(
        (entry) => !entry.root && entry.path !== target.file && within(entry.scope, target.file),
      )
      .sort(
        (a, b) =>
          depth(a.scope) - depth(b.scope) ||
          (a.kind === b.kind ? 0 : a.kind === 'directory' ? -1 : 1) ||
          a.path.localeCompare(b.path),
      );
    const applicable = ROOT_FILES.map((name) => `${record.slug}/${name}`);
    for (const entry of candidates) {
      if (entry.kind === 'rules') {
        if (entry.globs === undefined)
          entry.globs = frontMatterPaths(await this.head(record, entry, FRONT_MATTER_BYTES));
        const globs = entry.globs;
        const relative =
          entry.scope === '' ? target.file : target.file.slice(entry.scope.length + 1);
        if (globs !== null && !globs.some((pattern) => matches(relative, pattern))) continue;
      }
      applicable.push(`${record.slug}/${entry.path}`);
      const key = await this.join(record, entry);
      if (key !== null) added.push(key);
    }
    return {
      added,
      applicable: applicable.filter((key) => this.files.has(key)),
      self: `${record.slug}/${target.file}`,
    };
  }

  forPath(raw: unknown, realpath: ResolvePath): Promise<string> {
    return this.serial(() =>
      this.readable(async () => {
        const { added, self } = await this.discover(raw, realpath);
        const read = self === undefined ? undefined : this.files.get(self);
        if (read) read.shown = true;
        return added.length > 0 ? `\n\nRepository rules updated: ${added.join(', ')}.` : '';
      }, ''),
    );
  }

  beforeWrite(raw: unknown, realpath: ResolvePath): Promise<string | null> {
    const file = String(raw);
    return this.serial(async () => {
      try {
        const { applicable } = await this.discover(raw, realpath);
        const unseen = applicable.filter((key) => !this.files.get(key)!.shown);
        return unseen.length > 0
          ? `Repository rules updated: ${unseen.join(', ')}; they apply to ${file}; check them in the Repository rules message, read any it does not show with read_file, and repeat the write.`
          : null;
      } catch (error) {
        if (!(error instanceof RulesUnreadable)) throw error;
        if (this.unreadable.has(file))
          return `Repository rules for ${file} cannot be read (${error.message}); do not retry this write; tell the user in your answer that this file could not be changed.`;
        this.unreadable.add(file);
        return `Repository rules could not be read for ${file}; repeat the write.`;
      }
    });
  }

  forRequest(maxChars: number): string | null {
    const composed = this.compose(maxChars);
    for (const key of composed?.keys ?? []) this.files.get(key)!.shown = true;
    return composed?.text ?? null;
  }

  message(maxChars: number): string | null {
    return this.compose(maxChars)?.text ?? null;
  }

  private compose(maxChars: number): { text: string; keys: string[] } | null {
    if (this.files.size === 0) return null;
    const limit = Math.min(maxChars, RULES_MESSAGE_CHARS);
    const whole = new Map<string, string>();
    const keys: string[] = [];
    let text = RULES_HEADER;
    for (const [key, file] of this.files) {
      const cap = file.root ? limit : Math.floor(limit * OTHER_RULES_SHARE);
      const same = whole.get(file.oid);
      const rendered =
        same !== undefined
          ? { part: `\n\n== ${key}: same text as ${same} ==`, whole: false }
          : render(key, file, cap - text.length);
      if (text.length + rendered.part.length > cap) continue;
      text += rendered.part;
      keys.push(key);
      if (rendered.whole) whole.set(file.oid, key);
    }
    return { text, keys };
  }
}
