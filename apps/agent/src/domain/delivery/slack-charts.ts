export const CHART_LIMITS = {
  charts: 2,
  title: 50,
  label: 20,
  axisLabel: 50,
  series: 12,
  categories: 20,
} as const;
export const CHART_TYPES = ['line', 'bar', 'area', 'pie'] as const;

export const CHART_NOT_SHOWN = '_Chart not shown._';

type Json = Record<string, unknown>;
export type ChartBlock = { type: 'data_visualization'; title: string; chart: Json };
type TableCell =
  | { type: 'raw_text'; text: string }
  | { type: 'rich_text'; elements: { type: 'rich_text_section'; elements: Json[] }[] };
type TableBlock = { type: 'table'; column_settings: { is_wrapped: true }[]; rows: TableCell[][] };
type VerbatimBlock = {
  type: 'rich_text';
  elements: [{ type: 'rich_text_preformatted'; elements: [{ type: 'text'; text: string }] }];
};
export type ReplyPart =
  | { kind: 'text'; text: string }
  | { kind: 'chart'; block: ChartBlock }
  | { kind: 'table'; block: TableBlock; text: string }
  | { kind: 'verbatim'; block: VerbatimBlock; text: string };

const OPENING = /^ {0,3}(`{3,}|~{3,})(.*)$/;
const VERBATIM = 'verbatim';

/**
 * `text` in a `verbatim` fence: shown exactly, character for character, as
 * a preformatted rich-text block, with no Markdown or mention parsing. The
 * fence is longer than any backtick run in the text, so a fence inside it
 * (```` ``` ````) is part of the text.
 */
