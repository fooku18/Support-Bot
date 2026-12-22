import { createHash } from 'node:crypto';
import { publicWebUrl } from '../integrations/web/gemini-reader.js';
import type { StageLogger } from '../infrastructure/logger.js';

/**
 * The web access policy of Slack runs and Studio (`WEB_LOOKUP_TAINT_MODE`).
 *
 * Once a conversation has run a private tool, its web lookups must not carry
 * model-chosen text out: hosted web search leaves the run, and `web_fetch`
 * reads only the exact URLs a person sent in the conversation. Before that,
 * `web_fetch` also reads a URL from this run's own web search results.
 *
 * - `enforce` (default): refuses what the policy does not allow.
 * - `log`: allows it and writes a content-free `web_lookup_taint_would_block`
 *   line (run ID, tool, reason; never a URL or a query).
 * - `off`: allows it without a line.
 *
 * Every mode keeps the state: each turn loads (and so records) it, a
 * private tool commits the latch and a person's links are kept, so a later
 * switch to `enforce` finds no conversation clean that ran a private tool.
 * `off` and `log` only stop refusing lookups. A latch write that fails ends
 * the run before the private tool runs, in every mode, and writes the
 * content-free line `web_lookup_latch_unconfirmed` (run ID, tool, reason).
 *
 * Code Mode never offers `web_fetch`, in every mode.
 */
export const WEB_LOOKUP_TAINT_MODES = ['off', 'log', 'enforce'] as const;
export type WebLookupTaintMode = (typeof WEB_LOOKUP_TAINT_MODES)[number];
export const DEFAULT_WEB_LOOKUP_TAINT_MODE: WebLookupTaintMode = 'enforce';

/** The fixed refusal of a `web_fetch` URL the policy does not allow. */
export const WEB_FETCH_REFUSAL =
  'web_fetch refused: it reads only a link a person sent in this conversation exactly as sent, or before any private tool ran, a link from this run’s web search results. Do not retry with another URL; ask the person to send the link.';

export class WebFetchRefused extends Error {
  override name = 'WebFetchRefused';
  constructor() {
    super(WEB_FETCH_REFUSAL);
  }
}

/**
 * Tools whose output is not private data (D5). Every other tool counts as
 * private, so a tool the catalog adds later latches until it is listed here.
 * `search_tools` and `load_tool` return the tool catalog only.
 */
const PUBLIC_TOOLS = new Set([
  'web_fetch',
  'web_search',
  'ask_user',
  'update_steps',
  'chart',
  'offer_change',
  'schedule_followup',
  'stay_silent',
  'propose_plan',
  'route_to_coding',
  // Returns only the post's outcome and link, or the public channels it offers
  // to the thread as destinations: the summary is the model's own.
  'slack_cross_post',
  'search_tools',
  'load_tool',
]);

/** Whether running `tool` brings private data into the conversation. */
export function privateTool(tool: string): boolean {
  return !PUBLIC_TOOLS.has(tool);
}

const digest = (value: string) => createHash('sha256').update(value).digest('hex');

/** The policy's key for a URL: the hash of its normalized public form, or null. */
export function webUrlKey(value: unknown): string | null {
  try {
    return digest(publicWebUrl(value).href);
  } catch {
    return null;
  }
}

