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
  globs?: Promise<string[] | null>;
}

interface RuleIndex {
  entries: Map<string, RuleEntry>;
  left: number;
}

interface RuleFile {
  root: boolean;
  size: number;
  same: string | null;
  text: string | null;
  complete: boolean;
}

function classify(file: string): Pick<RuleEntry, 'scope' | 'kind' | 'root'> | null {
  if (ROOT_FILES.includes(file)) return { scope: '', kind: 'directory', root: true };
  const name = path.posix.basename(file);
  const dir = path.posix.dirname(file);
  if (name === 'AGENTS.md' || name === 'CLAUDE.md')
    return { scope: dir, kind: 'directory', root: false };
  const rules = /^(?:(.*)\/)?\.claude\/rules\/.+\.md$/.exec(file);
  return rules ? { scope: rules[1] ?? '', kind: 'rules', root: false } : null;
}

const within = (scope: string, file: string) => scope === '' || file.startsWith(`${scope}/`);
const depth = (scope: string) => (scope === '' ? 0 : scope.split('/').length);

function splitList(value: string): string[] | null {
  const parts: string[] = [];
  let current = '';
  let nesting = 0;
  let quote = '';
  for (const char of value) {
    if (quote !== '') {
      if (char === quote) quote = '';
      else current += char;
      continue;
    }
    if (char === '"' || char === "'") quote = char;
    else if (char === ',' && nesting === 0) {
      parts.push(current);
      current = '';
    } else {
      if (char === '{' || char === '[') nesting++;
      if (char === '}' || char === ']') nesting--;
      if (nesting < 0) return null;
      current += char;
    }
  }
  if (quote !== '' || nesting !== 0) return null;
  parts.push(current);
  return parts.map((part) => part.trim()).filter((part) => part !== '');
}

function closingBracket(text: string): number {
  let nesting = 0;
  let quote = '';
  for (let at = 0; at < text.length; at++) {
    const char = text[at]!;
    if (quote !== '') {
      if (char === quote) quote = '';
    } else if (char === '"' || char === "'") quote = char;
    else if (char === '[') nesting++;
    else if (char === ']' && --nesting === 0) return at;
  }
  return -1;
}

