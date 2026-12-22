/**
 * Requests, transport and result mapping for typed GitLab operations.
 *
 * Trusted code only: the credential-owning runtime builds the exact REST
 * request from the validated operation. Model input never contributes hosts,
 * methods, headers or endpoints beyond the validated resource/query
 * arguments, which are URL-encoded literals. Request bodies are built here:
 * a JSON object for the merge request writes, a multipart form with one
 * `file` part for `upload_project_file`.
 *
 * Backend: HTTPS requests under `/api/v4` of the instance host. No GraphQL,
 * no pagination-URL following (subsequent pages rebuild from validated
 * operation/page parameters). A read follows at most three same-origin
 * `/api/v4` redirects; a write follows none.
 *
 * Every endpoint answers JSON except the job trace (`get_job_trace`), which
 * is plain text. Its request carries `responseKind: 'text'` and a `retain`
 * bound; the runtime streams the body and keeps only that bound (see
 * `MAX_TRACE_BYTES` / `MAX_TRACE_RAW_BYTES`).
 */

import {
  COMMIT_SHA,
  GITLAB_LOCKED_WRITES,
  hasDescriptionQuickAction,
  isDraftMergeRequest,
  isGitlabWriteOperation,
  mergeRequestTitle,
  MERGE_REQUEST_STATE_CHANGES,
  MENTION_REFUSALS,
  neutralizeMentions,
  withoutDraftPrefix,
  type GitlabTransportOperationName,
  type DiffRefs,
  type LinePosition,
  type ReviewLine,
  type ValidatedGitlabArgs,
} from './gitlab-operations.js';
import {
  createPrivateKeyScanner,
  isSensitiveGitlabPath,
  redactGitlabTokens,
  withholdKeyRanges,
} from './gitlab-redaction.js';
import {
  currentBotSection,
  publicationFooter,
  readySection,
  replaceBotSection,
  taskMarkerOf,
} from './mr-bot-section.js';
import { toolFetch } from '../../infrastructure/outbound.js';

/** Bytes of a job trace the model receives: the tail by default, the head on request. */
export const MAX_TRACE_BYTES = 48_000;
/** Hard cut: the runtime stops reading a trace at this many bytes and reports it as cut. */
export const MAX_TRACE_RAW_BYTES = 8 * 1024 * 1024;

/** Which part of a streamed text body the runtime keeps, and how much. */
export interface GitlabTextRetain {
  bytes: number;
  part: 'head' | 'tail';
}

/** What the runtime kept of a streamed text body (byte counts before redaction). */
export interface GitlabTextMeta {
  /** Bytes the runtime read (at most MAX_TRACE_RAW_BYTES + one chunk when cut). */
  totalBytes: number;
  /** Bytes of the trace in the retained text. */
  returnedBytes: number;
  part: 'head' | 'tail';
  /** The read stopped before EOF (hard byte cap or incomplete pipe drain). */
  cut: boolean;
}

/** A write's body: JSON, or one file as the multipart `file` part. */
type GitlabRequestBody =
  | { kind: 'json'; value: Record<string, unknown> }
  | {
      kind: 'file';
      name: string;
      contentType: 'image/png' | 'video/mp4';
      bytes: Buffer<ArrayBuffer>;
    };

export interface GitlabRequest {
  operation: GitlabTransportOperationName;
  /** GET for every read; POST or PUT for a write. */
  method: 'GET' | 'POST' | 'PUT';
  /** API path relative to /api/v4 (encoded literals only). */
  endpoint: string;
  /** A write's body (null for reads). */
  body: GitlabRequestBody | null;
  /** Human-readable resource identity for journals (no content). */
  resourceIdentity: string;
  /** Body format: JSON for every endpoint except the job trace. */
  responseKind: 'json' | 'text';
  /** Streaming retention bound for a text body (null for JSON). */
  retain: GitlabTextRetain | null;
}

function encodeProject(project: string): string {
  return encodeURIComponent(project);
}

type ListArgs = Extract<ValidatedGitlabArgs, { kind: 'list_merge_requests' | 'list_issues' }>;

/**
 * Base path and journal identity of a merge-request or issue list by scope:
 * `projects/<enc>/<collection>`, `groups/<enc>/<collection>` (subgroups
 * included by GitLab's default), or the instance-wide `<collection>`, which
 * needs `scope=all` because GitLab's default there is the token's own items.
 */
function listScope(
  validated: ListArgs,
  collection: 'merge_requests' | 'issues',
): { path: string; instanceScope: 'all' | undefined; resourceIdentity: string } {
  if (validated.project !== undefined) {
    return {
      path: `projects/${encodeProject(validated.project)}/${collection}`,
      instanceScope: undefined,
      resourceIdentity: `${collection}@${validated.project.slice(0, 120)}`,
    };
  }
  if (validated.group !== undefined) {
    return {
      path: `groups/${encodeProject(validated.group)}/${collection}`,
      instanceScope: undefined,
      resourceIdentity: `${collection}@group:${validated.group.slice(0, 120)}`,
    };
  }
  return { path: collection, instanceScope: 'all', resourceIdentity: `${collection}@instance` };
}

function query(params: Record<string, string | number | boolean | undefined>): string {
  const parts: string[] = [];
  for (const [key, value] of Object.entries(params)) {
    if (value === undefined) continue;
    parts.push(`${encodeURIComponent(key)}=${encodeURIComponent(String(value))}`);
  }
  return parts.length > 0 ? `?${parts.join('&')}` : '';
}

/**
 * Builds the fixed REST request for one validated operation. The project is
 * a URL-encoded path segment (`group%2Fname` or a numeric ID); every other
 * model value is URL-encoded or placed in the JSON body.
 *
 * An `update_merge_request` needs the merge request as the runtime read it
 * (`readMergeRequestForUpdate`):
 * the section replaces the agent's part of the description, the rest is sent
 * back as read, and the title is set only while it is still the expected one
 * (both compared without a draft prefix); the merge request keeps its draft
 * state. A `mark_merge_request_ready` needs the change its read decided
 * (`readMergeRequestForReady`).
 */
