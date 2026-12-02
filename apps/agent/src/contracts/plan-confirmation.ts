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
 * The attribution a Slack app appends when it posts for a person (Claude's
 * Slack app: `*Sent using* <@U…>`). Slack's `event.text` carries it on the
 * person's own last line, after a space, so a one-line reply has it on its
 * first line (the deployment's test sender, 2026-12-02). Only this exact
 * form at the line's end goes; any other trailing text still counts.
 */
const TRAILING_ATTRIBUTION = /\s*\*?Sent using\*?\s*<@[UW][A-Z0-9]+(?:\|[^>]*)?>\s*$/i;

/**
 * Whether a reply confirms the plan: its first non-empty line, without
 * leading user mentions, a trailing app attribution and surrounding
 * whitespace, is `Confirm plan` (case-insensitive). Later lines (such as an
 * attribution on a line of its own) are ignored; nothing else counts.
 */
export function isPlanConfirmation(text: string): boolean {
  const first = text.split(/\r?\n/).find((line) => line.trim() !== '') ?? '';
  return (
    first.replace(LEADING_MENTIONS, '').replace(TRAILING_ATTRIBUTION, '').trim().toLowerCase() ===
    CONFIRM_PLAN.toLowerCase()
  );
}
