/**
 * Secret redaction and sensitive-path filtering for GitLab answers.
 *
 * The credential-owning tool runtime applies these rules to every GitLab
 * answer before it leaves the runtime: string values of a JSON answer
 * after decoding, a failure body as text, a job trace as text with its
 * private key blocks tracked across the whole stream. Structural identity
 * fields (branch names, project paths, IDs) skip the pattern rules: the app
 * needs them exact. Pattern redaction is defence in depth, never a
 * boundary: a secret in a shape these rules do not know passes. See
 * docs/gitlab.md for what they don't cover.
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

const PEM_BEGIN = /-----BEGIN [A-Z0-9 ]{0,40}PRIVATE KEY(?: BLOCK)?-----/g;
const PEM_END = /-----END [A-Z0-9 ]{0,40}PRIVATE KEY(?: BLOCK)?-----/g;
/** Longer than any marker either pattern matches. */
const PEM_MARKER_MAX = 96;

/**
 * One of the agent's own marker lines in a merge request description, the
 * whole line in its fixed format: the section's start and end, the
 * publication marker and the task line. Nothing else fits on such a line.
 */
const BOT_MARKER_LINE =
  /^(?:<!-- support-agent:(?:start|end) -->|<!-- support-agent:publication:[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12} -->|\[task:[0-9a-f]{32,64}\])$/;

/**
 * The agent's marker lines among the whole lines of a withheld span, each
 * after a line break. Marker lines keep their adjacency: where other lines
 * separate two of them, an empty line still does, so a footer the original
 * splits stays split. With `closed`, the span's last line holds its END
 * marker and the text after the span goes on that line; when a marker line
 * came back, the withheld marker stands in for that line.
 */
function botMarkerLines(span: string, closed: boolean): string {
  // The first piece starts at the BEGIN marker, so it is never a whole line;
  // it stays the withheld marker's line.
  const lines = span.split('\n').slice(1);
  const last = closed ? lines.pop() : undefined;
  let out = '';
  let gap = false;
  for (const piece of lines) {
    const line = piece.endsWith('\r') ? piece.slice(0, -1) : piece;
    if (!BOT_MARKER_LINE.test(line)) {
      gap = out !== '';
      continue;
    }
    out += gap ? `\n\n${line}` : `\n${line}`;
    gap = false;
  }
  return out !== '' && last !== undefined ? `${out}\n${PRIVATE_KEY_WITHHELD}` : out;
}

/**
 * Withholds each private key block, from its BEGIN marker through the
 * next END marker, or to the end of the text when none follows. Nothing in
 * between ends a block. With `botMarkers` (a merge request description),
 * the agent's own marker lines inside a withheld span come back after the
 * withheld marker, alone and in their fixed format, so the task ownership
 * and publication footer stay readable; no other text of the span does.
 */
export function withholdPrivateKeys(text: string, options: { botMarkers?: boolean } = {}): string {
  const begin = new RegExp(PEM_BEGIN);
  const end = new RegExp(PEM_END);
  let out = '';
  let cursor = 0;
  for (;;) {
    begin.lastIndex = cursor;
    const opened = begin.exec(text);
    if (opened === null) return out + text.slice(cursor);
    end.lastIndex = opened.index + opened[0].length;
    const closed = end.exec(text);
    const stop = closed === null ? text.length : closed.index + closed[0].length;
    out += text.slice(cursor, opened.index) + PRIVATE_KEY_WITHHELD;
    if (options.botMarkers === true)
      out += botMarkerLines(text.slice(opened.index, stop), closed !== null);
    if (closed === null) return out;
    cursor = stop;
  }
}

/**
 * Terminal output the trace cleanup removes before the agent reads a job
 * trace, as a byte-at-a-time state machine: ANSI CSI, OSC and two-byte
 * escapes, control characters other than tab and line feed, and carriage
 * returns. An OSC string ends at BEL, ST or a line feed.
 */
