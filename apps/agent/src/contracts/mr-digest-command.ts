/**
 * The opt-in to comment digests of a task merge request
 * (`CODING_MR_DIGESTS=on`): a thread reply `@<bot> watch !<iid>` turns them
 * on for that merge request, `@<bot> stop watching !<iid>` off for it, and
 * `@<bot> stop watching` off for every task merge request of the thread.
 * Recognised like the plan confirmation, on Slack's
 * `event.text` as delivered: the first non-empty line is the bot's raw
 * mention (`<@U…>`, also with a `|label`), whitespace and the phrase
 * (case-insensitive), followed by nothing or by one app attribution. Any
 * later line must be empty or such an attribution, so a reply that asks for
 * more stays an ordinary request.
 */
import { APP_ATTRIBUTION } from './plan-confirmation.js';

export type MrDigestCommand = { kind: 'watch'; mrIid: number } | { kind: 'stop'; mrIid?: number };

const BOT_USER = /^[UW][A-Z0-9]+$/;
const ATTRIBUTION_LINE = new RegExp(`^\\s*${APP_ATTRIBUTION.source}`);
const SUFFIX = new RegExp(`\\s${APP_ATTRIBUTION.source}`);

/** The digest command `text` holds for the bot `botUserId`, or null. */
export function parseMrDigestCommand(text: string, botUserId: string): MrDigestCommand | null {
  if (!BOT_USER.test(botUserId)) return null;
  const lines = text.split(/\r?\n/);
  const at = lines.findIndex((line) => line.trim() !== '');
  if (at < 0) return null;
  if (lines.slice(at + 1).some((line) => line.trim() !== '' && !ATTRIBUTION_LINE.test(line)))
    return null;
  const mention = new RegExp(`^\\s*<@${botUserId}(?:\\|[^<>\\r\\n]*)?>\\s+`).exec(lines[at]!);
  if (!mention) return null;
  const phrase = lines[at]!.slice(mention[0].length).replace(SUFFIX, '').trim();
  const watch = /^watch\s+!([1-9][0-9]{0,8})$/i.exec(phrase);
  if (watch) return { kind: 'watch', mrIid: Number(watch[1]) };
  const stop = /^stop\s+watching(?:\s+!([1-9][0-9]{0,8}))?$/i.exec(phrase);
  if (!stop) return null;
  return stop[1] ? { kind: 'stop', mrIid: Number(stop[1]) } : { kind: 'stop' };
}
