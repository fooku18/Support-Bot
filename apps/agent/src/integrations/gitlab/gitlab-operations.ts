/**
 * Typed GitLab operations over the REST API (contract v14).
 *
 * The GitLab token is the permission boundary: every operation names the
 * project it addresses (`project`: a `group/subgroup/name` path or a numeric
 * project ID) and may reach any project the token can. The exceptions are
 * `list_projects`, instance-wide `search`, and the merge-request and issue
 * lists, which take a `project`, a `group` (`group/subgroup` path or numeric
 * group ID, subgroups included) or neither (the whole instance, then
 * narrowed by at least one person, search, label or milestone filter).
 * People are addressed by GitLab username, never by user ID. The host is never a
 * model argument — the credential-owning runtime pins it to the
 * instance's host. No model-supplied URL, endpoint, method, GraphQL or
 * credential is accepted; every model value becomes a URL-encoded literal or
 * a JSON body built by trusted code.
 *
 * Names are the agent's GitLab tool names. They are
 * inspired by GitLab's MCP catalog but this contract is application-owned.
 *
 * The model gets the reads only. Six writes serve the agent's trusted
 * publication path and are never model tools (the model reaches
 * `set_merge_request_state` only through its close and reopen tools, for the
 * thread's own task merge requests): `create_merge_request` (as a draft on
 * request),
 * `update_merge_request` (the title while it is still the agent's, and the
 * agent's section of the description, which the runtime replaces in the
 * description it reads, after checking that the merge request is still the
 * open task merge request),
 * `set_merge_request_state` (closes a task merge request, or reopens one the
 * token's user closed, after the same check),
 * `mark_merge_request_ready` (drops the draft prefix and adds reviewers once
 * CI passes or all target failures are accepted, or restores ready after a refused push),
 * `mark_merge_request_draft` (sets the draft title on the expected old head) and
 * `upload_project_file` (a PNG or MP4 for the merge request description).
 * With `CODING_MR_MENTIONS=on` two more serve the mention pass:
 * `mark_todo_done` (one of the token user's own To-Dos) and
 * `reply_to_merge_request_discussion` (a note in one discussion: a run's
 * reply on an open task merge request, or one of the fixed refusals on any
 * merge request the token reaches).
 * With `GITLAB_REVIEW_COMMENTS=on` one more serves a review a person
 * confirmed in Slack: `create_merge_request_comment` (a general note or a
 * thread on a code line of an open merge request that is not from a fork).
 * The CLI runtime refuses them unless its own `CODING_PUBLISH` is `on`.
 * Merging, closing or reopening any other merge request, branch or tag
 * deletion, other notes, issues, pipelines, CI variables and project
 * settings are not part of this contract.
 */

import { GITLAB_PROJECT_PATH_MAX } from '../../contracts/git-broker.js';
import { BOT_END, BOT_START, isBotSection } from './mr-bot-section.js';
import { isSensitiveGitlabPath, SENSITIVE_FILE_NOTE } from './gitlab-redaction.js';

export const GITLAB_CONTRACT_VERSION = 14;

export const GITLAB_READ_OPERATIONS = [
  'get_project',
  'list_projects',
  'get_issue',
  'list_issues',
  'get_issue_notes',
  'search',
  'list_branches',
  'list_tags',
  'list_merge_requests',
  'get_merge_request',
  'get_merge_request_diffs',
  'get_merge_request_commits',
  'get_merge_request_notes',
  'list_pipelines',
  'get_pipeline',
  'get_pipeline_jobs',
  'get_job',
  'get_job_trace',
  'list_repository_tree',
  'get_repository_file',
  'get_commit',
  'get_merge_request_pipelines',
  'list_commits',
  'list_deployments',
] as const;

/**
 * Controller-only reads used by the runtime probe, reviewer lookup, pipeline
 * watch and mention pass (the token user's To-Dos, a merge request's
 * discussions and a member's role), and the lookup before review comments.
 */
export const GITLAB_CONTROLLER_OPERATIONS = [
  'get_current_user',
  'find_user',
  'get_failed_pipeline_triggers',
  'list_todos',
  'get_merge_request_discussions',
  'get_project_member',
  'locate_merge_request_lines',
] as const;

/**
 * Trusted-only writes: the agent's publication path calls them through the
 * tool runtime. They are never model tools and never in the read catalog.
 */
export const GITLAB_WRITE_OPERATIONS = [
  'create_merge_request',
  'update_merge_request',
  'set_merge_request_state',
  'mark_merge_request_ready',
  'mark_merge_request_draft',
  'upload_project_file',
  'mark_todo_done',
  'reply_to_merge_request_discussion',
  'create_merge_request_comment',
] as const;

export const GITLAB_LOCKED_WRITES: readonly string[] = [
  'update_merge_request',
  'set_merge_request_state',
  'mark_merge_request_ready',
  'mark_merge_request_draft',
] satisfies readonly GitlabWriteOperationName[];

export type GitlabReadOperationName = (typeof GITLAB_READ_OPERATIONS)[number];
export type GitlabOperationName = GitlabReadOperationName;
export type GitlabControllerOperationName = (typeof GITLAB_CONTROLLER_OPERATIONS)[number];
export type GitlabWriteOperationName = (typeof GITLAB_WRITE_OPERATIONS)[number];
/** Every operation the tool runtime serves: the model's, the controller's and the writes. */
export type GitlabTransportOperationName =
  GitlabOperationName | GitlabControllerOperationName | GitlabWriteOperationName;

/** Model-callable operations only (MCP tools, guard, broker admission). */
export function isGitlabOperationName(value: unknown): value is GitlabOperationName {
  return typeof value === 'string' && (GITLAB_READ_OPERATIONS as readonly string[]).includes(value);
}

/** Operations the tool runtime accepts from trusted runner code. */
export function isGitlabTransportOperationName(
  value: unknown,
): value is GitlabTransportOperationName {
  return (
    isGitlabOperationName(value) ||
    isGitlabWriteOperation(value) ||
    (typeof value === 'string' &&
      (GITLAB_CONTROLLER_OPERATIONS as readonly string[]).includes(value))
  );
}

/** The trusted writes: gated by `CODING_PUBLISH`, never resent after a lost connection. */
export function isGitlabWriteOperation(value: unknown): value is GitlabWriteOperationName {
  return (
    typeof value === 'string' && (GITLAB_WRITE_OPERATIONS as readonly string[]).includes(value)
  );
}

export class GitlabOperationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'GitlabOperationError';
  }
}

// --- Shared bounds -----------------------------------------------------------

const MAX_SEARCH_LENGTH = 512;
const MAX_PATH_LENGTH = 1024;
const MAX_REF_LENGTH = 256;
const MAX_LABELS = 20;
const MAX_LABEL_LENGTH = 100;
const MAX_MILESTONE_LENGTH = 255;
const MAX_ENVIRONMENT_LENGTH = 255;
const MAX_TITLE_LENGTH = 255;
const MAX_DESCRIPTION_LENGTH = 60_000;

/**
 * Largest file `upload_project_file` sends: the larger of the sandbox's
 * screenshot and video bounds (`SANDBOX_MEDIA_MAX_BYTES`,
 * `SANDBOX_VIDEO_MAX_BYTES`), so every file its media directory keeps fits.
 * A literal, because the CLI runtime's image holds no sandbox source; a test
 * keeps it equal.
 */
export const GITLAB_UPLOAD_MAX_BYTES = 32 * 1024 ** 2;
/** The base64 length of the largest upload: the bound of its transport field. */
export const GITLAB_UPLOAD_MAX_BASE64 = Math.ceil(GITLAB_UPLOAD_MAX_BYTES / 3) * 4;
/** A plain file name with a lower-case `.png` or `.mp4` extension; no path, no control character. */
const UPLOAD_FILE_NAME = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,122}\.(png|mp4)$/;
const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
/** Major brands of an MP4 (ISO base media) file; HEIF, AVIF and QuickTime brands are not MP4. */
const MP4_BRANDS = /^(?:isom|iso[2-9]|mp4[12]|avc1|M4V |dash)$/;

export const MAX_MR_REVIEWERS = 5;

/** The longest note `reply_to_merge_request_discussion` sends. */
export const MAX_REPLY_BODY = 8000;
/** The longest review comment `create_merge_request_comment` sends. */
export const MAX_COMMENT_BODY = 2000;
/** A commit SHA as GitLab answers it (SHA-1 or SHA-256). */
export const COMMIT_SHA = /^[0-9a-f]{40}(?:[0-9a-f]{24})?$/;
/** The To-Do actions the mention pass reads: a mention anywhere, or one that starts the note. */
export const MENTION_TODO_ACTIONS = ['mentioned', 'directly_addressed'] as const;
export type MentionTodoAction = (typeof MENTION_TODO_ACTIONS)[number];
/**
 * The mention pass's fixed refusals: the only text a reply may carry on a
 * merge request that is not an open task merge request. None names a
 * person or a repository, and none holds a line a quick action would read.
 */
