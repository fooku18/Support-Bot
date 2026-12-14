/**
 * Secret redaction and sensitive-path filtering for GitLab answers.
 *
 * The credential-owning tool runtime applies these rules to every GitLab
 * answer before it leaves the runtime: string values of a JSON answer
 * after decoding, a failure body as text, a job trace as text with its
 * private key blocks tracked across the whole stream. Pattern redaction is
 * defence in depth, never a boundary: a secret in a shape these rules do
 * not know passes. See docs/gitlab.md for what they don't cover.
 */

/** Prefixes of GitLab's own token types (personal, deploy, trigger, runner, OAuth, CI build, incoming mail). */
export const GITLAB_TOKEN_PREFIXES = [
  'glpat',
  'gldt',
  'glptt',
  'glrt',
  'gloas',
  'glcbt',
  'glimt',
] as const;

/** A GitLab token, including the dotted suffix of a routable token. */
const GITLAB_TOKEN = new RegExp(
  `(?:${GITLAB_TOKEN_PREFIXES.join('|')})-[A-Za-z0-9_-]{6,}(?:\\.[A-Za-z0-9_-]+)*`,
  'g',
);

/** Replaces every GitLab token shape with `[redacted]`. */
export function redactGitlabTokens(text: string): string {
  return text.replace(GITLAB_TOKEN, '[redacted]');
}

// --- Private key blocks ---------------------------------------------------------

/** What a withheld private key block becomes. */
export const PRIVATE_KEY_WITHHELD = '[private key withheld]';

const PEM_BEGIN = /-----BEGIN [A-Z0-9 ]{0,40}PRIVATE KEY(?: BLOCK)?-----/;
const PEM_END = /-----END [A-Z0-9 ]{0,40}PRIVATE KEY(?: BLOCK)?-----/;
/** Longer than any marker either pattern matches. */
const PEM_MARKER_MAX = 96;

/**
 * Withholds each private key block, from its BEGIN line through its END
 * line. A block without an END (a lone header, or text cut inside the
 * block) is withheld to the end of the text.
 */
export function withholdPrivateKeys(text: string): string {
  let out = '';
  let rest = text;
  for (;;) {
    const begin = PEM_BEGIN.exec(rest);
    if (begin === null) return out + rest;
    out += rest.slice(0, begin.index) + PRIVATE_KEY_WITHHELD;
    const after = rest.slice(begin.index + begin[0].length);
    const end = PEM_END.exec(after);
    if (end === null) return out;
    rest = after.slice(end.index + end[0].length);
  }
}

/**
 * Tracks private key blocks in a byte stream read in chunks: the byte
 * ranges (offsets in the whole stream) from each BEGIN marker through its
 * END marker, an open block running to the stream's end. Markers split
 * across chunks are found. `forget` drops ranges that end before an offset,
 * so a long stream keeps only the ranges a retained window can still meet.
 */
export function createPrivateKeyScanner(): {
  push(chunk: Buffer): void;
  forget(before: number): void;
  /** The ranges, `end` null for a block still open. */
  ranges(): ReadonlyArray<{ start: number; end: number | null }>;
} {
  const ranges: Array<{ start: number; end: number | null }> = [];
  let carry = '';
  /** Stream offset of `carry`'s first byte. */
  let carryAt = 0;
  return {
    push(chunk) {
      // latin1 maps each byte to one character, so string offsets are byte offsets.
      let text = carry + chunk.toString('latin1');
      let at = carryAt;
      for (;;) {
        const open = ranges.length > 0 && ranges[ranges.length - 1]!.end === null;
        const match = (open ? PEM_END : PEM_BEGIN).exec(text);
        if (match === null) break;
        const consumed = match.index + match[0].length;
        if (open) ranges[ranges.length - 1]!.end = at + consumed;
        else ranges.push({ start: at + match.index, end: null });
        text = text.slice(consumed);
        at += consumed;
      }
      const keep = Math.min(text.length, PEM_MARKER_MAX);
      carry = text.slice(text.length - keep);
      carryAt = at + text.length - keep;
    },
    forget(before) {
      while (ranges.length > 0 && ranges[0]!.end !== null && ranges[0]!.end <= before)
        ranges.shift();
    },
    ranges: () => ranges,
  };
}

