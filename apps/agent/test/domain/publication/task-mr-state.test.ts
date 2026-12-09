import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { GitlabNotSentError } from '../../../src/domain/publication/publish-project.js';
import { writeIntent, type PublicationIntent } from '../../../src/domain/publication/publisher.js';
import {
  changeTaskMrState,
  TaskMrStateRefusal,
} from '../../../src/domain/publication/task-mr-state.js';
import type { ValidatedGitlabArgs } from '../../../src/integrations/gitlab/gitlab-operations.js';
import type { GitlabNormalizedResult } from '../../../src/integrations/gitlab/gitlab-rest-adapter.js';

const WORKSPACE = 'a'.repeat(64);
const HOST = 'gitlab.example.com';

let storageDir: string;
let states: Map<string, string>;
let calls: ValidatedGitlabArgs[];
let lines: string[];
let onWrite: ((validated: ValidatedGitlabArgs) => GitlabNormalizedResult) | null;

beforeEach(() => {
  storageDir = fs.mkdtempSync(path.join(os.tmpdir(), 'task-mr-state-'));
  states = new Map();
  calls = [];
  lines = [];
  onWrite = null;
});
afterEach(() => fs.rmSync(storageDir, { recursive: true, force: true }));

const result = (
  validated: ValidatedGitlabArgs,
  fields: Partial<GitlabNormalizedResult>,
): GitlabNormalizedResult =>
  ({
    operation: validated.kind,
    project: 'project' in validated ? validated.project : 'instance',
    pagination: {},
    truncated: false,
    warnings: [],
    ok: true,
    data: null,
    ...fields,
  }) as GitlabNormalizedResult;

const gitlab = async (validated: ValidatedGitlabArgs): Promise<GitlabNormalizedResult> => {
  calls.push(validated);
  if (validated.kind === 'get_merge_request') {
    const key = `${validated.project}!${validated.merge_request_iid}`;
    return result(validated, {
      data: {
        iid: validated.merge_request_iid,
        project_id: Number(validated.project),
        state: states.get(key) ?? 'opened',
      },
    });
  }
  if (validated.kind === 'set_merge_request_state') {
    if (onWrite) return onWrite(validated);
    const key = `${validated.project}!${validated.merge_request_iid}`;
    const state = validated.state_event === 'close' ? 'closed' : 'opened';
    states.set(key, state);
    return result(validated, {
      data: { iid: validated.merge_request_iid, project_id: Number(validated.project), state },
    });
  }
  throw new Error(`unexpected ${validated.kind}`);
};

function publish(projectId: number, mrIid: number | null, extra: Partial<PublicationIntent> = {}) {
  writeIntent(storageDir, WORKSPACE, `group__p${projectId}`, {
    version: 1,
    assignment: { teamId: 'TTEAM', channelId: 'CCHAN', instanceId: 'ti_1' },
    projectId,
    canonicalPath: `group/p${projectId}`,
    host: HOST,
    taskBranch: `support-agent/${WORKSPACE.slice(0, 16)}`,
    targetBranch: 'develop',
    transportUrl: `https://${HOST}/group/p${projectId}.git`,
    expectedRemoteHead: null,
    testedTreeHash: 'f'.repeat(32),
    commit: null,
    tree: null,
    operationId: 'op',
    runId: 'run-1',
    runSeq: 1,
    state: 'completed',
    mrIid,
    mrUrl: mrIid === null ? null : `https://${HOST}/group/p${projectId}/-/merge_requests/${mrIid}`,
    mrTitle: null,
    lastError: null,
    updatedAtMs: 1,
    ...extra,
  });
}

const change = (
  event: 'close' | 'reopen',
  project?: string | number,
  host = HOST,
  reopened?: (mr: { host: string; projectId: number; mrIid: number }) => Promise<void>,
) =>
  changeTaskMrState(
    {
      storageDir,
      workspaceId: WORKSPACE,
      gitlabHost: host,
      gitlab,
      log: {
        info: (line) => lines.push(line),
        warn: (line) => lines.push(line),
        error: (line) => lines.push(line),
      },
      ...(reopened ? { reopened } : {}),
    },
    event,
    project,
  );

