export const RUN_STATUS_START = 'Thinking…';

const JIRA_KEY = /^[A-Z][A-Z0-9]{0,19}-\d{1,9}$/;

function field(args: unknown, name: string) {
  return args && typeof args === 'object' ? (args as Record<string, unknown>)[name] : undefined;
}

function iid(args: unknown, name: string) {
  const value = field(args, name);
  return Number.isInteger(value) && (value as number) > 0 ? String(value) : undefined;
}

/** Sandbox mode's steps (the sandbox's own start reports "Starting the sandbox (up to 2 min)…"). */
const SANDBOX_STATUS: Record<string, string> = {
  exec: 'Running a command in the sandbox…',
  verify: 'Running checks in the sandbox…',
  ci_job: 'Checking CI jobs in the sandbox…',
  acceptance: 'Running the acceptance case in the sandbox…',
  route_to_coding: 'Handing the request to the planning model…',
  start_process: 'Starting a process in the sandbox…',
  process_logs: 'Checking a process in the sandbox…',
  stop_process: 'Stopping a process in the sandbox…',
  wait_for_port: 'Waiting for a server in the sandbox…',
  compose_up: 'Starting a Compose stack in the sandbox…',
  compose_down: 'Stopping a Compose stack in the sandbox…',
  screenshot: 'Taking a screenshot…',
  record_video: 'Recording a video…',
  provide_git_dependency: 'Providing a repository to the sandbox…',
  publish: 'Publishing the merge request…',
  mastra_workspace_write_file: 'Editing files…',
  mastra_workspace_edit_file: 'Editing files…',
  mastra_workspace_mkdir: 'Editing files…',
  mastra_workspace_delete: 'Editing files…',
};

const WORKSPACE_STATUS: Record<string, string> = {
  mastra_workspace_read_file: 'Reading the code…',
  mastra_workspace_list_files: 'Reading the code…',
  mastra_workspace_file_stat: 'Reading the code…',
  mastra_workspace_grep: 'Searching the code…',
  find_references: 'Searching the code…',
};

export function toolStatus(toolName: string, args: unknown): string | undefined {
  if (['ask_user', 'propose_plan', 'offer_change'].includes(toolName)) return undefined;
  const sandbox = SANDBOX_STATUS[toolName];
  if (sandbox !== undefined) return sandbox;
  const workspace = WORKSPACE_STATUS[toolName];
  if (workspace !== undefined) return workspace;
  if (toolName.includes('merge_request')) {
    const mr = iid(args, 'merge_request_iid');
    return mr ? `Reading merge request !${mr}…` : 'Looking at merge requests…';
  }
  if (/pipeline|_job/.test(toolName)) return 'Checking GitLab pipelines…';
  if (toolName.includes('issue') && !/jira/i.test(toolName)) {
    const issue = iid(args, 'issue_iid');
    return issue ? `Reading GitLab issue #${issue}…` : 'Looking at GitLab issues…';
  }
  if (/repository|commit|branch|project|deployment/.test(toolName) || toolName === 'search')
    return 'Searching GitLab…';
  if (/jira/i.test(toolName)) {
    const key = field(args, 'issueKey');
    return typeof key === 'string' && JIRA_KEY.test(key) ? `Reading ${key}…` : 'Searching Jira…';
  }
  if (/confluence/i.test(toolName)) return 'Reading Confluence…';
  if (toolName.startsWith('datadog_')) return 'Checking Datadog…';
  if (toolName.startsWith('cloudflare_')) return 'Checking Cloudflare…';
  if (toolName === 'slack_search_messages') return 'Searching Slack…';
  if (toolName.startsWith('slack_')) return 'Reading Slack…';
  if (toolName === 'web_search') return 'Searching the web…';
  if (toolName === 'web_fetch') return 'Reading a web page…';
  return 'Working…';
}

/**
 * The lines of a segment that may post the status message. Later lines only
 * edit a shown message, so a line that arrives after the presentation's
 * cleanup never leaves a fresh message behind.
 */
export const RUN_STATUS_POSTING_LINES = 8;

/**
 * A segment's status line: at most one send in flight, one replaceable
 * pending line and one timer. Lines are throttled to one per `intervalMs`,
 * the latest line goes out when the interval ends, and nothing is capped.
 * An aborted `signal` closes the status.
 */
export function createRunStatus(
  send: (text: string, editOnly: boolean) => Promise<unknown>,
  { intervalMs = 3000, signal }: { intervalMs?: number; signal?: AbortSignal } = {},
) {
  let closed = false;
  let last: string | undefined;
  let at = -Infinity;
  let sent = 0;
  let pending: string | undefined;
  let urgent = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let inFlight: Promise<void> | undefined;

  function pump() {
    if (closed || inFlight || pending === undefined) return;
    if (pending === last) {
      pending = undefined;
      urgent = false;
      return;
    }
    const wait = urgent ? 0 : at + intervalMs - Date.now();
    if (wait > 0) {
      if (!timer) {
        timer = setTimeout(() => {
          timer = undefined;
          pump();
        }, wait);
        timer.unref?.();
      }
      return;
    }
    clearTimeout(timer);
    timer = undefined;
    const text = pending;
    pending = undefined;
    urgent = false;
    last = text;
    at = Date.now();
    sent += 1;
    const editOnly = sent > RUN_STATUS_POSTING_LINES;
    // Never rejects: a failed line is dropped and may be sent again.
    inFlight = Promise.resolve()
      .then(() => send(text, editOnly))
      .then(
        () => undefined,
        () => {
          if (last === text) last = undefined;
        },
      )
      .finally(() => {
        inFlight = undefined;
        pump();
      });
  }

  function close(): Promise<void> {
    closed = true;
    clearTimeout(timer);
    timer = undefined;
    pending = undefined;
    return inFlight ?? Promise.resolve();
  }

  if (signal?.aborted) void close();
  else signal?.addEventListener('abort', () => void close(), { once: true });

  return {
    /** `urgent` skips the interval: a long wait (a sandbox start) right after a tool's line. */
    report(text: string | undefined, isUrgent = false) {
      if (closed || !text) return;
      pending = text;
      urgent ||= isUrgent;
      pump();
    },
    /** Stops the line; resolves (never rejects) once the send in flight ends. */
    close,
  };
}
