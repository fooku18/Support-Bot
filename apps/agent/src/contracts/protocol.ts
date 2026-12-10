/** Shared task identity and private service wire vocabulary. */

export { TaskKeyError, buildTaskKey, compareTs, displayTaskId, parseTaskKey } from './task-key.js';

/**
 * Version of the agent's service contract (dto.ts plus the types in this
 * file). The Slack adapter vendors it into `src/generated/protocol.ts` via
 * `npm run generate:protocol`; its `--check` mode fails when the generated
 * mirrors drift. Bump together with any incompatible DTO change and
 * regenerate.
 *
 * @public
 */
export const PROTOCOL_VERSION = 30;

/**
 * Upper bound of an admin channel system prompt in UTF-16 code units; same
 * bound as the admin service (`apps/admin/src/prompts.ts`).
 */
export const MAX_CHANNEL_PROMPT_CHARS = 4_000;

/**
 * Upper bound of a question's answer the agent's resume accepts, in UTF-16
 * code units. The Slack adapter forwards a reply to a pending plan whole or
 * not at all, so it checks the same bound before the resume.
 */
export const MAX_RESUME_ANSWER_CHARS = 10_000;

/** Operator model allowlist keys: lowercase, bounded, `default` reserved. */
export const MODEL_KEY_PATTERN = /^[a-z][a-z0-9-]{0,23}$/;

/**
 * Short, actionable Claude failure categories for Slack/outbox and inspection.
 * Raw provider exceptions, request bodies, secrets, and transcripts must never
 * be forwarded; callers map internal errors to one of these first.
 */
export const CLAUDE_FAILURE_CATEGORIES = [
  'provider_auth',
  'model_unavailable',
  'timeout',
  'context_limit',
  'output_limit',
  'invalid_response',
  'transient',
  'interrupted',
  'budget_exhausted',
  'config',
  'authorization_denied',
  'storage_pressure',
  'verification_failed',
  'needs_recovery',
  'publication_failed',
  'turn_limit',
  'retention_expired',
] as const;

export type ClaudeFailureCategory = (typeof CLAUDE_FAILURE_CATEGORIES)[number];

/**
 * Why a tool action did not confirm, from a fixed set: `timeout`;
 * `refused` (the tool runtime refused the call); `4xx` / `5xx` (the service
 * rejected the request / failed or answered malformed); `policy` (the broker
 * refused: grant, path, bound); `limit` (output limit); `exit` (a command
 * exited non-zero); `other`.
 */
export const TOOL_FAILURE_CLASSES = [
  'timeout',
  'refused',
  '4xx',
  '5xx',
  'policy',
  'limit',
  'exit',
  'other',
] as const;

export type ToolFailureClass = (typeof TOOL_FAILURE_CLASSES)[number];