export function buildGitlabRequest(
  validated: ValidatedGitlabArgs,
  current?:
    | MergeRequestForUpdate
    | MergeRequestStateCheck
    | MergeRequestReadyChange
    | MergeRequestForReply
    | MergeRequestForComment,
): GitlabRequest {
  const get = (endpoint: string, resourceIdentity: string): GitlabRequest => ({
    operation: validated.kind,
    method: 'GET',
    endpoint,
    body: null,
    resourceIdentity,
    responseKind: 'json',
    retain: null,
  });
  const write = (
    method: 'POST' | 'PUT',
    endpoint: string,
    body: GitlabRequestBody,
    resourceIdentity: string,
  ): GitlabRequest => ({ ...get(endpoint, resourceIdentity), method, body });
  if (validated.kind === 'get_current_user') return get('user', 'current user');
  if (validated.kind === 'list_todos')
    return get(
      `todos${query({ action: validated.action, type: 'MergeRequest', state: 'pending', page: validated.page, per_page: validated.per_page })}`,
      `todos ${validated.action}`,
    );
  if (validated.kind === 'mark_todo_done')
    return write(
      'POST',
      `todos/${validated.todo_id}/mark_as_done`,
      { kind: 'json', value: {} },
      `todo ${validated.todo_id} done`,
    );
  if (validated.kind === 'find_user')
    return get(
      `users${query({ username: validated.username })}`,
      `user ${validated.username.slice(0, 64)}`,
    );
  const projects = (
    filter: { membership: true } | { archived: false },
    { search, page, per_page }: { search?: string; page: number; per_page: number },
  ) =>
    `projects${query({ ...filter, simple: true, order_by: 'last_activity_at', sort: 'desc', search, search_namespaces: true, page, per_page })}`;
  if (validated.kind === 'list_projects') {
    return get(
      projects({ membership: true }, validated),
      `projects${validated.search ? ` "${validated.search.slice(0, 80)}"` : ''}`,
    );
  }
  if (validated.kind === 'list_merge_requests') {
    const scope = listScope(validated, 'merge_requests');
    return get(
      `${scope.path}${query({
        scope: scope.instanceScope,
        state: validated.state === 'all' ? undefined : validated.state,
        search: validated.search,
        source_branch: validated.source_branch,
        target_branch: validated.target_branch,
        author_username: validated.author_username,
        assignee_username: validated.assignee_username,
        reviewer_username: validated.reviewer_username,
        labels: validated.labels?.join(','),
        milestone: validated.milestone,
        wip: validated.draft === undefined ? undefined : validated.draft ? 'yes' : 'no',
        created_after: validated.created_after,
        created_before: validated.created_before,
        updated_after: validated.updated_after,
        updated_before: validated.updated_before,
        merged_after: validated.merged_after,
        merged_before: validated.merged_before,
        order_by: validated.order_by,
        sort: validated.sort,
        page: validated.page,
        per_page: validated.per_page,
      })}`,
      scope.resourceIdentity,
    );
  }
  if (validated.kind === 'list_issues') {
    const scope = listScope(validated, 'issues');
    return get(
      `${scope.path}${query({
        scope: scope.instanceScope,
        state: validated.state === 'all' ? undefined : validated.state,
        search: validated.search,
        author_username: validated.author_username,
        assignee_username: validated.assignee_username,
        labels: validated.labels?.join(','),
        milestone: validated.milestone,
        created_after: validated.created_after,
        created_before: validated.created_before,
        updated_after: validated.updated_after,
        updated_before: validated.updated_before,
        order_by: validated.order_by,
        sort: validated.sort,
        page: validated.page,
        per_page: validated.per_page,
      })}`,
      scope.resourceIdentity,
    );
  }
  if (validated.kind === 'search' && validated.project === undefined) {
    return get(
      validated.scope === 'projects'
        ? projects({ archived: false }, validated)
        : `search${query({ scope: validated.scope, search: validated.search, page: validated.page, per_page: validated.per_page })}`,
      `instance search ${validated.scope} "${validated.search.slice(0, 80)}"`,
    );
  }
  const project = validated.project as string;
  const base = `projects/${encodeProject(project)}`;
  const at = `@${project.slice(0, 120)}`;
  switch (validated.kind) {
    case 'get_project':
      return get(base, `project ${project.slice(0, 120)}`);
    case 'get_issue':
      return get(`${base}/issues/${validated.issue_iid}`, `issue #${validated.issue_iid}${at}`);
    case 'get_issue_notes':
      return get(
        `${base}/issues/${validated.issue_iid}/notes${query({ page: validated.page, per_page: validated.per_page, sort: 'asc', order_by: 'created_at' })}`,
        `issue #${validated.issue_iid} notes${at}`,
      );
    case 'search':
      return get(
        `${base}/search${query({ scope: validated.scope, search: validated.search, page: validated.page, per_page: validated.per_page })}`,
        `search ${validated.scope} "${validated.search.slice(0, 80)}"${at}`,
      );
    case 'list_branches':
      return get(
        `${base}/repository/branches${query({ search: validated.search, page: validated.page, per_page: validated.per_page })}`,
        `branches${at}`,
      );
    case 'list_tags':
      return get(
        `${base}/repository/tags${query({ search: validated.search, order_by: 'updated', sort: 'desc', page: validated.page, per_page: validated.per_page })}`,
        `tags${at}`,
      );
    case 'get_merge_request':
      return get(
        `${base}/merge_requests/${validated.merge_request_iid}`,
        `merge_request !${validated.merge_request_iid}${at}`,
      );
    case 'get_merge_request_diffs':
      return get(
        `${base}/merge_requests/${validated.merge_request_iid}/diffs${query({ page: validated.page, per_page: validated.per_page })}`,
        `merge_request !${validated.merge_request_iid} diffs${at}`,
      );
    case 'get_merge_request_commits':
      return get(
        `${base}/merge_requests/${validated.merge_request_iid}/commits${query({ page: validated.page, per_page: validated.per_page })}`,
        `merge_request !${validated.merge_request_iid} commits${at}`,
      );
    case 'get_merge_request_notes':
      return get(
        `${base}/merge_requests/${validated.merge_request_iid}/notes${query({ page: validated.page, per_page: validated.per_page, sort: 'asc', order_by: 'created_at' })}`,
        `merge_request !${validated.merge_request_iid} notes${at}`,
      );
    case 'get_merge_request_discussions':
      return get(
        `${base}/merge_requests/${validated.merge_request_iid}/discussions${query({ page: validated.page, per_page: validated.per_page })}`,
        `merge_request !${validated.merge_request_iid} discussions${at}`,
      );
    case 'get_project_member':
      return get(`${base}/members/all/${validated.user_id}`, `member ${validated.user_id}${at}`);
    case 'reply_to_merge_request_discussion':
      // A run's reply goes only after the runtime read the open task merge request.
      if ('body' in validated && (current === undefined || !('reply' in current)))
        throw new Error('reply_to_merge_request_discussion: the merge request was not checked');
      return write(
        'POST',
        `${base}/merge_requests/${validated.merge_request_iid}/discussions/${validated.discussion_id}/notes`,
        {
          kind: 'json',
          value: {
            // The write boundary: no `@` of a run's reply names anyone.
            body:
              'body' in validated
                ? neutralizeMentions(validated.body)
                : MENTION_REFUSALS[validated.refusal],
          },
        },
        `merge_request !${validated.merge_request_iid} reply${at}`,
      );
    case 'create_merge_request_comment': {
      if (current === undefined || !('commentUrl' in current))
        throw new Error('create_merge_request_comment: the merge request was not checked');
      const { position } = validated;
      return write(
        'POST',
        `${base}/merge_requests/${validated.merge_request_iid}/${position ? 'discussions' : 'notes'}`,
        {
          kind: 'json',
          value: {
            // The write boundary: no `@` of a comment names anyone.
            body: neutralizeMentions(validated.body),
            ...(position
              ? {
                  position: {
                    position_type: 'text',
                    base_sha: validated.base_sha,
                    start_sha: validated.start_sha,
                    head_sha: validated.head_sha,
                    ...position,
                  },
                }
              : {}),
          },
        },
        `merge_request !${validated.merge_request_iid} comment${at}`,
      );
    }
    case 'get_merge_request_pipelines':
      return get(
        `${base}/merge_requests/${validated.merge_request_iid}/pipelines${query({ page: validated.page, per_page: validated.per_page })}`,
        `merge_request !${validated.merge_request_iid} pipelines${at}`,
      );
    case 'list_pipelines':
      return get(
        `${base}/pipelines${query({ ref: validated.ref, status: validated.status, page: validated.page, per_page: validated.per_page })}`,
        `pipelines${at}`,
      );
    case 'get_pipeline':
      return get(
        `${base}/pipelines/${validated.pipeline_id}`,
        `pipeline ${validated.pipeline_id}${at}`,
      );
    case 'get_failed_pipeline_triggers':
      return get(
        `${base}/pipelines/${validated.pipeline_id}/trigger_jobs?scope%5B%5D=failed&per_page=1`,
        `failed triggers for pipeline ${validated.pipeline_id}${at}`,
      );
    case 'get_pipeline_jobs':
      return get(
        `${base}/pipelines/${validated.pipeline_id}/jobs${query({ page: validated.page, per_page: validated.per_page })}`,
        `pipeline ${validated.pipeline_id} jobs${at}`,
      );
    case 'get_job':
      return get(`${base}/jobs/${validated.job_id}`, `job ${validated.job_id}${at}`);
    case 'get_job_trace':
      return {
        ...get(`${base}/jobs/${validated.job_id}/trace`, `job ${validated.job_id} trace${at}`),
        responseKind: 'text',
        retain: { bytes: MAX_TRACE_BYTES, part: validated.head ? 'head' : 'tail' },
      };
    case 'list_repository_tree':
      return get(
        `${base}/repository/tree${query({ ref: validated.ref, path: validated.path, recursive: validated.recursive, page: validated.page, per_page: validated.per_page })}`,
        `tree ${validated.path ?? ''}@${validated.ref.slice(0, 40)}${at}`,
      );
    case 'get_repository_file': {
      // The file path is one URL-encoded path parameter (slashes as %2F).
      return get(
        `${base}/repository/files/${encodeURIComponent(validated.file_path)}${query({ ref: validated.ref })}`,
        `file ${validated.file_path.slice(0, 120)}@${validated.ref.slice(0, 40)}${at}`,
      );
    }
    case 'get_commit':
      return get(
        `${base}/repository/commits/${encodeURIComponent(validated.sha)}`,
        `commit ${validated.sha.slice(0, 12)}${at}`,
      );
    case 'list_commits':
      return get(
        `${base}/repository/commits${query({ ref_name: validated.ref, path: validated.path, since: validated.since, until: validated.until, page: validated.page, per_page: validated.per_page })}`,
        `commits${at}`,
      );
    case 'list_deployments':
      return get(
        `${base}/deployments${query({ environment: validated.environment, updated_after: validated.updated_after, updated_before: validated.updated_before, order_by: 'updated_at', sort: 'desc', page: validated.page, per_page: validated.per_page })}`,
        `deployments${at}`,
      );
    case 'create_merge_request':
      return write(
        'POST',
        `${base}/merge_requests`,
        {
          kind: 'json',
          value: {
            source_branch: validated.source_branch,
            target_branch: validated.target_branch,
            title: mergeRequestTitle(validated.title, validated.draft === true),
            remove_source_branch: false,
            ...(validated.description !== undefined ? { description: validated.description } : {}),
          },
        },
        `new merge_request ${validated.source_branch.slice(0, 80)} -> ${validated.target_branch.slice(0, 80)}${at}`,
      );
    case 'update_merge_request': {
      // Every update is built on the runtime's read of the merge request.
      if (current === undefined || !('description' in current))
        throw new Error('update_merge_request: the merge request was not read');
      const description = replaceBotSection(current.description, validated.bot_section);
      if (description === null)
        throw new Error("update_merge_request: the description's section markers are ambiguous");
      const title =
        validated.title !== undefined &&
        validated.expected_title !== undefined &&
        withoutDraftPrefix(current.title) === withoutDraftPrefix(validated.expected_title)
          ? mergeRequestTitle(validated.title, current.draft)
          : undefined;
      return write(
        'PUT',
        `${base}/merge_requests/${validated.merge_request_iid}`,
        {
          kind: 'json',
          value: {
            ...(title !== undefined ? { title } : {}),
            description,
            // GitLab refuses (409) a title or description changed since the read.
            ...(current.lockVersion !== null ? { lock_version: current.lockVersion } : {}),
          },
        },
        `merge_request !${validated.merge_request_iid}${at}`,
      );
    }
    case 'set_merge_request_state':
      if (
        current === undefined ||
        !('stateEvent' in current) ||
        current.stateEvent !== validated.state_event
      )
        throw new Error('set_merge_request_state: the merge request was not checked');
      return write(
        'PUT',
        `${base}/merge_requests/${validated.merge_request_iid}`,
        {
          kind: 'json',
          value: {
            state_event: validated.state_event,
            ...(current.lockVersion !== null ? { lock_version: current.lockVersion } : {}),
          },
        },
        `merge_request !${validated.merge_request_iid} ${validated.state_event}${at}`,
      );
    case 'mark_merge_request_ready':
    case 'mark_merge_request_draft':
      if (current === undefined || !('body' in current))
        throw new Error(`${validated.kind}: the merge request was not checked`);
      return write(
        'PUT',
        `${base}/merge_requests/${validated.merge_request_iid}`,
        { kind: 'json', value: current.body },
        `merge_request !${validated.merge_request_iid} ${validated.kind === 'mark_merge_request_ready' ? 'ready' : 'draft'}${at}`,
      );
    case 'upload_project_file':
      return write(
        'POST',
        `${base}/uploads`,
        {
          kind: 'file',
          name: validated.file_name,
          contentType: validated.file_name.endsWith('.png') ? 'image/png' : 'video/mp4',
          bytes: Buffer.from(validated.content_base64, 'base64'),
        },
        `upload ${validated.file_name}${at}`,
      );
    default:
      throw new Error('unsupported GitLab operation mapping');
  }
}

// --- Transport --------------------------------------------------------------------

export type GitlabFetch = (input: URL, init: RequestInit) => Promise<Response>;

const GITLAB_BASE_PATH = '/api/v4/';
/** Bytes kept of an error answer (for its message and the failure excerpt). */
const MAX_ERROR_BODY_BYTES = 16_384;
/** GitLab redirects reads of a renamed or transferred project to its new path. */
const MAX_REDIRECTS = 3;

/** Outcome of one GitLab request (not yet redacted; the runtime does that). */
export interface GitlabHttpResult {
  /** `completed`: a 2xx answer, read to its end or to its bound. */
  status: 'completed' | 'failed' | 'timed_out';
  /** Status of GitLab's answer; null when there was none. */
  httpStatus: number | null;
  /** The answer's body, bounded (the retained text for a job trace). */
  output: string;
  truncated: boolean;
  /** Fixed sentence of a transport failure (never upstream text). */
  error?: string;
  /** Retention report of a streamed text body (`get_job_trace` only). */
  textMeta?: GitlabTextMeta;
  unsent?: true;
}

/** Bound of the merge request read before an update: GitLab caps a description at 1,048,576 characters. */
const MR_UPDATE_READ_BYTES = 8 * 1024 * 1024;

/** The task merge request as the runtime read it before an update, whole and unredacted. */
export interface MergeRequestForUpdate {
  description: string;
  title: string;
  draft: boolean;
  /**
   * GitLab's version of the title and description (GitLab 19.7 and later);
   * the PUT sends it, so a later edit answers 409. Null from an earlier
   * GitLab, whose read has none: the update then goes without the check.
   */
  lockVersion: number | null;
}

type MergeRequestUpdate = Extract<ValidatedGitlabArgs, { kind: 'update_merge_request' }>;
type MergeRequestStateChange = Extract<ValidatedGitlabArgs, { kind: 'set_merge_request_state' }>;
type MergeRequestReady = Extract<
  ValidatedGitlabArgs,
  { kind: 'mark_merge_request_ready' | 'mark_merge_request_draft' }
>;

export interface MergeRequestStateCheck {
  stateEvent: MergeRequestStateChange['state_event'];
  lockVersion: number | null;
}

export interface MergeRequestReadyChange {
  body: Record<string, unknown>;
}

type ReadOptions = { timeoutMs: number; signal?: AbortSignal; fetchImpl?: GitlabFetch };

const UNREADABLE = { refused: 'its description could not be read whole' };

export interface Refusal {
  refused: string;
  final?: true;
}

const refusal = (refused: string, final: boolean): Refusal =>
  final ? { refused, final: true } : { refused };

const deniedStatus = (httpStatus: number | null) => httpStatus === 401 || httpStatus === 403;

const positiveId = (value: unknown) => Number.isSafeInteger(value) && (value as number) > 0;

const named = (value: unknown) => typeof value === 'string' && value !== '';

async function readWholeMergeRequest(
  project: string,
  iid: number,
  host: string,
  token: string,
  options: ReadOptions,
): Promise<
  | {
      mr: Record<string, unknown>;
      description: string;
      title: string;
      draft: boolean;
      lockVersion: number | null;
    }
  | Refusal