export const MENTION_REFUSALS = {
  scope:
    'I only change merge requests I opened for a task. Ask in Slack to start a task for this change.',
  access: 'Only project members with the Developer role or higher can ask me for a change here.',
  workspace_access:
    "I couldn't confirm that you have the Developer role or higher on every repository this thread works in. Ask in the Slack thread of the request that opened this merge request.",
  authority:
    "I can't take this change on with the access of the request that opened this merge request. Ask in its Slack thread.",
  unavailable:
    "I can't take this change on now. Ask in the Slack thread of the request that opened this merge request.",
  budget:
    "I can't take this change on: the monthly budget for this work is used up. An admin can raise it in the settings.",
} as const;
export type MentionRefusal = keyof typeof MENTION_REFUSALS;
/** GitLab's discussion IDs: 40 hex characters. */
const DISCUSSION_ID = /^[0-9a-f]{40}$/;
/** A line GitLab would run as a quick action (`/merge`, `/approve`): a slash at its start. */
export const QUICK_ACTION_LINE = /^[ \t]*\//m;

/** GitLab removes carriage returns before scanning a description for quick actions. */
export function hasDescriptionQuickAction(description: string): boolean {
  return QUICK_ACTION_LINE.test(description.replaceAll('\r', ''));
}
/** The forms of `@` GitLab's rendered text shows as one: the sign and its HTML entities. */
const AT_SIGN = /@|&(?:#0*64|#[xX]0*40|commat);/g;
/**
 * A reply's text with no `@` that can name anyone: a word joiner (U+2060)
 * follows every `@` and every HTML entity of it, wherever it stands (in
 * code, after Markdown emphasis, in a link), unless one already does. GitLab
 * decodes entities before it matches references, so what follows the sign
 * is never checked: an entity can stand for the name's first character too.
 * GitLab reads a reference only when the name follows the sign directly, so
 * no user, group or `@all` is notified. Idempotent: a neutralized text stays
 * as it is.
 */
export function neutralizeMentions(text: string): string {
  return text.replace(AT_SIGN, (sign, offset: number) =>
    text.charAt(offset + sign.length) === '\u2060' ? sign : `${sign}\u2060`,
  );
}

const DRAFT_TITLE_PREFIX = 'Draft: ';
const DRAFT_MARK = /^[ \t\n\v\f\r]*(?:\[draft\]|\(draft\)|draft:)\s*/i;

export function isDraftTitle(title: string): boolean {
  return DRAFT_MARK.test(title);
}

export function withoutDraftPrefix(title: string): string {
  let rest = title;
  while (DRAFT_MARK.test(rest)) rest = rest.replace(DRAFT_MARK, '');
  return rest;
}

export function mergeRequestTitle(title: string, draft: boolean): string {
  return `${draft ? DRAFT_TITLE_PREFIX : ''}${withoutDraftPrefix(title)}`.slice(
    0,
    MAX_TITLE_LENGTH,
  );
}

/** GitLab's own username rule (filters take one username each, never a user ID). */
export const GITLAB_USERNAME_PATTERN = /^[A-Za-z0-9_.][A-Za-z0-9_.-]{0,254}$/;

export const isDraftMergeRequest = (mr: { draft?: unknown; title?: unknown }): boolean =>
  mr.draft === true || (typeof mr.title === 'string' && isDraftTitle(mr.title));

export const mentions = (names: readonly string[]): string =>
  names.map((name) => `@${name}`).join(', ');

export function parseReviewers(names: unknown): string[] | null {
  if (
    !Array.isArray(names) ||
    names.length > MAX_MR_REVIEWERS ||
    !names.every((name) => typeof name === 'string' && GITLAB_USERNAME_PATTERN.test(name)) ||
    new Set(names.map((name: string) => name.toLowerCase())).size !== names.length
  )
    return null;
  return [...(names as string[])];
}
/** RFC 3339 timestamp with a mandatory time and offset, e.g. 2026-09-01T00:00:00Z. */
export const RFC3339_PATTERN =
  /^(\d{4})-(\d{2})-(\d{2})T\d{2}:\d{2}:\d{2}(?:\.\d{1,9})?(?:Z|[+-]\d{2}:\d{2})$/;

function isPositiveSafeInt(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0;
}

function assertNoUnknownKeys(
  input: Record<string, unknown>,
  allowed: readonly string[],
  operation: string,
): void {
  for (const key of Object.keys(input)) {
    if (!allowed.includes(key)) {
      throw new GitlabOperationError(`${operation}: unknown argument "${key.slice(0, 64)}"`);
    }
  }
}

function asRecord(value: unknown, operation: string): Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new GitlabOperationError(`${operation}: arguments must be an object`);
  }
  return value as Record<string, unknown>;
}

// eslint-disable-next-line no-control-regex -- intentional control-character rejection set
const CONTROL_CHARACTERS = /[\0-\x08\x0b\x0c\x0e-\x1f\x7f]/;
const PROJECT_SEGMENT = /^[A-Za-z0-9_][A-Za-z0-9_.-]*$/;

/**
 * Shared rule for project and group references: a numeric ID or a plain
 * `group/subgroup/name` path with at least `minSegments` segments. URLs,
 * hosts, `..`, encoded separators, and anything else that is not a plain
 * path are rejected. Returns the normalized form (path or decimal ID string).
 */