const SLACK_LINK = /<(https?:\/\/[^<>|\s]+)(?:\|[^<>]*)?>/gi;
const BARE_URL = /https?:\/\/[^\s<>"'`|]+/gi;
const TRAILING = /[.,;:!?'"*_~]/;
const CLOSING: Record<string, string> = { ')': '(', ']': '[', '}': '{' };

const count = (value: string, char: string) => value.split(char).length - 1;

/**
 * Where a plain URL in prose ends: before its trailing `.,;:!?'"*_~` marks
 * and before a trailing `)`, `]` or `}` that has no opening match in the
 * URL. So `(see https://example.com/a_(b)).` ends after `(b)`.
 */
function plainUrl(value: string) {
  let url = value;
  for (;;) {
    const last = url.at(-1)!;
    const opening = CLOSING[last];
    if (opening ? count(url, last) > count(url, opening) : TRAILING.test(last))
      url = url.slice(0, -1);
    else return url;
  }
}

/**
 * The URLs a person wrote in `text`, one per occurrence: Slack's `<url>`
 * and `<url|label>` forms exactly as given, and plain URLs as `plainUrl`
 * ends them. No shorter or longer variant counts. `text` is read
 * literally: Slack text arrives with its entities (`&amp;`, `&lt;`, `&gt;`)
 * decoded once at the Slack ingress, and Studio text never has any.
 */
export function linkedUrls(text: string): string[] {
  const found = new Set<string>();
  for (const match of text.matchAll(SLACK_LINK)) found.add(match[1]!);
  const plain = text.replace(SLACK_LINK, ' ');
  for (const match of plain.matchAll(BARE_URL)) {
    const url = plainUrl(match[0]);
    if (/^https?:\/\/./i.test(url)) found.add(url);
  }
  return [...found];
}

/** The keys of the public URLs in `texts`. */
export function humanUrlKeys(texts: Iterable<string>): string[] {
  const keys = new Set<string>();
  for (const text of texts)
    for (const url of linkedUrls(text)) {
      const key = webUrlKey(url);
      if (key) keys.add(key);
    }
  return [...keys];
}

/** The URLs of a provider web search result, in the shapes the routes return. */
export function searchResultUrls(result: unknown): string[] {
  const urls: string[] = [];
  const visit = (value: unknown, depth: number) => {
    if (depth > 4 || !value || typeof value !== 'object') return;
    if (Array.isArray(value)) {
      for (const item of value) visit(item, depth + 1);
      return;
    }
    const record = value as Record<string, unknown>;
    if (
      typeof record.url === 'string' &&
      (record.type === 'web_search_result' || record.type === 'url')
    )
      urls.push(record.url);
    if (Array.isArray(record.sources)) visit(record.sources, depth + 1);
  };
  visit(result, 0);
  return urls;
}

/** Durable state of one conversation. */
export interface WebAccessStore {
  /** Whether the conversation counts as private, and the human URL keys it holds. */
  load(): Promise<{ latched: boolean; humanUrls: Iterable<string> }>;
  /** Commits the latch; resolves only once it is stored. */
  latch(): Promise<void>;
  /** Keeps human URL keys for later turns; a no-op where history supplies them. */
  rememberUrls(keys: string[]): Promise<void>;
}

export interface WebAccess {
  readonly mode: WebLookupTaintMode;
  /** Loads the state; a storage error counts the conversation as private. */
  load(): Promise<void>;
  /** Called before `tool` executes: a private tool sets and commits the latch first. */
  beforeTool(tool: string): Promise<void>;
  /** Whether hosted web search may still be offered and dispatched. */
  searchAllowed(): Promise<boolean>;
  /** URLs a person sent; resolves once they are kept for later turns. */
  noteHuman(texts: Iterable<string>): Promise<void>;
  /** URLs of this run's own web search results, as the provider returned them. */
  noteSearchResults(urls: Iterable<string>): void;
  /** Throws `WebFetchRefused` for a URL the policy does not allow. */
  checkFetch(url: URL): Promise<void>;
}

type Reason = 'latched' | 'unknown_origin' | 'not_human';

/**
 * One run's policy for its conversation: create one per run, and share it
 * between the run's processors, tools and model transport. The latch flag
 * is set synchronously before the store write, so no tool call of the same
 * step and no concurrent call reads an unlatched state. `runId` names the
 * run in log lines.
 */
export function createWebAccess(options: {
  mode: WebLookupTaintMode;
  store: WebAccessStore;
  log: StageLogger;
  runId(): string;
}): WebAccess {
  const { mode, store, log } = options;
  let loaded: Promise<{ latched: boolean; humans: Set<string> }> | undefined;
  let latched = false;
  let committing: Promise<boolean> | undefined;
  const searched = new Set<string>();
  const reported = new Set<string>();
  const state = () =>
    (loaded ??= store.load().then(
      (s) => ({ latched: s.latched, humans: new Set(s.humanUrls) }),
      (error: unknown) => {
        log.warn(
          `web lookup state unavailable run_id=${options.runId()} error=${error instanceof Error ? error.name : 'unknown'}`,
        );
        return { latched: true, humans: new Set<string>() };
      },
    ));
  const isLatched = async () => latched || (await state()).latched;
  /** Content-free: the run, the tool and the reason only. */
  const violation = (tool: string, reason: Reason) => {
    const line = `run_id=${options.runId()} tool=${tool} reason=${reason}`;
    if (mode === 'log') {
      if (reported.has(line)) return;
      reported.add(line);
      log.info(`web_lookup_taint_would_block ${line}`);
    } else log.info(`web_lookup_taint_blocked ${line}`);
  };
  return {
    mode,
    async load() {
      await state();
    },
    async beforeTool(tool) {
      if (!privateTool(tool)) return;
      // Set first: no call of this step and no concurrent one reads an
      // unlatched state, also when the write fails.
      latched = true;
      // Every private call waits for the one pending commit, also a
      // concurrent one. A failed write is retried by the next private call.
      const attempt = (committing ??= store.latch().then(
        () => true,
        (error: unknown) => {
          committing = undefined;
          log.warn(
            `web_lookup_latch_unconfirmed run_id=${options.runId()} tool=${tool} reason=${error instanceof Error ? error.name : 'unknown'}`,
          );
          return false;
        },
      ));
      // In every mode: a private tool never runs on a latch that is not stored.
      if (!(await attempt)) throw new Error('web_lookup_latch_unconfirmed');
    },
    async searchAllowed() {
      if (mode === 'off' || !(await isLatched())) return true;
      violation('web_search', 'latched');
      return mode === 'log';
    },
    async noteHuman(texts) {
      const keys = humanUrlKeys(texts);
      if (!keys.length) return;
      const { humans } = await state();
      const fresh = keys.filter((key) => !humans.has(key));
      for (const key of fresh) humans.add(key);
      if (!fresh.length) return;
      try {
        await store.rememberUrls(fresh);
      } catch (error) {
        log.warn(
          `web lookup human links not kept run_id=${options.runId()} error=${error instanceof Error ? error.name : 'unknown'}`,
        );
      }
    },
    noteSearchResults(urls) {
      for (const url of urls) {
        const key = webUrlKey(url);
        if (key) searched.add(key);
      }
    },
    async checkFetch(url) {
      if (mode === 'off') return;
      const key = digest(url.href);
      const { humans } = await state();
      if (humans.has(key)) return;
      const tainted = await isLatched();
      if (!tainted && searched.has(key)) return;
      violation('web_fetch', tainted ? 'not_human' : 'unknown_origin');
      if (mode === 'enforce') throw new WebFetchRefused();
    },
  };
}

/** A policy that allows no lookup: missing identity or state fails closed. */
export function closedWebAccess(mode: WebLookupTaintMode, log: StageLogger, runId = 'none') {
  return createWebAccess({
    mode,
    log,
    runId: () => runId,
    store: {
      load: async () => ({ latched: true, humanUrls: [] }),
      latch: async () => {},
      rememberUrls: async () => {},
    },
  });
}