function createTerminalFilter(): (byte: number) => boolean {
  /** 0 text, 1 after ESC, 2 CSI parameters, 3 CSI intermediates, 4 OSC, 5 ESC inside OSC. */
  let state = 0;
  const text = (byte: number) => {
    if (byte === 0x1b) {
      state = 1;
      return false;
    }
    return byte === 0x09 || byte === 0x0a || (byte >= 0x20 && byte !== 0x7f);
  };
  return (byte) => {
    switch (state) {
      case 1:
        if (byte === 0x5b) state = 2;
        else if (byte === 0x5d) state = 4;
        else if (byte >= 0x40 && byte <= 0x5f) state = 0;
        else {
          state = 0;
          return text(byte);
        }
        return false;
      case 2:
        if (byte >= 0x30 && byte <= 0x3f) return false;
      // falls through
      case 3:
        if (byte >= 0x20 && byte <= 0x2f) {
          state = 3;
          return false;
        }
        state = 0;
        if (byte >= 0x40 && byte <= 0x7e) return false;
        return text(byte);
      case 4:
        if (byte === 0x07) state = 0;
        else if (byte === 0x1b) state = 5;
        else if (byte === 0x0a) {
          state = 0;
          return true;
        }
        return false;
      case 5:
        state = byte === 0x5c ? 0 : 4;
        return false;
      default:
        return text(byte);
    }
  };
}

/**
 * Tracks private key blocks in a byte stream read in chunks: the byte
 * ranges (offsets in the whole stream) from each BEGIN marker through its
 * END marker, an open block running to the stream's end. The markers are
 * matched on the text the agent reads (terminal escapes, control
 * characters and carriage returns removed), so an escape inside a marker
 * hides nothing; the ranges are offsets in the raw stream. Markers split
 * across chunks are found. `forget` drops ranges that end before an
 * offset, so a long stream keeps only the ranges a retained window can
 * still meet.
 */
export function createPrivateKeyScanner(): {
  push(chunk: Buffer): void;
  forget(before: number): void;
  /** The ranges, `end` null for a block still open. */
  ranges(): ReadonlyArray<{ start: number; end: number | null }>;
} {
  const ranges: Array<{ start: number; end: number | null }> = [];
  const keep = createTerminalFilter();
  /** Kept characters not yet ruled out as part of a marker, with their stream offsets. */
  let carry = '';
  let carryAt: number[] = [];
  /** Stream offset of the next byte. */
  let offset = 0;
  return {
    push(chunk) {
      // latin1 maps each byte to one character, so string offsets are byte offsets.
      const raw = chunk.toString('latin1');
      const kept: string[] = [];
      const at = carryAt;
      for (let i = 0; i < raw.length; i += 1) {
        if (!keep(raw.charCodeAt(i))) continue;
        kept.push(raw[i]!);
        at.push(offset + i);
      }
      offset += raw.length;
      const text = carry + kept.join('');
      let cursor = 0;
      for (;;) {
        const open = ranges.length > 0 && ranges[ranges.length - 1]!.end === null;
        const marker = open ? PEM_END : PEM_BEGIN;
        marker.lastIndex = cursor;
        const match = marker.exec(text);
        if (match === null) break;
        cursor = match.index + match[0].length;
        if (open) ranges[ranges.length - 1]!.end = at[cursor - 1]! + 1;
        else ranges.push({ start: at[match.index]!, end: null });
      }
      const from = Math.max(cursor, text.length - PEM_MARKER_MAX);
      carry = text.slice(from);
      carryAt = at.slice(from);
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

/**
 * An assigned value that names a value rather than holding one: `$VAR`,
 * `${VAR}` (letters, digits, `_` and `.` only, so a fallback such as
 * `${VAR:-value}` or `${VAR=value}` is a value), `$(cmd)`.
 */
const PLACEHOLDER = /^\$(?:\{[A-Za-z0-9_.]+\}|\([^)]*\)|[A-Za-z_][A-Za-z0-9_]*)$/;

/** A value a masking step already put in place: it stays as it is. */
const MASK_MARKER = /^\[(?:redacted|masked)\]$/i;

/**
 * The content of a JSON string inside JSON text, after the opening `\"`:
 * a plain character, an escape pair that decodes to another character, or
 * an escaped backslash with the character it escapes (so `\\\"` is a quote
 * inside the string, not its end). The alternatives are disjoint, so a
 * match stays linear.
 */
const ESCAPED_CONTENT = String.raw`(?:[^"\\\n]|\\[^"\\\n]|\\\\(?:\\[^\n]|[^"\\\n]))*`;

/** A whole `\"...\"` value from `lastIndex` (sticky). */
const ESCAPED_QUOTED = new RegExp(String.raw`\\"${ESCAPED_CONTENT}\\"`, 'y');
/** The content of a `\"...\"` value from `lastIndex`, up to its closing `\"` (sticky). */
const ESCAPED_RUN = new RegExp(ESCAPED_CONTENT, 'y');

/** One whole quoted value, in each quoting the assignment rules keep. */
const QUOTED_FORMS: ReadonlyArray<{ form: RegExp; open: string; close: string }> = [
  { form: /^"(?:[^"\\]|\\[\s\S])*"$/, open: '"', close: '"' },
  { form: new RegExp(String.raw`^\\"${ESCAPED_CONTENT}\\"$`), open: '\\"', close: '\\"' },
  { form: /^\$'(?:[^'\\]|\\[\s\S])*'$/, open: "$'", close: "'" },
  { form: /^'(?:[^']|'')*'$/, open: "'", close: "'" },
];