const withoutComment = (value: string) => value.replace(/(^|\s)#.*$/, '').trim();

function linePaths(lines: string[]): string[] | null {
  const at = lines.findIndex((line) => /^paths\s*:/.test(line));
  if (at < 0) return [];
  let inline = withoutComment(lines[at]!.replace(/^paths\s*:/, ''));
  if (inline.startsWith('[')) {
    for (let next = at + 1; closingBracket(inline) < 0 && next < lines.length; next++)
      inline += ` ${withoutComment(lines[next]!)}`;
    const end = closingBracket(inline);
    if (end < 0 || inline.slice(end + 1).trim() !== '') return null;
    return splitList(inline.slice(1, end));
  }
  if (inline !== '') return splitList(inline);
  const items: string[] = [];
  for (const line of lines.slice(at + 1)) {
    const bare = withoutComment(line);
    if (bare === '') continue;
    const item = /^-\s*(.*)$/.exec(bare);
    if (!item) break;
    const globs = splitList(item[1]!);
    if (globs === null) return null;
    items.push(...globs);
  }
  return items;
}

export function frontMatterPaths(text: string): string[] | null {
  const match = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/.exec(text);
  if (!match) return null;
  const globs = linePaths(match[1]!.split(/\r?\n/));
  return globs === null || globs.length === 0 ? null : globs;
}

function matches(file: string, glob: string): boolean {
  try {
    return path.posix.matchesGlob(file, glob.replace(/^\.?\//, ''));
  } catch {
    return false;
  }
}

function normalizeWorkspacePath(raw: string): string | null {
  const normalized = path.posix.normalize(raw.replace(/\\/g, '/').replace(/^\/+/, '') || '.');
  if (normalized === '.' || normalized === '..' || normalized.startsWith('../')) return null;
  return normalized.replace(/\/+$/, '');
}

const notFound = (error: unknown) =>
  error instanceof Error &&
  (error.name === 'FileNotFoundError' ||
    error.name === 'DirectoryNotFoundError' ||
    ['ENOENT', 'ENOTDIR'].includes((error as { code?: string }).code ?? ''));

async function resolveWorkspacePath(
  raw: unknown,
  realpath: ResolvePath,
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
      if (!notFound(error)) return null;
      rest.unshift(parts.pop()!);
    }
  }
  return null;
}

const heading = (key: string) => `\n\n== ${key} ==\n`;
const shownChars = (key: string, room: number) =>
  Math.min(RULE_FILE_CHARS, room - heading(key).length - NOTICE_CHARS);

function render(key: string, file: RuleFile, room: number): string {
  if (file.same !== null) return `\n\n== ${key}: same text as ${file.same} ==`;
  const fits = shownChars(key, room);
  if (file.text !== null && file.complete && file.text.length <= fits)
    return `${heading(key)}${file.text.trimEnd()}`;
  if (file.text !== null && fits >= SHOWN_MIN_CHARS) {
    const shown = file.text.slice(0, fits);
    return `\n\n== ${key} (first ${shown.length} characters of ${file.size} bytes; read the rest with read_file) ==\n${shown}`;
  }
  return `\n\n== ${key}: left out, over the size of the repository rules; read it with read_file ==`;
}

export class RepositoryRules {
  private readonly indexes = new Map<string, Promise<RuleIndex | null>>();
  private readonly files = new Map<string, RuleFile>();
  private readonly oids = new Map<string, string>();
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

  private records(): CheckoutRecord[] {
    try {
      return this.options
        .checkouts()
        .filter((record) => record.baseBranch === record.defaultBranch);
    } catch {
      return [];
    }
  }

  private index(record: CheckoutRecord): Promise<RuleIndex | null> {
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
      )
        .then(() => ({ entries, left }))
        .catch((error: unknown) => {
          this.options.log.warn(
            `repository rules unavailable project=${record.project} reason=${error instanceof Error ? error.name : 'error'}`,
          );
          return null;
        });
      this.indexes.set(key, index);
    }
    return index;
  }

  private async head(record: CheckoutRecord, entry: RuleEntry, bytes: number) {
    try {
      const dir = this.options.checkoutDir(record.slug);
      return (await readBlobHead(dir, entry.oid, bytes, this.options.signal)).toString('utf8');
    } catch {
      return null;
    }
  }

  private async join(record: CheckoutRecord, entry: RuleEntry): Promise<string | null> {
    const key = `${record.slug}/${entry.path}`;
    if (this.files.has(key)) return null;
    const same = this.oids.get(entry.oid) ?? null;
    let text: string | null = null;
    let complete = false;
    if (same === null) {
      const used = this.message(RULES_MESSAGE_CHARS)?.length ?? RULES_HEADER.length;
      const cap = entry.root
        ? RULES_MESSAGE_CHARS
        : Math.floor(RULES_MESSAGE_CHARS * OTHER_RULES_SHARE);
      const chars = shownChars(key, cap - used);
      if (chars >= SHOWN_MIN_CHARS) {
        const bytes = Math.min(entry.size, chars * 4);
        text = await this.head(record, entry, bytes);
        if (text === null) return null;
        complete = bytes >= entry.size;
      }
      this.oids.set(entry.oid, key);
    }
    this.files.set(key, { root: entry.root, size: entry.size, same, text, complete });
    return key;
  }

  private async roots(record: CheckoutRecord, index: RuleIndex): Promise<string[]> {
    const added: string[] = [];
    for (const name of ROOT_FILES) {
      const entry = index.entries.get(name);
      const key = entry ? await this.join(record, entry) : null;
      if (key !== null) added.push(key);
    }
    return added;
  }

  seed(): Promise<void> {
    return this.serial(async () => {
      for (const record of this.records()) {
        const index = await this.index(record);
        if (index !== null) await this.roots(record, index);
      }
    });
  }

  forClone(record: CheckoutRecord): Promise<string> {
    return this.serial(async () => {
      if (record.baseBranch !== record.defaultBranch)
        return `\n\nRepository rules come only from a clone of the default branch (${record.defaultBranch}); this clone is of ${record.baseBranch}.`;
      const index = await this.index(record);
      if (index === null || index.entries.size === 0) return '';
      const added = await this.roots(record, index);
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

  private async discover(raw: unknown, realpath: ResolvePath): Promise<string[]> {
    this.options.signal?.throwIfAborted();
    const target = await resolveWorkspacePath(raw, realpath);
    if (target === null) return [];
    const record = this.records().find((entry) => entry.slug === target.slug);
    if (!record) return [];
    const index = await this.index(record);
    if (index === null) return [];
    const added = await this.roots(record, index);
    const candidates = [...index.entries.values()]
      .filter(
        (entry) =>
          !entry.root &&
          entry.path !== target.file &&
          within(entry.scope, target.file) &&
          !this.files.has(`${record.slug}/${entry.path}`),
      )
      .sort(
        (a, b) =>
          depth(a.scope) - depth(b.scope) ||
          (a.kind === b.kind ? 0 : a.kind === 'directory' ? -1 : 1) ||
          a.path.localeCompare(b.path),
      );
    for (const entry of candidates) {
      if (entry.kind === 'rules') {
        entry.globs ??= this.head(record, entry, FRONT_MATTER_BYTES).then((head) =>
          head === null ? null : frontMatterPaths(head),
        );
        const globs = await entry.globs;
        const relative =
          entry.scope === '' ? target.file : target.file.slice(entry.scope.length + 1);
        if (globs !== null && !globs.some((glob) => matches(relative, glob))) continue;
      }
      const key = await this.join(record, entry);
      if (key !== null) added.push(key);
    }
    return added;
  }

  forPath(raw: unknown, realpath: ResolvePath): Promise<string> {
    return this.serial(async () => {
      const added = await this.discover(raw, realpath);
      return added.length > 0 ? `\n\nRepository rules updated: ${added.join(', ')}.` : '';
    });
  }

  beforeWrite(raw: unknown, realpath: ResolvePath): Promise<string | null> {
    return this.serial(async () => {
      const added = await this.discover(raw, realpath);
      return added.length > 0
        ? `Repository rules updated: ${added.join(', ')}; they apply to ${String(raw)}; check them and repeat the write.`
        : null;
    });
  }

  message(maxChars: number): string | null {
    if (this.files.size === 0) return null;
    const limit = Math.min(maxChars, RULES_MESSAGE_CHARS);
    let text = RULES_HEADER;
    for (const [key, file] of this.files) {
      const cap = file.root ? limit : Math.floor(limit * OTHER_RULES_SHARE);
      const part = render(key, file, cap - text.length);
      if (text.length + part.length <= cap) text += part;
    }
    return text;
  }
}