function parseNamespacedRef(
  value: unknown,
  operation: string,
  field: 'project' | 'group',
  minSegments: number,
): string {
  const noun = field === 'project' ? 'group/name' : 'group/subgroup';
  if (isPositiveSafeInt(value)) return String(value);
  if (typeof value !== 'string' || value.length === 0) {
    throw new GitlabOperationError(
      `${operation}: ${field} must be a ${noun} path or a numeric ${field} ID`,
    );
  }
  if (/^[1-9][0-9]{0,15}$/.test(value)) return value;
  if (value.length > GITLAB_PROJECT_PATH_MAX) {
    throw new GitlabOperationError(`${operation}: ${field} path is too long`);
  }
  if (/[:%\\@?#\s]/.test(value) || value.includes('//')) {
    throw new GitlabOperationError(
      `${operation}: ${field} must be a plain ${noun} path (no URL, host, or encoded characters)`,
    );
  }
  const segments = value.split('/');
  if (segments.length < minSegments) {
    throw new GitlabOperationError(
      `${operation}: ${field} path must include its group (group/name)`,
    );
  }
  for (const segment of segments) {
    if (
      !PROJECT_SEGMENT.test(segment) ||
      segment === '..' ||
      segment.endsWith('.git') ||
      segment.endsWith('.atom')
    ) {
      throw new GitlabOperationError(`${operation}: ${field} path segment is not supported`);
    }
  }
  return value;
}

/**
 * Validates a model-supplied project reference: a numeric project ID or a
 * `group/subgroup/name` path. URLs, hosts, `..`, encoded separators, and
 * anything else that is not a plain path are rejected. Returns the
 * normalized form (path string or decimal ID string).
 */
export function parseProjectRef(value: unknown, operation: string): string {
  return parseNamespacedRef(value, operation, 'project', 2);
}

/**
 * Validates a model-supplied group reference with the project rules, except
 * that a top-level group (one path segment) is a valid group path.
 */
export function parseGroupRef(value: unknown, operation: string): string {
  return parseNamespacedRef(value, operation, 'group', 1);
}

export interface PaginationArgs {
  page: number;
  per_page: number;
}

/** Page size of `list_projects` without a search phrase. */
export const LIST_PROJECTS_DEFAULT_PER_PAGE = 50;

export const LIST_DEPLOYMENTS_MAX_PER_PAGE = 20;

function parsePagination(
  input: Record<string, unknown>,
  operation: string,
  maxPerPage = 100,
): PaginationArgs {
  const rawPage = input.page ?? 1;
  const rawPerPage = input.per_page ?? 20;
  if (
    typeof rawPage !== 'number' ||
    !Number.isSafeInteger(rawPage) ||
    rawPage < 1 ||
    rawPage > 10000
  ) {
    throw new GitlabOperationError(`${operation}: page must be a positive safe integer`);
  }
  if (
    typeof rawPerPage !== 'number' ||
    !Number.isSafeInteger(rawPerPage) ||
    rawPerPage < 1 ||
    rawPerPage > maxPerPage
  ) {
    throw new GitlabOperationError(
      `${operation}: per_page must be an integer between 1 and ${maxPerPage}`,
    );
  }
  return { page: rawPage, per_page: rawPerPage };
}

function parseOptionalSearch(
  value: unknown,
  operation: string,
  required: boolean,
): string | undefined {
  if (value === undefined) {
    if (required) throw new GitlabOperationError(`${operation}: search is required`);
    return undefined;
  }
  if (typeof value !== 'string' || value.trim().length === 0 || value.length > MAX_SEARCH_LENGTH) {
    throw new GitlabOperationError(
      `${operation}: search must be a non-empty string up to ${MAX_SEARCH_LENGTH} characters`,
    );
  }
  return value;
}

function parseRef(
  value: unknown,
  operation: string,
  required: boolean,
  field = 'ref',
): string | undefined {
  if (value === undefined) {
    if (required) throw new GitlabOperationError(`${operation}: ${field} is required`);
    return undefined;
  }
  if (typeof value !== 'string' || value.length === 0 || value.length > MAX_REF_LENGTH) {
    throw new GitlabOperationError(
      `${operation}: ${field} must be a non-empty string up to ${MAX_REF_LENGTH} characters`,
    );
  }
  if (CONTROL_CHARACTERS.test(value) || /[\s\n\r\t]/.test(value)) {
    throw new GitlabOperationError(`${operation}: ${field} contains unsupported characters`);
  }
  return value;
}

function parsePath(
  value: unknown,
  operation: string,
  required: boolean,
  field: string,
): string | undefined {
  if (value === undefined) {
    if (required) throw new GitlabOperationError(`${operation}: ${field} is required`);
    return undefined;
  }
  if (typeof value !== 'string' || value.length === 0 || value.length > MAX_PATH_LENGTH) {
    throw new GitlabOperationError(
      `${operation}: ${field} must be a non-empty string up to ${MAX_PATH_LENGTH} characters`,
    );
  }
  if (/[\0]/.test(value)) {
    throw new GitlabOperationError(`${operation}: ${field} contains unsupported characters`);
  }
  return value;
}

function parseTitle(value: unknown, operation: string, required: boolean): string | undefined {
  const title = parseText(value, operation, 'title', MAX_TITLE_LENGTH, required);
  if (title !== undefined && withoutDraftPrefix(title).trim() === '')
    throw new GitlabOperationError(`${operation}: title must have text besides a draft mark`);
  return title;
}

function parseText(
  value: unknown,
  operation: string,
  field: string,
  max: number,
  required: boolean,
): string | undefined {
  if (value === undefined) {
    if (required) throw new GitlabOperationError(`${operation}: ${field} is required`);
    return undefined;
  }
  if (typeof value !== 'string' || value.trim().length === 0 || value.length > max) {
    throw new GitlabOperationError(
      `${operation}: ${field} must be a non-empty string up to ${max} characters`,
    );
  }
  if (/\0/.test(value)) {
    throw new GitlabOperationError(`${operation}: ${field} contains unsupported characters`);
  }
  return value;
}

/** The file type its first bytes show: a PNG signature, or an MP4 `ftyp` box at offset 4. */
function mediaType(bytes: Buffer): 'png' | 'mp4' | null {
  if (bytes.length >= PNG_SIGNATURE.length && bytes.subarray(0, 8).equals(PNG_SIGNATURE))
    return 'png';
  // An `ftyp` box: its size, the type, a major brand and a minor version.
  if (
    bytes.length >= 16 &&
    bytes.toString('latin1', 4, 8) === 'ftyp' &&
    bytes.readUInt32BE(0) >= 16 &&
    bytes.readUInt32BE(0) <= bytes.length &&
    MP4_BRANDS.test(bytes.toString('latin1', 8, 12))
  )
    return 'mp4';
  return null;
}

/**
 * The file of an upload: canonical base64 of 1 to `GITLAB_UPLOAD_MAX_BYTES`
 * bytes whose magic bytes match the name's extension.
 */
function parseUploadFile(input: Record<string, unknown>, operation: string): void {
  const name = input.file_name;
  if (typeof name !== 'string' || !UPLOAD_FILE_NAME.test(name)) {
    throw new GitlabOperationError(
      `${operation}: file_name must be a plain name of up to 127 characters (letters, digits, _ . -) ending in .png or .mp4`,
    );
  }
  const content = input.content_base64;
  if (typeof content !== 'string')
    throw new GitlabOperationError(`${operation}: content_base64 must be a base64 string`);
  if (content.length === 0) throw new GitlabOperationError(`${operation}: the file is empty`);
  if (content.length > GITLAB_UPLOAD_MAX_BASE64)
    throw new GitlabOperationError(
      `${operation}: the file exceeds ${GITLAB_UPLOAD_MAX_BYTES} bytes`,
    );
  if (content.length % 4 !== 0 || !/^[A-Za-z0-9+/]+={0,2}$/.test(content))
    throw new GitlabOperationError(`${operation}: content_base64 is not canonical base64`);
  const bytes = Buffer.from(content, 'base64');
  if (bytes.toString('base64') !== content)
    throw new GitlabOperationError(`${operation}: content_base64 is not canonical base64`);
  if (bytes.length > GITLAB_UPLOAD_MAX_BYTES)
    throw new GitlabOperationError(
      `${operation}: the file exceeds ${GITLAB_UPLOAD_MAX_BYTES} bytes`,
    );
  const extension = name.slice(name.lastIndexOf('.') + 1);
  const type = mediaType(bytes);
  if (type === null)
    throw new GitlabOperationError(`${operation}: the file is neither a PNG nor an MP4`);
  if (type !== extension)
    throw new GitlabOperationError(
      `${operation}: the file is a ${type.toUpperCase()}, but its name ends in .${extension}`,
    );
}

function parseLabels(value: unknown, operation: string): string[] | undefined {
  if (value === undefined) return undefined;
  if (
    !Array.isArray(value) ||
    value.length > MAX_LABELS ||
    !value.every(
      (entry) =>
        typeof entry === 'string' &&
        entry.trim().length > 0 &&
        entry.length <= MAX_LABEL_LENGTH &&
        !entry.includes(',') &&
        !CONTROL_CHARACTERS.test(entry),
    )
  ) {
    throw new GitlabOperationError(
      `${operation}: labels must be up to ${MAX_LABELS} label names without commas`,
    );
  }
  return [...(value as string[])];
}

function parseUsername(value: unknown, operation: string, field: string): string | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== 'string' || !GITLAB_USERNAME_PATTERN.test(value)) {
    throw new GitlabOperationError(
      `${operation}: ${field} must be one GitLab username (letters, digits, _ . -; no @, spaces, or URL)`,
    );
  }
  return value;
}

function parseTimestamp(value: unknown, operation: string, field: string): string | undefined {
  if (value === undefined) return undefined;
  const match = typeof value === 'string' ? RFC3339_PATTERN.exec(value) : null;
  const valid =
    match !== null &&
    !Number.isNaN(Date.parse(value as string)) &&
    // Date.parse rolls 2026-02-30 over to March; the calendar day must exist.
    new Date(Date.UTC(Number(match[1]), Number(match[2]) - 1, Number(match[3]))).getUTCDate() ===
      Number(match[3]);
  if (!valid) {
    throw new GitlabOperationError(
      `${operation}: ${field} must be an RFC 3339 timestamp such as 2026-09-01T00:00:00Z`,
    );
  }
  return value as string;
}

function assertWindow(
  input: Record<string, string | undefined>,
  operation: string,
  start: string,
  end: string,
): void {
  const from = input[start];
  const to = input[end];
  if (from !== undefined && to !== undefined && Date.parse(from) > Date.parse(to)) {
    throw new GitlabOperationError(`${operation}: ${start} must not be later than ${end}`);
  }
}

function parseEnvironment(value: unknown, operation: string): string | undefined {
  if (value === undefined) return undefined;
  if (
    typeof value !== 'string' ||
    value.trim().length === 0 ||
    value.length > MAX_ENVIRONMENT_LENGTH ||
    CONTROL_CHARACTERS.test(value) ||
    /[\n\r\t]/.test(value)
  ) {
    throw new GitlabOperationError(
      `${operation}: environment must be an environment name up to ${MAX_ENVIRONMENT_LENGTH} characters`,
    );
  }
  return value;
}

function parseEnum<T extends string>(
  value: unknown,
  operation: string,
  field: string,
  allowed: readonly T[],
  fallback: T,
): T {
  if (value === undefined) return fallback;
  if (typeof value !== 'string' || !(allowed as readonly string[]).includes(value)) {
    throw new GitlabOperationError(`${operation}: ${field} must be one of ${allowed.join(', ')}`);
  }
  return value as T;
}

function parseOrderBy<T extends string>(
  value: unknown,
  operation: string,
  allowed: readonly T[],
  fallback: T,
): T {
  return parseEnum(value, operation, 'order_by', allowed, fallback);
}

function parseSort(value: unknown, operation: string, fallback: SortDirection): SortDirection {
  return parseEnum(value, operation, 'sort', SORT_DIRECTIONS, fallback);
}

function parseMilestone(value: unknown, operation: string): string | undefined {
  if (value === undefined) return undefined;
  if (
    typeof value !== 'string' ||
    value.trim().length === 0 ||
    value.length > MAX_MILESTONE_LENGTH ||
    CONTROL_CHARACTERS.test(value)
  ) {
    throw new GitlabOperationError(
      `${operation}: milestone must be a milestone title up to ${MAX_MILESTONE_LENGTH} characters (or None, Any)`,
    );
  }
  return value;
}

/** Filters that narrow an instance-wide list enough to be meaningful. */
const MR_NARROWING_FILTERS = [
  'author_username',
  'assignee_username',
  'reviewer_username',
  'search',
  'labels',
  'milestone',
] as const;
const ISSUE_NARROWING_FILTERS = [
  'author_username',
  'assignee_username',
  'search',
  'labels',
  'milestone',
] as const;

function formatList(names: readonly string[]): string {
  return names.length < 2
    ? names.join('')
    : `${names.slice(0, -1).join(', ')} or ${names[names.length - 1]}`;
}

/**
 * Scope of a merge-request or issue list: `project`, `group` (subgroups
 * included), or neither for the whole instance. project and group are
 * mutually exclusive; an instance-wide list needs at least one narrowing
 * filter among the already validated `filters` (an empty label list does
 * not narrow).
 */
