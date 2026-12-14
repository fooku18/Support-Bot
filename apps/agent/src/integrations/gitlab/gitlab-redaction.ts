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

/**
 * The generic token shapes the tool runtime redacts from every tool's
 * output after the credentials it holds: GitLab tokens (first, so a
 * routable token goes whole, with its dotted suffix), `Basic` and `Bearer`
 * values, and `sk-`, `xoxb-`, `ATP` and `ddpat_` keys.
 */
export function redactTokenShapes(text: string): string {
  return redactGitlabTokens(text)
    .replace(/\b(Basic|Bearer)\s+[A-Za-z0-9._~+/=-]+/gi, '$1 [redacted]')
    .replace(/sk-[A-Za-z0-9_-]{8,}/g, '[redacted]')
    .replace(/xox[bap]-[A-Za-z0-9-]+/g, '[redacted]')
    .replace(/ATP[A-Za-z0-9_-]{8,}/g, '[redacted]')
    .replace(/dd(?:pat|sat)_[A-Za-z0-9_-]{8,}/g, '[redacted]');
}

// --- Private key blocks ---------------------------------------------------------

/** What a withheld private key block becomes. */
export const PRIVATE_KEY_WITHHELD = '[private key withheld]';

const PEM_BEGIN = /-----BEGIN [A-Z0-9 ]{0,40}PRIVATE KEY(?: BLOCK)?-----/;
const PEM_END = /-----END [A-Z0-9 ]{0,40}PRIVATE KEY(?: BLOCK)?-----/;
/** Longer than any marker either pattern matches. */
const PEM_MARKER_MAX = 96;

/**
 * The start of the agent's own text in a merge request description: one of
 * its section markers (`<!-- support-agent:...`), with the line break
 * before it and the `[task:...]` line right above it. Key material never
 * holds one.
 */
const BOT_MARKER =
  /(?:\r?\n\[task:[0-9a-f]{32,64}\])?(?:\r?\n)?<!-- support-agent:(?:start|publication:|end)/;

/**
 * Withholds each private key block, from its BEGIN line through its END
 * line. A block without an END (a lone header, or text cut inside the
 * block) is withheld to the end of the text, or up to the agent's own
 * section markers when they come first: a person's lone header above the
 * agent's section never hides its task ownership and publication footer.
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
    const marker = BOT_MARKER.exec(after);
    if (marker !== null && (end === null || marker.index < end.index)) {
      rest = after.slice(marker.index);
      continue;
    }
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

/** A value a masking step already put in place: it stays as it is. */
const MASK_MARKER = /^\[(?:redacted|masked)\]$/i;

/**
 * An optional quote, possibly escaped (`"`, `\"`, `'`), between a name and
 * its separator: `"NAME": ...` in JSON, `\"NAME\": ...` in JSON inside a
 * JSON string.
 */
const NAME_QUOTE = String.raw`(?:\\?["'])?`;

/**
 * A value after a separator, one named group per form: `double` quoted,
 * `escaped` quoted (`\"...\"`), `ansi` (shell `$'...'`), `single` quoted, a
 * `${...}` or `$(...)` `placeholder`, or `bare` up to whitespace or a
 * delimiter (a backslash escapes the next character, a bracketed part
 * such as `[MASKED]` is one piece).
 */
const VALUE =
  String.raw`(?:"(?<double>(?:[^"\\\n]|\\[^\n])*)"|\\"(?<escaped>(?:[^"\\\n]|\\[^"\n])*)\\"|\$'(?<ansi>(?:[^'\\\n]|\\[^\n])*)'|'(?<single>[^'\n]*)'|(?<placeholder>\$\{[^}\n]*\}|\$\([^)\n]*\))|(?<bare>(?:\[[^[\]\s]{0,64}\]|\\[^\n]|[^\s"'` +
  '`' +
  String.raw`;&|,)}\]\\])+))`;

interface ValueGroups {
  double?: string;
  escaped?: string;
  ansi?: string;
  single?: string;
  placeholder?: string;
  bare?: string;
}

/**
 * Replaces the value a `VALUE` match captured with `[redacted]`, keeping
 * `head` (the name and separator) and the value's quoting. An empty value,
 * a placeholder, a masking marker, and with `comparison` a bare value that
 * starts with `=` (the `==` or `===` operator, not an assignment) stay.
 */
