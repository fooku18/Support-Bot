/** GENERATED from apps/agent/src/contracts/run-status.ts. Run npm run generate:protocol. */
/**
 * Shared run-status checklist wire contract, mirrored verbatim to
 * `apps/slack/src/generated/run-status.ts` via `npm run generate:protocol`.
 *
 * This module must stay dependency-free: it is copied verbatim.
 */

export const RUN_STEP_STATUSES = ['pending', 'in_progress', 'done', 'skipped', 'failed'] as const;
export type RunStepStatus = (typeof RUN_STEP_STATUSES)[number];

export interface RunStep {
  title: string;
  status: RunStepStatus;
}

export interface RunChecklist {
  steps: RunStep[];
}

export const RUN_CHECKLIST_MIN_STEPS = 2;
export const RUN_CHECKLIST_MAX_STEPS = 8;
export const RUN_STEP_TITLE_MAX_CHARS = 80;

const STEP_STATUS_SET: ReadonlySet<string> = new Set(RUN_STEP_STATUSES);
const MRKDWN_DELIMITERS = /[*_~`]/g;

/** Strips Slack mrkdwn delimiters and collapses whitespace into a single line. */
export function normalizeStepTitle(raw: string): string {
  return raw.replace(MRKDWN_DELIMITERS, '').replace(/\s+/g, ' ').trim();
}

export function isRunStepStatus(value: unknown): value is RunStepStatus {
  return typeof value === 'string' && STEP_STATUS_SET.has(value);
}

/** Validates and normalizes an untrusted checklist payload; returns null if invalid. */
export function parseRunChecklist(value: unknown): RunChecklist | null {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return null;
  const rawSteps = (value as { steps?: unknown }).steps;
  if (
    !Array.isArray(rawSteps) ||
    rawSteps.length < RUN_CHECKLIST_MIN_STEPS ||
    rawSteps.length > RUN_CHECKLIST_MAX_STEPS
  )
    return null;
  const steps: RunStep[] = [];
  for (const item of rawSteps) {
    if (item === null || typeof item !== 'object' || Array.isArray(item)) return null;
    const rawTitle = (item as { title?: unknown }).title;
    const rawStatus = (item as { status?: unknown }).status;
    if (typeof rawTitle !== 'string' || !isRunStepStatus(rawStatus)) return null;
    const title = normalizeStepTitle(rawTitle);
    if (title.length < 1 || title.length > RUN_STEP_TITLE_MAX_CHARS) return null;
    steps.push({ title, status: rawStatus });
  }
  return { steps };
}