function assertScope(
  input: Record<string, unknown>,
  operation: string,
  filters: Record<string, unknown>,
  narrowing: readonly string[],
): { project: string } | { group: string } | Record<string, never> {
  if (input.project !== undefined && input.group !== undefined) {
    throw new GitlabOperationError(`${operation}: give either project or group, not both`);
  }
  if (input.project !== undefined) return { project: parseProjectRef(input.project, operation) };
  if (input.group !== undefined) return { group: parseGroupRef(input.group, operation) };
  const narrowed = narrowing.some((key) => {
    const value = filters[key];
    return Array.isArray(value) ? value.length > 0 : value !== undefined;
  });
  if (!narrowed) {
    throw new GitlabOperationError(
      `${operation}: without project or group the list covers the whole instance and needs at least one of ${formatList(narrowing)}`,
    );
  }
  return {};
}

const DATE_RANGE_FIELDS = [
  'created_after',
  'created_before',
  'updated_after',
  'updated_before',
] as const;

function parseDateRange(
  input: Record<string, unknown>,
  operation: string,
): Partial<Record<(typeof DATE_RANGE_FIELDS)[number], string>> {
  const out: Partial<Record<(typeof DATE_RANGE_FIELDS)[number], string>> = {};
  for (const field of DATE_RANGE_FIELDS) {
    const value = parseTimestamp(input[field], operation, field);
    if (value !== undefined) out[field] = value;
  }
  return out;
}

/** Drops undefined entries so validated shapes carry only given filters. */
function definedOnly<T extends Record<string, unknown>>(
  values: T,
): { [K in keyof T]?: Exclude<T[K], undefined> } {
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(values)) {
    if (value !== undefined) out[key] = value;
  }
  return out as { [K in keyof T]?: Exclude<T[K], undefined> };
}

/**
 * A note's text as it is sent: no `@` that names anyone, no control
 * character and no line that GitLab would run as a quick action (`/merge`,
 * `/approve` act as the token's user).
 */
export function noteBody(value: unknown, operation: string, max: number): string {
  const body = typeof value === 'string' ? neutralizeMentions(value) : value;
  if (typeof body !== 'string' || body.trim() === '' || body.length > max)
    throw new GitlabOperationError(
      `${operation}: body must be a non-empty text of at most ${max} characters`,
    );
  if (CONTROL_CHARACTERS.test(body))
    throw new GitlabOperationError(`${operation}: body contains control characters`);
  if (QUICK_ACTION_LINE.test(body))
    throw new GitlabOperationError(`${operation}: body has a line that starts with a slash`);
  return body;
}

/** A path of a merge request diff, exactly as GitLab names it. */
function diffPath(value: unknown, operation: string, field: string): string {
  if (typeof value !== 'string' || value === '' || value.length > MAX_PATH_LENGTH)
    throw new GitlabOperationError(`${operation}: ${field} must be a path of the diff`);
  return value;
}

function commitSha(value: unknown, operation: string, field: string): string {
  if (typeof value !== 'string' || !COMMIT_SHA.test(value))
    throw new GitlabOperationError(`${operation}: ${field} must be a full commit SHA`);
  return value;
}

function requireIid(input: Record<string, unknown>, field: string, operation: string): number {
  const value = input[field];
  if (!isPositiveSafeInt(value))
    throw new GitlabOperationError(`${operation}: ${field} must be a positive safe integer`);
  return value;
}

// --- Per-operation validated argument shapes ---------------------------------

export type MergeRequestState = 'opened' | 'closed' | 'merged' | 'all';
export const SORT_DIRECTIONS = ['asc', 'desc'] as const;
export type SortDirection = (typeof SORT_DIRECTIONS)[number];
export const MR_ORDER_BY = ['created_at', 'updated_at'] as const;
export const ISSUE_ORDER_BY = ['created_at', 'updated_at', 'due_date'] as const;

/** Date-range filters shared by the merge-request and issue lists (RFC 3339). */
interface DateRangeFilters {
  created_after?: string;
  created_before?: string;
  updated_after?: string;
  updated_before?: string;
}

export type ValidatedGitlabArgs =
  | { kind: 'get_current_user' }
  | { kind: 'find_user'; username: string }
  | { kind: 'get_project'; project: string }
  | { kind: 'list_projects'; search?: string; page: number; per_page: number }
  | { kind: 'get_issue'; project: string; issue_iid: number }
  | ({
      kind: 'list_issues';
      /** Exclusive with group; neither means instance-wide. */
      project?: string;
      group?: string;
      state: 'opened' | 'closed' | 'all';
      search?: string;
      labels?: string[];
      author_username?: string;
      assignee_username?: string;
      milestone?: string;
      order_by: (typeof ISSUE_ORDER_BY)[number];
      sort: SortDirection;
      page: number;
      per_page: number;
    } & DateRangeFilters)
  | { kind: 'get_issue_notes'; project: string; issue_iid: number; page: number; per_page: number }
  | {
      kind: 'search';
      project?: string;
      scope: SearchScope;
      search: string;
      page: number;
      per_page: number;
    }
  | { kind: 'list_branches'; project: string; search?: string; page: number; per_page: number }
  | { kind: 'list_tags'; project: string; search?: string; page: number; per_page: number }
  | ({
      kind: 'list_merge_requests';
      /** Exclusive with group; neither means instance-wide. */
      project?: string;
      group?: string;
      state: MergeRequestState;
      search?: string;
      source_branch?: string;
      target_branch?: string;
      author_username?: string;
      assignee_username?: string;
      reviewer_username?: string;
      labels?: string[];
      milestone?: string;
      draft?: boolean;
      merged_after?: string;
      merged_before?: string;
      order_by: (typeof MR_ORDER_BY)[number];
      sort: SortDirection;
      page: number;
      per_page: number;
    } & DateRangeFilters)
  | { kind: 'get_merge_request'; project: string; merge_request_iid: number }
  | {
      kind: 'get_merge_request_diffs';
      project: string;
      merge_request_iid: number;
      page: number;
      per_page: number;
    }
  | {
      kind: 'get_merge_request_commits';
      project: string;
      merge_request_iid: number;
      page: number;
      per_page: number;
    }
  | {
      kind: 'get_merge_request_notes';
      project: string;
      merge_request_iid: number;
      page: number;
      per_page: number;
    }
  | {
      kind: 'list_pipelines';
      project: string;
      ref?: string;
      status?: string;
      page: number;
      per_page: number;
    }
  | { kind: 'get_pipeline' | 'get_failed_pipeline_triggers'; project: string; pipeline_id: number }
  | {
      kind: 'get_pipeline_jobs';
      project: string;
      pipeline_id: number;
      page: number;
      per_page: number;
    }
  | { kind: 'get_job'; project: string; job_id: number }
  | { kind: 'get_job_trace'; project: string; job_id: number; head: boolean }
  | {
      kind: 'list_repository_tree';
      project: string;
      ref: string;
      path?: string;
      recursive?: boolean;
      page: number;
      per_page: number;
    }
  | { kind: 'get_repository_file'; project: string; file_path: string; ref: string }
  | { kind: 'get_commit'; project: string; sha: string }
  | {
      kind: 'get_merge_request_pipelines';
      project: string;
      merge_request_iid: number;
      page: number;
      per_page: number;
    }
  | {
      kind: 'list_commits';
      project: string;
      ref?: string;
      path?: string;
      since?: string;
      until?: string;
      page: number;
      per_page: number;
    }
  | {
      kind: 'list_deployments';
      project: string;
      environment?: string;
      updated_after?: string;
      updated_before?: string;
      page: number;
      per_page: number;
    }
  | {
      kind: 'create_merge_request';
      project: string;
      source_branch: string;
      target_branch: string;
      title: string;
      description?: string;
      draft?: boolean;
    }
  | {
      kind: 'update_merge_request';
      project: string;
      merge_request_iid: number;
      title?: string;
      /** With `title`: the title is set only while the merge request's title is still this one. */
      expected_title?: string;
      /** The agent's section (`mr-bot-section.ts`); the runtime puts it into the current description. */
      bot_section: string;
      /** The target branch the open task merge request must still have. */
      expected_target_branch: string;
    }
  | {
      kind: 'set_merge_request_state';
      project: string;
      merge_request_iid: number;
      state_event: MergeRequestStateEvent;
      task: string;
      expected_target_branch: string;
    }
  | ({
      project: string;
      merge_request_iid: number;
      task: string;
      expected_target_branch: string;
      expected_sha: string;
    } & (
      | {
          kind: 'mark_merge_request_ready';
          reviewers: string[];
          restore?: true;
          accepted_failed_pipeline_id?: number;
        }
      | { kind: 'mark_merge_request_draft' }
    ))
  | {
      kind: 'upload_project_file';
      project: string;
      /** A plain `*.png` or `*.mp4` name; the type its magic bytes show. */
      file_name: string;
      /** The file, canonical base64 (the agent ↔ tool runtime transport is JSON). */
      content_base64: string;
    }
  | {
      kind: 'get_merge_request_discussions';
      project: string;
      merge_request_iid: number;
      page: number;
      per_page: number;
    }
  | { kind: 'list_todos'; action: MentionTodoAction; page: number; per_page: number }
  | { kind: 'get_project_member'; project: string; user_id: number }
  | { kind: 'mark_todo_done'; todo_id: number }
  | ({
      kind: 'reply_to_merge_request_discussion';
      project: string;
      merge_request_iid: number;
      discussion_id: string;
    } & (
      | {
          /**
           * A run's reply: the tool runtime sends it only to an open task
           * merge request (source and target in the project, a task branch).
           */
          body: string;
        }
      | {
          /** One of the fixed refusals (`MENTION_REFUSALS`), on any merge request. */
          refusal: MentionRefusal;
        }
    ))
  | {
      kind: 'locate_merge_request_lines';
      project: string;
      merge_request_iid: number;
      /** The head commit the review read. */
      head_sha: string;
      lines: ReviewLine[];
    }
  | ({
      kind: 'create_merge_request_comment';
      project: string;
      merge_request_iid: number;
      body: string;
      /** The code line; without it the comment is a general note. */
      position?: LinePosition;
    } & DiffRefs);