/**
 * The bytes `window` of a stream that starts at stream offset `at`, with
 * every part of a tracked private key range replaced by the withheld
 * marker (one marker per range).
 */
export function withholdKeyRanges(
  window: Buffer,
  at: number,
  ranges: ReadonlyArray<{ start: number; end: number | null }>,
): { bytes: Buffer; withheld: number } {
  const parts: Buffer[] = [];
  let cursor = 0;
  let withheld = 0;
  for (const range of ranges) {
    const start = Math.max(range.start - at, 0);
    const end = range.end === null ? window.length : Math.min(range.end - at, window.length);
    if (end <= cursor || start >= window.length || end <= start) continue;
    parts.push(window.subarray(cursor, Math.max(start, cursor)));
    parts.push(Buffer.from(PRIVATE_KEY_WITHHELD));
    cursor = end;
    withheld += 1;
  }
  if (withheld === 0) return { bytes: window, withheld };
  parts.push(window.subarray(cursor));
  return { bytes: Buffer.concat(parts), withheld };
}

// --- Text patterns --------------------------------------------------------------

/** An assigned value that names a value rather than holding one: `$VAR`, `${VAR}`, `$(cmd)`. */
const PLACEHOLDER = /^\$(?:\{[^}]*\}|\([^)]*\)|[A-Za-z_][A-Za-z0-9_]*)$/;

/**
 * `NAME_SECRET=`, `NAME_PASSWORD=`, `NAME_TOKEN=` (also `:=` and a YAML
 * `NAME_TOKEN: "quoted"`), with optional whitespace and shell quoting.
 * Groups: 1 the name and separator, then the value as double-quoted (2),
 * escaped-quoted (3), single-quoted (4), a `${...}` or `$(...)` placeholder
 * (5) or bare (6). A bare value never starts with `[`, so `[redacted]` or
 * GitLab's `[MASKED]` stays as it is.
 */