/**
 * Whether a value names or masks a value rather than holding one: empty,
 * a placeholder or a masking marker, bare or in one pair of quotes.
 */
function keepsValue(value: string): boolean {
  for (const { form, open, close } of QUOTED_FORMS)
    if (form.test(value)) {
      const inner = value.slice(open.length, value.length - close.length);
      return inner === '' || PLACEHOLDER.test(inner) || MASK_MARKER.test(inner);
    }
  return value === '' || PLACEHOLDER.test(value) || MASK_MARKER.test(value);
}

/** `[redacted]` in the value's own quotes when it is one quoted part, bare otherwise. */
function redactedValue(value: string): string {
  const quoted = QUOTED_FORMS.find(({ form }) => form.test(value));
  return quoted === undefined ? '[redacted]' : `${quoted.open}[redacted]${quoted.close}`;
}

/** Where the line that holds `from` ends, before its line break (and a CR before it). */
function lineEnd(text: string, from: number): number {
  const newline = text.indexOf('\n', from);
  if (newline < 0) return text.length;
  return text[newline - 1] === '\r' && newline - 1 >= from ? newline - 1 : newline;
}

/** Characters that end an unquoted shell word. */
const WORD_END = new Set([' ', '\t', '\r', '\n', ';', '&', '|', '<', '>', ')']);

/**
 * The end of the shell word that starts at `start`: adjacent quoted and
 * unquoted parts form one word (`'a'b"c"`), an escaped-quote part
 * (`\"a b\"`, JSON text) is one part, a backslash escapes the next
 * character, `${...}` and `$(...)` are one part, and the word ends at
 * unquoted whitespace, `;`, `&`, `|`, `<`, `>` or `)`. A part whose quote
 * or bracket doesn't close on its line runs to the end of the line.
 */
function shellWordEnd(text: string, start: number): number {
  let i = start;
  while (i < text.length) {
    const c = text[i]!;
    if (WORD_END.has(c)) return i;
    if (c === '\\' && text[i + 1] === '"') {
      ESCAPED_QUOTED.lastIndex = i;
      if (!ESCAPED_QUOTED.test(text)) return lineEnd(text, i);
      i = ESCAPED_QUOTED.lastIndex;
      continue;
    }
    if (c === '\\') {
      i = Math.min(i + 2, text.length);
      continue;
    }
    const next = text[i + 1];
    const close =
      c === "'"
        ? closingQuote(text, i + 1, "'", false)
        : c === '"'
          ? closingQuote(text, i + 1, '"', true)
          : c === '$' && next === "'"
            ? closingQuote(text, i + 2, "'", true)
            : c === '$' && (next === '{' || next === '(')
              ? closingQuote(text, i + 2, next === '{' ? '}' : ')', false)
              : null;
    if (close === null) i += 1;
    else if (close < 0) return lineEnd(text, i);
    else i = close + 1;
  }
  return i;
}

/**
 * The index of the character that closes a part opened before `from` (a
 * quote, `}` or `)`), or -1 when the line ends first. With `escapes`, a
 * backslash escapes the next character.
 */
function closingQuote(text: string, from: number, quote: string, escapes: boolean): number {
  for (let i = from; i < text.length; i += 1) {
    const c = text[i]!;
    if (c === '\n') return -1;
    if (escapes && c === '\\') i += 1;
    else if (c === quote) return i;
  }
  return -1;
}

