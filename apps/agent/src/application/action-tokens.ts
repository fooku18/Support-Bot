/** The newest Slack `action_token` of each person in each thread, in memory only. */
export const ACTION_TOKEN_MAX_AGE_MS = 24 * 60 * 60 * 1000;
export const ACTION_TOKEN_MAX_ENTRIES = 1000;

export interface RememberedActionToken {
  token: string;
  receivedAt: number;
  messageTs: string;
}

export interface ActionTokenOwner {
  taskKey: string;
  userId: string;
  authorBotId?: string | null;
}

export function createActionTokenMemory(
  options: { now?: () => number; maxAgeMs?: number; maxEntries?: number } = {},
) {
  const now = options.now ?? Date.now;
  const maxAgeMs = options.maxAgeMs ?? ACTION_TOKEN_MAX_AGE_MS;
  const maxEntries = options.maxEntries ?? ACTION_TOKEN_MAX_ENTRIES;
  const entries = new Map<string, RememberedActionToken>();
  const key = (owner: ActionTokenOwner) =>
    JSON.stringify([owner.taskKey, owner.userId, owner.authorBotId ?? null]);
  return {
    remember(owner: ActionTokenOwner, token: string, messageTs: string) {
      const k = key(owner);
      entries.delete(k);
      entries.set(k, { token, receivedAt: now(), messageTs });
      while (entries.size > maxEntries) entries.delete(entries.keys().next().value!);
    },
    recall(owner: ActionTokenOwner): RememberedActionToken | undefined {
      const k = key(owner);
      const entry = entries.get(k);
      if (!entry) return undefined;
      if (now() - entry.receivedAt > maxAgeMs) {
        entries.delete(k);
        return undefined;
      }
      return entry;
    },
    forget(owner: ActionTokenOwner, token: string) {
      const k = key(owner);
      if (entries.get(k)?.token === token) entries.delete(k);
    },
    get size() {
      return entries.size;
    },
  };
}

export type ActionTokenMemory = ReturnType<typeof createActionTokenMemory>;