const ASSIGNMENT =
  /\b([A-Za-z0-9_]*[A-Za-z0-9]_(?:SECRET|PASSWORD|TOKEN)["']?(?:[ \t]*:?=[ \t]*|:[ \t]*(?=["'])))(?:"((?:[^"\\\n]|\\[^\n])*)"|\\"((?:[^"\\\n]|\\[^"\n])*)\\"|'([^'\n]*)'|(\$\{[^}\n]*\}|\$\([^)\n]*\))|([^\s"'`;&|,)}\][][^\s"'`;&|,)}\]]*))/gi;

function redactAssignment(
  match: string,
  head: string,
  double?: string,
  escaped?: string,
  single?: string,
  placeholder?: string,
  bare?: string,
): string {
  const value = double ?? escaped ?? single ?? bare ?? '';
  if (placeholder !== undefined || value === '' || PLACEHOLDER.test(value) || value.startsWith('='))
    return match;
  if (double !== undefined) return `${head}"[redacted]"`;
  if (escaped !== undefined) return `${head}\\"[redacted]\\"`;
  if (single !== undefined) return `${head}'[redacted]'`;
  return `${head}[redacted]`;
}

/**
 * The GitLab rule set beyond the runtime's own credentials and generic
 * token shapes: private key blocks, GitLab, cloud, GitHub, Vault and Slack
 * token shapes, HTTP auth headers, token query values, URL credentials and
 * secret assignments. Runs on decoded text (a JSON string value after
 * parsing), never on escaped JSON.
 */
export function redactSecretText(text: string): string {
  return redactGitlabTokens(withholdPrivateKeys(text))
    .replace(/\b(?:AKIA|ASIA)[A-Z0-9]{16}\b/g, '[redacted]')
    .replace(/\bgh[pousr]_[A-Za-z0-9]{20,}/g, '[redacted]')
    .replace(/\bgithub_pat_[A-Za-z0-9_]{20,}/g, '[redacted]')
    .replace(/\bAIza[A-Za-z0-9_-]{35}/g, '[redacted]')
    .replace(/\bhvs\.[A-Za-z0-9_-]{20,}/g, '[redacted]')
    .replace(/\bxox[abepr]-[A-Za-z0-9-]+/g, '[redacted]')
    .replace(/\bxapp-[A-Za-z0-9-]{10,}/g, '[redacted]')
    .replace(/\b((?:proxy-)?authorization\s*:\s*)[^\r\n]*/gi, '$1[redacted]')
    .replace(/\b((?:private|job|deploy)-token\s*[:=]\s*)[^\s"']+/gi, '$1[redacted]')
    .replace(/\b((?:access_|private_|auth_|refresh_|job_)?token=)[^&\s"'#]+/gi, '$1[redacted]')
    .replace(/\b([a-z][a-z0-9+.-]*:\/\/)[^\s/@:"']+:[^\s/@"']+@/gi, '$1[redacted]@')
    .replace(ASSIGNMENT, redactAssignment);
}

/**
 * A JSON value with `redact` applied to every string (keys and values),
 * the structure unchanged.
 */
export function redactJsonStrings(value: unknown, redact: (text: string) => string): unknown {
  if (typeof value === 'string') return redact(value);
  if (Array.isArray(value)) return value.map((entry) => redactJsonStrings(entry, redact));
  if (value !== null && typeof value === 'object')
    return Object.fromEntries(
      Object.entries(value).map(([key, entry]) => [redact(key), redactJsonStrings(entry, redact)]),
    );
  return value;
}

// --- Sensitive paths ------------------------------------------------------------

/** `.env` variants that document variables rather than hold them. */
const ENV_TEMPLATES = new Set(['.env.example', '.env.sample', '.env.template']);

/**
 * Whether a repository path names a file that typically holds secrets:
 * `.env` and `.env.*` (but `.env.example`, `.env.sample`, `.env.template`),
 * `*.pem`, `*.key`, `*.p12`, `id_rsa*`, `.netrc`, `.npmrc`. Decided on the
 * basename at any depth, ignoring case.
 */
export function isSensitiveGitlabPath(path: string): boolean {
  const base = (path.replace(/\/+$/, '').split('/').pop() ?? '').toLowerCase();
  if (base === '.env') return true;
  if (base.startsWith('.env.')) return !ENV_TEMPLATES.has(base);
  return (
    /\.(?:pem|key|p12)$/.test(base) ||
    base.startsWith('id_rsa') ||
    base === '.netrc' ||
    base === '.npmrc'
  );
}

/** The sentence a refused or withheld sensitive file carries. */
export const SENSITIVE_FILE_NOTE =
  'sensitive file (.env, private key, .netrc or .npmrc): its content is not returned';

const record = (value: unknown): Record<string, unknown> | null =>
  value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;

const sensitive = (value: unknown) => typeof value === 'string' && isSensitiveGitlabPath(value);

/**
 * Withholds sensitive files from a parsed answer: a blob search row whose
 * `path` or `filename` names one keeps only its place (project, path, ref)
 * and a `withheld` note, and a diff row whose old or new path names one
 * keeps its paths and flags with `diff: null` and a `diff_withheld` note.
 * Rows stay in place, so a page's row count (and its next-page signal)
 * is unchanged.
 */
export function withholdSensitiveFiles(
  operation: string,
  scope: string | undefined,
  parsed: unknown,
): { value: unknown; withheld: number } {
  if (!Array.isArray(parsed)) return { value: parsed, withheld: 0 };
  let withheld = 0;
  if (operation === 'search' && scope === 'blobs') {
    const value = parsed.map((entry) => {
      const row = record(entry);
      if (row === null || !(sensitive(row.path) || sensitive(row.filename))) return entry;
      withheld += 1;
      return {
        ...Object.fromEntries(
          ['project_id', 'path', 'filename', 'ref']
            .filter((key) => key in row)
            .map((key) => [key, row[key]]),
        ),
        withheld: SENSITIVE_FILE_NOTE,
      };
    });
    return { value, withheld };
  }
  if (operation === 'get_merge_request_diffs') {
    const value = parsed.map((entry) => {
      const row = record(entry);
      if (row === null || !(sensitive(row.old_path) || sensitive(row.new_path))) return entry;
      withheld += 1;
      return { ...row, diff: null, diff_withheld: SENSITIVE_FILE_NOTE };
    });
    return { value, withheld };
  }
  return { value: parsed, withheld: 0 };
}