/** The three commits a merge request's diff is built from. */
export interface DiffRefs {
  base_sha: string;
  start_sha: string;
  head_sha: string;
}

/** A line of the diff as a reviewer names it. */
export interface ReviewLine {
  path: string;
  side: 'new' | 'old';
  line: number;
  text: string;
}

/** A line as GitLab places it: `new_line` if added, `old_line` if removed, both if unchanged. */
export interface LinePosition {
  old_path: string;
  new_path: string;
  old_line?: number;
  new_line?: number;
}

export const PIPELINE_STATUSES = [
  'created',
  'waiting_for_resource',
  'preparing',
  'pending',
  'running',
  'success',
  'failed',
  'canceled',
  'skipped',
  'manual',
  'scheduled',
] as const;

/** Project-scoped search scopes. */
export const PROJECT_SEARCH_SCOPES = ['issues', 'merge_requests', 'blobs', 'commits'] as const;
/** Instance-wide search scopes (without `project`). */
export const INSTANCE_SEARCH_SCOPES = [
  'projects',
  'issues',
  'merge_requests',
  'blobs',
  'commits',
] as const;
export type SearchScope = (typeof INSTANCE_SEARCH_SCOPES)[number];

const MR_STATES = ['opened', 'closed', 'merged', 'all'] as const;

export const MERGE_REQUEST_STATE_EVENTS = ['close', 'reopen'] as const;
export type MergeRequestStateEvent = (typeof MERGE_REQUEST_STATE_EVENTS)[number];
export const MERGE_REQUEST_STATE_CHANGES: Record<
  MergeRequestStateEvent,
  { from: 'opened' | 'closed'; to: 'opened' | 'closed' }
> = {
  close: { from: 'opened', to: 'closed' },
  reopen: { from: 'closed', to: 'opened' },
};

/**
 * Strictly validates model-supplied arguments for one operation. Rejects
 * unknown keys, invalid enums, and out-of-bound values; never silently
 * discards unsupported parameters. Accepts controller operations and the
 * trusted writes too: model paths admit only the read operations
 * (`GITLAB_READ_OPERATIONS`) before calling this.
 */