> {
  const read = await sendGitlabRequest(
    buildGitlabRequest({ kind: 'get_merge_request', project, merge_request_iid: iid }),
    host,
    token,
    { ...options, maxOutputBytes: MR_UPDATE_READ_BYTES, followRedirects: false },
  );
  if (deniedStatus(read.httpStatus))
    return refusal(`GitLab refused the read (HTTP ${read.httpStatus})`, true);
  if (read.status !== 'completed' || read.truncated) return UNREADABLE;
  let mr: Record<string, unknown>;
  try {
    const parsed: unknown = JSON.parse(read.output);
    if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) return UNREADABLE;
    mr = parsed as Record<string, unknown>;
  } catch {
    return UNREADABLE;
  }
  const description = mr.description === null ? '' : mr.description;
  if (typeof description !== 'string' || typeof mr.title !== 'string') return UNREADABLE;
  if (mr.iid !== iid || (/^[0-9]+$/.test(project) && mr.project_id !== Number(project)))
    return refusal(
      'GitLab answered another merge request',
      positiveId(mr.iid) && positiveId(mr.project_id),
    );
  // A fork's merge request into the project shows another repository's changes.
  if (mr.source_project_id !== mr.project_id || mr.target_project_id !== mr.project_id)
    return refusal(
      'the merge request comes from another project',
      positiveId(mr.source_project_id) && positiveId(mr.target_project_id),
    );
  // GitLab 19.7 and later answer the version the PUT then sends. An earlier
  // GitLab answers none and has no check: the update goes without it, right
  // after this read (docs/gitlab.md names the remaining window).
  // Only an absent field means such a GitLab; any value present must be a version.
  const lockVersion = 'lock_version' in mr ? mr.lock_version : null;
  if ('lock_version' in mr && !Number.isSafeInteger(lockVersion)) return UNREADABLE;
  return {
    mr,
    description,
    title: mr.title,
    draft: isDraftMergeRequest(mr),
    lockVersion: lockVersion as number | null,
  };
}

function notTheTaskMergeRequest(
  mr: Record<string, unknown>,
  description: string,
  workspaceId: string,
  expectedTargetBranch: string,
): Refusal | null {
  if (mr.target_branch !== expectedTargetBranch)
    return refusal('the merge request was retargeted', named(mr.target_branch));
  if (mr.source_branch !== `support-agent/${workspaceId.slice(0, 16)}`)
    return refusal('the merge request is not the task merge request', named(mr.source_branch));
  // The task MR's own section ends with this task's marker. A marker quoted
  // elsewhere, e.g. in another MR on the branch, doesn't make it the task's.
  const current = currentBotSection(description);
  if (current === null || taskMarkerOf(current)?.workspaceId !== workspaceId)
    return refusal("its description no longer carries the task's section", true);
  return null;
}

/** The merge request states GitLab documents; any other value is never echoed. */
const MERGE_REQUEST_STATES = new Set(['opened', 'closed', 'locked', 'merged']);

const stateOf = (mr: Record<string, unknown>) =>
  typeof mr.state === 'string' && MERGE_REQUEST_STATES.has(mr.state)
    ? mr.state
    : 'in an unknown state';

/**
 * Reads the merge request an update names, in the credential-owning runtime:
 * never cut, never redacted, no redirect followed. For the agent's section,
 * the read must still be the open task merge request: the numeric project,
 * the task branch of the section's marker, the expected target branch, the
 * marker in its description, and one unambiguous pair of section markers.
 * Anything else refuses the update before it is sent.
 */
export async function readMergeRequestForUpdate(
  validated: MergeRequestUpdate,
  host: string,
  token: string,
  options: ReadOptions,
): Promise<MergeRequestForUpdate | { refused: string }> {
  const read = await readWholeMergeRequest(
    validated.project,
    validated.merge_request_iid,
    host,
    token,
    options,
  );
  if ('refused' in read) return read;
  const { mr, description } = read;
  const section = validated.bot_section;
  const task = taskMarkerOf(section);
  if (task === null) return { refused: 'the section names no task' };
  if (mr.state !== 'opened') return { refused: `the merge request is ${stateOf(mr)}` };
  if (replaceBotSection(description, section) === null)
    return {
      refused: "its description holds the agent's section markers more than once or out of order",
    };
  const notTask = notTheTaskMergeRequest(
    mr,
    description,
    task.workspaceId,
    validated.expected_target_branch,
  );
  if (notTask !== null) return notTask;
  return { description, title: read.title, draft: read.draft, lockVersion: read.lockVersion };
}

export async function readMergeRequestForStateChange(
  validated: MergeRequestStateChange,
  host: string,
  token: string,
  options: ReadOptions,
): Promise<MergeRequestStateCheck | { refused: string }> {
  const read = await readWholeMergeRequest(
    validated.project,
    validated.merge_request_iid,
    host,
    token,
    options,
  );
  if ('refused' in read) return read;
  const { mr, description } = read;
  const notTask = notTheTaskMergeRequest(
    mr,
    description,
    validated.task,
    validated.expected_target_branch,
  );
  if (notTask !== null) return notTask;
  if (mr.state !== MERGE_REQUEST_STATE_CHANGES[validated.state_event].from)
    return { refused: `the merge request is ${stateOf(mr)}` };
  if (validated.state_event === 'reopen') {
    const closedBy = mr.closed_by as { id?: unknown } | null | undefined;
    const user = await sendGitlabRequest(
      buildGitlabRequest({ kind: 'get_current_user' }),
      host,
      token,
      { ...options, maxOutputBytes: 65_536, followRedirects: false },
    );
    let userId: unknown;
    try {
      userId =
        user.status === 'completed' && !user.truncated
          ? (JSON.parse(user.output) as { id?: unknown }).id
          : undefined;
    } catch {
      userId = undefined;
    }
    if (!Number.isSafeInteger(userId)) return { refused: "the token's user could not be read" };
    if (closedBy?.id !== userId)
      return { refused: 'a person closed the merge request, so only a person reopens it' };
  }
  return { stateEvent: validated.state_event, lockVersion: read.lockVersion };
}

/** The runtime's check before a run's reply: the merge request is an open task merge request. */
export interface MergeRequestForReply {
  reply: true;
}

/** A task branch: `support-agent/` and the first 16 characters of a workspace ID. */
const TASK_BRANCH = /^support-agent\/[0-9a-f]{16}$/;

/**
 * Reads the merge request a run's reply names, whole and unredacted, no
 * redirect followed: it must be open, in the numeric project (not a fork's)
 * and from a task branch. The agent checks that it is the thread's own.
 */
export async function readMergeRequestForReply(
  validated: Extract<ValidatedGitlabArgs, { kind: 'reply_to_merge_request_discussion' }>,
  host: string,
  token: string,
  options: ReadOptions,
): Promise<MergeRequestForReply | Refusal> {
  const read = await readWholeMergeRequest(
    validated.project,
    validated.merge_request_iid,
    host,
    token,
    options,
  );
  if ('refused' in read) return read;
  const { mr } = read;
  if (mr.state !== 'opened')
    return refusal(
      `the merge request is ${stateOf(mr)}`,
      mr.state === 'closed' || mr.state === 'merged',
    );
  if (typeof mr.source_branch !== 'string' || !TASK_BRANCH.test(mr.source_branch))
    return refusal('the merge request is not a task merge request', named(mr.source_branch));
  return { reply: true };
}

/** The merge request a review comments on: open, not a fork's, with its diff refs. */
async function readMergeRequestForReview(
  project: string,
  iid: number,
  host: string,
  token: string,
  options: ReadOptions,
): Promise<{ projectId: number; url: string; sha: unknown; refs: DiffRefs } | Refusal> {
  const read = await readWholeMergeRequest(project, iid, host, token, options);
  if ('refused' in read) return read;
  const { mr } = read;
  if (mr.state !== 'opened') return { refused: `the merge request is ${stateOf(mr)}` };
  const { base_sha, start_sha, head_sha } = (mr.diff_refs ?? {}) as Record<string, unknown>;
  const isSha = (value: unknown): value is string =>
    typeof value === 'string' && COMMIT_SHA.test(value);
  if (!isSha(base_sha) || !isSha(start_sha) || !isSha(head_sha))
    return { refused: 'GitLab has no complete diff for the merge request yet' };
  if (!positiveId(mr.project_id) || typeof mr.web_url !== 'string')
    return { refused: 'the merge request could not be read whole' };
  return {
    projectId: mr.project_id as number,
    url: mr.web_url,
    sha: mr.sha,
    refs: { base_sha, start_sha, head_sha },
  };
}

/** The runtime's check right before a review comment: still the version the lines were located in. */
export interface MergeRequestForComment {
  commentUrl: string;
}

export async function readMergeRequestForComment(
  validated: Extract<ValidatedGitlabArgs, { kind: 'create_merge_request_comment' }>,
  host: string,
  token: string,
  options: ReadOptions,
): Promise<MergeRequestForComment | Refusal> {
  const read = await readMergeRequestForReview(
    validated.project,
    validated.merge_request_iid,
    host,
    token,
    options,
  );
  if ('refused' in read) return read;
  if (
    read.sha !== validated.head_sha ||
    read.refs.head_sha !== validated.head_sha ||
    read.refs.base_sha !== validated.base_sha ||
    read.refs.start_sha !== validated.start_sha
  )
    return { refused: 'the merge request changed since the review' };
  return { commentUrl: read.url };
}

/** How far from the named line its text may stand. */
const LINE_REACH = 20;
const DIFFS_PER_PAGE = 30;

/**
 * The position of `line` in one file's diff, or why there is none. Hunks are
 * walked by their own counts, so a hunk that ends early is a cut-off diff.
 * Among the lines with the same text (trailing spaces aside) within
 * `LINE_REACH` lines, the nearest one is taken. A text without a letter or a
 * digit (`}`, an empty line) says too little: only the named line itself counts.
 */
export function locateDiffLine(
  file: Record<string, unknown>,
  line: ReviewLine,
): LinePosition | { reason: string } {
  const { old_path, new_path, diff } = file;
  if (typeof old_path !== 'string' || typeof new_path !== 'string')
    return { reason: 'GitLab answered an unusable diff for this file' };
  if (isSensitiveGitlabPath(old_path) || isSensitiveGitlabPath(new_path))
    return { reason: 'the diff of a sensitive file is not used' };
  if (file.collapsed === true || file.too_large === true || typeof diff !== 'string' || !diff)
    return { reason: 'GitLab does not show the diff of this file' };
  const wanted = line.text.trimEnd();
  const reach = /[\p{L}\p{N}]/u.test(wanted) ? LINE_REACH : 0;
  const found: Array<{ distance: number; lines: Pick<LinePosition, 'old_line' | 'new_line'> }> = [];
  let oldLine = 0;
  let newLine = 0;
  let oldLeft = 0;
  let newLeft = 0;
  for (const row of diff.split('\n')) {
    if (oldLeft === 0 && newLeft === 0) {
      const hunk = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/.exec(row);
      if (hunk === null) continue;
      oldLine = Number(hunk[1]);
      oldLeft = Number(hunk[2] ?? 1);
      newLine = Number(hunk[3]);
      newLeft = Number(hunk[4] ?? 1);
      continue;
    }
    const mark = row[0];
    if (mark === '\\') continue;
    const inOld = mark !== '+';
    const inNew = mark !== '-';
    if (
      (mark !== '+' && mark !== '-' && mark !== ' ') ||
      (inOld && oldLeft === 0) ||
      (inNew && newLeft === 0)
    )
      break;
    const at = line.side === 'new' ? (inNew ? newLine : null) : inOld ? oldLine : null;
    if (at !== null && row.slice(1).trimEnd() === wanted) {
      const distance = Math.abs(at - line.line);
      if (distance <= reach)
        found.push({
          distance,
          lines: {
            ...(inOld ? { old_line: oldLine } : {}),
            ...(inNew ? { new_line: newLine } : {}),
          },
        });
    }
    if (inOld) {
      oldLine += 1;
      oldLeft -= 1;
    }
    if (inNew) {
      newLine += 1;
      newLeft -= 1;
    }
  }
  if (oldLeft > 0 || newLeft > 0) return { reason: 'the diff of this file is cut off' };
  const [nearest, next] = found.sort((a, b) => a.distance - b.distance);
  if (nearest === undefined)
    return {
      reason: reach
        ? `no line with this text within ${reach} lines in the diff`
        : 'the named line does not have this text in the diff, and a text without a letter or a digit is not looked for elsewhere',
    };
  if (next?.distance === nearest.distance)
    return { reason: 'two lines with this text are equally near' };
  return { old_path, new_path, ...nearest.lines };
}

/** What `locate_merge_request_lines` answers; `lines` in the order asked for. */
export interface LocatedMergeRequest extends DiffRefs {
  project_id: number;
  web_url: string;
  lines: Array<{ position: LinePosition } | { reason: string }>;
}

/**
 * The merge request a review read, and where its lines are in GitLab's diff.
 * Refused unless `head_sha` is still its head commit.
 */
