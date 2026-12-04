import { describe, expect, it } from 'vitest';
import { createRunStatus, toolStatus } from '../../src/domain/delivery/run-status.js';
import { runNativeSegment } from '../../src/mastra/runtime/segment.js';

describe('run status lines', () => {
  it.each([
    ['get_merge_request', { merge_request_iid: 123 }, 'Reading merge request !123…'],
    ['get_merge_request_diffs', { merge_request_iid: '<!here>' }, 'Looking at merge requests…'],
    ['list_pipelines', {}, 'Checking GitLab pipelines…'],
    ['get_job_trace', {}, 'Checking GitLab pipelines…'],
    ['get_issue', { issue_iid: 7 }, 'Reading GitLab issue #7…'],
    ['get_repository_file', {}, 'Searching GitLab…'],
    ['search', {}, 'Searching GitLab…'],
    ['getJiraIssue', { issueKey: 'SHOP-42' }, 'Reading SHOP-42…'],
    ['getJiraIssue', { issueKey: '<@U1>' }, 'Searching Jira…'],
    ['searchJiraIssuesUsingJql', {}, 'Searching Jira…'],
    ['getConfluencePage', {}, 'Reading Confluence…'],
    ['datadog_call', {}, 'Checking Datadog…'],
    ['cloudflare_graphql', {}, 'Checking Cloudflare…'],
    ['slack_search_messages', {}, 'Searching Slack…'],
    ['slack_read_message', {}, 'Reading Slack…'],
    ['web_search', {}, 'Searching the web…'],
    ['web_fetch', {}, 'Reading a web page…'],
    ['something_new', {}, 'Working…'],
  ])('%s %j reads %s', (name, args, line) => {
    expect(toolStatus(name, args)).toBe(line);
  });

  it('shows nothing for a question to the user', () => {
    expect(toolStatus('ask_user', {})).toBeUndefined();
    expect(toolStatus('propose_plan', {})).toBeUndefined();
  });

  it.each([
    ['exec', 'Running a command in the sandbox…'],
    ['verify', 'Running checks in the sandbox…'],
    ['start_process', 'Starting a process in the sandbox…'],
    ['process_logs', 'Checking a process in the sandbox…'],
    ['stop_process', 'Stopping a process in the sandbox…'],
    ['wait_for_port', 'Waiting for a server in the sandbox…'],
    ['compose_up', 'Starting a Compose stack in the sandbox…'],
    ['compose_down', 'Stopping a Compose stack in the sandbox…'],
    ['screenshot', 'Taking a screenshot…'],
    ['record_video', 'Recording a video…'],
    ['provide_git_dependency', 'Providing a repository to the sandbox…'],
    ['publish', 'Publishing the merge request…'],
    ['mastra_workspace_write_file', 'Editing files…'],
    ['mastra_workspace_edit_file', 'Editing files…'],
    ['clone_repository', 'Searching GitLab…'],
    ['mastra_workspace_read_file', 'Reading the code…'],
    ['mastra_workspace_list_files', 'Reading the code…'],
    ['mastra_workspace_file_stat', 'Reading the code…'],
    ['mastra_workspace_grep', 'Searching the code…'],
  ])('sandbox step %s reads %s', (name, line) => {
    expect(toolStatus(name, {})).toBe(line);
  });

  it('shows the sandbox start right after a tool’s line (urgent skips the interval only)', async () => {
    const sent: string[] = [];
    const status = createRunStatus(async (text) => void sent.push(text), {
      intervalMs: 3000,
      now: () => 0,
    });
    status.report('Running a command in the sandbox…');
    status.report('Working…');
    status.report('Starting the sandbox (up to 2 min)…', true);
    status.report('Starting the sandbox (up to 2 min)…', true);
    await status.settled();
    expect(sent).toEqual([
      'Running a command in the sandbox…',
      'Starting the sandbox (up to 2 min)…',
    ]);
  });

  it('throttles, skips repeats, caps the count and survives a failed send', async () => {
    let clock = 0;
    const sent: string[] = [];
    const status = createRunStatus(
      async (text) => {
        sent.push(text);
        if (text === 'b') throw new Error('slack down');
      },
      { intervalMs: 10, limit: 3, now: () => clock },
    );
    status.report('a');
    status.report('x');
    clock = 10;
    status.report('a');
    status.report('b');
    clock = 20;
    status.report(undefined);
    status.report('c');
    clock = 30;
    status.report('d');
    await status.settled();
    expect(sent).toEqual(['a', 'b', 'c']);
  });

  it('reports each tool call of a segment', async () => {
    const calls: string[] = [];
    await runNativeSegment(
      {
        runId: 'status',
        output: {
          fullStream: (async function* () {
            yield { type: 'tool-call', payload: { toolName: 'datadog_call', args: { q: 1 } } };
            yield { type: 'text-delta', payload: { text: 'x' } };
            yield { type: 'tool-call', payload: { toolName: 'web_fetch', args: {} } };
          })(),
          getFullOutput: async () => ({ text: 'done', finishReason: 'stop', steps: [] }),
        },
        cleanup() {},
      } as unknown as Parameters<typeof runNativeSegment>[0],
      (name, args) => calls.push(`${name}:${JSON.stringify(args)}`),
    );
    expect(calls).toEqual(['datadog_call:{"q":1}', 'web_fetch:{}']);
  });

  it('reports each finished tool step with its duration and failure', async () => {
    const steps: Array<[string, number | null, boolean]> = [];
    await runNativeSegment(
      {
        runId: 'steps',
        output: {
          fullStream: (async function* () {
            yield { type: 'tool-call', payload: { toolCallId: 'a', toolName: 'run', args: {} } };
            yield { type: 'tool-result', payload: { toolCallId: 'a', toolName: 'run', result: 1 } };
            yield { type: 'tool-call', payload: { toolCallId: 'b', toolName: 'edit', args: {} } };
            yield {
              type: 'tool-error',
              payload: { toolCallId: 'b', toolName: 'edit', error: 'x' },
            };
            yield {
              type: 'tool-result',
              payload: { toolCallId: 'c', toolName: 'read', result: 1, isError: true },
            };
          })(),
          getFullOutput: async () => ({ text: 'done', finishReason: 'stop', steps: [] }),
        },
        cleanup() {},
      } as unknown as Parameters<typeof runNativeSegment>[0],
      undefined,
      (name, ms, failed) => steps.push([name, ms === null ? null : 0, failed]),
    );
    expect(steps).toEqual([
      ['run', 0, false],
      ['edit', 0, true],
      ['read', null, true],
    ]);
  });
});
