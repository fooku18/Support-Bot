/** GENERATED from apps/agent/src/contracts/answer-feedback.ts. Run npm run generate:protocol. */
export const FEEDBACK_REASONS = {
  wrong: 'Wrong or outdated',
  incomplete: 'Incomplete or too shallow',
  missed: "Didn't answer the question",
  unclear: 'Too long or hard to follow',
  unneeded: 'No answer needed',
  other: 'Other',
} as const;
export type FeedbackReason = keyof typeof FEEDBACK_REASONS;

export const FEEDBACK_NOTE_MAX = 500;

export function isFeedbackReason(value: unknown): value is FeedbackReason {
  return typeof value === 'string' && Object.hasOwn(FEEDBACK_REASONS, value);
}

export function cleanNote(note: unknown): string {
  if (typeof note !== 'string') return '';
  return [...note.replace(/\r\n?/g, '\n')]
    .filter((c) => c === '\n' || c === '\t' || (c >= ' ' && c !== '\u007f'))
    .join('')
    .trim();
}