export function validateGitlabOperation(operation: string, args: unknown): ValidatedGitlabArgs {
  if (!isGitlabTransportOperationName(operation)) {
    throw new GitlabOperationError(`unknown GitLab operation "${String(operation).slice(0, 64)}"`);
  }
  const input = asRecord(args ?? {}, operation);
  const project = (): string => parseProjectRef(input.project, operation);
  switch (operation) {
    case 'get_current_user': {
      assertNoUnknownKeys(input, [], operation);
      return { kind: 'get_current_user' };
    }
    case 'find_user': {
      assertNoUnknownKeys(input, ['username'], operation);
      const username = parseUsername(input.username, operation, 'username');
      if (username === undefined) throw new GitlabOperationError('find_user: username is required');
      return { kind: 'find_user', username };
    }
    case 'get_project': {
      assertNoUnknownKeys(input, ['project'], operation);
      return { kind: 'get_project', project: project() };
    }
    case 'list_projects': {
      assertNoUnknownKeys(input, ['search', 'page', 'per_page'], operation);
      const search = parseOptionalSearch(input.search, operation, false);
      // Without a phrase: one page of the token's member projects, most
      // recently active first, large enough to list once instead of guessing.
      const pagination = parsePagination(
        search === undefined && input.per_page === undefined
          ? { ...input, per_page: LIST_PROJECTS_DEFAULT_PER_PAGE }
          : input,
        operation,
      );
      return {
        kind: 'list_projects',
        ...(search !== undefined ? { search } : {}),
        ...pagination,
      };
    }
    case 'get_issue': {
      assertNoUnknownKeys(input, ['project', 'issue_iid'], operation);
      return {
        kind: 'get_issue',
        project: project(),
        issue_iid: requireIid(input, 'issue_iid', operation),
      };
    }
    case 'list_issues': {
      assertNoUnknownKeys(
        input,
        [
          'project',
          'group',
          'state',
          'search',
          'labels',
          'author_username',
          'assignee_username',
          'milestone',
          ...DATE_RANGE_FIELDS,
          'order_by',
          'sort',
          'page',
          'per_page',
        ],
        operation,
      );
      const state = input.state ?? 'opened';
      if (state !== 'opened' && state !== 'closed' && state !== 'all') {
        throw new GitlabOperationError('list_issues: state must be one of opened, closed, all');
      }
      const filters = {
        search: parseOptionalSearch(input.search, operation, false),
        labels: parseLabels(input.labels, operation),
        author_username: parseUsername(input.author_username, operation, 'author_username'),
        assignee_username: parseUsername(input.assignee_username, operation, 'assignee_username'),
        milestone: parseMilestone(input.milestone, operation),
      };
      const scope = assertScope(input, operation, filters, ISSUE_NARROWING_FILTERS);
      return {
        kind: 'list_issues',
        ...scope,
        state,
        ...definedOnly(filters),
        ...parseDateRange(input, operation),
        order_by: parseOrderBy(input.order_by, operation, ISSUE_ORDER_BY, 'created_at'),
        sort: parseSort(input.sort, operation, 'desc'),
        ...parsePagination(input, operation),
      };
    }
    case 'get_issue_notes': {
      assertNoUnknownKeys(input, ['project', 'issue_iid', 'page', 'per_page'], operation);
      return {
        kind: 'get_issue_notes',
        project: project(),
        issue_iid: requireIid(input, 'issue_iid', operation),
        ...parsePagination(input, operation),
      };
    }
    case 'search': {
      assertNoUnknownKeys(input, ['project', 'scope', 'search', 'page', 'per_page'], operation);
      const scoped = input.project !== undefined;
      const allowed: readonly string[] = scoped ? PROJECT_SEARCH_SCOPES : INSTANCE_SEARCH_SCOPES;
      if (typeof input.scope !== 'string' || !allowed.includes(input.scope)) {
        throw new GitlabOperationError(
          `search: scope must be one of ${allowed.join(', ')}${scoped ? ' (with project)' : ' (instance-wide)'}`,
        );
      }
      const search = parseOptionalSearch(input.search, operation, true) as string;
      return {
        kind: 'search',
        ...(scoped ? { project: project() } : {}),
        scope: input.scope as SearchScope,
        search,
        ...parsePagination(input, operation),
      };
    }
    case 'list_branches':
    case 'list_tags': {
      assertNoUnknownKeys(input, ['project', 'search', 'page', 'per_page'], operation);
      const search = parseOptionalSearch(input.search, operation, false);
      return {
        kind: operation,
        project: project(),
        ...(search !== undefined ? { search } : {}),
        ...parsePagination(input, operation),
      };
    }
    case 'list_merge_requests': {
      assertNoUnknownKeys(
        input,
        [
          'project',
          'group',
          'state',
          'search',
          'source_branch',
          'target_branch',
          'author_username',
          'assignee_username',
          'reviewer_username',
          'labels',
          'milestone',
          'draft',
          ...DATE_RANGE_FIELDS,
          'merged_after',
          'merged_before',
          'order_by',
          'sort',
          'page',
          'per_page',
        ],
        operation,
      );
      const mergeWindow = {
        merged_after: parseTimestamp(input.merged_after, operation, 'merged_after'),
        merged_before: parseTimestamp(input.merged_before, operation, 'merged_before'),
      };
      assertWindow(mergeWindow, operation, 'merged_after', 'merged_before');
      const windowed =
        mergeWindow.merged_after !== undefined || mergeWindow.merged_before !== undefined;
      const state = input.state ?? (windowed ? 'merged' : 'opened');
      if (typeof state !== 'string' || !(MR_STATES as readonly string[]).includes(state)) {
        throw new GitlabOperationError(
          'list_merge_requests: state must be one of opened, closed, merged, all',
        );
      }
      if (windowed && state !== 'merged' && state !== 'all') {
        throw new GitlabOperationError(
          'list_merge_requests: merged_after/merged_before need state merged or all (default merged)',
        );
      }
      if (input.draft !== undefined && typeof input.draft !== 'boolean') {
        throw new GitlabOperationError('list_merge_requests: draft must be a boolean');
      }
      const filters = {
        search: parseOptionalSearch(input.search, operation, false),
        source_branch: parseRef(input.source_branch, operation, false, 'source_branch'),
        target_branch: parseRef(input.target_branch, operation, false, 'target_branch'),
        author_username: parseUsername(input.author_username, operation, 'author_username'),
        assignee_username: parseUsername(input.assignee_username, operation, 'assignee_username'),
        reviewer_username: parseUsername(input.reviewer_username, operation, 'reviewer_username'),
        labels: parseLabels(input.labels, operation),
        milestone: parseMilestone(input.milestone, operation),
        draft: input.draft as boolean | undefined,
      };
      const scope = assertScope(input, operation, filters, MR_NARROWING_FILTERS);
      return {
        kind: 'list_merge_requests',
        ...scope,
        state: state as MergeRequestState,
        ...definedOnly(filters),
        ...parseDateRange(input, operation),
        ...definedOnly(mergeWindow),
        order_by: parseOrderBy(input.order_by, operation, MR_ORDER_BY, 'updated_at'),
        sort: parseSort(input.sort, operation, 'desc'),
        ...parsePagination(input, operation),
      };
    }
    case 'get_merge_request': {
      assertNoUnknownKeys(input, ['project', 'merge_request_iid'], operation);
      return {
        kind: 'get_merge_request',
        project: project(),
        merge_request_iid: requireIid(input, 'merge_request_iid', operation),
      };
    }
    case 'get_merge_request_diffs':
    case 'get_merge_request_commits':
    case 'get_merge_request_notes':
    case 'get_merge_request_discussions':
    case 'get_merge_request_pipelines': {
      assertNoUnknownKeys(input, ['project', 'merge_request_iid', 'page', 'per_page'], operation);
      return {
        kind: operation,
        project: project(),
        merge_request_iid: requireIid(input, 'merge_request_iid', operation),
        ...parsePagination(input, operation),
      };
    }
    case 'list_pipelines': {
      assertNoUnknownKeys(input, ['project', 'ref', 'status', 'page', 'per_page'], operation);
      const ref = parseRef(input.ref, operation, false);
      let status: string | undefined;
      if (input.status !== undefined) {
        if (
          typeof input.status !== 'string' ||
          !(PIPELINE_STATUSES as readonly string[]).includes(input.status)
        ) {
          throw new GitlabOperationError(
            `list_pipelines: status must be one of ${PIPELINE_STATUSES.join(', ')}`,
          );
        }
        status = input.status;
      }
      return {
        kind: 'list_pipelines',
        project: project(),
        ...(ref !== undefined ? { ref } : {}),
        ...(status !== undefined ? { status } : {}),
        ...parsePagination(input, operation),
      };
    }
    case 'get_failed_pipeline_triggers':
    case 'get_pipeline': {
      assertNoUnknownKeys(input, ['project', 'pipeline_id'], operation);
      return {
        kind: operation,
        project: project(),
        pipeline_id: requireIid(input, 'pipeline_id', operation),
      };
    }
    case 'get_pipeline_jobs': {
      assertNoUnknownKeys(input, ['project', 'pipeline_id', 'page', 'per_page'], operation);
      return {
        kind: 'get_pipeline_jobs',
        project: project(),
        pipeline_id: requireIid(input, 'pipeline_id', operation),
        ...parsePagination(input, operation),
      };
    }
    case 'get_job': {
      assertNoUnknownKeys(input, ['project', 'job_id'], operation);
      return {
        kind: 'get_job',
        project: project(),
        job_id: requireIid(input, 'job_id', operation),
      };
    }
    case 'get_job_trace': {
      assertNoUnknownKeys(input, ['project', 'job_id', 'head'], operation);
      if (input.head !== undefined && typeof input.head !== 'boolean') {
        throw new GitlabOperationError('get_job_trace: head must be a boolean');
      }
      return {
        kind: 'get_job_trace',
        project: project(),
        job_id: requireIid(input, 'job_id', operation),
        head: input.head === true,
      };
    }
    case 'list_repository_tree': {
      assertNoUnknownKeys(
        input,
        ['project', 'path', 'ref', 'recursive', 'page', 'per_page'],
        operation,
      );
      const ref = parseRef(input.ref, operation, true) as string;
      const treePath = parsePath(input.path, operation, false, 'path');
      let recursive: boolean | undefined;
      if (input.recursive !== undefined) {
        if (typeof input.recursive !== 'boolean')
          throw new GitlabOperationError('list_repository_tree: recursive must be a boolean');
        recursive = input.recursive;
      }
      return {
        kind: 'list_repository_tree',
        project: project(),
        ref,
        ...(treePath !== undefined ? { path: treePath } : {}),
        ...(recursive !== undefined ? { recursive } : {}),
        ...parsePagination(input, operation),
      };
    }
    case 'get_repository_file': {
      assertNoUnknownKeys(input, ['project', 'file_path', 'ref'], operation);
      const filePath = parsePath(input.file_path, operation, true, 'file_path') as string;
      if (isSensitiveGitlabPath(filePath))
        throw new GitlabOperationError(`${operation} refused: ${SENSITIVE_FILE_NOTE}`);
      const ref = parseRef(input.ref, operation, true) as string;
      return { kind: 'get_repository_file', project: project(), file_path: filePath, ref };
    }
    case 'get_commit': {
      assertNoUnknownKeys(input, ['project', 'sha'], operation);
      if (typeof input.sha !== 'string' || !/^[0-9a-fA-F]{4,64}$/.test(input.sha)) {
        throw new GitlabOperationError('get_commit: sha must be 4-64 hexadecimal characters');
      }
      return { kind: 'get_commit', project: project(), sha: input.sha };
    }
    case 'list_commits': {
      assertNoUnknownKeys(
        input,
        ['project', 'ref', 'path', 'since', 'until', 'page', 'per_page'],
        operation,
      );
      const window = {
        since: parseTimestamp(input.since, operation, 'since'),
        until: parseTimestamp(input.until, operation, 'until'),
      };
      assertWindow(window, operation, 'since', 'until');
      return {
        kind: 'list_commits',
        project: project(),
        ...definedOnly({
          ref: parseRef(input.ref, operation, false),
          path: parsePath(input.path, operation, false, 'path'),
          ...window,
        }),
        ...parsePagination(input, operation),
      };
    }
    case 'list_deployments': {
      assertNoUnknownKeys(
        input,
        ['project', 'environment', 'updated_after', 'updated_before', 'page', 'per_page'],
        operation,
      );
      const window = {
        updated_after: parseTimestamp(input.updated_after, operation, 'updated_after'),
        updated_before: parseTimestamp(input.updated_before, operation, 'updated_before'),
      };
      assertWindow(window, operation, 'updated_after', 'updated_before');
      return {
        kind: 'list_deployments',
        project: project(),
        ...definedOnly({ environment: parseEnvironment(input.environment, operation), ...window }),
        ...parsePagination(input, operation, LIST_DEPLOYMENTS_MAX_PER_PAGE),
      };
    }
    case 'create_merge_request': {
      assertNoUnknownKeys(
        input,
        ['project', 'source_branch', 'target_branch', 'title', 'description', 'draft'],
        operation,
      );
      if (input.draft !== undefined && typeof input.draft !== 'boolean')
        throw new GitlabOperationError('create_merge_request: draft must be a boolean');
      const sourceBranch = parseRef(
        input.source_branch,
        operation,
        true,
        'source_branch',
      ) as string;
      const targetBranch = parseRef(
        input.target_branch,
        operation,
        true,
        'target_branch',
      ) as string;
      if (sourceBranch === targetBranch) {
        throw new GitlabOperationError(
          'create_merge_request: source_branch and target_branch must differ',
        );
      }
      if (targetBranch.startsWith('support-agent/')) {
        throw new GitlabOperationError(
          'create_merge_request: support-agent/ branches are never merge targets',
        );
      }
      const description = parseText(
        input.description,
        operation,
        'description',
        MAX_DESCRIPTION_LENGTH,
        false,
      );
      if (description !== undefined && hasDescriptionQuickAction(description))
        throw new GitlabOperationError(
          'create_merge_request: description must not contain lines starting with a slash',
        );
      // The agent's markers appear only as its one section, never inside other text.
      if (
        description !== undefined &&
        (description.includes(BOT_START) || description.includes(BOT_END)) &&
        !isBotSection(description)
      )
        throw new GitlabOperationError(
          'create_merge_request: a description with the agent markers must be one marked section',
        );
      return {
        kind: 'create_merge_request',
        project: project(),
        source_branch: sourceBranch,
        target_branch: targetBranch,
        title: parseTitle(input.title, operation, true) as string,
        ...(description !== undefined ? { description } : {}),
        ...(input.draft === true ? { draft: true } : {}),
      };
    }
    case 'update_merge_request': {
      assertNoUnknownKeys(
        input,
        [
          'project',
          'merge_request_iid',
          'title',
          'expected_title',
          'bot_section',
          'expected_target_branch',
        ],
        operation,
      );
      const mrProject = project();
      const iid = requireIid(input, 'merge_request_iid', operation);
      const title = parseTitle(input.title, operation, false);
      const expectedTitle = parseText(
        input.expected_title,
        operation,
        'expected_title',
        MAX_TITLE_LENGTH,
        false,
      );
      // A title is set only over the one the agent last set: never blind.
      if ((expectedTitle === undefined) !== (title === undefined))
        throw new GitlabOperationError(
          'update_merge_request: title and expected_title go together',
        );
      // Every update carries the section: the runtime checks the merge
      // request it reads against it (the task, its branches, its project)
      // before anything is written.
      const section = parseText(
        input.bot_section,
        operation,
        'bot_section',
        MAX_DESCRIPTION_LENGTH,
        true,
      ) as string;
      if (!isBotSection(section))
        throw new GitlabOperationError(
          'update_merge_request: bot_section must be one marked section of the description',
        );
      if (input.expected_target_branch === undefined)
        throw new GitlabOperationError(
          'update_merge_request: bot_section and expected_target_branch go together',
        );
      const expectedTarget = parseRef(
        input.expected_target_branch,
        operation,
        true,
        'expected_target_branch',
      ) as string;
      return {
        kind: 'update_merge_request',
        project: mrProject,
        merge_request_iid: iid,
        ...(title !== undefined ? { title } : {}),
        ...(expectedTitle !== undefined ? { expected_title: expectedTitle } : {}),
        bot_section: section,
        expected_target_branch: expectedTarget,
      };
    }
    case 'set_merge_request_state': {
      assertNoUnknownKeys(
        input,
        ['project', 'merge_request_iid', 'state_event', 'task', 'expected_target_branch'],
        operation,
      );
      const target = project();
      if (!/^[1-9][0-9]{0,15}$/.test(target))
        throw new GitlabOperationError(
          'set_merge_request_state: project must be the numeric project ID',
        );
      const iid = requireIid(input, 'merge_request_iid', operation);
      if (!(MERGE_REQUEST_STATE_EVENTS as readonly unknown[]).includes(input.state_event))
        throw new GitlabOperationError(
          `set_merge_request_state: state_event must be one of ${MERGE_REQUEST_STATE_EVENTS.join(', ')}`,
        );
      if (typeof input.task !== 'string' || !/^[0-9a-f]{32,64}$/.test(input.task))
        throw new GitlabOperationError('set_merge_request_state: task must be a workspace ID');
      if (input.expected_target_branch === undefined)
        throw new GitlabOperationError(
          'set_merge_request_state: expected_target_branch is required',
        );
      return {
        kind: 'set_merge_request_state',
        project: target,
        merge_request_iid: iid,
        state_event: input.state_event as MergeRequestStateEvent,
        task: input.task,
        expected_target_branch: parseRef(
          input.expected_target_branch,
          operation,
          true,
          'expected_target_branch',
        ) as string,
      };
    }
    case 'mark_merge_request_ready':
    case 'mark_merge_request_draft': {
      assertNoUnknownKeys(
        input,
        [
          'project',
          'merge_request_iid',
          'task',
          'expected_target_branch',
          'expected_sha',
          ...(operation === 'mark_merge_request_ready'
            ? ['reviewers', 'restore', 'accepted_failed_pipeline_id']
            : []),
        ],
        operation,
      );
      const target = project();
      if (!/^[1-9][0-9]{0,15}$/.test(target))
        throw new GitlabOperationError(`${operation}: project must be the numeric project ID`);
      const iid = requireIid(input, 'merge_request_iid', operation);
      if (typeof input.task !== 'string' || !/^[0-9a-f]{32,64}$/.test(input.task))
        throw new GitlabOperationError(`${operation}: task must be a workspace ID`);
      if (
        typeof input.expected_sha !== 'string' ||
        !/^[0-9a-f]{40}(?:[0-9a-f]{24})?$/.test(input.expected_sha)
      )
        throw new GitlabOperationError(`${operation}: expected_sha must be a full commit SHA`);
      const reviewers = parseReviewers(input.reviewers ?? []);
      if (reviewers === null)
        throw new GitlabOperationError(
          `mark_merge_request_ready: reviewers must be up to ${MAX_MR_REVIEWERS} distinct GitLab usernames`,
        );
      const acceptedPipeline =
        input.accepted_failed_pipeline_id === undefined
          ? undefined
          : requireIid(input, 'accepted_failed_pipeline_id', operation);
      if (acceptedPipeline !== undefined && input.restore !== undefined)
        throw new GitlabOperationError('restoring ready cannot accept a failed pipeline');
      if (input.restore !== undefined && (input.restore !== true || reviewers.length > 0))
        throw new GitlabOperationError(
          'mark_merge_request_ready: restoring ready takes no reviewers',
        );
      return {
        ...(operation === 'mark_merge_request_draft'
          ? { kind: operation }
          : {
              kind: operation,
              reviewers,
              ...(acceptedPipeline === undefined
                ? {}
                : { accepted_failed_pipeline_id: acceptedPipeline }),
              ...(input.restore === true ? { restore: true as const } : {}),
            }),
        project: target,
        merge_request_iid: iid,
        task: input.task,
        expected_target_branch: parseRef(
          input.expected_target_branch,
          operation,
          true,
          'expected_target_branch',
        ) as string,
        expected_sha: input.expected_sha,
      };
    }
    case 'upload_project_file': {
      assertNoUnknownKeys(input, ['project', 'file_name', 'content_base64'], operation);
      const target = project();
      parseUploadFile(input, operation);
      return {
        kind: 'upload_project_file',
        project: target,
        file_name: input.file_name as string,
        content_base64: input.content_base64 as string,
      };
    }
    case 'list_todos': {
      assertNoUnknownKeys(input, ['action', 'page', 'per_page'], operation);
      if (!(MENTION_TODO_ACTIONS as readonly unknown[]).includes(input.action))
        throw new GitlabOperationError(
          `list_todos: action must be one of ${MENTION_TODO_ACTIONS.join(', ')}`,
        );
      return {
        kind: 'list_todos',
        action: input.action as MentionTodoAction,
        ...parsePagination(input, operation),
      };
    }
    case 'get_project_member': {
      assertNoUnknownKeys(input, ['project', 'user_id'], operation);
      const target = project();
      if (!/^[1-9][0-9]{0,15}$/.test(target))
        throw new GitlabOperationError(
          'get_project_member: project must be the numeric project ID',
        );
      return {
        kind: 'get_project_member',
        project: target,
        user_id: requireIid(input, 'user_id', operation),
      };
    }
    case 'mark_todo_done': {
      assertNoUnknownKeys(input, ['todo_id'], operation);
      return { kind: 'mark_todo_done', todo_id: requireIid(input, 'todo_id', operation) };
    }
    case 'reply_to_merge_request_discussion': {
      const text = input.body !== undefined;
      assertNoUnknownKeys(
        input,
        ['project', 'merge_request_iid', 'discussion_id', text ? 'body' : 'refusal'],
        operation,
      );
      const target = project();
      if (!/^[1-9][0-9]{0,15}$/.test(target))
        throw new GitlabOperationError(`${operation}: project must be the numeric project ID`);
      const iid = requireIid(input, 'merge_request_iid', operation);
      if (typeof input.discussion_id !== 'string' || !DISCUSSION_ID.test(input.discussion_id))
        throw new GitlabOperationError(
          `${operation}: discussion_id must be a GitLab discussion ID`,
        );
      const where = { project: target, merge_request_iid: iid, discussion_id: input.discussion_id };
      if (!text) {
        if (
          typeof input.refusal !== 'string' ||
          !Object.prototype.hasOwnProperty.call(MENTION_REFUSALS, input.refusal)
        )
          throw new GitlabOperationError(
            `${operation}: refusal must be one of ${Object.keys(MENTION_REFUSALS).join(', ')}`,
          );
        return { kind: operation, ...where, refusal: input.refusal as MentionRefusal };
      }
      return { kind: operation, ...where, body: noteBody(input.body, operation, MAX_REPLY_BODY) };
    }
    case 'locate_merge_request_lines': {
      assertNoUnknownKeys(input, ['project', 'merge_request_iid', 'head_sha', 'lines'], operation);
      if (!Array.isArray(input.lines))
        throw new GitlabOperationError(`${operation}: lines must be a list`);
      return {
        kind: operation,
        project: project(),
        merge_request_iid: requireIid(input, 'merge_request_iid', operation),
        head_sha: commitSha(input.head_sha, operation, 'head_sha'),
        lines: input.lines.map((value) => {
          const entry = asRecord(value, operation);
          assertNoUnknownKeys(entry, ['path', 'side', 'line', 'text'], operation);
          if (entry.side !== 'new' && entry.side !== 'old')
            throw new GitlabOperationError(`${operation}: side must be new or old`);
          if (typeof entry.text !== 'string')
            throw new GitlabOperationError(`${operation}: text must be the line's text`);
          return {
            path: diffPath(entry.path, operation, 'path'),
            side: entry.side,
            line: requireIid(entry, 'line', operation),
            text: entry.text,
          };
        }),
      };
    }
    case 'create_merge_request_comment': {
      assertNoUnknownKeys(
        input,
        ['project', 'merge_request_iid', 'base_sha', 'start_sha', 'head_sha', 'body', 'position'],
        operation,
      );
      const target = project();
      if (!/^[1-9][0-9]{0,15}$/.test(target))
        throw new GitlabOperationError(`${operation}: project must be the numeric project ID`);
      let position: LinePosition | undefined;
      if (input.position !== undefined) {
        const entry = asRecord(input.position, operation);
        assertNoUnknownKeys(entry, ['old_path', 'new_path', 'old_line', 'new_line'], operation);
        if (entry.old_line === undefined && entry.new_line === undefined)
          throw new GitlabOperationError(`${operation}: position names no line`);
        position = {
          old_path: diffPath(entry.old_path, operation, 'old_path'),
          new_path: diffPath(entry.new_path, operation, 'new_path'),
          ...(entry.old_line !== undefined
            ? { old_line: requireIid(entry, 'old_line', operation) }
            : {}),
          ...(entry.new_line !== undefined
            ? { new_line: requireIid(entry, 'new_line', operation) }
            : {}),
        };
      }
      return {
        kind: operation,
        project: target,
        merge_request_iid: requireIid(input, 'merge_request_iid', operation),
        base_sha: commitSha(input.base_sha, operation, 'base_sha'),
        start_sha: commitSha(input.start_sha, operation, 'start_sha'),
        head_sha: commitSha(input.head_sha, operation, 'head_sha'),
        body: noteBody(input.body, operation, MAX_COMMENT_BODY),
        ...(position ? { position } : {}),
      };
    }
    default:
      throw new GitlabOperationError(
        `unknown GitLab operation "${String(operation).slice(0, 64)}"`,
      );
  }
}

