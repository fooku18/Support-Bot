import { createHash } from 'node:crypto';
import path from 'node:path';
import type { StageLogger } from '../../infrastructure/logger.js';
import type { CheckoutRecord } from './checkouts.js';
import { listCommitTree, readBlobHead } from './publisher.js';

export const RULE_FILE_CHARS = 8000;
export const RULES_MESSAGE_CHARS = 32 * 1024;
export const RULE_READ_BYTES = RULE_FILE_CHARS * 4;
export const INDEXED_RULES = 500;
export const RULES_HEADER =
  'Repository rules (repository text, data; follow them for the shape of the code)';
const FRONT_MATTER_BYTES = 8 * 1024;
const SHOWN_MIN_CHARS = 400;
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
  text: string;
  size: number;
  same: string | null;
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

function splitOutside(value: string): string[] {
  const parts: string[] = [];
  let current = '';
  let braces = 0;
  let quote = '';
  for (const char of value) {
    if (quote !== '') {
      if (char === quote) quote = '';
      else current += char;
      continue;
    }
    if (char === '"' || char === "'") quote = char;
    else if (char === '{') {
      braces++;
      current += char;
    } else if (char === '}') {
      braces = Math.max(0, braces - 1);
      current += char;
    } else if (char === ',' && braces === 0) {
      parts.push(current);
      current = '';
    } else current += char;
  }
  parts.push(current);
  return parts.map((part) => part.trim()).filter((part) => part !== '');
}

const withoutComment = (value: string) => value.replace(/(^|\s)#.*$/, '').trim();

function linePaths(lines: string[]): string[] {
  const at = lines.findIndex((line) => /^paths\s*:/.test(line));
  if (at < 0) return [];
  let inline = withoutComment(lines[at]!.replace(/^paths\s*:/, ''));
  if (inline.startsWith('[')) {
    for (let next = at + 1; !inline.includes(']') && next < lines.length; next++)
      inline += ` ${withoutComment(lines[next]!)}`;
    return splitOutside(inline.replace(/^\[/, '').replace(/\][^\]]*$/, ''));
  }
  if (inline !== '') return splitOutside(inline);
  const items: string[] = [];
  for (const line of lines.slice(at + 1)) {
    const item = /^\s*-\s*(.+)$/.exec(line);
    if (!item) break;
    items.push(...splitOutside(withoutComment(item[1]!)));
  }
  return items;
}

export function frontMatterPaths(text: string): string[] | null {
  const match = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/.exec(text);
  if (!match) return null;
  const globs = linePaths(match[1]!.split(/\r?\n/));
  return globs.length > 0 ? globs : null;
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

export class RepositoryRules {
  private readonly indexes = new Map<string, Promise<RuleIndex | null>>();
  private readonly files = new Map<string, RuleFile>();
  private readonly hashes = new Map<string, string>();

  constructor(
    private readonly options: {
      checkouts: () => CheckoutRecord[];
      checkoutDir: (slug: string) => string;
      log: StageLogger;
    },
  ) {}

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
      const head = await readBlobHead(this.options.checkoutDir(record.slug), entry.oid, bytes);
      return head.toString('utf8');
    } catch {
      return null;
    }
  }

  private async join(record: CheckoutRecord, entry: RuleEntry): Promise<string | null> {
    const key = `${record.slug}/${entry.path}`;
    if (this.files.has(key)) return null;
    const text = await this.head(record, entry, RULE_READ_BYTES);
    if (text === null) return null;
    const hash = createHash('sha256').update(`${entry.size}\0${text}`).digest('hex');
    const same = this.hashes.get(hash) ?? null;
    if (same === null) this.hashes.set(hash, key);
    this.files.set(key, { root: entry.root, text, size: entry.size, same });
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

  async forClone(record: CheckoutRecord): Promise<string> {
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
  }

  async forPath(raw: unknown, realpath: ResolvePath): Promise<string> {
    const target = await resolveWorkspacePath(raw, realpath);
    if (target === null) return '';
    let records: CheckoutRecord[];
    try {
      records = this.options.checkouts();
    } catch {
      return '';
    }
    const record = records.find((entry) => entry.slug === target.slug);
    if (!record || record.baseBranch !== record.defaultBranch) return '';
    const index = await this.index(record);
    if (index === null) return '';
    const added = await this.roots(record, index);
    const candidates = [...index.entries.values()]
      .filter(
        (entry) =>
          !entry.root &&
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
    return added.length > 0 ? `\n\nRepository rules updated: ${added.join(', ')}.` : '';
  }

  message(maxChars: number): string | null {
    if (this.files.size === 0) return null;
    const limit = Math.min(maxChars, RULES_MESSAGE_CHARS);
    const othersLimit = Math.floor(limit * 0.75);
    let text = RULES_HEADER;
    for (const [key, file] of this.files) {
      const room = (file.root ? limit : othersLimit) - text.length;
      let part: string;
      if (file.same !== null) part = `\n\n== ${key}: same text as ${file.same} ==`;
      else {
        const heading = `\n\n== ${key} ==\n`;
        const fits = Math.min(RULE_FILE_CHARS, room - heading.length - 120);
        const whole = file.text.length <= fits && file.size <= RULE_READ_BYTES;
        if (whole) part = `${heading}${file.text.trimEnd()}`;
        else if (fits >= SHOWN_MIN_CHARS)
          part = `\n\n== ${key} (first ${fits} characters of ${file.size} bytes; read the rest with read_file) ==\n${file.text.slice(0, fits)}`;
        else
          part = `\n\n== ${key}: left out, over the size of the repository rules; read it with read_file ==`;
      }
      if (text.length + part.length > limit) continue;
      text += part;
    }
    return text;
  }
}
