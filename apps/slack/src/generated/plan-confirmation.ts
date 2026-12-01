/** GENERATED from apps/agent/src/contracts/plan-confirmation.ts; run npm run generate:protocol. */
/**
 * The plan confirmation of sandbox mode (decision of 2026-12-01): a press of
 * the "Confirm plan" button, or a thread reply that says so. Shared by the
 * agent (`propose_plan`'s resume) and the Slack adapter (an explicit mention
 * that confirms a pending plan answers it instead of starting a new request).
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
 * Whether a reply confirms the plan: its first non-empty line, without
 * leading user mentions and surrounding whitespace, is `Confirm plan`
 * (case-insensitive). Later lines (such as an app's "Sent using …"
 * attribution) are ignored; nothing else counts.
 */
export function isPlanConfirmation(text: string): boolean {
  const first = text.split(/\r?\n/).find((line) => line.trim() !== '') ?? '';
  return first.replace(LEADING_MENTIONS, '').trim().toLowerCase() === CONFIRM_PLAN.toLowerCase();
}
