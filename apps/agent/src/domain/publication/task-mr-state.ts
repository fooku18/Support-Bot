import type { StageLogger } from '../../infrastructure/logger.js';
import {
  MERGE_REQUEST_STATE_CHANGES,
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
  /**
   * `CODING_MR_STATUS=on`: after a reopen confirmed the task merge request
   * open (also one found open), its status record opens again. A failure
   * throws.
   */
  reopened?(mr: { host: string; projectId: number; mrIid: number }): Promise<void>;
}

export class TaskMrStateRefusal extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'TaskMrStateRefusal';
  }
}

const WORDS: Record<
  MergeRequestStateEvent,
  { did: string; done: string; already: string; after: string }
> = {
  close: {
    did: 'Closed',
    done: 'closed',
    already: 'closed',
    after:
      'publish refuses it until it is reopened; its pipeline watch ends with its next check, and the sandbox closes once no task merge request of this thread is open',
  },
  reopen: {
    did: 'Reopened',
    done: 'reopened',
    already: 'open',
    after: 'publish updates it again; no pipeline watch runs until the next publish',
  },
};

const message = (error: unknown) =>
  (error instanceof Error ? error.message : String(error)).slice(0, 300);

const failure = (result: GitlabNormalizedResult) =>
  `[${result.errorCategory ?? 'upstream'}] ${result.error ?? 'request failed'}`;

type Target = { slug: string; intent: PublicationIntent | null };

function matches(target: Target, project: string): boolean {
  const wanted = project.trim();
  return (
    target.slug === wanted ||
    (target.intent !== null &&
      (String(target.intent.projectId) === wanted ||
        target.intent.canonicalPath.toLowerCase() === wanted.toLowerCase()))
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
  const { from, to } = MERGE_REQUEST_STATE_CHANGES[event];
  const words = WORDS[event];
  /** A confirmed open merge request's status record opens again: a later merge shows. */
  const opened = async (line: string) => {
    if (event !== 'reopen' || !options.reopened) return line;
    try {
      await options.reopened({ host: intent.host, projectId: intent.projectId, mrIid: iid });
      return line;
    } catch (error) {
      log('status-unrecorded');
      return `${line} Its status message was not updated (${message(error)}); reopen_merge_request again updates it.`;
    }
  };
  if (before.state === to) {
    log('unchanged');
    return opened(`The ${what}${url} is already ${words.already}.`);
  }
  if (before.state === 'merged') {
    log('merged');
    return `The ${what}${url} is merged; it stays as it is.`;
  }
  if (before.state !== from) {
    log(`state-${before.state.slice(0, 20)}`);
    return `The ${what}${url} is ${before.state.slice(0, 20)}; nothing was changed.`;
  }
  const change = validateGitlabOperation('set_merge_request_state', {
    project: String(intent.projectId),
    merge_request_iid: iid,
    state_event: event,
    task: options.workspaceId,
    expected_target_branch: intent.targetBranch,
  });
  let answer: GitlabNormalizedResult | null = null;
  try {
    answer = await options.gitlab(change);
  } catch (error) {
    if (error instanceof GitlabNotSentError) {
      log('refused');
      return `Not ${words.done}: the ${what}${url} was left as it is (${message(error)}).`;
    }
  }
  if (answer !== null && !answer.ok && answer.uncertain !== true) {
    log('failed');
    return `Not ${words.done}: GitLab refused it for the ${what}${url}: ${failure(answer)}.`;
  }
  const state =
    answer?.ok === true ? (answer.data as { state?: unknown } | undefined)?.state : undefined;
  const after = state === to ? { state } : await readState(options, intent, iid);
  if ('state' in after && after.state === to) {
    log(to);
    return opened(`${words.did} the ${what}${url}: ${words.after}.`);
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