const writes = () => calls.filter((call) => call.kind === 'set_merge_request_state');

describe("changing the state of the thread's task merge requests", () => {
  it('closes every open task merge request of the thread, from its publication records', async () => {
    publish(11, 3);
    publish(12, 7);
    const answer = await change('close');
    expect(answer.split('\n')).toEqual([
      `Closed the task merge request !3 of group/p11 (https://${HOST}/group/p11/-/merge_requests/3): publish refuses it until it is reopened; its pipeline watch ends with its next check, and the sandbox closes once no task merge request of this thread is open.`,
      `Closed the task merge request !7 of group/p12 (https://${HOST}/group/p12/-/merge_requests/7): publish refuses it until it is reopened; its pipeline watch ends with its next check, and the sandbox closes once no task merge request of this thread is open.`,
    ]);
    expect(writes()).toEqual([
      {
        kind: 'set_merge_request_state',
        project: '11',
        merge_request_iid: 3,
        state_event: 'close',
        task: WORKSPACE,
        expected_target_branch: 'develop',
      },
      {
        kind: 'set_merge_request_state',
        project: '12',
        merge_request_iid: 7,
        state_event: 'close',
        task: WORKSPACE,
        expected_target_branch: 'develop',
      },
    ]);
    expect(lines).toContain(
      `task MR state workspace=${WORKSPACE.slice(0, 16)} project=11 mr=3 event=close outcome=closed`,
    );
  });

  it('closes only the project asked for, by path, numeric ID or checkout name', async () => {
    publish(11, 3);
    publish(12, 7);
    for (const project of ['GROUP/p12', 12, 'group__p12']) {
      calls = [];
      states.clear();
      await change('close', project);
      expect(writes().map((call) => call.project)).toEqual(['12']);
    }
  });

  it('refuses before any GitLab call when the thread has no such task merge request', async () => {
    await expect(change('close')).rejects.toThrow(TaskMrStateRefusal);
    await expect(change('close')).rejects.toThrow(/this thread has no task merge request/);
    publish(11, 3);
    await expect(change('close', 'group/other')).rejects.toThrow(
      /group\/other has no task merge request in this thread; its task merge requests are in group\/p11/,
    );
    await expect(change('close', 4242)).rejects.toThrow(TaskMrStateRefusal);
    expect(calls).toEqual([]);
  });

  it('leaves a closed, merged or locked one as it is, and reopens only a closed one', async () => {
    publish(11, 3);
    publish(12, 7);
    publish(13, 9);
    states.set('11!3', 'closed');
    states.set('12!7', 'merged');
    states.set('13!9', 'locked');
    expect((await change('close')).split('\n')).toEqual([
      `The task merge request !3 of group/p11 (https://${HOST}/group/p11/-/merge_requests/3) is already closed.`,
      `The task merge request !7 of group/p12 (https://${HOST}/group/p12/-/merge_requests/7) is merged; it stays as it is.`,
      `The task merge request !9 of group/p13 (https://${HOST}/group/p13/-/merge_requests/9) is locked; nothing was changed.`,
    ]);
    expect(writes()).toEqual([]);
    const reopened = (await change('reopen')).split('\n');
    expect(reopened[0]).toBe(
      `Reopened the task merge request !3 of group/p11 (https://${HOST}/group/p11/-/merge_requests/3): publish updates it again; no pipeline watch runs until the next publish.`,
    );
    expect(reopened[1]).toMatch(/is merged; it stays as it is/);
    expect(writes().map((call) => [call.project, call.state_event])).toEqual([['11', 'reopen']]);
    expect(await change('reopen', 11)).toMatch(/!3 of group\/p11 .* is already open\./);
  });

  it('opens the status record of each merge request a reopen confirmed open, and only those', async () => {
    publish(11, 3);
    publish(12, 7);
    publish(13, 9);
    states.set('11!3', 'closed');
    states.set('12!7', 'merged');
    const opened: Array<{ host: string; projectId: number; mrIid: number }> = [];
    const record = async (mr: { host: string; projectId: number; mrIid: number }) => {
      opened.push(mr);
    };
    // Closing opens no record.
    await change('close', 13, HOST, record);
    expect(opened).toEqual([]);
    states.set('13!9', 'opened');
    // !3 reopened, !7 merged (left as it is), !9 already open (a person reopened it).
    await change('reopen', undefined, HOST, record);
    expect(opened).toEqual([
      { host: HOST, projectId: 11, mrIid: 3 },
      { host: HOST, projectId: 13, mrIid: 9 },
    ]);
    // A refused reopen opens no record.
    opened.length = 0;
    states.set('11!3', 'closed');
    onWrite = (validated) =>
      result(validated, { ok: false, errorCategory: 'forbidden', error: 'GitLab refused' });
    await change('reopen', 11, HOST, record);
    expect(opened).toEqual([]);
    // A failed record write keeps the reopen's answer and says how to retry.
    onWrite = null;
    expect(
      await change('reopen', 11, HOST, async () =>
        Promise.reject(new Error('Connection terminated unexpectedly')),
      ),
    ).toMatch(
      /^Reopened the task merge request !3 .* Its status message was not updated \(Connection terminated unexpectedly\); reopen_merge_request again updates it\.$/,
    );
    expect(await change('reopen', 11, HOST, record)).toMatch(/is already open\.$/);
    expect(opened).toEqual([{ host: HOST, projectId: 11, mrIid: 3 }]);
  });

  it("reports the runtime's refusal and GitLab's definite refusal as nothing changed", async () => {
    publish(11, 3);
    states.set('11!3', 'closed');
    onWrite = () => {
      throw new GitlabNotSentError(
        'merge request reopen not sent: a person closed the merge request, so only a person reopens it',
      );
    };
    expect(await change('reopen')).toBe(
      `Not reopened: the task merge request !3 of group/p11 (https://${HOST}/group/p11/-/merge_requests/3) was left as it is (merge request reopen not sent: a person closed the merge request, so only a person reopens it).`,
    );
    onWrite = (validated) =>
      result(validated, { ok: false, errorCategory: 'forbidden', error: 'GitLab refused' });
    expect(await change('reopen')).toMatch(
      /^Not reopened: GitLab refused it for the task merge request !3 .*: \[forbidden\] GitLab refused\.$/,
    );
    expect(writes()).toHaveLength(2);
  });

  it('reads once after a write without a definite answer and never sends it again', async () => {
    publish(11, 3);
    onWrite = (validated) => {
      states.set('11!3', 'closed');
      return result(validated, { ok: false, uncertain: true, errorCategory: 'timeout' });
    };
    expect(await change('close')).toMatch(/^Closed the task merge request !3 of group\/p11/);
    expect(calls.map((call) => call.kind)).toEqual([
      'get_merge_request',
      'set_merge_request_state',
      'get_merge_request',
    ]);
    states.clear();
    calls = [];
    onWrite = () => {
      throw new Error('connection to the isolated tool runtime failed');
    };
    expect(await change('close')).toBe(
      `The outcome for the task merge request !3 of group/p11 (https://${HOST}/group/p11/-/merge_requests/3) is unconfirmed: do not try again; a person has to check it on GitLab.`,
    );
    expect(writes()).toHaveLength(1);
  });

  it('touches nothing published through another GitLab, unread or without a merge request', async () => {
    publish(11, 3, { host: 'gitlab.other.example' });
    publish(12, null, { state: 'branch_confirmed' });
    fs.writeFileSync(
      path.join(storageDir, 'workspaces', WORKSPACE, 'publication', 'group__p13.json'),
      '{',
    );
    expect((await change('close')).split('\n')).toEqual([
      'The task merge request !3 of group/p11 was published through another GitLab instance (gitlab.other.example); left as it is.',
      'group/p12 has no task merge request yet (publication branch_confirmed).',
      'The publication record group__p13 is unreadable; left as it is.',
    ]);
    expect(calls).toEqual([]);
  });
});