export async function locateMergeRequestLines(
  validated: Extract<ValidatedGitlabArgs, { kind: 'locate_merge_request_lines' }>,
  host: string,
  token: string,
  options: ReadOptions,
): Promise<LocatedMergeRequest | Refusal> {
  const { project, merge_request_iid, head_sha, lines } = validated;
  const read = await readMergeRequestForReview(project, merge_request_iid, host, token, options);
  if ('refused' in read) return read;
  if (read.sha !== head_sha || read.refs.head_sha !== head_sha)
    return { refused: 'the merge request has another head commit than the reviewed one' };
  const files = new Map<ReviewLine, Record<string, unknown>>();
  let missing = 'the file is not in the diff on this side';
  for (let page = 1; files.size < lines.length; page += 1) {
    const answer = await sendGitlabRequest(
      buildGitlabRequest({
        kind: 'get_merge_request_diffs',
        project: String(read.projectId),
        merge_request_iid,
        page,
        per_page: DIFFS_PER_PAGE,
      }),
      host,
      token,
      { ...options, maxOutputBytes: MR_UPDATE_READ_BYTES, followRedirects: false },
    );
    let rows: unknown;
    try {
      rows = answer.status === 'completed' && !answer.truncated ? JSON.parse(answer.output) : null;
    } catch {
      rows = null;
    }
    if (!Array.isArray(rows)) {
      missing = 'the diff could not be read whole';
      break;
    }
    for (const line of lines) {
      if (files.has(line)) continue;
      const file = (rows as Array<Record<string, unknown> | null>).find(
        (row) => row?.[line.side === 'new' ? 'new_path' : 'old_path'] === line.path,
      );
      if (file) files.set(line, file);
    }
    if (rows.length < DIFFS_PER_PAGE) break;
  }
  return {
    project_id: read.projectId,
    web_url: read.url,
    ...read.refs,
    lines: lines.map((line) => {
      const file = files.get(line);
      const located = file ? locateDiffLine(file, line) : { reason: missing };
      return 'reason' in located ? located : { position: located };
    }),
  };
}

/** A created comment's answer with only its note ID and link; empty for anything else. */
export function commentAnswer(output: string, mergeRequestUrl: string): string {
  try {
    const answer = JSON.parse(output) as { id?: unknown; notes?: Array<{ id?: unknown }> };
    const id = Array.isArray(answer.notes) ? answer.notes[0]?.id : answer.id;
    if (positiveId(id)) return JSON.stringify({ id, web_url: `${mergeRequestUrl}#note_${id}` });
  } catch {
    // Not JSON: no confirmed comment.
  }
  return '';
}

async function reviewerId(
  username: string,
  host: string,
  token: string,
  options: ReadOptions,
): Promise<number | Refusal> {
  const name = username.slice(0, 64);
  const found = await sendGitlabRequest(
    buildGitlabRequest({ kind: 'find_user', username }),
    host,
    token,
    { ...options, maxOutputBytes: 65_536, followRedirects: false },
  );
  if (deniedStatus(found.httpStatus))
    return refusal(
      `GitLab refused the lookup of the reviewer @${name} (HTTP ${found.httpStatus})`,
      true,
    );
  let users: unknown;
  try {
    users = found.status === 'completed' && !found.truncated ? JSON.parse(found.output) : null;
  } catch {
    users = null;
  }
  const wellFormed = (entry: unknown): entry is { id: number; username: string; state: string } =>
    typeof entry === 'object' &&
    entry !== null &&
    positiveId((entry as { id?: unknown }).id) &&
    named((entry as { username?: unknown }).username) &&
    named((entry as { state?: unknown }).state);
  if (!Array.isArray(users) || !users.every(wellFormed))
    return refusal(`the reviewer @${name} could not be looked up`, false);
  const user = users.find((entry) => entry.username.toLowerCase() === username.toLowerCase());
  if (user === undefined) return refusal(`the reviewer @${name} is not a GitLab user`, true);
  if (user.state !== 'active') return refusal(`the reviewer @${name} is not an active user`, true);
  return user.id;
}

const READY_ANSWER_FIELDS = [
  'id',
  'iid',
  'project_id',
  'title',
  'state',
  'draft',
  'source_branch',
  'target_branch',
  'source_project_id',
  'target_project_id',
  'sha',
  'web_url',
  'reviewers',
] as const;

export async function readMergeRequestForReady(
  validated: MergeRequestReady,
  host: string,
  token: string,
  options: ReadOptions,
): Promise<MergeRequestReadyChange | { unchanged: Record<string, unknown> } | Refusal> {
  const requested: number[] = [];
  for (const username of validated.kind === 'mark_merge_request_ready' ? validated.reviewers : []) {
    const id = await reviewerId(username, host, token, options);
    if (typeof id !== 'number') return id;
    if (!requested.includes(id)) requested.push(id);
  }
  const read = await readWholeMergeRequest(
    validated.project,
    validated.merge_request_iid,
    host,
    token,
    options,
  );
  if ('refused' in read) return read;
  const { mr, description } = read;
  const notTask = notTheTaskMergeRequest(
    mr,
    description,
    validated.task,
    validated.expected_target_branch,
  );
  if (notTask !== null) return notTask;
  if (mr.state !== 'opened')
    return refusal(
      `the merge request is ${stateOf(mr)}`,
      mr.state === 'closed' || mr.state === 'merged',
    );
  if (mr.sha !== validated.expected_sha)
    return refusal(
      validated.kind === 'mark_merge_request_ready' &&
        !validated.restore &&
        !validated.accepted_failed_pipeline_id
        ? 'the merge request has another head commit than the one whose pipeline passed'
        : 'the merge request has another head commit than the publication expected',
      typeof mr.sha === 'string' && /^[0-9a-f]{40}(?:[0-9a-f]{24})?$/.test(mr.sha),
    );
  if (validated.kind === 'mark_merge_request_draft' || validated.restore) {
    const draft = validated.kind === 'mark_merge_request_draft';
    if (draft && read.draft)
      return refusal(
        'the MR was already draft before this publication could set it; publish again to continue on the draft',
        true,
      );
    if (!draft && !read.draft) return { unchanged: pick(mr, READY_ANSWER_FIELDS) };
    const title = mergeRequestTitle(read.title, draft);
    if (draft && withoutDraftPrefix(title) !== read.title)
      return refusal('its title is too long to add the draft prefix without truncation', true);
    return {
      body: {
        title,
        ...(read.lockVersion !== null ? { lock_version: read.lockVersion } : {}),
      },
    };
  }
  const current = Array.isArray(mr.reviewers) ? (mr.reviewers as unknown[]) : null;
  const currentIds = (current ?? []).map((entry) => (entry as { id?: unknown } | null)?.id);
  if (current === null || !currentIds.every(positiveId))
    return { refused: 'its reviewers could not be read' };
  const ids = currentIds as number[];
  const added = requested.filter((id) => !ids.includes(id));
  const title = read.draft ? mergeRequestTitle(read.title, false) : null;
  if (title?.trim() === '') return refusal('its title has no text besides the draft mark', true);
  const section = currentBotSection(description);
  const ready =
    section === null
      ? null
      : readySection(section, validated.expected_sha, validated.accepted_failed_pipeline_id);
  const updated = ready === null ? null : replaceBotSection(description, ready);
  if (title === null && added.length === 0 && updated === null)
    return { unchanged: pick(mr, READY_ANSWER_FIELDS) };
  return {
    body: {
      ...(title !== null ? { title } : {}),
      ...(added.length > 0 ? { reviewer_ids: [...ids, ...added] } : {}),
      ...(updated !== null ? { description: updated } : {}),
      ...(read.lockVersion !== null ? { lock_version: read.lockVersion } : {}),
    },
  };
}

/**
 * The pinned URL of one request. Refuses anything URL parsing would move off
 * the instance's `/api/v4` or normalize to another path (e.g. `..`).
 */
export function gitlabUrl(host: string, endpoint: string): URL {
  const url = URL.parse(`https://${host}${GITLAB_BASE_PATH}${endpoint}`);
  if (
    url === null ||
    url.host !== host.toLowerCase() ||
    url.username ||
    url.password ||
    url.hash ||
    url.pathname !== `${GITLAB_BASE_PATH}${endpoint.split('?', 1)[0]}`
  )
    throw new Error('GitLab request outside the pinned API surface');
  return url;
}

/** Target of a redirect that stays on the same origin's API, or null. */
function redirectTarget(response: Response, from: URL): URL | null {
  const location = response.headers.get('location');
  const url = location === null ? null : URL.parse(location, from);
  return url !== null &&
    url.origin === from.origin &&
    url.pathname.startsWith(GITLAB_BASE_PATH) &&
    !url.username &&
    !url.password &&
    !url.hash
    ? url
    : null;
}

/** Feeds the body to `push` until it returns false; the rest is discarded. */
async function readBody(response: Response, push: (chunk: Buffer) => boolean): Promise<void> {
  if (response.body === null) return;
  const reader = response.body.getReader();
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) return;
      if (!push(Buffer.from(value))) {
        await reader.cancel().catch(() => {});
        return;
      }
    }
  } finally {
    reader.releaseLock();
  }
}

/** Collects at most `limit` bytes of a body. */
function boundedCollector(limit: number): {
  push(chunk: Buffer): boolean;
  finish(): { output: string; truncated: boolean };
} {
  const chunks: Buffer[] = [];
  let total = 0;
  let truncated = false;
  return {
    push(chunk) {
      const room = limit - total;
      truncated = chunk.length > room;
      chunks.push(chunk.subarray(0, room));
      total += Math.min(chunk.length, room);
      return !truncated;
    },
    finish: () => ({
      output: Buffer.concat(chunks).toString('utf8') + (truncated ? '\n[output truncated]' : ''),
      truncated,
    }),
  };
}

/** The fetch body of a write: JSON text, or a form with the one `file` part. */
function requestBody(body: GitlabRequestBody): { body: string | FormData; contentType?: string } {
  if (body.kind === 'json')
    return { body: JSON.stringify(body.value), contentType: 'application/json' };
  const form = new FormData();
  form.append('file', new Blob([body.bytes], { type: body.contentType }), body.name);
  // fetch sets the multipart content type with its boundary.
  return { body: form };
}

/**
 * The only way a request reaches GitLab: HTTPS under `/api/v4` of the
 * instance host, the token attached here (only as `PRIVATE-TOKEN`) and
 * nowhere else, the body capped. Only a read follows a redirect, and only
 * within that host's API; a redirect answering a write is a failure. No
 * retries.
 */
