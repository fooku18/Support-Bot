import { setTimeout as sleep } from 'node:timers/promises';
import { providerEstimate } from './estimate.js';
import type { ModelBinding } from './access.js';
import { ModelRequestAdmissionError, admitModelRequest } from './request-budget.js';
import type { RequestObservation } from './ledger.js';
import { ExecutorError, answerFailure, providerHttpFailure } from './failure.js';
import { createStageLogger, type StageLogger } from '../../infrastructure/logger.js';

type Usage = Pick<RequestObservation, 'inputTokens' | 'outputTokens'> & {
  providerUsage?: Record<string, unknown>;
};
const MAX_ACCOUNTING_LINE = 256 * 1024;
const defaultLog = createStageLogger('model-transport');

/**
 * Connection failures that end a dispatch before any response arrives, such
 * as a pooled connection the gateway already closed. They get up to three
 * re-authorized dispatches with growing delays, because the gateway resets
 * fresh connections in short bursts too. An expired request deadline never
 * does.
 *
 * `UND_ERR_PRX_CONN` is an egress proxy that closed the connection without
 * answering the CONNECT, so no request has left the agent. A CONNECT that the
 * proxy refuses with a status is not in this set (see `connectRetryDelay`).
 */
const RECONNECTABLE = new Set([
  'ECONNRESET',
  'ECONNREFUSED',
  'EPIPE',
  'EAI_AGAIN',
  'UND_ERR_SOCKET',
  'UND_ERR_CLOSED',
  'UND_ERR_CONNECT_TIMEOUT',
  'UND_ERR_PRX_CONN',
]);
const RECONNECT_DELAYS_MS = [250, 1000, 3000];

/**
 * Refusals that pass on their own: a rate or capacity limit, or a gateway
 * without a working upstream. No answer has started, so no tool call can run
 * twice. They share the re-authorized dispatches of the connection failures,
 * with delays that can outlast a short limit. Other statuses are final: the
 * provider may have done the work (500, 504), or would refuse it again.
 *
 * These are statuses of an answer to the request itself. A 5xx with which the
 * egress proxy refuses the CONNECT is retried whatever its number, because no
 * byte of the request was sent (see `connectRetryDelay`).
 *
 * Model dispatches also retry a 404 without a JSON content type (see
 * `proxyNotFound`). The web reader shares this set and keeps 404 final.
 */
export const RETRYABLE_STATUS: ReadonlySet<number> = new Set([429, 502, 503]);
const STATUS_DELAYS_MS = [2000, 5000, 15_000];
/** A longer `Retry-After` fails the request at once instead of holding the run. */
const MAX_RETRY_AFTER_MS = 30_000;
/** No dispatch after a refusal starts later than this after the first one. */
const STATUS_RETRY_WINDOW_MS = 120_000;

/** The wait a `Retry-After` header asks for (seconds or an HTTP date); 0 without a valid one. */
export function retryAfterMs(header: string | null) {
  const value = header?.trim();
  if (!value) return 0;
  if (/^\d+$/.test(value)) return Number(value) * 1000;
  const at = Date.parse(value);
  return Number.isNaN(at) ? 0 : Math.max(0, at - Date.now());
}

/**
 * A 404 that a proxy in front of the provider answered itself, such as a
 * gateway that briefly lost its route: no JSON content type, usually no body.
 * The model providers answer their own errors, an unknown model included,
 * with JSON. Such a 404 is retried like a 503 and, once final, fails as
 * `transient` instead of `model_unavailable`.
 *
 * The model dispatchers keep an idle connection for undici's default 4 s
 * (no `Keep-Alive` hint from the server), directly or through the CONNECT
 * tunnel. So the retry after 2 s reuses the pooled connection and reaches the
 * same proxy instance, and the retries after 5 s and 15 s open a new
 * connection, which the proxy's load balancer can send to another instance.
 */
function proxyNotFound(response: Response) {
  if (response.status !== 404) return false;
  const type = response.headers.get('content-type')?.split(';')[0]?.trim().toLowerCase();
  return !type || (type !== 'application/json' && !type.endsWith('+json'));
}

