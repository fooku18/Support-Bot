/**
 * The plan confirmation of sandbox mode (decision of 2026-12-01): a press of
 * the "Confirm plan" button, or a thread reply that says so. Only the agent
 * (`propose_plan`'s resume) decides: the Slack adapter forwards every reply
 * to a pending plan exactly as Slack delivered its text (`event.text`: raw
 * `<@U…>` mentions, entities escaped, nothing trimmed or cut), or not at all.
 */

/** The confirming choice: the button's label and value, and the reply phrase. */
export const CONFIRM_PLAN = 'Confirm plan';
/** The other choice: the model revises the plan. */
export const CHANGE_PLAN = 'Change it';

/**
 * Leading mentions as the reply's text reaches the agent: Slack's raw user
 * mention (`<@U…>`, also with a `|label`) and the adapter's own name for
 * itself in quoted thread text (`@assistant`).
 */
const LEADING_MENTIONS = /^(?:\s*(?:<@[UW][A-Z0-9]+(?:\|[^>]*)?>|@assistant\b))+/;

/**
 * What may follow the phrase on its line: the attribution a Slack app appends
 * when it posts for a person (Claude's Slack app, amendment of 2026-12-02 to
 * the rule of 2026-12-01). Slack's `event.text` carries it on the person's
 * own last line, so a one-line reply has it on its first line. Exactly this
 * form, after whitespace and to the line's end: `*Sent using*` or
 * `Sent using`, whitespace, one raw user mention (`<@U…>`, `<@W…>`, with or
 * without a `|label`).
 */
const APP_ATTRIBUTION = /(?:\*Sent using\*|Sent using)\s+<@[UW][A-Z0-9]+(?:\|[^>]*)?>$/;
const CONFIRMATION_SUFFIX = new RegExp('^\\s+' + APP_ATTRIBUTION.source);
const FEEDBACK_SUFFIX = new RegExp('(?:^|\\s)' + APP_ATTRIBUTION.source);

/**
 * Whether a reply confirms the plan: its first non-empty line, without
 * leading user mentions and surrounding whitespace, is `Confirm plan`
 * (case-insensitive), followed by nothing or by one app attribution. Later
 * lines (such as an attribution on a line of its own) are ignored; nothing
 * else counts.
 */
export function isPlanConfirmation(text: string, via: 'button' | 'reply' = 'reply'): boolean {
  if (via === 'button') return text === CONFIRM_PLAN;
  const first = text.split(/\r?\n/).find((line) => line.trim() !== '') ?? '';
  const line = first.replace(LEADING_MENTIONS, '').trim();
  const rest = line.slice(CONFIRM_PLAN.length);
  return (
    line.slice(0, CONFIRM_PLAN.length).toLowerCase() === CONFIRM_PLAN.toLowerCase() &&
    (rest === '' || CONFIRMATION_SUFFIX.test(rest))
  );
}

export function planReplyFeedback(text: string, via?: 'button' | 'reply'): string | undefined {
  if (!isPlanConfirmation(text, via)) return text;
  const lines = text.trim().split(/\r?\n/).slice(1);
  const last = lines.pop()?.trimEnd().replace(FEEDBACK_SUFFIX, '').trimEnd();
  if (last) lines.push(last);
  return lines.join('\n').trim() || undefined;
}
