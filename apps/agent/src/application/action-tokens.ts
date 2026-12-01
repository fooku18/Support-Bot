/** The newest Slack `action_token` of each person in each thread, in memory only. */
const MAX_AGE_MS = 24 * 60 * 60 * 1000;

interface RememberedActionToken {
  token: string;
  receivedAt: number;
  messageTs: string;
}

interface ActionTokenOwner {
  taskKey: string;
  userId: string;
  authorBotId?: string | null;
}

export function createActionTokenMemory(options: { now?: () => number } = {}) {
  const now = options.now ?? Date.now;
  const entries = new Map<string, RememberedActionToken>();
  const key = (owner: ActionTokenOwner) =>
    JSON.stringify([owner.taskKey, owner.userId, owner.authorBotId ?? null]);
  const expired = (entry: RememberedActionToken) => now() - entry.receivedAt > MAX_AGE_MS;
  return {
    remember(owner: ActionTokenOwner, token: string, messageTs: string) {
      for (const [k, entry] of entries) if (expired(entry)) entries.delete(k);
      entries.set(key(owner), { token, receivedAt: now(), messageTs });
    },
    recall(owner: ActionTokenOwner): RememberedActionToken | undefined {
      const entry = entries.get(key(owner));
      return entry && !expired(entry) ? entry : undefined;
    },
    forget(owner: ActionTokenOwner, token: string) {
      const k = key(owner);
      if (entries.get(k)?.token === token) entries.delete(k);
    },
  };
}