/** The wait before the dispatch after refused `attempt`; undefined when the refusal is final. */
function statusRetryDelay(response: Response, attempt: number, sinceFirstMs: number) {
  const delay = STATUS_DELAYS_MS[attempt - 1];
  if (
    response.redirected ||
    delay === undefined ||
    !(RETRYABLE_STATUS.has(response.status) || proxyNotFound(response))
  )
    return undefined;
  const asked = retryAfterMs(response.headers.get('retry-after'));
  const wait = Math.max(delay, asked);
  return asked > MAX_RETRY_AFTER_MS || sinceFirstMs + wait > STATUS_RETRY_WINDOW_MS
    ? undefined
    : wait;
}

/** A failed fetch's error and its causes, outermost first. */
function* causeChain(error: unknown) {
  let current = error;
  for (let depth = 0; depth < 4 && current && typeof current === 'object'; depth++) {
    yield current as { code?: unknown; message?: unknown };
    current = (current as { cause?: unknown }).cause;
  }
}

/**
 * Error class name and system or undici code of a failed fetch, searched
 * through its cause chain. Only fixed identifiers are returned; messages can
 * carry URLs or reflected text and are never logged.
 */
export function fetchFailure(error: unknown) {
  const name =
    error instanceof Error && /^[A-Za-z]{1,40}$/.test(error.name) ? error.name : 'unknown';
  for (const { code } of causeChain(error))
    if (typeof code === 'string' && /^[A-Z][A-Z0-9_]{1,40}$/.test(code)) return { name, code };
  return { name, code: 'unknown' };
}

/**
 * The status with which the egress proxy refused the CONNECT of a failed
 * fetch; undefined for any other failure. undici's `ProxyAgent` gives every
 * refusal the same code and keeps the status only in the message, so it is
 * read there. Only the number is returned.
 */
function refusedConnectStatus(error: unknown) {
  for (const { code, message } of causeChain(error)) {
    if (code !== 'UND_ERR_ABORTED' || typeof message !== 'string') continue;
    const status = /^Proxy response \((\d{3})\) !== 200/.exec(message)?.[1];
    if (status) return Number(status);
  }
  return undefined;
}

/**
 * The wait before the dispatch after a CONNECT refused with `status`;
 * undefined when the refusal is final. A 5xx means that the proxy could not
 * reach the upstream, like a 502 of the gateway, so it gets the same delays
 * and window. Any other status, such as a host that is not allowed (403),
 * would be refused again.
 */
function connectRetryDelay(status: number, attempt: number, sinceFirstMs: number) {
  const delay = STATUS_DELAYS_MS[attempt - 1];
  return status < 500 ||
    status > 599 ||
    delay === undefined ||
    sinceFirstMs + delay > STATUS_RETRY_WINDOW_MS
    ? undefined
    : delay;
}

function hostedTools(body: Record<string, unknown>, route: ModelBinding['selection']['route']) {
  if (body.tools === undefined) return [];
  if (!Array.isArray(body.tools)) throw answerFailure('config');
  return body.tools.filter((tool): tool is Record<string, unknown> => {
    if (!tool || typeof tool !== 'object' || Array.isArray(tool)) throw answerFailure('config');
    if (route === 'openai') return tool.type !== 'function';
    if (route === 'vertex-gemini')
      return Object.keys(tool).length !== 1 || !Array.isArray(tool.functionDeclarations);
    return tool.type !== undefined && tool.type !== 'custom';
  });
}

function readEvent(line: string, usage: Usage, stream: { terminal: boolean; error: boolean }) {
  const payload = line.startsWith('data:') ? line.slice(5).trim() : line.trim();
  if (!payload.startsWith('{')) return;
  try {
    const event = JSON.parse(payload);
    const data =
      event.message?.usage ?? event.response?.usage ?? event.usageMetadata ?? event.usage;
    if (data && typeof data === 'object') usage.providerUsage = { ...usage.providerUsage, ...data };
    const input = data?.input_tokens ?? data?.promptTokenCount;
    const candidates = data?.candidatesTokenCount ?? 0;
    const thoughts = data?.thoughtsTokenCount ?? 0;
    const output =
      data?.output_tokens ??
      ((data?.candidatesTokenCount !== undefined || data?.thoughtsTokenCount !== undefined) &&
      Number.isSafeInteger(candidates) &&
      candidates >= 0 &&
      Number.isSafeInteger(thoughts) &&
      thoughts >= 0
        ? candidates + thoughts
        : undefined);
    if (Number.isSafeInteger(input) && input >= 0) usage.inputTokens = input;
    if (Number.isSafeInteger(output) && output >= 0) usage.outputTokens = output;
    if (
      event.type === 'message_stop' ||
      event.type === 'response.completed' ||
      event.type === 'response.incomplete' ||
      (Array.isArray(event.candidates) &&
        event.candidates.some((c: { finishReason?: string }) => c.finishReason))
    )
      stream.terminal = true;
    if (event.type === 'error' || event.type === 'response.failed' || event.error)
      stream.error = true;
  } catch {
    // The SDK interprets the provider payload. Accounting accepts counts only.
  }
}

