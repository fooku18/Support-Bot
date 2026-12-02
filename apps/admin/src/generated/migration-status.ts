/** GENERATED from apps/agent/src/contracts/migration-status.ts; run npm run generate:protocol. */
import { setTimeout as sleep } from 'node:timers/promises';

export function migrationStatus(
  store: string,
  known: readonly string[],
  applied: readonly string[],
): { pending: string[]; ahead: string[] } {
  const done = new Set(applied);
  const next = known.findIndex((name) => !done.has(name));
  const pending = next === -1 ? [] : known.slice(next);
  const ahead = applied.filter((id) => !known.includes(id));
  const last = known.at(-1) ?? '';
  if (
    pending.some((name) => done.has(name)) ||
    (pending.length > 0 && ahead.length > 0) ||
    ahead.some((id) => id <= last)
  )
    throw new Error(
      `${store} migrations out of order: applied ${applied.join(', ') || 'none'}; this image knows ${known.join(', ')}`,
    );
  return { pending, ahead };
}

export async function appliedOrNone(read: () => Promise<string[]>): Promise<string[]> {
  try {
    return await read();
  } catch (error) {
    const code = (error as { code?: unknown }).code;
    if (code === '42P01' || code === '42501') return [];
    throw error;
  }
}

export async function awaitMigrations(
  store: string,
  pending: () => Promise<string[]>,
  waitMs: number,
  log: (line: string) => void,
  behind: (pending: string[]) => Error,
  pollMs = 2_000,
): Promise<void> {
  const deadline = Date.now() + waitMs;
  let waiting = false;
  for (;;) {
    const missing = await pending();
    if (missing.length === 0) return;
    if (Date.now() >= deadline) throw behind(missing);
    if (!waiting) log(`waiting for ${store} migrations: ${missing.join(', ')}`);
    waiting = true;
    await sleep(Math.min(pollMs, Math.max(0, deadline - Date.now())));
  }
}
