import type http from 'node:http';
import { createHash, timingSafeEqual } from 'node:crypto';
import { RequestError } from './errors.js';
import { errorMessage, type Logger } from './log.js';
import type { ErrorBody } from './protocol.js';

const MAX_JSON_BYTES = 1024 * 1024;

/** `Authorization: Bearer <token>`, compared in constant time (over SHA-256 digests). */
export function authorized(req: http.IncomingMessage, token: string): boolean {
  const header = req.headers.authorization ?? '';
  const presented = header.startsWith('Bearer ') ? header.slice('Bearer '.length) : '';
  const a = createHash('sha256').update(presented).digest();
  const b = createHash('sha256').update(token).digest();
  return timingSafeEqual(a, b) && presented.length > 0;
}

export function sendJson(res: http.ServerResponse, status: number, body: unknown): void {
  const text = JSON.stringify(body);
  res.writeHead(status, {
    'content-type': 'application/json',
    'content-length': Buffer.byteLength(text),
  });
  res.end(text);
}

/** The error body and status for anything a handler throws. */
export function errorBody(err: unknown, log: Logger): { status: number; body: ErrorBody } {
  if (err instanceof RequestError) {
    return { status: err.status, body: { error: { code: err.code, message: err.message } } };
  }
  log('request-failed', { error: errorMessage(err) });
  return { status: 500, body: { error: { code: 'internal', message: errorMessage(err) } } };
}

export async function readJson(req: http.IncomingMessage): Promise<unknown> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    size += (chunk as Buffer).length;
    if (size > MAX_JSON_BYTES) {
      throw new RequestError(413, 'body-too-large', 'the JSON body is too large');
    }
    chunks.push(chunk as Buffer);
  }
  try {
    return JSON.parse(Buffer.concat(chunks).toString('utf8'));
  } catch {
    throw new RequestError(400, 'invalid-json', 'the body is not JSON');
  }
}