function observeResponse(
  response: Response,
  signal: AbortSignal,
  finish: (outcome: RequestObservation['outcome'], usage?: Usage) => void,
) {
  if (!response.body) {
    finish('interrupted');
    return response;
  }
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  const sse = response.headers.get('content-type')?.includes('text/event-stream') ?? false;
  const state = { terminal: false, error: false };
  const usage: Usage = { inputTokens: null, outputTokens: null };
  const onAbort = () => finish('interrupted', usage);
  let line = '';
  let discarded = false;
  const consume = (text: string) => {
    const parts = sse ? text.split('\n') : [text];
    for (let i = 0; i < parts.length; i++) {
      if (i > 0) {
        if (!discarded) readEvent(line, usage, state);
        discarded = false;
        line = '';
      }
      const part = parts[i]!;
      if (!discarded && line.length + part.length <= MAX_ACCOUNTING_LINE) line += part;
      else {
        discarded = true;
        line = '';
      }
    }
  };
  signal.addEventListener('abort', onAbort, { once: true });
  if (signal.aborted) onAbort();
  const end = (outcome: RequestObservation['outcome']) => {
    signal.removeEventListener('abort', onAbort);
    finish(outcome, usage);
  };
  return new Response(
    new ReadableStream<Uint8Array>({
      async pull(controller) {
        try {
          const next = await reader.read();
          if (next.done) {
            consume(decoder.decode());
            if (!discarded) readEvent(line, usage, state);
            end(state.error ? 'failed' : !sse || state.terminal ? 'completed' : 'interrupted');
            controller.close();
          } else {
            consume(decoder.decode(next.value, { stream: true }));
            controller.enqueue(next.value);
          }
        } catch (error) {
          end('interrupted');
          controller.error(error);
        }
      },
      async cancel(reason) {
        end('interrupted');
        await reader.cancel(reason);
      },
    }),
    {
      status: response.status,
      statusText: response.statusText,
      headers: response.headers,
    },
  );
}

