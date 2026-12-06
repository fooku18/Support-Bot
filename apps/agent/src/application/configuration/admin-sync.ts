import { failureCode } from '../agent-support.js';
import { parseCoordinatorAdminDocument, type CoordinatorAdminDocument } from './admin-document.js';

export type ConfigSyncResult =
  | { status: 'applied' | 'unchanged'; version: number; adminHash: string }
  | {
      status: 'unavailable';
      reason: 'fetch' | 'timeout' | 'body_timeout' | 'response' | 'document' | 'apply';
      code?: string;
    };

type Unavailable = Extract<ConfigSyncResult, { status: 'unavailable' }>;

export function transientConfigFailure(result: Unavailable): boolean {
  return (
    result.reason === 'fetch' ||
    result.reason === 'timeout' ||
    result.reason === 'body_timeout' ||
    (result.reason === 'response' && /^HTTP_5\d\d$/.test(result.code ?? ''))
  );
}

/** Trusted maintenance-side transport. The sink must acknowledge the validated
 * document's durable configuration commit. This transport
 * never supplies a runtime pool, policy default, or model-visible credential.
 * Admin ETags name the source document, not the coordinator's derived hash.
 */
export function createAdminConfigSync(options: {
  adminUrl: string;
  adminToken: string;
  applyDocument(document: CoordinatorAdminDocument): Promise<void>;
  signal?: AbortSignal;
  fetch?: typeof fetch;
  timeoutMs?: number;
}) {
  const base = new URL(options.adminUrl);
  if (
    !['http:', 'https:'].includes(base.protocol) ||
    base.username ||
    base.password ||
    base.search ||
    base.hash ||
    !options.adminToken
  )
    throw new Error('invalid coordinator admin synchronization configuration');
  const endpoint = `${base.href.replace(/\/+$/, '')}/internal/config`;
  const request = options.fetch ?? fetch;
  let accepted: { version: number; adminHash: string } | undefined;
  type Caller = { resolve(result: ConfigSyncResult): void; reject(error: unknown): void };
  let pending: Set<Caller> | undefined;
  let readingBody = false;

  async function pull(signal: AbortSignal): Promise<ConfigSyncResult> {
    let response: Response;
    try {
      signal.throwIfAborted();
      response = await request(endpoint, {
        redirect: 'manual',
        headers: {
          authorization: `Bearer ${options.adminToken}`,
          ...(accepted ? { 'if-none-match': `"${accepted.adminHash}"` } : {}),
        },
        signal,
      });
    } catch (error) {
      const code = failureCode(error);
      return { status: 'unavailable', reason: code === 'TIMEOUT' ? 'timeout' : 'fetch', code };
    }
    if (response.status === 304)
      return accepted
        ? { status: 'unchanged', ...accepted }
        : { status: 'unavailable', reason: 'response', code: 'HTTP_304' };
    if (response.status !== 200) {
      void response.body?.cancel().catch(() => {});
      return { status: 'unavailable', reason: 'response', code: `HTTP_${response.status}` };
    }
    if (!response.body) return { status: 'unavailable', reason: 'document' };
    const reader = response.body.getReader();
    readingBody = true;
    const cancel = () => {
      void reader.cancel().catch(() => {});
    };
    signal.addEventListener('abort', cancel, { once: true });
    const chunks: Uint8Array[] = [];
    let bytes = 0;
    try {
      signal.throwIfAborted();
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        bytes += value.byteLength;
        if (bytes > 1024 * 1024) return { status: 'unavailable', reason: 'document' };
        chunks.push(value);
      }
      signal.throwIfAborted();
    } catch (error) {
      return signal.aborted
        ? { status: 'unavailable', reason: 'body_timeout' }
        : { status: 'unavailable', reason: 'fetch', code: failureCode(error) };
    } finally {
      signal.removeEventListener('abort', cancel);
      readingBody = false;
      cancel();
    }
    let document: CoordinatorAdminDocument;
    try {
      document = parseCoordinatorAdminDocument(
        JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks))),
      ).document;
    } catch {
      return { status: 'unavailable', reason: 'document' };
    }
    const sourceIdentity = { version: document.version, adminHash: document.hash };
    try {
      await options.applyDocument(document);
      accepted = sourceIdentity;
      return { status: 'applied', ...accepted };
    } catch {
      return { status: 'unavailable', reason: 'apply' };
    }
  }

  const timeout = (): Unavailable =>
    readingBody
      ? { status: 'unavailable', reason: 'body_timeout' }
      : { status: 'unavailable', reason: 'timeout', code: 'TIMEOUT' };
  async function retry(deadline: number): Promise<ConfigSyncResult> {
    for (let attempt = 0; ; attempt++) {
      const remaining = Math.ceil(deadline - performance.now());
      if (remaining <= 0) return timeout();
      const signal = AbortSignal.any([
        AbortSignal.timeout(Math.min(remaining, options.timeoutMs ?? 1500, 1500)),
        ...(options.signal ? [options.signal] : []),
      ]);
      const result = await pull(signal);
      if (
        result.status !== 'unavailable' ||
        !transientConfigFailure(result) ||
        attempt === 2 ||
        options.signal?.aborted
      )
        return result;
      const delay = 200 * (attempt + 1);
      if (performance.now() + delay >= deadline) return result;
      await new Promise((resolve) => setTimeout(resolve, delay));
    }
  }

  return {
    refresh(): Promise<ConfigSyncResult> {
      const callers = pending ?? new Set<Caller>();
      let timer: ReturnType<typeof setTimeout>;
      const result = new Promise<ConfigSyncResult>((resolve, reject) => {
        const caller = { resolve, reject };
        callers.add(caller);
        timer = setTimeout(() => {
          callers.delete(caller);
          resolve(timeout());
        }, 3000);
      });
      if (!pending) {
        pending = callers;
        void retry(performance.now() + 3000)
          .finally(() => {
            pending = undefined;
          })
          .then(
            (result) => {
              for (const waiting of callers) waiting.resolve(result);
            },
            (error) => {
              for (const waiting of callers) waiting.reject(error);
            },
          );
      }
      return result.finally(() => clearTimeout(timer));
    },
  };
}