export function verbatimFence(text: string): string {
  const longest = Math.max(0, ...(text.match(/`+/g) ?? []).map((run) => run.length));
  const fence = '`'.repeat(Math.max(3, longest + 1));
  return `${fence}${VERBATIM}\n${text}\n${fence}`;
}

/** @public */
export function replyParts(text: string): ReplyPart[] {
  if (!text.includes('```chart') && !text.includes('```verbatim') && !text.includes('|'))
    return [{ kind: 'text', text }];
  const lines = text.split('\n');
  const parts: ReplyPart[] = [];
  let charts = 0;
  let seenTable = false;
  /** A chart or verbatim fence became its own part. */
  let convertedFence = false;
  let pending: string[] = [];
  const flush = () => {
    const value = pending
      .join('\n')
      .replace(/^(?:[ \t]*\r?\n)+/, '')
      .trimEnd();
    if (value) parts.push({ kind: 'text', text: value });
    pending = [];
  };
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i] ?? '';
    const open = OPENING.exec(line);
    if (!open) {
      const header = tableCells(line);
      if (header && isDivider(lines[i + 1], header.length)) {
        const start = i;
        const width = header.length;
        const rows = [header.map(cellText)];
        i++;
        while (i + 1 < lines.length) {
          const next = lines[i + 1] ?? '';
          const row = tableCells(next);
          if (!row || OPENING.test(next)) break;
          i++;
          if (row.length === width && row.every((cell) => /^:?-{3,}:?$/.test(cell.trim())))
            continue;
          // Keep short rows sparse until the native table or list fits its budget.
          const cells = row.slice(0, width - 1).map(cellText);
          if (row.length >= width) cells.push(cellText(row.slice(width - 1).join('|')));
          rows.push(cells);
        }
        flush();
        const source = lines.slice(start, i + 1).join('\n');
        const chars = rows.reduce((sum, row) => row.reduce((n, cell) => n + cell.length, sum), 0);
        // Count separators (including for missing cells), newlines and bullet prefixes
        // before joining: the list should never allocate more than the original Markdown.
        const listLength = chars + 2 * (width - 1) * rows.length + 3 * (rows.length - 1);
        const text =
          listLength < source.length
            ? rows
                .map(
                  (row, index) =>
                    (index === 0 ? '' : '- ') + row.join(', ') + ', '.repeat(width - row.length),
                )
                .join('\n')
            : source;
        if (!seenTable && width <= 20 && rows.length <= 100 && chars <= 10000) {
          seenTable = true;
          parts.push({
            kind: 'table',
            text,
            block: {
              type: 'table',
              column_settings: header.map(() => ({ is_wrapped: true })),
              rows: rows.map((row) => header.map((_, column) => tableCell(row[column] ?? ''))),
            },
          });
        } else parts.push({ kind: 'text', text });
        continue;
      }
      pending.push(line);
      continue;
    }
    const marker = open[1] ?? '';
    const close = lines.findIndex((candidate, j) => j > i && isClosing(candidate, marker));
    if (close < 0) {
      pending.push(...lines.slice(i));
      break;
    }
    const info = (open[2] ?? '').trim();
    const content = lines.slice(i + 1, close).join('\n');
    if (marker.startsWith('`') && info === VERBATIM && content.trim()) {
      convertedFence = true;
      flush();
      parts.push({
        kind: 'verbatim',
        text: lines.slice(i, close + 1).join('\n'),
        block: {
          type: 'rich_text',
          elements: [
            { type: 'rich_text_preformatted', elements: [{ type: 'text', text: content }] },
          ],
        },
      });
      i = close;
      continue;
    }
    if (marker !== '```' || info !== 'chart') {
      pending.push(...lines.slice(i, close + 1));
      i = close;
      continue;
    }
    convertedFence = true;
    flush();
    const block = chartBlock(lines.slice(i + 1, close).join('\n'));
    if (!block || charts >= CHART_LIMITS.charts) pending.push(CHART_NOT_SHOWN, '');
    else {
      charts++;
      parts.push({ kind: 'chart', block });
    }
    i = close;
  }
  if (!parts.length && !convertedFence) return [{ kind: 'text', text }];
  flush();
  const merged = mergeText(parts);
  const [first] = merged;
  if (!convertedFence && !seenTable && first?.kind === 'text' && first.text.length > text.length)
    return [{ kind: 'text', text }];
  return merged;
}

function tableCell(source: string): TableCell {
  if (!source) return { type: 'rich_text', elements: [] };
  const elements = cellElements(source, false);
  if (elements.length === 1 && elements[0]?.type === 'text' && !elements[0].style)
    return { type: 'raw_text', text: source };
  return { type: 'rich_text', elements: [{ type: 'rich_text_section', elements }] };
}

function cellElements(source: string, bold: boolean): Json[] {
  const elements: Json[] = [];
  const style = bold ? { style: { bold: true } } : {};
  const inline =
    /\[([^\]]+)\]\((https?:\/\/[^\s()]+)\)|\*\*(?=\S)(.+?)(?<=\S)\*\*|(?<!\w)__(?=\S)(.+?)(?<=\S)__(?!\w)|(`+)(.+?)\5/gs;
  let end = 0;
  for (const match of source.matchAll(inline)) {
    if (match.index > end)
      elements.push({ type: 'text', text: source.slice(end, match.index), ...style });
    const [, label, url, stars, underscores, , code] = match;
    if (url) elements.push({ type: 'link', text: label, url, ...style });
    else if (code)
      elements.push({ type: 'text', text: code, style: { ...style.style, code: true } });
    else if (!bold) elements.push(...cellElements(stars ?? underscores ?? '', true));
    else elements.push({ type: 'text', text: match[0], ...style });
    end = match.index + match[0].length;
  }
  if (end < source.length || !elements.length)
    elements.push({ type: 'text', text: source.slice(end), ...style });
  return elements;
}

function tableCells(line: string): string[] | null {
  if (!line.includes('|') || /^(?: {4}|\t)/.test(line)) return null;
  const source = line.trim();
  const cells: string[] = [];
  let start = 0;
  const codeSpanOrSeparator = /(?<![\\`])(`+)(?!`).*?(?<!`)\1(?!`)|(?<!\\)\|/g;
  for (const match of source.matchAll(codeSpanOrSeparator)) {
    if (match[0] !== '|') continue;
    cells.push(source.slice(start, match.index));
    start = match.index + 1;
  }
  if (!cells.length) return null;
  cells.push(source.slice(start));
  if (cells[0] === '') cells.shift();
  if (cells.at(-1) === '') cells.pop();
  return cells.length ? cells : null;
}

