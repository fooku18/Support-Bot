import { createHash } from 'node:crypto';

/** Stable, non-reversible token identity (changes only when the token is rotated). */
export function credentialFingerprint(salt: string, token: string): string {
  return createHash('sha256').update(`${salt}\0${token}`).digest('hex').slice(0, 16);
}

/** The body as UTF-8, or null once it passes `maxBytes` (the rest is cancelled). */
export async function readCapped(response: Response, maxBytes: number): Promise<string | null> {
  if (!response.body) return '';
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel().catch(() => {});
        return null;
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  return Buffer.concat(chunks).toString('utf8');
}

/** Bounds the model-facing text; truncation is always marked. */
export function boundOutput(
  text: string,
  maxOutputBytes: number,
  marker: string,
): { output: string; truncated: boolean } {
  const bound = Math.max(256, maxOutputBytes);
  if (Buffer.byteLength(text) <= bound) return { output: text, truncated: false };
  let out = Buffer.from(text)
    .subarray(0, bound - Buffer.byteLength(marker))
    .toString('utf8');
  while (Buffer.byteLength(out) + Buffer.byteLength(marker) > bound) out = out.slice(0, -1);
  return { output: `${out}${marker}`, truncated: true };
}