/**
 * The end of a JSON or YAML quoted value that starts at `start` (a `"`,
 * `\"` or `'`), or the end of its line when it doesn't close there. A YAML
 * single-quoted value escapes a quote as `''`.
 */
function quotedValueEnd(text: string, start: number): number {
  if (text.startsWith('\\"', start)) {
    ESCAPED_QUOTED.lastIndex = start;
    return ESCAPED_QUOTED.test(text) ? ESCAPED_QUOTED.lastIndex : lineEnd(text, start);
  }
  if (text[start] === '"') {
    const close = closingQuote(text, start + 1, '"', true);
    return close < 0 ? lineEnd(text, start) : close + 1;
  }
  for (let i = start + 1; i < text.length; i += 1) {
    if (text[i] === '\n') break;
    if (text[i] !== "'") continue;
    if (text[i + 1] !== "'") return i + 1;
    i += 1;
  }
  return lineEnd(text, start);
}

/**
 * The name and separator of a secret assignment or token header:
 * `NAME_SECRET`, `NAME_PASSWORD`, `NAME_TOKEN` (any case, `NAME__TOKEN`
 * too), a bare `token` (a form body or query value, before `=` or `:=`
 * only) or `Private-Token`, `Job-Token`, `Deploy-Token`, then an optional
 * quote (possibly escaped, as in `"NAME": ...` and `\"NAME\": ...`), then
 * `=`, `:=` or `:` with optional spaces or tabs.
 */
