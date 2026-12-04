import type { StageLogger } from '../../infrastructure/logger.js';
import {
  validateGitlabOperation,
  type MergeRequestStateEvent,
} from '../../integrations/gitlab/gitlab-operations.js';
import type { GitlabNormalizedResult } from '../../integrations/gitlab/gitlab-rest-adapter.js';
import type { TrustedGitlab } from './checkouts.js';
import { GitlabNotSentError } from './publish-project.js';
import { listIntents, type PublicationIntent } from './publisher.js';

export interface TaskMrStateOptions {
  storageDir: string;
  workspaceId: string;
  gitlabHost: string;
  gitlab: TrustedGitlab;
  log: StageLogger;
}

export class TaskMrStateRefusal extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'TaskMrStateRefusal';
  }
}

const TARGET: Record<MergeRequestStateEvent, string> = { close: 'closed', reopen: 'opened' };
const DONE: Record<MergeRequestStateEvent, string> = { close: 'Closed', reopen: 'Reopened' };
const AFTER: Record<MergeRequestStateEvent, string> = {
  close:
    'publish refuses it until it is reopened; its pipeline watch ends with its next check, and the sandbox closes once no task merge request of this thread is open',
  reopen: 'publish updates it again; no pipeline watch runs until the next publish',
};

const message = (error: unknown) =>
  (error instanceof Error ? error.message : String(error)).slice(0, 300);

const failure = (result: GitlabNormalizedResult) =>
  `[${result.errorCategory ?? 'upstream'}] ${result.error ?? 'request failed'}`;

type Target = { slug: string; intent: PublicationIntent | null };

function matches(target: Target, project: string): boolean {
  const wanted = project.trim().toLowerCase();
  return (
    target.slug.toLowerCase() === wanted ||
    (target.intent !== null &&
      (String(target.intent.projectId) === wanted ||
        target.intent.canonicalPath.toLowerCase() === wanted))
  );
}

function targetsOf(options: TaskMrStateOptions, project: string | number | undefined): Target[] {
  const all = listIntents(options.storageDir, options.workspaceId);
  if (all.length === 0)
    throw new TaskMrStateRefusal(
      'Refused: this thread has no task merge request; only the merge requests publish opened in this thread can be closed or reopened, any other one is for a person to change on GitLab.',
    );
  if (project === undefined) return all;
  const chosen = all.filter((target) => matches(target, String(project)));
  if (chosen.length === 0)
    throw new TaskMrStateRefusal(
      `Refused: ${String(project).slice(0, 200)} has no task merge request in this thread; its task merge requests are in ${all
        .map(({ slug, intent }) => intent?.canonicalPath ?? slug)
        .join(', ')}. Any other merge request is for a person to change on GitLab.`,
    );
  return chosen;
}

async function readState(
  options: TaskMrStateOptions,
  intent: PublicationIntent,
  iid: number,
): Promise<{ state: string } | { error: string }> {
  let result: GitlabNormalizedResult;
  try {
    result = await options.gitlab(
      validateGitlabOperation('get_merge_request', {
        project: String(intent.projectId),
        merge_request_iid: iid,
      }),
    );
  } catch (error) {
    return { error: message(error) };
  }
  if (!result.ok) return { error: failure(result) };
  const mr = (result.data ?? {}) as { iid?: unknown; project_id?: unknown; state?: unknown };
  if (mr.iid !== iid || mr.project_id !== intent.projectId)
    return { error: 'GitLab answered another merge request' };
  return { state: typeof mr.state === 'string' ? mr.state : 'unknown' };
}

async function changeOne(
  options: TaskMrStateOptions,
  event: MergeRequestStateEvent,
  { slug, intent }: Target,
): Promise<string> {
  if (intent === null) return `The publication record ${slug} is unreadable; left as it is.`;
  if (intent.mrIid === null)
    return `${intent.canonicalPath} has no task merge request yet (publication ${intent.state}).`;
  const iid = intent.mrIid;
  const what = `task merge request !${iid} of ${intent.canonicalPath}`;
  const url = intent.mrUrl ? ` (${intent.mrUrl})` : '';
  if (intent.host !== options.gitlabHost.trim().toLowerCase())
    return `The ${what} was published through another GitLab instance (${intent.host}); left as it is.`;
  const log = (outcome: string) =>
    options.log.info(
      `task MR state workspace=${options.workspaceId.slice(0, 16)} project=${intent.projectId} mr=${iid} event=${event} outcome=${outcome}`,
    );
  const before = await readState(options, intent, iid);
  if ('error' in before) {
    log('unread');
    return `The ${what} could not be read: ${before.error}; nothing was changed.`;
  }
  if (before.state === TARGET[event]) {
    log('unchanged');
    return `The ${what}${url} is already ${event === 'close' ? 'closed' : 'open'}.`;
  }
  if (before.state === 'merged') {
    log('merged');
    return `The ${what}${url} is merged; it stays as it is.`;
  }
  if (before.state !== (event === 'close' ? 'opened' : 'closed')) {
    log(`state-${before.state.slice(0, 20)}`);
    return `The ${what}${url} is ${before.state.slice(0, 20)}; nothing was changed.`;
  }
  let answer: GitlabNormalizedResult | null = null;
  try {
    answer = await options.gitlab(
      validateGitlabOperation('set_merge_request_state', {
        project: String(intent.projectId),
        merge_request_iid: iid,
        state_event: event,
        task: options.workspaceId,
        expected_target_branch: intent.targetBranch,
      }),
    );
  } catch (error) {
    if (error instanceof GitlabNotSentError) {
      log('refused');
      return `Not ${DONE[event].toLowerCase()}: the ${what}${url} was left as it is (${message(error)}).`;
    }
  }
  if (answer !== null && !answer.ok && answer.uncertain !== true) {
    log('failed');
    return `Not ${DONE[event].toLowerCase()}: GitLab refused it for the ${what}${url}: ${failure(answer)}.`;
  }
  const state =
    answer?.ok === true ? (answer.data as { state?: unknown } | undefined)?.state : undefined;
  const after = state === TARGET[event] ? { state } : await readState(options, intent, iid);
  if ('state' in after && after.state === TARGET[event]) {
    log(TARGET[event]);
    return `${DONE[event]} the ${what}${url}: ${AFTER[event]}.`;
  }
  log('unconfirmed');
  return `The outcome for the ${what}${url} is unconfirmed: do not try again; a person has to check it on GitLab.`;
}

export async function changeTaskMrState(
  options: TaskMrStateOptions,
  event: MergeRequestStateEvent,
  project?: string | number,
): Promise<string> {
  const lines: string[] = [];
  for (const target of targetsOf(options, project))
    lines.push(await changeOne(options, event, target));
  return lines.join('\n');
}