export async function sendGitlabRequest(
  request: GitlabRequest,
  host: string,
  token: string,
  options: {
    timeoutMs: number;
    maxOutputBytes: number;
    signal?: AbortSignal;
    fetchImpl?: GitlabFetch;
    /** False: a redirect is a failure even for a read. */
    followRedirects?: boolean;
  },
): Promise<GitlabHttpResult> {
  let url = gitlabUrl(host, request.endpoint);
  const timeout = AbortSignal.timeout(options.timeoutMs);
  const signal = options.signal ? AbortSignal.any([options.signal, timeout]) : timeout;
  const doFetch = options.fetchImpl ?? toolFetch;
  const failed = (httpStatus: number | null, error: string): GitlabHttpResult => ({
    status: signal.aborted ? 'timed_out' : 'failed',
    httpStatus,
    output: '',
    truncated: false,
    error,
  });
  if (signal.aborted)
    return {
      status: 'timed_out',
      httpStatus: null,
      output: '',
      truncated: false,
      error: 'GitLab request not sent: the call ran out of time',
      unsent: true,
    };
  // Check the complete outgoing description, including any content preserved
  // from a GitLab read. GitLab can apply quick actions as the token's user.
  const description = request.body?.kind === 'json' ? request.body.value.description : undefined;
  if (typeof description === 'string' && hasDescriptionQuickAction(description))
    return {
      ...failed(null, 'GitLab request not sent: description contains a line starting with a slash'),
      unsent: true,
    };
  const payload = request.body === null ? null : requestBody(request.body);
  let response: Response;
  for (let redirects = 0; ; redirects += 1) {
    try {
      signal.throwIfAborted();
      response = await doFetch(url, {
        method: request.method,
        redirect: 'manual',
        signal,
        headers: {
          accept: request.responseKind === 'text' ? 'text/plain' : 'application/json',
          'private-token': token,
          ...(payload?.contentType !== undefined ? { 'content-type': payload.contentType } : {}),
        },
        ...(payload !== null ? { body: payload.body } : {}),
      });
    } catch {
      return failed(null, 'GitLab could not be reached');
    }
    if (![301, 302, 303, 307, 308].includes(response.status)) break;
    const next = redirectTarget(response, url);
    await response.body?.cancel().catch(() => {});
    if (
      request.method !== 'GET' ||
      options.followRedirects === false ||
      next === null ||
      redirects === MAX_REDIRECTS
    )
      return failed(response.status, 'GitLab answered with a redirect that is not followed');
    url = next;
  }
  if (!response.ok) {
    const body = boundedCollector(Math.min(options.maxOutputBytes, MAX_ERROR_BODY_BYTES));
    let complete = true;
    try {
      await readBody(response, body.push);
    } catch {
      complete = false;
    }
    return {
      status: 'failed',
      httpStatus: response.status,
      ...(complete ? body.finish() : { output: '', truncated: false }),
    };
  }
  const incomplete = 'GitLab closed the connection before the response was complete';
  if (request.retain !== null) {
    const retainer = createTextRetainer(request.retain);
    let complete = true;
    try {
      await readBody(response, (chunk) => retainer.push(chunk) === 'continue');
    } catch {
      complete = false;
    }
    const { text, meta } = retainer.finish();
    if (!complete) meta.cut = true;
    return {
      ...(complete
        ? { status: 'completed', httpStatus: response.status }
        : failed(response.status, incomplete)),
      output: text,
      truncated: meta.cut || meta.returnedBytes < meta.totalBytes,
      textMeta: meta,
    };
  }
  const body = boundedCollector(options.maxOutputBytes);
  try {
    await readBody(response, body.push);
  } catch {
    return {
      ...failed(response.status, incomplete),
      output: body.finish().output,
      truncated: true,
    };
  }
  return { status: 'completed', httpStatus: response.status, ...body.finish() };
}

/**
 * Streaming retention of a text body: counts every byte, keeps only the
 * first (`head`) or last (`tail`) `retain.bytes`, and reports `cut` once
 * the count passes `hardCut` (the caller then stops reading). When the
 * body was larger than the retained part, the partial line at the cut edge
 * is dropped, so no half token or broken UTF-8 sequence reaches redaction.
 * Private key blocks are tracked over the whole stream, before retention
 * drops a block's BEGIN or END line, and withheld in the retained text
 * (a block still open at the cut runs to its end). The byte counts stay
 * those of the raw stream.
 */
export function createTextRetainer(
  retain: GitlabTextRetain,
  hardCut: number = MAX_TRACE_RAW_BYTES,
): {
  push(chunk: Buffer): 'continue' | 'cut';
  finish(): { text: string; meta: GitlabTextMeta };
} {
  const limit = Math.max(1, Math.floor(retain.bytes));
  let total = 0;
  let cut = false;
  let kept = Buffer.alloc(0);
  const keys = createPrivateKeyScanner();
  return {
    push(chunk) {
      if (cut) return 'cut';
      keys.push(chunk);
      total += chunk.length;
      if (retain.part === 'head') {
        if (kept.length < limit) {
          kept = Buffer.concat([kept, chunk.subarray(0, limit - kept.length)]);
        }
      } else {
        kept = Buffer.concat([kept, chunk]);
        // Compact lazily so a stream of small chunks stays linear.
        if (kept.length > 2 * limit) kept = Buffer.from(kept.subarray(kept.length - limit - 1));
        keys.forget(total - kept.length);
      }
      if (total > hardCut) cut = true;
      return cut ? 'cut' : 'continue';
    },
    finish() {
      let out = retain.part === 'tail' ? kept.subarray(Math.max(0, kept.length - limit)) : kept;
      if (out.length < total) {
        // A window without a line break is part of one line: kept, it could
        // show a value without the name that marks it secret (a tail that
        // starts right after `DB_PASSWORD=`), so it is dropped whole.
        if (retain.part === 'tail') {
          // The byte before the window tells whether it starts at a line.
          const before = kept.length > out.length ? kept[kept.length - out.length - 1] : undefined;
          if (before !== 0x0a) out = out.subarray(out.indexOf(0x0a) + 1 || out.length);
        } else {
          out = out.subarray(0, out.lastIndexOf(0x0a) + 1);
        }
      }
      const at = retain.part === 'tail' ? total - out.length : 0;
      return {
        text: withholdKeyRanges(out, at, keys.ranges()).bytes.toString('utf8'),
        meta: { totalBytes: total, returnedBytes: out.length, part: retain.part, cut },
      };
    },
  };
}

// --- Result normalization ----------------------------------------------------

export type GitlabErrorCategory =
  | 'invalid_input'
  | 'forbidden'
  | 'not_found'
  | 'conflict'
  /** A merge request update over a version GitLab no longer has (409); nothing was written. */
  | 'stale'
  | 'unsupported'
  | 'authentication'
  | 'rate_limit'
  | 'timeout'
  | 'upstream'
  | 'invalid_response';

/**
 * A trusted read whose answer passed the runtime's output bound: it is
 * incomplete, and a smaller page may fit.
 */
export class GitlabAnswerTooLarge extends Error {
  constructor() {
    super('GitLab evidence incomplete: the answer exceeded the size limit');
    this.name = 'GitlabAnswerTooLarge';
  }
}

export interface GitlabNormalizedResult {
  ok: boolean;
  operation: GitlabTransportOperationName;
  project: string;
  /** Bounded normalized payload (already truncated with markers where needed). */
  data: unknown;
  pagination: {
    page?: number;
    per_page?: number;
    next_page?: number | null;
    next_page_offset?: number;
  };
  truncated: boolean;
  warnings: string[];
  errorCategory?: GitlabErrorCategory;
  notFound?: 'commit';
  /** Short sanitized error for model delivery (no credentials). */
  error?: string;
  /**
   * Failed request only: a bounded, credential-scrubbed excerpt of GitLab's
   * answer, for the action evidence and the runner log.
   * Never part of the model text, Slack or the feedback trace.
   */
  detail?: string;
  /**
   * A failed write that may have reached GitLab: no answer (unreachable,
   * timed out), a 5xx, or a 2xx answer that was cut off or malformed. Never
   * resend it blindly; read the state back first. A failed write without
   * it got a definite 3xx or 4xx refusal and changed nothing.
   */
  uncertain?: true;
}

/** Bound of a failed request's excerpt. */
export const MAX_FAILURE_DETAIL = 500;

/**
 * The excerpt of a failed request: the reason then GitLab's answer,
 * whitespace collapsed, scrubbed of credential shapes (the tool runtime has
 * already removed its own secrets) and bounded.
 */
export function failureDetail(reason: string, output: string): string | undefined {
  const text = [reason, output]
    .map((part) =>
      redactGitlabTokens(part)
        .replace(/([a-z][a-z0-9+.-]{0,24}:\/\/)[^/@\s]*@/gi, '$1[redacted]@')
        .replace(/\b(Basic|Bearer)\s+[A-Za-z0-9._~+/=-]+/gi, '$1 [redacted]')
        .replace(/\b((?:private|job|deploy)-token\s*[:=]\s*)\S+/gi, '$1[redacted]')
        .replace(/\s+/g, ' ')
        .trim(),
    )
    .filter((part) => part.length > 0)
    .join(' | ');
  if (text.length === 0) return undefined;
  return text.length > MAX_FAILURE_DETAIL ? `${text.slice(0, MAX_FAILURE_DETAIL - 1)}…` : text;
}

const MAX_MODEL_BYTES = 60_000;
const MAX_COLLECTION_ITEMS = 100;
const MAX_TEXT_FIELD = 12_000;
const MAX_PATCH_BYTES = 20_000;

function truncateText(value: string, limit = MAX_TEXT_FIELD): { text: string; truncated: boolean } {
  if (value.length <= limit) return { text: value, truncated: false };
  return {
    text: `${value.slice(0, limit)}\n[…truncated ${value.length - limit} chars]`,
    truncated: true,
  };
}

function pick(source: Record<string, unknown>, keys: readonly string[]): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const key of keys) {
    if (source[key] !== undefined) out[key] = source[key];
  }
  return out;
}

function truncateCollection(items: unknown[]): { items: unknown[]; truncated: boolean } {
  if (items.length <= MAX_COLLECTION_ITEMS) return { items, truncated: false };
  return { items: items.slice(0, MAX_COLLECTION_ITEMS), truncated: true };
}

type GitlabAnswer = Parameters<typeof normalizeAnswer>[0];

/**
 * Normalizes one answer to a stable envelope with explicit truncation
 * markers. A 2xx answer with malformed or cut-off JSON is a failed result
 * (invalid_response), never an empty success. A failed write is marked
 * `uncertain` unless GitLab refused it with a 3xx or 4xx answer.
 */
export function normalizeGitlabOutput(args: GitlabAnswer): GitlabNormalizedResult {
  const result = normalizeAnswer(args);
  if (result.ok || !isGitlabWriteOperation(args.operation)) return result;
  return isGitlabRefusal(args) ? result : { ...result, uncertain: true };
}

export function isGitlabRefusal(answer: { status: string; httpStatus: number | null }): boolean {
  return (
    answer.status === 'failed' &&
    answer.httpStatus !== null &&
    answer.httpStatus >= 300 &&
    answer.httpStatus < 500
  );
}