const SECRET_HEAD =
  /\b(?:[A-Za-z0-9_]*[A-Za-z0-9]_+(?:SECRET|PASSWORD|TOKEN)|(?<bare>token)|(?<header>(?:private|job|deploy)-token))(?<quote>\\?["'])?(?<separator>[ \t]*:?=[ \t]*|:[ \t]*)/gi;

/** Where a URL query value ends (sticky from `lastIndex`). */
const QUERY_VALUE_END = /[&\s"'#]/g;

/**
 * The quote the whole assignment or header at `at` sits in (`"NAME=x"`,
 * `'NAME=x'`, `\"NAME=x\"`, `"Private-Token: x"`), or null.
 */
function enclosingQuote(text: string, at: number): string | null {
  const before = text.slice(Math.max(0, at - 2), at);
  if (before.endsWith('\\"')) return '\\"';
  return /["']$/.test(before) ? before.at(-1)! : null;
}

/**
 * The end of a value that runs to the closing `enclosing` quote: inside
 * `"` a backslash escapes the next character, inside `'` a doubled `''` is
 * a quote (YAML), inside `\"` the content is JSON-escaped text. A quote
 * that doesn't close on its line runs to the end of the line.
 */
function enclosedEnd(text: string, start: number, enclosing: string): number {
  if (enclosing === '\\"') {
    ESCAPED_RUN.lastIndex = start;
    ESCAPED_RUN.test(text);
    const at = ESCAPED_RUN.lastIndex;
    return text.startsWith('\\"', at) ? at : lineEnd(text, start);
  }
  for (let i = start; i < text.length; i += 1) {
    const c = text[i]!;
    if (c === '\n') break;
    if (enclosing === '"' && c === '\\') i += 1;
    else if (c === enclosing) {
      if (enclosing === "'" && text[i + 1] === "'") i += 1;
      else return i;
    }
  }
  return lineEnd(text, start);
}

/** Whether the name at `at` follows a URL query's `?` or `&` (not a shell `&&`). */
function inQuery(text: string, at: number): boolean {
  const before = text[at - 1];
  return before === '?' || (before === '&' && text[at - 2] !== '&');
}

/**
 * Redacts the whole value of every secret assignment and token header. In
 * the quotes the whole assignment or header sits in (`-e "NAME=a b"`,
 * `-H "Private-Token: x"`), the value runs to the closing quote. Otherwise
 * a value after `=` or `:=` is a URL query value after `?` or `&` and a
 * shell word elsewhere; a value after `:` is one JSON or YAML quoted string
 * (a token header's may also be a bare word). The name, separator and,
 * for one quoted part, the quotes stay. An empty value, a placeholder, a
 * masking marker and a comparison (`==`, `===`) stay as they are.
 */
function redactAssignments(text: string): string {
  const head = new RegExp(SECRET_HEAD);
  let out = '';
  let cursor = 0;
  for (;;) {
    const match = head.exec(text);
    if (match === null) return out + text.slice(cursor);
    const { bare, header, quote, separator } = match.groups as {
      bare?: string;
      header?: string;
      quote?: string;
      separator: string;
    };
    const start = match.index + match[0].length;
    const enclosing = quote === undefined ? enclosingQuote(text, match.index) : null;
    const quoted = /^(?:\\"|"|')/.test(text.slice(start, start + 2));
    let end = -1;
    if (separator.includes('=')) {
      // `NAME == x` compares.
      if (text[start] === '=') end = -1;
      else if (enclosing !== null) end = enclosedEnd(text, start, enclosing);
      else if (inQuery(text, match.index) && !quoted) {
        QUERY_VALUE_END.lastIndex = start;
        end = QUERY_VALUE_END.exec(text)?.index ?? text.length;
      } else end = shellWordEnd(text, start);
    } else if (bare !== undefined) {
      // A bare `token:` is a word in prose or a key of its own: not a secret by name.
    } else if (header !== undefined && enclosing !== null) {
      end = enclosedEnd(text, start, enclosing);
    } else if (quoted) {
      end = quotedValueEnd(text, start);
    } else if (header !== undefined) {
      end = shellWordEnd(text, start);
    }
    if (end < 0) {
      head.lastIndex = start;
      continue;
    }
    const value = text.slice(start, end);
    out += text.slice(cursor, start) + (keepsValue(value) ? value : redactedValue(value));
    cursor = end;
    head.lastIndex = Math.max(end, start + 1);
  }
}

/**
 * `Authorization:` and `Proxy-Authorization:` (the name possibly quoted):
 * a quoted value that ends the line or is followed by `,`, `;`, `)`, `}`
 * or `]` (JSON, YAML, code), or else the rest of the line, so text after a
 * quoted part (`"Token" value`) goes too. Spaces and tabs only around the
 * colon, so a header without a value never takes the next line.
 */
const AUTHORIZATION = new RegExp(
  String.raw`\b((?:proxy-)?authorization(?:\\?["'])?[ \t]*:[ \t]*)(?:("(?:[^"\\\n]|\\[^\n])*"|\\"${ESCAPED_CONTENT}\\"|'[^'\n]*')(?=[ \t]*(?:[,;)}\]\r\n]|$))|[^\r\n]*)`,
  'gi',
);

/**
 * URL credentials: `scheme://user:password@`. The scheme is bounded, so
 * long runs of scheme characters stay linear.
 */
const URL_CREDENTIALS = /([a-z][a-z0-9+.-]{0,24}:\/\/)[^\s/@:"']*:[^\s/@"']+@/gi;

/** Replaces the user and password of each `scheme://user:password@` with `[redacted]`. */
export function redactUrlCredentials(text: string): string {
  return text.replace(URL_CREDENTIALS, '$1[redacted]@');
}

/**
 * The GitLab rule set beyond the runtime's own credentials and generic
 * token shapes: private key blocks, GitLab, cloud, GitHub, Vault and Slack
 * token shapes, HTTP auth headers, secret assignments and token headers,
 * token query values and URL credentials. Runs on decoded text (a JSON
 * string value after parsing), never on escaped JSON. `botMarkers` keeps
 * the agent's marker lines of a merge request description readable
 * ({@link withholdPrivateKeys}).
 */
export function redactSecretText(text: string, options: { botMarkers?: boolean } = {}): string {
  const redacted = redactGitlabTokens(withholdPrivateKeys(text, options))
    .replace(/\b(?:AKIA|ASIA)[A-Z0-9]{16}\b/g, '[redacted]')
    .replace(/\bgh[pousr]_[A-Za-z0-9]{20,}/g, '[redacted]')
    .replace(/\bgithub_pat_[A-Za-z0-9_]{20,}/g, '[redacted]')
    .replace(/\bAIza[A-Za-z0-9_-]{35}/g, '[redacted]')
    .replace(/\bhvs\.[A-Za-z0-9_-]{20,}/g, '[redacted]')
    .replace(/\bxox[abepr]-[A-Za-z0-9-]+/g, '[redacted]')
    .replace(/\bxapp-[A-Za-z0-9-]{10,}/g, '[redacted]')
    .replace(AUTHORIZATION, (match, head: string, quoted: string | undefined) => {
      if (match.slice(head.length).trim() === '') return match;
      if (quoted === undefined) return `${head}[redacted]`;
      const quote = /^(?:\\"|"|')/.exec(quoted)![0];
      return `${head}${quote}[redacted]${quote}`;
    });
  return redactUrlCredentials(redactAssignments(redacted));
}

/**
 * A JSON key whose string value is a secret by name: an HTTP auth or
 * GitLab token header, or a `*_token`, `*_secret` or `*_password` name,
 * the names the text rules cover. Any case.
 */
const SECRET_KEY =
  /^(?:(?:proxy-)?authorization|(?:private|job|deploy)-token|[a-z0-9_]*[a-z0-9]_+(?:token|secret|password))$/i;

/**
 * Structural identity fields of a GitLab answer: branch and ref names,
 * project paths and URLs, IDs and commit SHAs. The app compares them
 * exactly with what it recorded, and they carry names, not file content,
 * so the pattern rules skip them. Everything below such a key counts
 * (`references.full`, `parent_ids[0]`).
 */
const IDENTITY_KEYS = new Set([
  'source_branch',
  'target_branch',
  'ref',
  'default_branch',
  'path',
  'path_with_namespace',
  'name_with_namespace',
  'full_path',
  'http_url_to_repo',
  'ssh_url_to_repo',
  'web_url',
  'references',
  'id',
  'iid',
  'sha',
  'short_id',
  'parent_ids',
]);

const isIdentityKey = (key: string, operation: string) =>
  IDENTITY_KEYS.has(key) ||
  key.endsWith('_sha') ||
  // A branch answer names its branch in `name`.
  (key === 'name' && operation === 'list_branches') ||
  // A review comment is placed with the exact paths of the diff.
  ((key === 'old_path' || key === 'new_path') && operation === 'locate_merge_request_lines') ||
  // An upload answer's `url` and `markdown` carry its file name; the
  // normalizer accepts only `/uploads/<hex>/<file name>` and its link.
  ((key === 'url' || key === 'markdown') && operation === 'upload_project_file');

/** The operations whose answer is a merge request or a list of them. */
const MERGE_REQUEST_ANSWERS = new Set([
  'get_merge_request',
  'list_merge_requests',
  'create_merge_request',
  'update_merge_request',
  'set_merge_request_state',
  'mark_merge_request_ready',
  'mark_merge_request_draft',
]);

/** How the runtime redacts one GitLab answer. */
export interface GitlabAnswerRedaction {
  /** The validated operation (`search` with its `scope`). */
  operation: string;
  scope?: string;
  /** Replaces the exact credentials the runtime holds. */
  held: (text: string) => string;
}

/**
 * A parsed GitLab answer with every string redacted after decoding, the
 * structure unchanged. Keys and free text get the held credentials, the
 * generic token shapes and the GitLab rule set; a merge request
 * description keeps the agent's marker lines from withheld key blocks. A
 * string under a secret key ({@link SECRET_KEY}) is redacted whole. An
 * identity field ({@link IDENTITY_KEYS}) gets the held credentials and the
 * URL credential rule only, so the app reads it exactly.
 */
export function redactGitlabAnswer(value: unknown, redaction: GitlabAnswerRedaction): unknown {
  const { operation, scope, held } = redaction;
  const mergeRequests =
    MERGE_REQUEST_ANSWERS.has(operation) || (operation === 'search' && scope === 'merge_requests');
  const free = (text: string, botMarkers = false) =>
    redactSecretText(redactTokenShapes(held(text)), { botMarkers });
  const walk = (entry: unknown, key: string | null, identity: boolean): unknown => {
    if (typeof entry === 'string') {
      if (identity) return redactUrlCredentials(held(entry));
      if (key !== null && SECRET_KEY.test(key) && !keepsValue(entry)) return '[redacted]';
      return free(entry, mergeRequests && key === 'description');
    }
    if (Array.isArray(entry)) return entry.map((item) => walk(item, key, identity));
    if (entry !== null && typeof entry === 'object')
      return Object.fromEntries(
        Object.entries(entry).map(([name, item]) => [
          free(name),
          walk(item, name, identity || isIdentityKey(name, operation)),
        ]),
      );
    return entry;
  };
  return walk(value, null, false);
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