/**
 * Validates transport-received arguments for one operation at the isolated
 * CLI runtime boundary. The runner sends its runner-validated form, which
 * carries the `kind` discriminator; a present `kind` must equal the
 * operation, otherwise the request is refused. Every other argument is
 * re-validated strictly; nothing is trusted.
 */
export function validateTransportGitlabArgs(operation: string, args: unknown): ValidatedGitlabArgs {
  if (typeof args === 'object' && args !== null && !Array.isArray(args)) {
    const record = args as Record<string, unknown>;
    if (record.kind !== undefined) {
      if (record.kind !== operation) {
        throw new GitlabOperationError(
          `GitLab operation mismatch: transport kind "${String(record.kind).slice(0, 64)}" does not match "${String(operation).slice(0, 64)}"`,
        );
      }
      const rest: Record<string, unknown> = {};
      for (const [key, value] of Object.entries(record)) {
        if (key !== 'kind') rest[key] = value;
      }
      return validateGitlabOperation(operation, rest);
    }
  }
  return validateGitlabOperation(operation, args);
}

/** The project a validated operation addresses (null for group and instance-wide reads). */
export function operationProject(validated: ValidatedGitlabArgs): string | null {
  return 'project' in validated && typeof validated.project === 'string' ? validated.project : null;
}