function normalizeAnswer(args: {
  operation: GitlabTransportOperationName;
  project: string;
  status: 'completed' | 'failed' | 'timed_out';
  httpStatus: number | null;
  output: string;
  truncated?: boolean;
  /** Transport failure reported by the tool runtime. */
  error?: string;
  page?: number;
  per_page?: number;
  scope?: string;
  /** Model-facing MR list only. Publication reads keep the full MR projection. */
  /**
   * `returned`: identities already returned from this page. When given, the
   * fresh page minus those rows continues the list instead of `offset`.
   */
  mergeRequestListPage?: { offset: number; token: string; returned?: readonly string[] };
  /**
   * Trusted reads only: `get_merge_request` also names its head pipeline (the
   * status message reads it). The model-facing answer stays without it.
   */
  headPipeline?: boolean;
  /**
   * Trusted (controller) reads only: a merge request's discussions keep every
   * row, every note and each note's whole text (up to GitLab's own note
   * bound), unbounded by the model's limits (the mention pass looks a
   * comment up in them and checks it for a mention).
   */
  trusted?: boolean;
  /** Retention report of a streamed text body (`get_job_trace` only). */
  textMeta?: GitlabTextMeta;
}): GitlabNormalizedResult {
  const base = {
    operation: args.operation,
    project: args.project,
    pagination: { page: args.page, per_page: args.per_page, next_page: null as number | null },
    truncated: false,
    warnings: [] as string[],
  };
  if (args.status === 'timed_out') {
    return {
      ...base,
      ok: false,
      data: null,
      errorCategory: 'timeout',
      error: 'GitLab request timed out',
    };
  }
  if (args.status === 'failed') {
    // A 2xx status does not imply a complete answer (e.g. the connection
    // dropped mid-body). Never normalize that failure as data.
    if (args.httpStatus !== null && args.httpStatus >= 200 && args.httpStatus < 300)
      return {
        ...base,
        ok: false,
        data: null,
        errorCategory: 'invalid_response',
        error: 'GitLab tool runtime failed to complete the response',
        ...(args.error === undefined ? {} : { detail: args.error.slice(0, 300) }),
      };
    const detail = failureDetail(
      args.error ?? (args.httpStatus === null ? '' : `HTTP ${args.httpStatus}`),
      args.output,
    );
    return {
      ...base,
      ok: false,
      data: null,
      ...classifyHttpFailure(args.httpStatus, args.output, args.operation),
      ...(detail === undefined ? {} : { detail }),
    };
  }
  if (args.operation === 'get_job_trace') {
    if (args.textMeta === undefined) {
      return {
        ...base,
        ok: false,
        data: null,
        errorCategory: 'invalid_response',
        error: 'the tool runtime did not report the trace retention',
      };
    }
    const trace = normalizeTrace(args.output, args.textMeta);
    return {
      ...base,
      ok: true,
      data: trace.data,
      truncated: trace.data.truncated,
      warnings: [...base.warnings, ...trace.warnings],
    };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(args.output);
  } catch {
    return {
      ...base,
      ok: false,
      data: null,
      errorCategory: 'invalid_response',
      error: args.truncated ? RESPONSE_TOO_LARGE : 'GitLab returned malformed JSON',
    };
  }
  try {
    const unbounded = args.trusted === true && args.operation === 'get_merge_request_discussions';
    const normalized = normalizeOperationPayload(
      args.operation,
      parsed,
      args.scope,
      args.headPipeline === true,
      unbounded,
    );
    let data = normalized.data;
    let truncated = normalized.truncated;
    const warnings = [...base.warnings, ...normalized.warnings];
    // The tool runtime withholds sensitive files and marks the rows it kept in place.
    const withheld = Array.isArray(data)
      ? data.filter((row) => {
          const entry = row as Record<string, unknown> | null;
          return entry?.withheld !== undefined || entry?.diff_withheld !== undefined;
        }).length
      : 0;
    if (withheld > 0)
      warnings.push(
        args.operation === 'get_merge_request_diffs'
          ? withheld === 1
            ? 'the diff of 1 sensitive file (.env, private key, .netrc or .npmrc) was withheld; its paths stay'
            : `the diffs of ${withheld} sensitive files (.env, private key, .netrc or .npmrc) were withheld; their paths stay`
          : `${withheld} match${withheld === 1 ? '' : 'es'} in sensitive files (.env, private key, .netrc or .npmrc) ${withheld === 1 ? 'was' : 'were'} withheld; ${withheld === 1 ? 'its' : 'their'} paths stay`,
      );
    if (
      args.operation === 'search' &&
      args.scope === 'blobs' &&
      args.project !== 'instance' &&
      (args.page ?? 1) === 1 &&
      Array.isArray(data) &&
      data.length === 0
    )
      warnings.push(
        'blob search does not index every file; list_repository_tree lists this project',
      );
    const rows = Array.isArray(parsed) ? parsed.length : 0;
    let omitted = 0;
    let nextOffset: number | undefined;
    if (
      args.operation === 'list_merge_requests' &&
      args.mergeRequestListPage !== undefined &&
      Array.isArray(data)
    ) {
      const { offset, token, returned } = args.mergeRequestListPage;
      const seen = returned && new Set(returned);
      const unread = seen
        ? data.filter((entry) => !seen.has(mergeRequestIdentity(entry)))
        : data.slice(offset);
      const listed = [];
      let bytes = 2;
      for (const entry of unread) {
        const row = mergeRequestExcerpt(entry);
        const size = Buffer.byteLength(JSON.stringify(row)) + (listed.length ? 1 : 0);
        if (bytes + size > MR_LIST_BYTES) break;
        listed.push(row);
        bytes += size;
      }
      omitted = unread.length - listed.length;
      // A page that keeps gaining rows can outgrow the 0-99 offset contract.
      if (omitted && offset + listed.length > 99) {
        warnings.push(
          `${omitted} rows omitted on page ${args.page}, which keeps changing. Read page ${args.page} again without page_offset and page_token and replace its earlier results.`,
        );
        truncated = true;
      } else if (omitted) {
        nextOffset = offset + listed.length;
        warnings.push(
          `${omitted} rows omitted on page ${args.page}. Continue with page ${args.page}, per_page ${args.per_page}, page_offset ${nextOffset}, page_token ${token}.`,
        );
        truncated = true;
      }
      data = listed;
    } else if (Array.isArray(data) && !unbounded) {
      const sizes = data.map((row) => JSON.stringify(row).length + 1);
      let size = sizes.reduce((sum, rowSize) => sum + rowSize, 1);
      let kept = data.length;
      while (kept > 1 && size > MAX_MODEL_BYTES) size -= sizes[--kept]!;
      omitted = data.length - kept;
      if (omitted > 0) {
        const position =
          args.page !== undefined && args.per_page !== undefined
            ? (args.page - 1) * args.per_page
            : null;
        if (position === null) {
          warnings.push(
            `only the first ${kept} of ${data.length} rows fit the model bound; narrow the query to see the rest`,
          );
        } else {
          const resume = position + kept;
          const next = pageStartingAt(resume, kept);
          warnings.push(
            `only rows ${position + 1}-${resume} of this page fit the model bound and rows ${resume + 1}-${position + data.length} were omitted; continue with per_page ${next.per_page} and page ${next.page}`,
          );
        }
        data = data.slice(0, kept);
        truncated = true;
      }
    } else if (!unbounded && JSON.stringify(data).length > MAX_MODEL_BYTES) truncated = true;
    if (truncated && !warnings.some((w) => w.includes('truncated') || w.includes('omitted'))) {
      warnings.push('output truncated to the model bound with explicit markers');
    }
    const nextPage =
      omitted === 0 &&
      args.page !== undefined &&
      args.per_page !== undefined &&
      rows >= args.per_page
        ? args.page + 1
        : null;
    if (nextPage !== null) {
      warnings.push(
        `page ${args.page} is full (${rows} rows): more may exist; read page ${nextPage} before treating the list as complete${args.mergeRequestListPage === undefined ? '' : ' (omit page_offset and page_token)'}`,
      );
    }
    return {
      ...base,
      ok: true,
      pagination: {
        ...base.pagination,
        next_page: nextPage,
        ...(nextOffset === undefined ? {} : { next_page_offset: nextOffset }),
      },
      data,
      truncated,
      warnings,
    };
  } catch (err) {
    return {
      ...base,
      ok: false,
      data: null,
      errorCategory: 'invalid_response',
      error: err instanceof Error ? err.message.slice(0, 200) : 'invalid response shape',
    };
  }
}

// --- Job trace (plain text) ----------------------------------------------------

export interface GitlabTraceData {
  text: string;
  total_bytes: number;
  returned_bytes: number;
  part: 'head' | 'tail';
  truncated: boolean;
}

// GitLab's collapsible-section markers: `section_start:<ts>:<name>[opts]\r\e[0K`.
const SECTION_MARKER =
  // eslint-disable-next-line no-control-regex -- the markers end in CR and an ANSI erase
  /section_(start|end):\d+:([A-Za-z0-9_.-]+)(?:\[[^\]\n]*\])?\r?(?:\x1b\[0?K)?/g;
// eslint-disable-next-line no-control-regex -- ANSI CSI, OSC and two-byte escapes
const ANSI_ESCAPE = /\x1b\[[0-9;?]*[ -/]*[@-~]|\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)|\x1b[@-Z\\-_]/g;
// eslint-disable-next-line no-control-regex -- remaining control characters except tab/newline/CR
const TRACE_CONTROL = /[\0-\x08\x0b\x0c\x0e-\x1a\x1c-\x1f\x7f]/g;

/**
 * Readable trace text: section markers become `[section <name>]` /
 * `[end section <name>]`, ANSI escapes and stray control characters go, and
 * carriage-return overwrites (progress bars) keep only the last visible
 * state of each line.
 */
export function cleanTraceText(raw: string): string {
  const marked = raw.replace(SECTION_MARKER, (_match, kind: string, name: string) =>
    kind === 'start' ? `[section ${name}] ` : `[end section ${name}]\n`,
  );
  const plain = marked.replace(ANSI_ESCAPE, '').replace(TRACE_CONTROL, '');
  return plain
    .split(/\r?\n/)
    .map((line) => {
      if (!line.includes('\r')) return line;
      const states = line.split('\r').filter((state) => state.length > 0);
      return states.length > 0 ? states[states.length - 1]! : '';
    })
    .join('\n')
    .replace(/\[section ([^\]]+)\] \n/g, '[section $1]\n');
}

function normalizeTrace(
  output: string,
  meta: GitlabTextMeta,
): { data: GitlabTraceData; warnings: string[] } {
  let text = cleanTraceText(output);
  const warnings: string[] = [];
  // Cleanup only shortens; the serialized envelope must still fit the model
  // bound (JSON escapes can grow a line), so trim from the far end.
  const cleanedLength = text.length;
  const room = MAX_MODEL_BYTES - 1_000;
  while (Buffer.byteLength(JSON.stringify(text)) > room) {
    const excess = Buffer.byteLength(JSON.stringify(text)) - room;
    const drop = Math.max(256, Math.ceil(excess / 2));
    text = meta.part === 'tail' ? text.slice(drop) : text.slice(0, -drop);
  }
  const envelopeCut = text.length < cleanedLength;
  const truncated = meta.cut || meta.returnedBytes < meta.totalBytes || envelopeCut;
  if (envelopeCut) warnings.push('trace shortened to fit the result');
  if (meta.cut || meta.returnedBytes < meta.totalBytes) {
    const bound = String(MAX_TRACE_BYTES).replace(/\B(?=(\d{3})+$)/g, ' ');
    const of = meta.cut ? `more than ${meta.totalBytes}` : `${meta.totalBytes}`;
    warnings.push(
      meta.part === 'tail'
        ? `trace bounded to the last ${bound} bytes of ${of}; call with head: true for the beginning`
        : `trace bounded to the first ${bound} bytes of ${of}; call without head for the end`,
    );
  }
  if (meta.returnedBytes === 0 && meta.totalBytes > 0)
    warnings.push(
      `the retained ${meta.part} of the trace holds no line break: it is part of one line longer than the bound, so it was dropped`,
    );
  if (meta.cut) {
    warnings.push(
      `trace read stopped at the ${MAX_TRACE_RAW_BYTES}-byte hard cut; total_bytes counts what was read`,
    );
  }
  return {
    data: {
      text,
      total_bytes: meta.totalBytes,
      returned_bytes: meta.returnedBytes,
      part: meta.part,
      truncated,
    },
    warnings,
  };
}

const PROJECT_NOT_FOUND = 'GitLab project was not found (or is not visible to this token)';
const RESPONSE_TOO_LARGE =
  'the GitLab response exceeded the size limit; lower per_page or narrow the query and try again';
const MAX_PROJECT_CANDIDATES = 5;

/**
 * Adds the reachable projects named like the last segment of a project path
 * GitLab did not find, so a path without its top-level group or a moved
 * project can be corrected in one step. One membership-scoped `list_projects`
 * read through `list`; the result is unchanged when that read fails.
 */
export async function hintProjectPaths(
  result: GitlabNormalizedResult,
  list: (validated: ValidatedGitlabArgs) => Promise<GitlabNormalizedResult>,
): Promise<GitlabNormalizedResult> {
  if (result.error !== PROJECT_NOT_FOUND || /^\d+$/.test(result.project)) return result;
  const name = result.project.split('/').at(-1)!;
  let found: GitlabNormalizedResult;
  try {
    found = await list({ kind: 'list_projects', search: name, page: 1, per_page: 100 });
  } catch {
    return result;
  }
  if (!found.ok || !Array.isArray(found.data)) return result;
  const wanted = result.project.toLowerCase();
  const paths = found.data
    .map((entry) => (entry as Record<string, unknown> | null)?.path_with_namespace)
    .filter(
      (path): path is string =>
        typeof path === 'string' && path.split('/').at(-1)!.toLowerCase() === name.toLowerCase(),
    );
  const suffix = (path: string) => Number(path.toLowerCase().endsWith(`/${wanted}`));
  paths.sort((a, b) => suffix(b) - suffix(a));
  const listed =
    paths.slice(0, MAX_PROJECT_CANDIDATES).join(', ') +
    (paths.length > MAX_PROJECT_CANDIDATES ? ', …' : '');
  const hint =
    paths.length > 0
      ? `Projects named "${name}" this token can reach: ${listed}. Use the full path, starting at the top-level group.`
      : found.data.length >= 100
        ? `More than 100 reachable projects match "${name}"; search list_projects with more of the path.`
        : `No project named "${name}" is visible to this token; list_projects shows the reachable ones.`;
  return { ...result, error: `${result.error}. ${hint}` };
}