export function guardedModelFetch(options: {
  binding: ModelBinding;
  endpoint: (url: URL) => boolean;
  beforeDispatch?: () => void | Promise<void>;
  /**
   * The web access policy: false once the conversation ran a private tool.
   * A request that still carries hosted search is then refused, on every
   * dispatch and retry.
   */
  searchAllowed?: () => boolean | Promise<boolean>;
  authorizeSearch?: () => void | Promise<void>;
  nativeDocuments: boolean;
  timeoutMs: number;
  log?: StageLogger;
}): typeof fetch {
  const { binding, endpoint, beforeDispatch, authorizeSearch, nativeDocuments, timeoutMs } =
    options;
  const log = options.log ?? defaultLog;
  const runId = binding.accounting?.run.runId ?? 'none';
  return async (input, init) => {
    const url = URL.parse(input instanceof Request ? input.url : String(input));
    if (
      !url ||
      url.username ||
      url.password ||
      url.hash ||
      !endpoint(url) ||
      init?.method !== 'POST' ||
      typeof init.body !== 'string'
    )
      throw answerFailure('config');
    let body: Record<string, unknown>;
    try {
      body = admitModelRequest(Buffer.from(init.body), nativeDocuments, binding.selection.route);
    } catch (error) {
      if (error instanceof ModelRequestAdmissionError) throw answerFailure('context_limit');
      throw error;
    }
    const { route, model, webSearch } = binding.selection;
    if ((route === 'anthropic' || route === 'openai') && body.model !== model)
      throw answerFailure('config');
    if (route === 'openai' && body.store !== false) throw answerFailure('config');
    const searches = hostedTools(body, route);
    const search = searches[0];
    if (
      search &&
      (!authorizeSearch ||
        !webSearch ||
        searches.length !== 1 ||
        (route === 'openai'
          ? search.type !== 'web_search' || body.max_tool_calls !== 1
          : route === 'vertex-gemini' ||
            search.type !== 'web_search_20250305' ||
            search.max_uses !== 1))
    )
      throw answerFailure('authorization_denied');
    const timeout = AbortSignal.timeout(timeoutMs);
    const signal = init.signal ? AbortSignal.any([init.signal, timeout]) : timeout;
    let firstStarted: number | undefined;
    let refused = false;
    for (let attempt = 1; ; attempt++) {
      // A reconnect or retry is a new dispatch: current authority and the search grant
      // are checked again, and the ledger records each attempt on its own.
      if (signal.aborted) throw answerFailure('timeout');
      await beforeDispatch?.();
      if (searches.length) {
        await authorizeSearch?.();
        if (options.searchAllowed && !(await options.searchAllowed())) {
          log.warn(
            `model search refused run_id=${runId} attempt=${attempt} reason=web_lookup_taint`,
          );
          throw answerFailure('authorization_denied');
        }
      }
      if (signal.aborted) throw answerFailure('timeout');
      const started = performance.now();
      firstStarted ??= started;
      // The checks above can outlast the window, and a reconnect can follow a refusal.
      if (refused && started - firstStarted > STATUS_RETRY_WINDOW_MS) {
        log.warn(`model retry window passed run_id=${runId} attempt=${attempt}`);
        throw answerFailure('transient');
      }
      let status = 0;
      let recorded = false;
      let delay: number | undefined;
      const elapsed = () => Math.round(performance.now() - started);
      const finish = (
        outcome: RequestObservation['outcome'],
        usage: Usage = { inputTokens: null, outputTokens: null },
      ) => {
        if (recorded) return;
        recorded = true;
        binding.accounting?.sink.recordRequest(binding.accounting.run, {
          completedAt: Date.now(),
          durationMs: elapsed(),
          status,
          outcome,
          inputTokens: usage.inputTokens,
          outputTokens: usage.outputTokens,
        });
        // The wire observation owns the ledger row, including a rejected
        // response or a stream that reported usage before being interrupted.
        if (status >= 200 && status < 300 && (outcome === 'completed' || usage.providerUsage))
          binding.accounting?.sink.recordStep?.(
            binding.accounting.run,
            outcome === 'completed'
              ? providerEstimate(binding.rates?.(), route, usage.providerUsage)
              : null,
          );
      };
      try {
        const response = await (binding.fetchImpl ?? fetch)(url, {
          ...init,
          signal,
          redirect: 'error',
        });
        status = response.status;
        if (response.redirected || !response.ok) {
          finish('failed');
          await response.body?.cancel().catch(() => {});
          delay = statusRetryDelay(response, attempt, performance.now() - firstStarted);
          log.warn(
            `model dispatch failed run_id=${runId} attempt=${attempt} status=${status} redirected=${response.redirected} elapsed_ms=${elapsed()} retry_in_ms=${delay ?? 'none'}`,
          );
          if (delay === undefined)
            throw response.redirected
              ? answerFailure('invalid_response')
              : proxyNotFound(response)
                ? answerFailure('transient')
                : providerHttpFailure(status);
          refused = true;
        } else {
          if (!binding.accounting) return response;
          return observeResponse(response, signal, finish);
        }
      } catch (error) {
        finish(signal.aborted ? 'interrupted' : 'failed');
        if (error instanceof ExecutorError) throw error;
        if (signal.aborted) throw answerFailure('timeout');
        const failure = fetchFailure(error);
        const connectStatus = refusedConnectStatus(error);
        if (connectStatus !== undefined)
          delay = connectRetryDelay(connectStatus, attempt, performance.now() - firstStarted);
        else if (RECONNECTABLE.has(failure.code)) delay = RECONNECT_DELAYS_MS[attempt - 1];
        log.warn(
          `model dispatch failed run_id=${runId} attempt=${attempt} status=0 error=${failure.name} code=${failure.code}${connectStatus === undefined ? '' : ` connect_status=${connectStatus}`} elapsed_ms=${elapsed()} reconnect=${delay !== undefined}`,
        );
        if (delay === undefined) throw answerFailure('transient');
        if (connectStatus !== undefined) refused = true;
      }
      try {
        await sleep(delay, undefined, { signal });
      } catch {
        throw answerFailure('timeout');
      }
    }
  };
}
