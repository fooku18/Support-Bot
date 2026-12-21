/** How long a refused mention waits for its channel's join to arrive. */
const JOIN_ARRIVES_MS = 3_000;
/** How long a finished join is remembered. */
const JOIN_KEPT_MS = 10_000;

/**
 * The bot's recent joins, per workspace and channel. Slack delivers the join
 * and the mention that caused it as two events in no fixed order, and only the
 * join turns the channel on.
 */
export class ChannelJoins {
  private readonly joins = new Map<string, Promise<boolean>>();
  private readonly waiting = new Map<string, Set<(join: Promise<boolean>) => void>>();

  /** `turnedOn` resolves to whether the join turned its channel on; it never rejects. */
  add(teamId: string, channelId: string, turnedOn: Promise<boolean>): void {
    const key = `${teamId}:${channelId}`;
    this.joins.set(key, turnedOn);
    for (const arrived of this.waiting.get(key) ?? []) arrived(turnedOn);
    void turnedOn.then(() =>
      setTimeout(() => {
        // A later join of the same channel has its own time.
        if (this.joins.get(key) === turnedOn) this.joins.delete(key);
      }, JOIN_KEPT_MS).unref(),
    );
  }

  /** Whether a join that is known, or arrives within 3 s, turned the channel on. */
  async turnedOn(teamId: string, channelId: string): Promise<boolean> {
    const key = `${teamId}:${channelId}`;
    const known = this.joins.get(key);
    if (known) return known;
    const waiting = this.waiting.get(key) ?? new Set();
    this.waiting.set(key, waiting);
    let timer: ReturnType<typeof setTimeout> | undefined;
    let arrived: ((join: Promise<boolean>) => void) | undefined;
    try {
      return await new Promise<boolean>((resolve) => {
        arrived = resolve;
        waiting.add(resolve);
        timer = setTimeout(() => resolve(false), JOIN_ARRIVES_MS);
      });
    } finally {
      clearTimeout(timer);
      waiting.delete(arrived!);
      if (!waiting.size) this.waiting.delete(key);
    }
  }
}