function pageStartingAt(row: number, maxPerPage: number): { page: number; per_page: number } {
  let perPage = maxPerPage;
  while (row % perPage !== 0) perPage -= 1;
  return { page: row / perPage + 1, per_page: perPage };
}

export async function retrySmallerSearchPage(
  validated: ValidatedGitlabArgs,
  result: GitlabNormalizedResult,
  read: (validated: ValidatedGitlabArgs) => Promise<GitlabNormalizedResult>,
): Promise<GitlabNormalizedResult> {
  if (validated.kind !== 'search' || result.error !== RESPONSE_TOO_LARGE || validated.per_page < 2)
    return result;
  const smaller = pageStartingAt(
    (validated.page - 1) * validated.per_page,
    Math.floor(validated.per_page / 4) || 1,
  );
  try {
    const retried = await read({ ...validated, ...smaller });
    const retry = `page ${validated.page} at per_page ${validated.per_page} exceeded the size limit, so it was read again as page ${smaller.page} at per_page ${smaller.per_page}`;
    if (!retried.ok) return { ...retried, error: `${retried.error} (${retry})` };
    const continued = retried.warnings.some((w) => w.includes('continue with per_page'));
    return {
      ...retried,
      warnings: [
        continued ? retry : `${retry}; keep per_page ${smaller.per_page} for the next pages`,
        ...retried.warnings,
      ],
    };
  } catch {
    return result;
  }
}

function classifyHttpFailure(
  httpStatus: number | null,
  output: string,
  operation: string,
): { errorCategory: GitlabErrorCategory; error: string; notFound?: 'commit' } {
  if (httpStatus === null)
    return { errorCategory: 'upstream', error: 'GitLab could not be reached' };
  if (httpStatus === 401)
    return { errorCategory: 'authentication', error: 'GitLab authentication failed' };
  if (httpStatus === 403)
    return {
      errorCategory: 'forbidden',
      error: 'GitLab refused the request (forbidden for this token)',
    };
  if (
    httpStatus === 404 &&
    operation === 'get_commit' &&
    /^\s*\{\s*"message"\s*:\s*"404 Commit Not Found"\s*\}\s*$/.test(output)
  )
    return { errorCategory: 'not_found', error: 'GitLab commit was not found', notFound: 'commit' };
  if (httpStatus === 404)
    return {
      errorCategory: 'not_found',
      error: /"message"\s*:\s*"404 Project Not Found"/.test(output)
        ? PROJECT_NOT_FOUND
        : 'GitLab resource was not found (or is not visible to this token)',
    };
  // An update carries the lock_version it read: 409 means a person saved since.
  if (httpStatus === 409 && GITLAB_LOCKED_WRITES.includes(operation))
    return {
      errorCategory: 'stale',
      error: 'GitLab refused the update: the merge request changed since it was read',
    };
  const rejected = httpStatus === 400 || httpStatus === 422;
  if (httpStatus === 409 || (rejected && /already exists/i.test(output)))
    return {
      errorCategory: 'conflict',
      error: 'GitLab reported a conflict (resource already exists)',
    };
  if (rejected) {
    const detail = /"message"\s*:\s*("(?:[^"\\]|\\.)*"|\{[^}]*\}|\[[^\]]*\])/.exec(output);
    return {
      errorCategory: 'invalid_input',
      error: `GitLab rejected the request${detail ? `: ${detail[1]!.slice(0, 200)}` : ''}`,
    };
  }
  if (httpStatus === 429)
    return { errorCategory: 'rate_limit', error: 'GitLab rate limit reached; retry later' };
  if (httpStatus === 501)
    return {
      errorCategory: 'unsupported',
      error: 'GitLab does not support this operation/scope on this instance',
    };
  return {
    errorCategory: 'upstream',
    error: `GitLab ${httpStatus >= 500 ? 'upstream error' : 'request failed'} (HTTP ${httpStatus})`,
  };
}

function normalizeOperationPayload(
  operation: GitlabTransportOperationName,
  parsed: unknown,
  scope?: string,
  headPipeline = false,
  unbounded = false,
): { data: unknown; truncated: boolean; warnings: string[] } {
  const warnings: string[] = [];
  // A write answers with the one object it created or changed.
  if (
    isGitlabWriteOperation(operation) &&
    (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed))
  )
    throw new Error('unexpected GitLab response shape');
  if (Array.isArray(parsed)) {
    const { items, truncated } = truncateCollection(parsed);
    const data = items.map((entry) => boundEntry(operation, entry, scope, headPipeline, unbounded));
    if (truncated)
      warnings.push(
        `collection truncated to ${MAX_COLLECTION_ITEMS} items with an explicit marker`,
      );
    return { data, truncated, warnings };
  }
  if (parsed !== null && typeof parsed === 'object') {
    return { data: boundEntry(operation, parsed, scope, headPipeline), truncated: false, warnings };
  }
  throw new Error('unexpected GitLab response shape');
}

const PROJECT_FIELDS = [
  'id',
  'path_with_namespace',
  'name',
  'default_branch',
  'web_url',
  'description',
  'visibility',
  'last_activity_at',
  'archived',
] as const;
const ISSUE_FIELDS = [
  'id',
  'iid',
  'project_id',
  'title',
  'description',
  'state',
  'labels',
  'web_url',
  'created_at',
  'updated_at',
  'author',
  'assignees',
  'assignees_truncated',
  'closed_at',
  'due_date',
  'milestone',
  'confidential',
  'user_notes_count',
] as const;
const MR_FIELDS = [
  'id',
  'iid',
  'project_id',
  'title',
  'description',
  'description_truncated',
  'state',
  'source_branch',
  'target_branch',
  'source_project_id',
  'target_project_id',
  'sha',
  'web_url',
  'created_at',
  'updated_at',
  'labels',
  'draft',
  'author',
  'assignees',
  'assignees_truncated',
  'reviewers',
  'reviewers_truncated',
  'merged_at',
  'closed_at',
  'detailed_merge_status',
  'has_conflicts',
  'milestone',
  'user_notes_count',
] as const;
const MR_LIST_BYTES = 12_000;
/** A merge request row's identity across projects: `<project_id>!<iid>`. */
export function mergeRequestIdentity(value: unknown): string {
  const row = (value ?? {}) as Record<string, unknown>;
  return `${String(row.project_id)}!${String(row.iid)}`;
}

function mergeRequestExcerpt(value: unknown) {
  if (value === null || typeof value !== 'object' || Array.isArray(value))
    throw new Error('unexpected GitLab merge request row');
  const row = { ...value } as Record<string, unknown>;
  delete row.publication_footer;
  if (typeof row.description === 'string') {
    const excerpt = Array.from(row.description).slice(0, 240).join('');
    if (excerpt !== row.description) row.description_truncated = true;
    row.description = excerpt;
  }
  if (Buffer.byteLength(JSON.stringify(row)) <= MR_LIST_BYTES - 2) return row;
  // Even an unusually large labels/people list must leave room for its row.
  return {
    iid: row.iid,
    project_id: row.project_id,
    title: typeof row.title === 'string' ? Array.from(row.title).slice(0, 160).join('') : undefined,
    description: row.description,
    fields_truncated: true,
  };
}

/** People fields are reduced to these keys; people arrays are capped. */
const PERSON_FIELDS = ['id', 'username', 'name'] as const;
const MAX_PEOPLE = 20;
const NOTE_FIELDS = ['id', 'body', 'author', 'system', 'created_at', 'updated_at', 'noteable_iid'];

/**
 * GitLab's own bound on a note's text: a trusted read keeps a note whole up
 * to it (the mention pass checks the whole comment for a mention).
 */
const MAX_NOTE_BODY = 1_000_000;

/**
 * One note of a discussion: bounded text (`unbounded`: up to GitLab's own
 * note bound), its author, its visibility (GitLab sends `internal` and its
 * older name `confidential` with every note) and a diff comment's place.
 */
function discussionNote(note: unknown, unbounded = false): unknown {
  if (note === null || typeof note !== 'object' || Array.isArray(note)) return note;
  const entry = note as Record<string, unknown>;
  const out = pick(entry, [
    'id',
    'system',
    'internal',
    'confidential',
    'resolvable',
    'resolved',
    'created_at',
    'updated_at',
  ]);
  if (typeof entry.body === 'string') {
    const { text, truncated } = truncateText(
      entry.body,
      unbounded ? MAX_NOTE_BODY : MAX_TEXT_FIELD,
    );
    out.body = text;
    if (truncated) out.body_truncated = true;
  }
  if (typeof entry.author === 'object' && entry.author !== null)
    out.author = pick(entry.author as Record<string, unknown>, PERSON_FIELDS);
  if (typeof entry.position === 'object' && entry.position !== null)
    out.position = pick(entry.position as Record<string, unknown>, [
      'new_path',
      'new_line',
      'old_path',
      'old_line',
    ]);
  return out;
}