function cellText(cell: string): string {
  return cell
    .trim()
    .replaceAll('\\|', '|')
    .replace(/(`+).*?\1|<br\s*\/?>/gi, (token) => (token.startsWith('<') ? '\n' : token));
}

function isDivider(line: string | undefined, width: number): boolean {
  const cells = line && tableCells(line);
  return !!cells && cells.length === width && cells.every((cell) => /^:?-+:?$/.test(cell.trim()));
}

function isClosing(line: string, marker: string): boolean {
  const close = /^ {0,3}(`{3,}|~{3,})[ \t]*\r?$/.exec(line)?.[1];
  return close !== undefined && close[0] === marker[0] && close.length >= marker.length;
}

/** @public */
export function replyFallback(parts: ReplyPart[]): string {
  return parts
    .map((part) => (part.kind === 'chart' ? `[Chart: ${part.block.title}]` : part.text))
    .join('\n\n');
}

/** @public */
export function hasVisualBlocks(parts: ReplyPart[]): boolean {
  return parts.some((part) => part.kind !== 'text');
}

/** @public */
export function withoutVisualBlocks(parts: ReplyPart[]): ReplyPart[] {
  return mergeText(
    parts.map((part) => ({
      kind: 'text',
      text: part.kind === 'chart' ? CHART_NOT_SHOWN : part.text,
    })),
  );
}

function mergeText(parts: ReplyPart[]): ReplyPart[] {
  const merged: ReplyPart[] = [];
  for (const part of parts) {
    const previous = merged.at(-1);
    if (part.kind === 'text' && previous?.kind === 'text')
      merged[merged.length - 1] = { kind: 'text', text: `${previous.text}\n\n${part.text}` };
    else merged.push(part);
  }
  return merged;
}

export function chartBlock(source: string): ChartBlock | null {
  let spec: unknown;
  try {
    spec = JSON.parse(source);
  } catch {
    return null;
  }
  if (!isRecord(spec)) return null;
  const { type, title, categories, series } = spec;
  if (
    !CHART_TYPES.includes(type as (typeof CHART_TYPES)[number]) ||
    !text(title, CHART_LIMITS.title)
  )
    return null;
  if (
    !Array.isArray(categories) ||
    categories.length < 1 ||
    categories.length > CHART_LIMITS.categories ||
    !categories.every((c) => text(c, CHART_LIMITS.label)) ||
    new Set(categories).size !== categories.length
  )
    return null;
  if (!Array.isArray(series) || series.length < 1 || series.length > CHART_LIMITS.series)
    return null;
  const named: Array<{ name: string; values: number[] }> = [];
  for (const s of series) {
    if (
      !isRecord(s) ||
      !text(s.name, CHART_LIMITS.label) ||
      !Array.isArray(s.values) ||
      s.values.length !== categories.length ||
      !s.values.every((v) => typeof v === 'number' && Number.isFinite(v))
    )
      return null;
    named.push({ name: s.name, values: s.values });
  }
  if (new Set(named.map((s) => s.name)).size !== named.length) return null;
  const points = (values: number[]) => categories.map((label, i) => ({ label, value: values[i] }));
  let chart: Json;
  if (type === 'pie') {
    const [only] = named;
    if (named.length !== 1 || !only?.values.every((v) => v > 0)) return null;
    chart = { type, segments: points(only.values) };
  } else {
    const axis: Json = { categories };
    for (const key of ['x_label', 'y_label'] as const) {
      if (spec[key] === undefined) continue;
      if (!text(spec[key], CHART_LIMITS.axisLabel)) return null;
      axis[key] = spec[key];
    }
    chart = {
      type,
      series: named.map((s) => ({ name: s.name, data: points(s.values) })),
      axis_config: axis,
    };
  }
  return { type: 'data_visualization', title, chart };
}

function text(value: unknown, max: number): value is string {
  return typeof value === 'string' && value.trim().length > 0 && [...value].length <= max;
}

function isRecord(value: unknown): value is Json {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}
