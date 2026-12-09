/**
 * The status message of a task merge request (`CODING_MR_STATUS=on`): one
 * text per merge request, edited in place in the thread.
 */
export type MergeRequestState = 'open' | 'merged' | 'closed';

/** What the status message shows; null while not read yet. */
export interface MergeRequestInputs {
  status: MergeRequestState;
  draft: boolean | null;
  pipelineStatus: string | null;
  userNotesCount: number | null;
  /** The pipeline watch's last line (its end), kept in the message. */
  watchText: string | null;
}

/** The longest status text the adapter takes. */
export const MR_STATUS_CHARS = 3000;

const PIPELINE: Record<string, string> = {
  success: 'passed',
  manual: 'waiting for a manual job',
  waiting_for_resource: 'waiting for a resource',
  preparing: 'preparing',
  scheduled: 'scheduled',
};

/**
 * Text from outside (GitLab's job names, pipeline states, the watch's end)
 * as literal Slack mrkdwn: `<…>` never becomes a link or a mention. An
 * entity already escaped (an open item's label) stays as it is; it shows
 * its character, never markup.
 */
function literal(value: string): string {
  return value
    .replace(/&(?!(?:amp|lt|gt);)/g, '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;');
}

/**
 * The merge request's link: the URL the publication or GitLab confirmed,
 * on its own, so no other text joins it.
 */
function link(mr: { mrIid: number; mrUrl: string }): string {
  return `!${mr.mrIid} (${literal(mr.mrUrl)})`;
}

function stateText(inputs: MergeRequestInputs): string {
  if (inputs.status !== 'open') return inputs.status;
  if (inputs.draft === true) return 'draft';
  if (inputs.draft === false) return 'ready for review';
  return 'open';
}

/** The status message's text from what the agent read last. */
export function mrStatusText(
  mr: { mrIid: number; mrUrl: string },
  inputs: MergeRequestInputs,
): string {
  const parts = [stateText(inputs)];
  if (inputs.pipelineStatus !== null)
    parts.push(`pipeline ${PIPELINE[inputs.pipelineStatus] ?? literal(inputs.pipelineStatus)}`);
  if (inputs.userNotesCount !== null)
    parts.push(`${inputs.userNotesCount} ${inputs.userNotesCount === 1 ? 'comment' : 'comments'}`);
  const head = `Task merge request ${link(mr)}: ${parts.join(', ')}.`;
  const text = inputs.watchText ? `${head}\n${literal(inputs.watchText)}` : head;
  return text.length <= MR_STATUS_CHARS ? text : `${text.slice(0, MR_STATUS_CHARS - 1)}…`;
}

/** The one message at a merge or a close. */
export function mrEndedText(mr: { mrIid: number; mrUrl: string }, state: 'merged' | 'closed') {
  return `Task merge request ${link(mr)} was ${state}.`;
}