function boundEntry(
  operation: GitlabTransportOperationName,
  entry: unknown,
  scope?: string,
  headPipeline = false,
  unbounded = false,
): unknown {
  if (entry === null || typeof entry !== 'object' || Array.isArray(entry)) return entry;
  const bounded: Record<string, unknown> = { ...(entry as Record<string, unknown>) };
  for (const field of ['description', 'body', 'message', 'data', 'diff', 'patch']) {
    if (typeof bounded[field] === 'string') {
      const limit = field === 'diff' || field === 'patch' ? MAX_PATCH_BYTES : MAX_TEXT_FIELD;
      const { text, truncated } = truncateText(bounded[field] as string, limit);
      bounded[field] = text;
      if (truncated) bounded[`${field}_truncated`] = true;
    }
  }
  if (typeof bounded.author === 'object' && bounded.author !== null) {
    bounded.author = pick(bounded.author as Record<string, unknown>, PERSON_FIELDS);
  }
  for (const field of ['assignees', 'reviewers']) {
    const people = bounded[field];
    if (!Array.isArray(people)) continue;
    bounded[field] = people
      .slice(0, MAX_PEOPLE)
      .map((person: unknown) =>
        typeof person === 'object' && person !== null && !Array.isArray(person)
          ? pick(person as Record<string, unknown>, PERSON_FIELDS)
          : person,
      );
    if (people.length > MAX_PEOPLE) bounded[`${field}_truncated`] = true;
  }
  if (typeof bounded.milestone === 'object' && bounded.milestone !== null) {
    bounded.milestone = pick(bounded.milestone as Record<string, unknown>, ['id', 'title']);
  }
  if (operation === 'get_repository_file') return normalizeRepositoryFile(bounded);
  switch (operation) {
    case 'get_current_user':
      return pick(bounded, ['id', 'username', 'name', 'email', 'commit_email', 'public_email']);
    case 'get_project':
    case 'list_projects':
      return pick(bounded, PROJECT_FIELDS);
    case 'search':
      switch (scope) {
        case 'projects':
          return pick(bounded, PROJECT_FIELDS);
        case 'issues':
          return pick(bounded, ISSUE_FIELDS);
        case 'merge_requests':
          return pick(bounded, MR_FIELDS);
        case 'blobs':
          return pick(bounded, [
            'project_id',
            'path',
            'filename',
            'ref',
            'startline',
            'data',
            'withheld',
          ]);
        case 'commits':
          return pick(bounded, [
            'id',
            'short_id',
            'project_id',
            'title',
            'author_name',
            'created_at',
            'web_url',
          ]);
        default:
          return bounded;
      }
    case 'list_branches':
    case 'list_tags': {
      const out = pick(
        bounded,
        operation === 'list_tags'
          ? ['name', 'message', 'created_at']
          : ['name', 'default', 'protected', 'merged', 'web_url'],
      );
      if (typeof bounded.commit === 'object' && bounded.commit !== null) {
        out.commit = pick(bounded.commit as Record<string, unknown>, [
          'id',
          'short_id',
          'title',
          'committed_date',
        ]);
      }
      return out;
    }
    case 'list_merge_requests':
    case 'get_merge_request': {
      const row = pick(bounded, MR_FIELDS);
      // A trusted read of one merge request also names its head pipeline (the
      // status message reads it); the model's answer stays without it.
      const head = bounded.head_pipeline;
      if (
        headPipeline &&
        operation === 'get_merge_request' &&
        typeof head === 'object' &&
        head !== null
      )
        row.head_pipeline = pick(head as Record<string, unknown>, [
          'id',
          'sha',
          'status',
          'web_url',
        ]);
      if (row.description_truncated === true)
        row.publication_footer = publicationFooter((entry as Record<string, unknown>).description);
      return row;
    }
    case 'create_merge_request':
    case 'update_merge_request':
    case 'set_merge_request_state':
    case 'mark_merge_request_ready':
    case 'mark_merge_request_draft':
      return pick(bounded, MR_FIELDS);
    case 'upload_project_file':
      return normalizeUpload(bounded);
    case 'get_merge_request_diffs':
      return pick(bounded, [
        'old_path',
        'new_path',
        'a_mode',
        'b_mode',
        'diff',
        'new_file',
        'renamed_file',
        'deleted_file',
        'diff_withheld',
      ]);
    case 'get_merge_request_commits':
      return pick(bounded, [
        'id',
        'short_id',
        'title',
        'message',
        'author_name',
        'created_at',
        'committed_date',
      ]);
    case 'get_merge_request_notes':
    case 'get_issue_notes':
      return pick(bounded, NOTE_FIELDS);
    case 'get_merge_request_discussions': {
      const notes = Array.isArray(bounded.notes) ? (bounded.notes as unknown[]) : [];
      return {
        id: bounded.id,
        individual_note: bounded.individual_note,
        notes: (unbounded ? notes : notes.slice(0, MAX_COLLECTION_ITEMS)).map((note) =>
          discussionNote(note, unbounded),
        ),
        ...(!unbounded && notes.length > MAX_COLLECTION_ITEMS ? { notes_truncated: true } : {}),
      };
    }
    case 'list_todos':
      return {
        ...pick(bounded, ['id', 'action_name', 'target_type', 'target_url', 'state']),
        ...(typeof bounded.author === 'object' && bounded.author !== null
          ? { author: pick(bounded.author as Record<string, unknown>, ['id', 'username']) }
          : {}),
        ...(typeof bounded.project === 'object' && bounded.project !== null
          ? { project: pick(bounded.project as Record<string, unknown>, ['id']) }
          : {}),
        ...(typeof bounded.target === 'object' && bounded.target !== null
          ? { target: pick(bounded.target as Record<string, unknown>, ['id', 'iid', 'project_id']) }
          : {}),
      };
    case 'mark_todo_done':
      return pick(bounded, ['id', 'state']);
    case 'get_project_member':
      return pick(bounded, ['id', 'username', 'access_level', 'state', 'membership_state']);
    case 'reply_to_merge_request_discussion':
      return pick(bounded, ['id', 'noteable_iid', 'created_at']);
    case 'create_merge_request_comment':
      return pick(bounded, ['id', 'web_url']);
    case 'list_pipelines':
    case 'get_merge_request_pipelines':
      return pick(bounded, ['id', 'sha', 'ref', 'status', 'web_url', 'created_at', 'updated_at']);
    case 'get_pipeline':
      return pick(bounded, [
        'id',
        'sha',
        'ref',
        'status',
        'web_url',
        'created_at',
        'updated_at',
        'duration',
        'coverage',
      ]);
    case 'get_failed_pipeline_triggers':
      return pick(bounded, ['id', 'status']);
    case 'get_pipeline_jobs':
      return pick(bounded, [
        'id',
        'name',
        'stage',
        'status',
        'allow_failure',
        'web_url',
        'created_at',
        'started_at',
        'finished_at',
      ]);
    case 'get_job':
      return pick(bounded, [
        'id',
        'name',
        'stage',
        'status',
        'ref',
        'allow_failure',
        'failure_reason',
        'web_url',
        'created_at',
        'started_at',
        'finished_at',
        'duration',
      ]);
    case 'list_repository_tree':
      return pick(bounded, ['id', 'name', 'type', 'path', 'mode']);
    case 'list_commits':
      return pick(bounded, ['id', 'short_id', 'title', 'author_name', 'committed_date', 'web_url']);
    case 'list_deployments':
      return normalizeDeployment(bounded);
    case 'get_commit':
      return pick(bounded, [
        'id',
        'short_id',
        'title',
        'message',
        'author_name',
        'author_email',
        'created_at',
        'parent_ids',
        'web_url',
      ]);
    case 'get_issue':
    case 'list_issues':
      return pick(bounded, ISSUE_FIELDS);
    default:
      return bounded;
  }
}

/** GitLab's project upload path: `/uploads/<secret>/<file name>`. */
const UPLOAD_URL = /^\/uploads\/[0-9a-f]{10,64}\/[A-Za-z0-9._-]{1,255}$/;
/** An image or link to that path, as GitLab renders it for a description. */
const UPLOAD_MARKDOWN = /^!?\[[^[\]\n]{0,255}\]\(([^()\s]+)\)$/;
/** An absolute path on the instance (`/-/project/<id>/uploads/...` or `/<group>/<name>/uploads/...`). */
const UPLOAD_FULL_PATH = /^(?:\/[A-Za-z0-9_.-]+)+$/;

/**
 * The upload's `markdown`, `url` and `full_path`, each in the shape GitLab
 * answers: the Markdown links exactly the URL, and the full path ends in it.
 * The publish step embeds the Markdown in a description, so anything else
 * is an invalid response.
 */
function normalizeUpload(entry: Record<string, unknown>): Record<string, unknown> {
  const { markdown, url, full_path: fullPath } = entry;
  if (typeof url !== 'string' || !UPLOAD_URL.test(url))
    throw new Error('GitLab answered the upload without a valid url');
  if (typeof markdown !== 'string' || UPLOAD_MARKDOWN.exec(markdown)?.[1] !== url)
    throw new Error('GitLab answered the upload without Markdown for its url');
  if (
    typeof fullPath !== 'string' ||
    fullPath.length > 1024 ||
    !UPLOAD_FULL_PATH.test(fullPath) ||
    !fullPath.endsWith(url) ||
    fullPath.split('/').some((segment) => segment === '.' || segment === '..')
  )
    throw new Error('GitLab answered the upload without a valid full_path');
  return { markdown, url, full_path: fullPath };
}

function normalizeDeployment(entry: Record<string, unknown>): Record<string, unknown> {
  const out = pick(entry, ['id', 'iid', 'ref', 'sha', 'status', 'created_at', 'updated_at']);
  const record = (value: unknown): Record<string, unknown> | null =>
    typeof value === 'object' && value !== null && !Array.isArray(value)
      ? (value as Record<string, unknown>)
      : null;
  const user = record(entry.user);
  if (user !== null) out.user = pick(user, PERSON_FIELDS);
  const environment = record(entry.environment);
  if (environment !== null) out.environment = pick(environment, ['name']);
  const job = record(entry.deployable);
  if (job !== null) {
    const deployable = pick(job, ['id', 'status', 'finished_at', 'web_url']);
    const pipeline = record(job.pipeline);
    if (pipeline !== null) deployable.pipeline = pick(pipeline, ['id']);
    out.deployable = deployable;
  }
  return out;
}

const REPOSITORY_FILE_FIELDS = [
  'file_path',
  'file_name',
  'size',
  'ref',
  'blob_id',
  'commit_id',
  'last_commit_id',
] as const;

/** Decoded-file report fields the tool runtime sets beside `content`. */
const DECODED_FILE_FIELDS = ['content_note', 'binary', 'content_truncated'] as const;

function decodeRepositoryFileContent(encoding: unknown, content: unknown): Record<string, unknown> {
  if (encoding !== 'base64' || typeof content !== 'string') {
    return {
      content: null,
      content_note: 'repository file content is not base64 text in this response',
    };
  }
  const decoded = Buffer.from(content.replace(/\s+/g, ''), 'base64');
  if (decoded.length > MAX_MODEL_BYTES) {
    return {
      content: null,
      content_note: `file exceeds the ${MAX_MODEL_BYTES}-byte bound and is reported without content`,
      content_truncated: true,
    };
  }
  const binary = {
    content: null,
    content_note: 'binary file content is not returned as text',
    binary: true,
  };
  const sample = decoded.subarray(0, 8000);
  let nonText = 0;
  for (const byte of sample) {
    if (byte === 0) return binary;
    if (byte < 9 || (byte > 13 && byte < 32 && byte !== 27)) nonText += 1;
  }
  if (sample.length > 0 && nonText / sample.length > 0.3) return binary;
  return { encoding: 'text', content: decoded.toString('utf8') };
}

/**
 * Decodes a `get_repository_file` payload in the credential-owning tool
 * runtime, before its redaction: GitLab sends the content base64-encoded,
 * and a credential inside an encoded file would pass redaction unseen and
 * reach the model once decoded later. The result is the payload with
 * `encoding: 'text'` and the decoded `content`, or `content: null` with a
 * `content_note` and `binary` or `content_truncated` when the file is binary,
 * larger than the model bound, or larger than the runtime's capture bound
 * (`captureBound`, when the capture was cut). Output that is not a JSON
 * object passes unchanged; {@link normalizeGitlabOutput} reports it.
 */
export function decodeRepositoryFileOutput(output: string, captureBound?: number): string {
  if (captureBound !== undefined) {
    return JSON.stringify({
      content: null,
      content_note: `file exceeds the ${captureBound}-byte capture bound of the tool runtime and is reported without content`,
      content_truncated: true,
    });
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(output);
  } catch {
    return output;
  }
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) return output;
  const { content, encoding, ...rest } = parsed as Record<string, unknown>;
  return JSON.stringify({ ...rest, ...decodeRepositoryFileContent(encoding, content) });
}

/**
 * Bounds a file the tool runtime decoded ({@link decodeRepositoryFileOutput}).
 * Content the runtime did not decode is withheld, never decoded here, so it
 * cannot bypass the runtime's redaction.
 */
function normalizeRepositoryFile(entry: Record<string, unknown>): unknown {
  const out = pick(entry, REPOSITORY_FILE_FIELDS);
  if (entry.encoding === 'text' && typeof entry.content === 'string') {
    const { text, truncated } = truncateText(entry.content);
    return {
      ...out,
      encoding: 'text',
      content: text,
      ...(truncated ? { content_truncated: true } : {}),
    };
  }
  if (entry.content === null && typeof entry.content_note === 'string') {
    return { ...out, content: null, ...pick(entry, DECODED_FILE_FIELDS) };
  }
  return {
    ...out,
    content: null,
    content_note: 'repository file content was not decoded by the tool runtime',
  };
}

/** Renders the normalized envelope as compact model text. */
export function renderGitlabResultText(result: GitlabNormalizedResult): string {
  const header = `${result.ok ? 'ok' : 'failed'} (${result.operation} @ ${result.project})`;
  if (!result.ok) {
    return `${header}: [${result.errorCategory ?? 'upstream'}] ${result.error ?? 'request failed'}`;
  }
  if (result.operation === 'get_job_trace') return renderTraceText(header, result);
  const json = JSON.stringify(result.data);
  const body = json.slice(0, MAX_MODEL_BYTES);
  const truncated =
    result.truncated || json.length > MAX_MODEL_BYTES
      ? '\n[truncated: bounded to the model output limit with explicit markers]'
      : '';
  const warnings =
    result.warnings.length > 0 ? `\n[warnings: ${result.warnings.join(' | ').slice(0, 500)}]` : '';
  return `${header}:\n${body}${truncated}${warnings}`;
}

/**
 * A trace renders as its byte report followed by the cleaned log lines
 * verbatim (not a JSON string), so the model reads it as a log.
 */
function renderTraceText(header: string, result: GitlabNormalizedResult): string {
  const trace = result.data as GitlabTraceData;
  const report = `part: ${trace.part}, total_bytes: ${trace.total_bytes}, returned_bytes: ${trace.returned_bytes}, truncated: ${trace.truncated}`;
  const warnings =
    result.warnings.length > 0 ? `\n[warnings: ${result.warnings.join(' | ').slice(0, 500)}]` : '';
  return `${header}:\n${report}${warnings}\n--- trace ${trace.part} ---\n${trace.text}\n--- end of returned trace ---`;
}
