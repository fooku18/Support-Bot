import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  createRunStatus,
  RUN_STATUS_POSTING_LINES,
  type RunStatusSnapshot,
  toolStatus,
} from '../../src/domain/delivery/run-status.js';
import {
  normalizeStepTitle,
  parseRunChecklist,
  type RunChecklist,
} from '../../src/contracts/run-status.js';
import {
  createUpdateStepsTool,
  UPDATE_STEPS_MAX_CALLS,
  type ChecklistOwner,
} from '../../src/mastra/tools/update-steps.js';
import { runNativeSegment } from '../../src/mastra/runtime/segment.js';

/** Lets pending promise callbacks run (fake timers don't block microtasks). */
const flush = () => vi.advanceTimersByTimeAsync(0);

describe('run status lines', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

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

  it('shows nothing for a question, Create MR offer or update_steps', () => {
    expect(toolStatus('ask_user', {})).toBeUndefined();
    expect(toolStatus('propose_plan', {})).toBeUndefined();
    expect(toolStatus('offer_change', {})).toBeUndefined();
    expect(toolStatus('update_steps', {})).toBeUndefined();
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
    ['find_references', 'Searching the code…'],
  ])('sandbox step %s reads %s', (name, line) => {
    expect(toolStatus(name, {})).toBe(line);
  });

  it('shows the sandbox start right after a tool’s line (urgent skips the interval only)', async () => {
    const sent: string[] = [];
    const status = createRunStatus(async ({ text }) => void sent.push(text), { intervalMs: 3000 });
    status.report('Running a command in the sandbox…');
    status.report('Working…');
    await flush();
    status.report('Starting the sandbox (up to 2 min)…', true);
    status.report('Starting the sandbox (up to 2 min)…', true);
    await flush();
    await vi.advanceTimersByTimeAsync(10_000);
    await status.close();
    expect(sent).toEqual([
      'Running a command in the sandbox…',
      'Starting the sandbox (up to 2 min)…',
    ]);
  });

  it('throttles, skips repeats and survives a failed send', async () => {
    const sent: string[] = [];
    let failB = true;
    const status = createRunStatus(
      async ({ text }) => {
        sent.push(text);
        if (text === 'b' && failB) {
          failB = false;
          throw new Error('slack down');
        }
      },
      { intervalMs: 10 },
    );
    status.report('a');
    await flush();
    status.report('a');
    status.report(undefined);
    await vi.advanceTimersByTimeAsync(10);
    expect(sent).toEqual(['a']);
    status.report('b');
    await vi.advanceTimersByTimeAsync(10);
    expect(sent).toEqual(['a', 'b']);
    // The failed line may be sent again.
    status.report('b');
    await vi.advanceTimersByTimeAsync(10);
    expect(sent).toEqual(['a', 'b', 'b']);
    status.report('b');
    await vi.advanceTimersByTimeAsync(10);
    expect(sent).toEqual(['a', 'b', 'b']);
  });

  it('keeps updating past eight lines, and lines after the eighth only edit', async () => {
    // Staging, 2026-12-04: the 8th line stayed for 30 minutes of a coding run.
    const sent: Array<[string, boolean]> = [];
    const status = createRunStatus(async ({ text }, editOnly) => void sent.push([text, editOnly]), {
      intervalMs: 3000,
    });
    const steps = ['exec', 'mastra_workspace_edit_file', 'start_process', 'wait_for_port'];
    const lines = Array.from({ length: 16 }, (_, i) => toolStatus(steps[i % steps.length]!, {}));
    for (const line of lines) {
      status.report(line);
      await vi.advanceTimersByTimeAsync(3000);
    }
    await status.close();
    expect(sent.map(([text]) => text)).toEqual(lines);
    expect(sent.map(([, editOnly]) => editOnly)).toEqual(
      lines.map((_, i) => i >= RUN_STATUS_POSTING_LINES),
    );
    expect(sent.at(-1)![0]).toBe('Waiting for a server in the sandbox…');
  });

  it('sends the latest throttled line when the interval ends', async () => {
    const sent: string[] = [];
    const status = createRunStatus(async ({ text }) => void sent.push(text), { intervalMs: 3000 });
    status.report('a');
    await flush();
    await vi.advanceTimersByTimeAsync(1000);
    status.report('b');
    status.report('c');
    await vi.advanceTimersByTimeAsync(1000);
    expect(sent).toEqual(['a']);
    await vi.advanceTimersByTimeAsync(1000);
    expect(sent).toEqual(['a', 'c']);
  });

  it('never sends an obsolete line', async () => {
    const sent: string[] = [];
    const status = createRunStatus(async ({ text }) => void sent.push(text), { intervalMs: 3000 });
    status.report('A');
    await flush();
    status.report('B');
    status.report('A');
    await vi.advanceTimersByTimeAsync(10_000);
    expect(sent).toEqual(['A']);
  });

  it('keeps one send in flight and sends only the latest line after it', async () => {
    const sent: string[] = [];
    let release!: () => void;
    const held = new Promise<void>((resolve) => (release = resolve));
    const status = createRunStatus(
      async ({ text }) => {
        sent.push(text);
        if (text === 'a') await held;
      },
      { intervalMs: 3000 },
    );
    status.report('a');
    for (const line of ['b', 'c', 'd']) {
      await vi.advanceTimersByTimeAsync(10_000);
      status.report(line);
    }
    await vi.advanceTimersByTimeAsync(10_000);
    expect(sent).toEqual(['a']);
    release();
    await flush();
    expect(sent).toEqual(['a', 'd']);
  });

  it('close drops the pending line and resolves with the held send, also when it fails', async () => {
    const sent: string[] = [];
    let fail!: (error: Error) => void;
    const held = new Promise<void>((_, reject) => (fail = reject));
    const status = createRunStatus(
      async ({ text }) => {
        sent.push(text);
        if (text === 'a') await held;
      },
      { intervalMs: 3000 },
    );
    status.report('a');
    await flush();
    status.report('b', true);
    let closed = false;
    const closing = status.close().then(() => (closed = true));
    await flush();
    expect(closed).toBe(false);
    fail(new Error('adapter timeout'));
    await expect(closing).resolves.toBe(true);
    status.report('c', true);
    await vi.advanceTimersByTimeAsync(10_000);
    expect(sent).toEqual(['a']);
  });

  it('urgent replaces a line queued behind a send in flight', async () => {
    const sent: string[] = [];
    let release!: () => void;
    const held = new Promise<void>((resolve) => (release = resolve));
    const status = createRunStatus(
      async ({ text }) => {
        sent.push(text);
        if (text === 'held') await held;
      },
      { intervalMs: 3000 },
    );
    status.report('held');
    await flush();
    status.report('Working…');
    status.report('urgent', true);
    await vi.advanceTimersByTimeAsync(1);
    expect(sent).toEqual(['held']);
    release();
    await flush();
    expect(sent).toEqual(['held', 'urgent']);
    await vi.advanceTimersByTimeAsync(10_000);
    expect(sent).toEqual(['held', 'urgent']);
  });

  it('ignores reports after close, also a line whose interval was running', async () => {
    const sent: string[] = [];
    const status = createRunStatus(async ({ text }) => void sent.push(text), { intervalMs: 3000 });
    status.report('a');
    await flush();
    status.report('b');
    await status.close();
    status.report('c', true);
    await vi.advanceTimersByTimeAsync(10_000);
    expect(sent).toEqual(['a']);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('stops on abort, and sends nothing for an already aborted segment', async () => {
    const sent: string[] = [];
    const running = new AbortController();
    const status = createRunStatus(async ({ text }) => void sent.push(text), {
      intervalMs: 3000,
      signal: running.signal,
    });
    status.report('Thinking…');
    await flush();
    status.report('Checking Datadog…');
    running.abort();
    status.report('Reading Slack…', true);
    await vi.advanceTimersByTimeAsync(10_000);
    expect(sent).toEqual(['Thinking…']);

    const aborted = new AbortController();
    aborted.abort();
    const late = createRunStatus(async ({ text }) => void sent.push(text), {
      signal: aborted.signal,
    });
    late.report('Thinking…');
    await vi.advanceTimersByTimeAsync(10_000);
    expect(sent).toEqual(['Thinking…']);
  });

  it('preserves checklist across tool updates and limits urgent bypass to first checklist appearance', async () => {
    const sent: RunStatusSnapshot[] = [];
    const status = createRunStatus(async (snapshot) => void sent.push(snapshot), {
      intervalMs: 3000,
    });
    const first: RunChecklist = {
      steps: [
        { title: 'Check logs', status: 'in_progress' },
        { title: 'Check deploys', status: 'pending' },
      ],
    };
    const second: RunChecklist = {
      steps: [
        { title: 'Check logs', status: 'done' },
        { title: 'Check deploys', status: 'in_progress' },
      ],
    };
    const allDone: RunChecklist = {
      steps: [
        { title: 'Check logs', status: 'done' },
        { title: 'Check deploys', status: 'done' },
      ],
    };
    status.report('Thinking…');
    await flush();
    // First checklist appearance bypasses the 3s interval.
    status.setChecklist(first);
    await flush();
    expect(sent).toEqual([{ text: 'Thinking…' }, { text: 'Thinking…', checklist: first }]);

    // Later checklist updates (including all-terminal) respect the throttle.
    status.setChecklist(second);
    status.setChecklist(allDone);
    await vi.advanceTimersByTimeAsync(1000);
    expect(sent).toHaveLength(2);
    await vi.advanceTimersByTimeAsync(2000);
    expect(sent).toHaveLength(3);
    expect(sent[2]).toEqual({ text: 'Thinking…', checklist: allDone });

    // Activity text updates keep the active checklist intact.
    status.report('Checking Datadog…');
    await vi.advanceTimersByTimeAsync(3000);
    expect(sent[3]).toEqual({ text: 'Checking Datadog…', checklist: allDone });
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

describe('run checklist contract and update_steps tool', () => {
  it('validates step bounds, statuses and delimiter-stripped titles', () => {
    expect(normalizeStepTitle('  *Check* `logs`\n\t_now_ ~soon~  ')).toBe('Check logs now soon');
    expect(
      parseRunChecklist({
        steps: [
          { title: ' *Step* 1\nline ', status: 'in_progress' },
          { title: 'Step 2', status: 'pending' },
        ],
      }),
    ).toEqual({
      steps: [
        { title: 'Step 1 line', status: 'in_progress' },
        { title: 'Step 2', status: 'pending' },
      ],
    });
    // Rejects <2, >8, blank-after-strip, >80 chars, and invalid statuses.
    expect(parseRunChecklist({ steps: [{ title: 'Only one', status: 'pending' }] })).toBeNull();
    expect(
      parseRunChecklist({
        steps: Array.from({ length: 9 }, (_, i) => ({ title: `Step ${i}`, status: 'pending' })),
      }),
    ).toBeNull();
    expect(
      parseRunChecklist({
        steps: [
          { title: '***___```~~~', status: 'in_progress' },
          { title: 'Valid', status: 'pending' },
        ],
      }),
    ).toBeNull();
    expect(
      parseRunChecklist({
        steps: [
          { title: 'a'.repeat(81), status: 'in_progress' },
          { title: 'Valid', status: 'pending' },
        ],
      }),
    ).toBeNull();
    expect(
      parseRunChecklist({
        steps: [
          { title: 'Valid', status: 'bogus' },
          { title: 'Valid 2', status: 'pending' },
        ],
      }),
    ).toBeNull();
  });

  it('enforces authorization, ownership transfer, validation and per-segment call cap', async () => {
    const updates: RunChecklist[] = [];
    let owner: ChecklistOwner = 'model';
    const authorize = vi.fn(async () => {});
    const tool = createUpdateStepsTool({
      authorize,
      getOwner: () => owner,
      onUpdate: (checklist) => updates.push(checklist),
    });
    const valid = {
      steps: [
        { title: 'Read logs', status: 'in_progress' as const },
        { title: 'Compare deploy', status: 'pending' as const },
      ],
    };
    // Invalid input does not burn the cap.
    const invalidRes = await tool.execute!({ steps: [{ title: '***', status: 'pending' }] }, {});
    expect(String(invalidRes)).toMatch(/Invalid steps/);
    expect(updates).toHaveLength(0);

    for (let i = 0; i < UPDATE_STEPS_MAX_CALLS; i += 1) {
      const res = await tool.execute!(valid, {});
      expect(res).toBe('Checklist updated.');
    }
    expect(updates).toHaveLength(UPDATE_STEPS_MAX_CALLS);

    // 7th call hits the cap without changing the checklist.
    const capped = await tool.execute!(valid, {});
    expect(String(capped)).toMatch(/limit reached/i);
    expect(updates).toHaveLength(UPDATE_STEPS_MAX_CALLS);

    // Ownership transfer returns a no-op without calling onUpdate.
    owner = 'coding';
    expect(await tool.execute!(valid, {})).toMatch(/tracked automatically/i);
    owner = 'closed';
    expect(await tool.execute!(valid, {})).toMatch(/finishing/i);
    expect(authorize).toHaveBeenCalledTimes(UPDATE_STEPS_MAX_CALLS + 4);
  });
});