/**
 * Evidence label of a validated operation's scope: the project, `group:<path>`
 * for a group-scoped list, or `instance` for instance-wide reads.
 */
export function operationScopeLabel(validated: ValidatedGitlabArgs): string {
  const project = operationProject(validated);
  if (project !== null) return project;
  if ('group' in validated && typeof validated.group === 'string')
    return `group:${validated.group}`;
  return 'instance';
}

// --- Operation metadata for registration/descriptions ------------------------

export interface GitlabOperationMeta {
  name: GitlabOperationName;
  description: string;
}

const PROJECT_NOTE =
  'project is a group/name path or numeric project ID on the configured GitLab host.';
const LIST_SCOPE_NOTE = (filters: string) =>
  `Scope: project, or group (a group/subgroup path or numeric group ID; subgroups included), or neither for the whole instance (then give at least one of ${filters}). People are GitLab usernames (without @).`;
const DATE_NOTE =
  'created_after/created_before/updated_after/updated_before take RFC 3339 timestamps (e.g. 2026-09-01T00:00:00Z).';

export const GITLAB_OPERATION_METADATA: GitlabOperationMeta[] = [
  {
    name: 'get_project',
    description: `Get a project's metadata (ID, path, default branch, URL). ${PROJECT_NOTE}`,
  },
  {
    name: 'list_projects',
    description:
      'List projects the GitLab token can reach (membership), most recently active first (path_with_namespace, last_activity_at). Without a search phrase it returns the first 50: list once and pick from the result instead of guessing project names; with a phrase it filters by name, path or group path. Search here before asking for a repository path.',
  },
  {
    name: 'get_issue',
    description: `Get one issue by IID (title, description, state, labels, URL). ${PROJECT_NOTE}`,
  },
  {
    name: 'list_issues',
    description: `List issues, newest first by default (state opened by default; also closed, all). ${LIST_SCOPE_NOTE(formatList(ISSUE_NARROWING_FILTERS))} Filters: author_username, assignee_username, search, labels, milestone (title, or None/Any), date ranges; order_by created_at, updated_at or due_date, sort asc or desc. Results include author, assignees, milestone and due date. ${DATE_NOTE} ${PROJECT_NOTE}`,
  },
  {
    name: 'get_issue_notes',
    description: `List an issue's notes (IDs, author, body, system-note flag). ${PROJECT_NOTE}`,
  },
  {
    name: 'search',
    description: `Search. With project: scopes issues, merge_requests, blobs, commits inside that project. Without project: instance-wide scopes projects, issues, merge_requests, blobs, commits. An unavailable scope is an explicit unsupported result, never an empty success. Keyword matching only: for merge requests or issues by author, assignee or reviewer use list_merge_requests / list_issues instead. ${PROJECT_NOTE}`,
  },
  {
    name: 'list_branches',
    description: `List a project's branches (optional search). ${PROJECT_NOTE}`,
  },
  {
    name: 'list_tags',
    description: `List a project's tags, newest tag first (by creation date; for a lightweight tag, its commit's date), optionally matching search (^prefix or suffix$). Projects that release by tag (versions like v1.2.3) show here what was released and when. Rows: name, message and created date (annotated tags only; a lightweight tag's commit date is only the earliest it can have been released), and the tagged commit (SHA, title, committed date). A merged change is in a release only if the commit that landed is in the tag's history: list_commits with ref set to the tag, since the earliest committed date in get_merge_request_commits and until just after merged_at, shows it, matched by SHA. A title match (a squash commit is usually titled like the merge request) is only a lead until get_commit's message and author confirm it. A squash or a rebase at merge can land a commit with a new SHA and another title, so no match means inconclusive, not unreleased. ${PROJECT_NOTE}`,
  },
  {
    name: 'list_merge_requests',
    description: `List merge requests, most recently updated first by default (state opened by default; also closed, merged, all). ${LIST_SCOPE_NOTE(formatList(MR_NARROWING_FILTERS))} Filters: author_username, assignee_username, reviewer_username, search, labels, milestone (title, or None/Any), draft, source_branch, target_branch, date ranges; order_by created_at or updated_at, sort asc or desc. merged_after/merged_before (RFC 3339) list what was merged in that window (state defaults to merged): use them, not updated_*, for "what changed". Results include a description excerpt, author, assignees, reviewers and merge status. Use get_merge_request for details. Continue a partial page with the same filters and the page_offset and page_token in its omission notice. ${DATE_NOTE} ${PROJECT_NOTE}`,
  },
  {
    name: 'get_merge_request',
    description: `Get one merge request (description, head SHA, branches, state, URL). ${PROJECT_NOTE}`,
  },
  {
    name: 'get_merge_request_diffs',
    description: `List a merge request's changed paths and patch data, with truncation indicators. ${PROJECT_NOTE}`,
  },
  {
    name: 'get_merge_request_commits',
    description: `List a merge request's commits (SHA, title, dates). ${PROJECT_NOTE}`,
  },
  {
    name: 'get_merge_request_notes',
    description: `List a merge request's notes (IDs, author, body, system-note flag). ${PROJECT_NOTE}`,
  },
  {
    name: 'list_pipelines',
    description: `List a project's pipelines (optional ref and status filters). ${PROJECT_NOTE}`,
  },
  {
    name: 'get_pipeline',
    description: `Get one pipeline by ID. ${PROJECT_NOTE}`,
  },
  {
    name: 'get_pipeline_jobs',
    description: `List the jobs of one pipeline. ${PROJECT_NOTE}`,
  },
  {
    name: 'get_job',
    description: `Get one job's metadata, durations and failure reason. Use get_job_trace for the log. ${PROJECT_NOTE}`,
  },
  {
    name: 'get_job_trace',
    description: `Read the last 48 KB of one job's log (or the first 48 KB with head: true): test output, timings, retries, runner messages. Always bounded; the response states how much of the trace it holds. The log may contain sensitive output: quote only what the question needs. Find the job with list_pipelines and get_pipeline_jobs first. ${PROJECT_NOTE}`,
  },
  {
    name: 'list_repository_tree',
    description: `List repository tree entries (paths, object IDs, types) at a ref. ${PROJECT_NOTE}`,
  },
  {
    name: 'get_repository_file',
    description: `Read one bounded decoded text file at a ref; binary/oversize content is reported explicitly. ${PROJECT_NOTE}`,
  },
  {
    name: 'get_commit',
    description: `Get one commit's metadata, parents, and message. ${PROJECT_NOTE}`,
  },
  {
    name: 'get_merge_request_pipelines',
    description: `List a merge request's pipelines. ${PROJECT_NOTE}`,
  },
  {
    name: 'list_commits',
    description: `List a project's commits, newest first, on the default branch or ref, optionally only those touching path, and within since/until (RFC 3339). Rows: SHA, title, author name, committed date, URL; get_commit has the message. For "what changed" in a window combine it with list_merge_requests (merged_after/merged_before), list_deployments and list_tags. For a regression, list the owning project's commits in the days before it started rather than searching commits by keyword. ${PROJECT_NOTE}`,
  },
  {
    name: 'list_deployments',
    description: `List a project's deployments, most recently updated first, optionally for one environment (its name, e.g. prod; every row names its environment, so list without it to see which exist) and within updated_after/updated_before (RFC 3339). At most 20 per page. Rows: status, ref, SHA, environment, who deployed, the deploy job (for get_job_trace) and pipeline. updated_at selects the window; only a success row means its SHA went live, at deployable.finished_at. A merged change is live only once a successful deployment carries it. ${PROJECT_NOTE}`,
  },
];