function redactValue(
  match: string,
  head: string,
  groups: ValueGroups,
  comparison: boolean,
): string {
  const { double, escaped, ansi, single, placeholder, bare } = groups;
  const value = double ?? escaped ?? ansi ?? single ?? bare ?? '';
  if (
    placeholder !== undefined ||
    value === '' ||
    PLACEHOLDER.test(value) ||
    MASK_MARKER.test(value) ||
    (comparison && bare !== undefined && bare.startsWith('='))
  )
    return match;
  if (double !== undefined) return `${head}"[redacted]"`;
  if (escaped !== undefined) return `${head}\\"[redacted]\\"`;
  if (ansi !== undefined) return `${head}$'[redacted]'`;
  if (single !== undefined) return `${head}'[redacted]'`;
  return `${head}[redacted]`;
}

/**
 * `NAME_SECRET=`, `NAME_PASSWORD=`, `NAME_TOKEN=` (also `:=` and a YAML or
 * JSON `NAME_TOKEN: "quoted"`, its quotes possibly escaped), with optional
 * whitespace and shell quoting. Group 1 is the name and separator, then a
 * `VALUE`.
 */
const ASSIGNMENT = new RegExp(
  String.raw`\b([A-Za-z0-9_]*[A-Za-z0-9]_(?:SECRET|PASSWORD|TOKEN)${NAME_QUOTE}(?:[ \t]*:?=[ \t]*|:[ \t]*(?=\\?["'])))` +
    VALUE,
  'gi',
);

/** `Private-Token`, `Job-Token`, `Deploy-Token` with `:` or `=`, bare or quoted. */
const TOKEN_HEADER = new RegExp(
  String.raw`\b((?:private|job|deploy)-token${NAME_QUOTE}\s*[:=]\s*)` + VALUE,
  'gi',
);

/** `Authorization:` and `Proxy-Authorization:`: a quoted value, or the rest of the line. */
const AUTHORIZATION = new RegExp(
  String.raw`\b((?:proxy-)?authorization${NAME_QUOTE}\s*:\s*)(?:"(?:[^"\\\n]|\\[^\n])*"|\\"(?:[^"\\\n]|\\[^"\n])*\\"|'[^'\n]*'|[^\r\n]*)`,
  'gi',
);

const valueReplacer =
  (comparison: boolean) =>
  (match: string, head: string, ...rest: unknown[]): string =>
    redactValue(match, head, rest.at(-1) as ValueGroups, comparison);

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
    .replace(AUTHORIZATION, (match, head: string) => {
      const value = match.slice(head.length);
      const quote = /^(?:\\"|"|')/.exec(value)?.[0];
      return quote === undefined || value.length <= quote.length
        ? `${head}[redacted]`
        : `${head}${quote}[redacted]${quote}`;
    })
    .replace(TOKEN_HEADER, valueReplacer(false))
    .replace(/\b((?:access_|private_|auth_|refresh_|job_)?token=)[^&\s"'#]+/gi, '$1[redacted]')
    .replace(/\b([a-z][a-z0-9+.-]*:\/\/)[^\s/@:"']*:[^\s/@"']+@/gi, '$1[redacted]@')
    .replace(ASSIGNMENT, valueReplacer(true));
}

/**
 * What the tool runtime makes of one string of a GitLab answer, apart from
 * the credentials it holds (those it replaces first).
 */
export function redactGitlabAnswerText(text: string): string {
  return redactSecretText(redactTokenShapes(text));
}

/**
 * Whether an identity field of a GitLab answer (a branch name, a web URL)
 * names the value the app expects, for the app's own checks of what it
 * created. The runtime redacts every string of an answer, so a valid name
 * that looks like a secret (a target branch or project path that starts
 * like a token) arrives redacted; it is the expected value when it is
 * exactly what the redaction makes of that value. The caller then goes on
 * with its own value, never the redacted one. Numeric IDs stay the exact
 * identity, and a write's own check runs in the runtime on the unredacted
 * answer.
 */
export function isExpectedGitlabValue(received: unknown, expected: string): boolean {
  return (
    typeof received === 'string' &&
    (received === expected || received === redactGitlabAnswerText(expected))
  );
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
