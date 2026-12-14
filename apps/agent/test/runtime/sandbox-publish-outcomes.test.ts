/**
 * `publish` and its outcomes: the CI watch, the publication journal, a
 * sandbox loss, uncertain outcomes that are never replayed, and merge request
 * descriptions a person or GitLab changed.
 */
import fs from 'node:fs';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanupHarnesses } from '../../../sandbox/test/helpers.js';
import { ConfigUnavailable } from '../../src/contracts/config-unavailable.js';
import { PublisherError, readIntent } from '../../src/domain/publication/publisher.js';
import { operationScopeLabel } from '../../src/integrations/gitlab/gitlab-operations.js';
import { normalizeGitlabOutput } from '../../src/integrations/gitlab/gitlab-rest-adapter.js';
import { BOT_END, BOT_START } from '../../src/integrations/gitlab/mr-bot-section.js';
import {
  cleanupSessionFixtures,
  PROJECT,
  SLUG,
  WORKSPACE_ID,
} from '../infrastructure/sandbox/session-fixtures.js';

import { git } from '../domain/publication/gitlab-fixtures.js';
import {
  BRANCH,
  MARKER,
  type FakeMr,
  publishFixture,
  publish,
} from './sandbox-publish-fixtures.js';

afterEach(async () => {
  vi.restoreAllMocks();
  await cleanupHarnesses();
  cleanupSessionFixtures();
});

describe('the publish tool', () => {
  it('a CI fix run publishes only the checkout of its watched merge request; the watch starts before the push and is confirmed after (C)', async () => {
    const t = await publishFixture();
    await t.verifiedEdit();
    const calls: string[] = [];
    const watch = {
      begin: vi.fn((slug: string, project: string, pushedAtMs: number) => {
        // Before anything reached GitLab.
        calls.push(`begin ${slug} ${project} writes=${t.gl.writes().length} head=${t.head()}`);
        expect(pushedAtMs).toBeLessThanOrEqual(Date.now());
      }),
      confirmed: vi.fn((slug: string) => {
        calls.push(`confirmed ${slug} receipt=${t.gate.receipts.at(-1)?.outcome}`);
        return 'The agent now watches.';
      }),
      abandon: vi.fn((slug: string) => calls.push(`abandon ${slug}`)),
    };
    await t.nextRun({ fixOf: 'group__other', watch });
    await expect(t.call('publish', publish)).rejects.toThrow(
      /automatic CI repair requires a workspace with only the watched checkout/,
    );
    expect(t.gl.writes()).toEqual([]);
    expect(t.gate.calls()).toBe(0);
    expect(t.head()).toBeNull();
    expect(calls).toEqual([]);

    await t.nextRun({ fixOf: SLUG, watch });
    expect(await t.text('publish', publish)).toContain('The agent now watches.');
    expect(calls).toEqual([
      `begin ${SLUG} ${PROJECT} writes=0 head=null`,
      `confirmed ${SLUG} receipt=confirmed`,
    ]);
    expect(t.head()).not.toBeNull();

    calls.length = 0;
    await t.call('mastra_workspace_write_file', { path: `${SLUG}/src/util.js`, content: 'q\n' });
    await expect(t.call('publish', publish)).rejects.toThrow(/publication refused/);
    expect(calls).toEqual([]);
  });

  it('preserves the prior publication journal when watch admission refuses the next update', async () => {
    const t = await publishFixture();
    await t.verifiedEdit();
    await t.call('publish', publish);
    const prior = readIntent(t.storageDir, WORKSPACE_ID, SLUG);
    expect(prior).not.toBeNull();
    await t.nextRun({
      watch: {
        begin() {
          throw new Error('an earlier publication awaits watch recovery');
        },
        confirmed: vi.fn(),
        abandon: vi.fn(),
      },
    });
    await t.call('mastra_workspace_write_file', {
      path: `${SLUG}/src/util.js`,
      content: 'next update',
    });
    await t.call('verify', { command: 'true' });
    await expect(t.call('publish', publish)).rejects.toThrow(/pipeline watch could not record/);
    expect(readIntent(t.storageDir, WORKSPACE_ID, SLUG)).toEqual(prior);
  });

  it('a pending watch that cannot be written refuses before any GitLab write; an uncertain outcome keeps the pending record', async () => {
    const t = await publishFixture();
    await t.verifiedEdit();
    const calls: string[] = [];
    let failBegin = true;
    const watch = {
      begin: vi.fn((slug: string) => {
        calls.push(`begin ${slug}`);
        if (failBegin) throw new Error('ENOSPC: no space left on device');
      }),
      confirmed: vi.fn((slug: string) => {
        calls.push(`confirmed ${slug}`);
        return 'The agent now watches.';
      }),
      abandon: vi.fn((slug: string) => calls.push(`abandon ${slug}`)),
    };
    await t.nextRun({ watch });
    await expect(t.call('publish', publish)).rejects.toThrow(
      /the pipeline watch could not record this publication.*nothing was published/,
    );
    expect(t.gl.writes()).toEqual([]);
    expect(t.head()).toBeNull();
    expect(t.gate.receipts).toEqual([]);
    expect(calls).toEqual([`begin ${SLUG}`]);

    // GitLab's answer to the MR creation is lost: the outcome is uncertain, so
    // the pending record stays for the poller's recovery to judge by the receipt.
    failBegin = false;
    calls.length = 0;
    t.gl.answers.set('create_merge_request', (validated) =>
      normalizeGitlabOutput({
        operation: validated.kind,
        project: operationScopeLabel(validated),
        status: 'timed_out',
        httpStatus: null,
        output: '',
      }),
    );
    await t.nextRun({ watch });
    await expect(t.call('publish', publish)).rejects.toThrow(/Publication outcome unconfirmed/);
    expect(t.gate.receipts.map((r) => r.outcome)).toEqual(['uncertain']);
    expect(calls).toEqual([`begin ${SLUG}`]);
  });

  it.each([false, true])(
    'settings refusal after a stale MR update, with a new push %s',
    async (push) => {
      const t = await publishFixture();
      await t.verifiedEdit();
      await t.call('publish', publish);
      let stale = false;
      await t.nextRun({
        authorize: async () => {
          if (stale) throw new ConfigUnavailable('CONFIG_TIMEOUT', true);
        },
      });
      if (push) {
        await t.call('mastra_workspace_write_file', {
          path: `${SLUG}/src/util.js`,
          content: 'y\n',
        });
        await t.call('verify', { command: 'true' });
      }
      t.gl.answers.set('update_merge_request', (validated) => {
        stale = true;
        return t.gl.failed(validated, 409, 'stale');
      });
      await expect(t.call('publish', publish)).rejects.toThrow(ConfigUnavailable);
      expect(t.gate.receipts.at(-1)?.outcome).toBe('failed');
      t.gl.answers.delete('update_merge_request');
      await t.nextRun();
      await expect(t.text('publish', publish)).resolves.toContain('merge request !1');
    },
  );

  it('after a sandbox loss: publishes the same tree from the mirror without an acquire, reusing the pushed commit, and never duplicates the MR', async () => {
    const t = await publishFixture();
    await t.verifiedEdit();
    // GitLab refuses the MR for sure (403): the branch is pushed, the receipt resolves as failed.
    t.gl.answers.set('create_merge_request', (validated) =>
      normalizeGitlabOutput({
        operation: validated.kind,
        project: operationScopeLabel(validated),
        status: 'failed',
        httpStatus: 403,
        output: '{"message":"403 Forbidden"}',
      }),
    );
    const refused = (await t.call('publish', publish).catch((err: unknown) => err)) as Error;
    const head = t.head()!;
    expect(head).toMatch(/^[0-9a-f]{40}$/);
    // The message names the last commit confirmed on GitLab, so the answer can't say nothing was published.
    expect(refused.message).toMatch(/^task MR creation failed: /);
    expect(refused.message).toContain(
      `; task branch ${BRANCH} was last confirmed on GitLab at commit ${head}; no merge request was created`,
    );
    expect(t.gate.receipts.map((r) => r.outcome)).toEqual(['failed']);
    t.gl.answers.delete('create_merge_request');
    // The pod and its claim are gone; the mirror holds the verified tree.
    await t.replaceClaim();
    await t.nextRun();
    const acquires = t.acquires();
    const published = await t.text('publish', publish);
    expect(published).toContain('merge request !1');
    expect(t.acquires()).toBe(acquires);
    expect(t.head()).toBe(head);
    expect(t.gl.mrs).toHaveLength(1);
    // Once more: the MR is found by its record and updated, not created again.
    await t.nextRun();
    await t.call('publish', publish);
    expect(t.head()).toBe(head);
    expect(t.gl.mrs).toHaveLength(1);
    expect(t.gl.calls.filter((c) => c.kind === 'create_merge_request')).toHaveLength(2);
    expect(t.acquires()).toBe(acquires);
    expect(readIntent(t.storageDir, WORKSPACE_ID, SLUG)).toMatchObject({
      state: 'completed',
      commit: head,
      mrIid: 1,
      // The task-completion sweep reads the task MR through this assignment.
      assignment: { teamId: 'TTEAM', channelId: 'CCHAN', instanceId: 'ti_1' },
    });
  });

  it('refuses a merge request target that is no longer a branch before any manifest, capture, commit or push', async () => {
    const t = await publishFixture();
    await t.verifiedEdit();
    // The checkout's base branch was deleted on GitLab after the clone.
    git(path.join(t.root, 'remotes', 'app.git'), ['update-ref', '-d', 'refs/heads/main']);
    t.logged.length = 0;
    const refused = (await t.call('publish', publish).catch((err: unknown) => err)) as Error;
    expect(refused.message).toBe(
      `publication refused: main, the base of this checkout and the merge request target, is not a branch of ${PROJECT} (a tag, or a branch deleted since the clone). This thread cannot change the base of its checkout; a change against a branch needs a new thread.`,
    );
    expect(refused.message).not.toMatch(/nothing was published/i);
    expect(t.logged.filter((line) => /publication phase=/.test(line))).toEqual([]);
    expect(t.head()).toBeNull();
    expect(t.gl.writes()).toEqual([]);
    expect(readIntent(t.storageDir, WORKSPACE_ID, SLUG)).toBeNull();
  });

  it('a branch lookup that cannot reach GitLab is a publication error before any publication work', async () => {
    const t = await publishFixture();
    await t.verifiedEdit();
    const remote = path.join(t.root, 'remotes', 'app.git');
    fs.renameSync(remote, `${remote}.away`);
    t.logged.length = 0;
    const failure = await t.call('publish', publish).catch((err: unknown) => err);
    fs.renameSync(`${remote}.away`, remote);
    expect(failure).toBeInstanceOf(PublisherError);
    expect((failure as PublisherError).uncertain).toBe(false);
    expect((failure as Error).message).toMatch(/^Git operation failed/);
    expect(t.logged.filter((line) => /publication phase=/.test(line))).toEqual([]);
    expect(t.head()).toBeNull();
    expect(t.gl.writes()).toEqual([]);
  });

  it('an MR creation GitLab acknowledged with an unreadable answer is uncertain and names the task branch on GitLab', async () => {
    const t = await publishFixture();
    await t.verifiedEdit();
    // GitLab created the MR but answered an empty object (HTTP 200).
    t.gl.answers.set('create_merge_request', (validated) => ({
      ok: true,
      operation: validated.kind,
      project: operationScopeLabel(validated),
      data: {},
      pagination: {},
      truncated: false,
      warnings: [],
    }));
    const failure = await t.call('publish', publish).catch((err: unknown) => err);
    expect(failure).toBeInstanceOf(PublisherError);
    expect((failure as PublisherError).uncertain).toBe(true);
    expect((failure as Error).message).toMatch(
      /^Publication outcome unconfirmed: task MR creation outcome uncertain: GitLab returned an unreadable merge request/,
    );
    expect((failure as Error).message).toContain(
      `; task branch ${BRANCH} was last confirmed on GitLab at commit ${t.head()}; whether a merge request was created is uncertain.`,
    );
    expect(t.gate.receipts.map((r) => r.outcome)).toEqual(['uncertain']);
  });

  it('a creation conflict without a task MR is an operator decision and names the task branch on GitLab', async () => {
    const t = await publishFixture();
    await t.verifiedEdit();
    // GitLab reports an open MR on the task branch that no lookup finds.
    t.gl.answers.set('create_merge_request', (validated) =>
      t.gl.failed(validated, 409, 'Another open merge request already exists'),
    );
    const refused = (await t.call('publish', publish).catch((err: unknown) => err)) as Error;
    expect(refused.message).toBe(
      `an open MR for the task branch exists without the task marker; operator decision required; task branch ${BRANCH} was last confirmed on GitLab at commit ${t.head()}`,
    );
    expect(t.gate.receipts.map((r) => r.outcome)).toEqual(['failed']);
  });

  it('an uncertain outcome is reported, its receipt stays uncertain, and the next publish is refused before anything happens', async () => {
    const t = await publishFixture();
    await t.verifiedEdit();
    t.gl.answers.set('create_merge_request', (validated) =>
      normalizeGitlabOutput({
        operation: validated.kind,
        project: operationScopeLabel(validated),
        status: 'timed_out',
        httpStatus: null,
        output: '',
      }),
    );
    await expect(t.call('publish', publish)).rejects.toThrow(
      /^Publication outcome unconfirmed: task MR creation outcome uncertain: .*Never publish again in this thread/,
    );
    expect(t.results.at(-1)).toContain(
      `; task branch ${BRANCH} was last confirmed on GitLab at commit ${t.head()}; whether a merge request was created is uncertain.`,
    );
    expect(t.gate.receipts.map((r) => r.outcome)).toEqual(['uncertain']);
    t.gl.answers.delete('create_merge_request');
    await t.nextRun();
    const calls = t.gl.calls.length;
    await expect(t.call('publish', publish)).rejects.toThrow(/publication_uncertain_do_not_replay/);
    // Only the thread's access check reads GitLab; nothing is resolved, pushed or written.
    expect(t.gl.calls.slice(calls).map((c) => c.kind)).toEqual(['get_project']);
    expect(t.gl.mrs).toHaveLength(0);
  });

  it('an MR update GitLab acknowledged with an unreadable answer is uncertain, and the next publish writes nothing', async () => {
    const t = await publishFixture();
    await t.verifiedEdit();
    await t.call('publish', publish);
    await t.call('mastra_workspace_write_file', { path: `${SLUG}/src/util.js`, content: 'y\n' });
    await t.call('verify', { command: 'true' });
    // GitLab applied the update but answered an empty object (HTTP 200).
    t.gl.answers.set('update_merge_request', (validated) => ({
      ok: true,
      operation: validated.kind,
      project: operationScopeLabel(validated),
      data: {},
      pagination: {},
      truncated: false,
      warnings: [],
    }));
    await expect(t.call('publish', publish)).rejects.toThrow(
      /task MR update outcome uncertain: GitLab returned an unreadable merge request/,
    );
    expect(t.gate.receipts.map((r) => r.outcome)).toEqual(['confirmed', 'uncertain']);
  });

  it('retains the created MR in the intent when writing its phase acknowledgement fails', async () => {
    const t = await publishFixture();
    await t.verifiedEdit();
    t.gl.answers.set('create_merge_request', (validated) => {
      const answer = t.gl.created(validated);
      const runs = path.join(t.paths.root, 'publication', 'runs');
      fs.renameSync(runs, runs + '.saved');
      fs.writeFileSync(runs, '');
      return answer;
    });

    await expect(t.call('publish', publish)).rejects.toThrow(
      /Could not record publication progress/,
    );
    const [mr] = t.gl.mrs;
    expect(readIntent(t.storageDir, WORKSPACE_ID, SLUG)).toMatchObject({
      mrIid: mr!.iid,
      mrUrl: mr!.web_url,
    });
    expect(t.gate.receipts.map((r) => r.outcome)).toEqual(['uncertain']);
  });

  it('a journal write that fails after an acknowledged MR write is uncertain, and the next publish writes nothing', async () => {
    const t = await publishFixture();
    await t.verifiedEdit();
    await t.call('publish', publish);
    await t.call('mastra_workspace_write_file', { path: `${SLUG}/src/util.js`, content: 'y\n' });
    await t.call('verify', { command: 'true' });
    const journal = path.join(t.storageDir, 'workspaces', WORKSPACE_ID, 'publication');
    // GitLab takes the update; then the intent can't be written (a full disk, say).
    let swapped = false;
    t.gl.answers.set('update_merge_request', (validated) => {
      t.gl.answers.delete('update_merge_request');
      const answer = t.gl.updated(validated);
      fs.renameSync(journal, `${journal}.saved`);
      swapped = true;
      fs.writeFileSync(journal, '');
      return answer;
    });
    try {
      await expect(t.call('publish', publish)).rejects.toThrow(
        /publication after the MR write outcome uncertain/,
      );
    } finally {
      if (swapped) {
        fs.unlinkSync(journal);
        fs.renameSync(`${journal}.saved`, journal);
      }
    }
    expect(t.gate.receipts.map((r) => r.outcome)).toEqual(['confirmed', 'uncertain']);
  });

  it("a follow-up keeps a reviewer's long text before the section, which GitLab's reads cut", async () => {
    const t = await publishFixture();
    await t.verifiedEdit();
    await t.call('publish', publish);
    const mr = t.gl.mrs[0]!;
    const notes = `Reviewer notes.\n${'r'.repeat(20_000)}\n\n`;
    mr.description = `${notes}${mr.description}`;
    await t.call('mastra_workspace_write_file', { path: `${SLUG}/src/util.js`, content: 'y\n' });
    await t.call('verify', { command: 'true' });
    await t.call('publish', { ...publish, description: 'Now y.' });
    expect(mr.description.startsWith(notes)).toBe(true);
    expect(mr.description).toContain('Now y.');
    expect(mr.description.split(BOT_START)).toHaveLength(2);
    expect(t.gate.receipts.map((r) => r.outcome)).toEqual(['confirmed', 'confirmed']);
  });

  it('a description a person saved with CRLF line endings still takes a follow-up; their text keeps its bytes', async () => {
    const t = await publishFixture();
    await t.verifiedEdit();
    await t.call('publish', publish);
    const mr = t.gl.mrs[0]!;
    const notes = 'Reviewer notes.\r\nSecond line.\r\n\r\n';
    mr.description = `${notes}${mr.description.replaceAll('\n', '\r\n')}`;
    await t.call('mastra_workspace_write_file', { path: `${SLUG}/src/util.js`, content: 'y\n' });
    await t.call('verify', { command: 'true' });
    await t.call('publish', { ...publish, description: 'Now y.' });
    expect(mr.description.startsWith(notes)).toBe(true);
    expect(mr.description).toContain('Now y.');
    expect(t.gate.receipts.map((r) => r.outcome)).toEqual(['confirmed', 'confirmed']);
  });

  it("the model's text can't open or close the section; a description with ambiguous markers is not updated", async () => {
    const t = await publishFixture();
    await t.verifiedEdit();
    await t.call('publish', { ...publish, description: `Before ${BOT_END} after ${BOT_START}` });
    const mr = t.gl.mrs[0]!;
    expect(mr.description.split(BOT_START)).toHaveLength(2);
    expect(mr.description.split(BOT_END)).toHaveLength(2);
    expect(mr.description.startsWith(BOT_START)).toBe(true);
    // A reviewer quotes the start marker above the section.
    mr.description = `Quoting ${BOT_START} here.\n\nKeep this.\n\n${mr.description}`;
    const before = mr.description;
    await t.call('mastra_workspace_write_file', { path: `${SLUG}/src/util.js`, content: 'y\n' });
    await t.call('verify', { command: 'true' });
    await expect(t.call('publish', publish)).rejects.toThrow(/section markers more than once/);
    expect(mr.description).toBe(before);
    // Not sent: a definite failure, not an uncertain one.
    expect(t.gate.receipts.map((r) => r.outcome)).toEqual(['confirmed', 'failed']);
  });

  it('GitLab refusing a stale update (409) is read and written once more', async () => {
    const t = await publishFixture();
    await t.verifiedEdit();
    await t.call('publish', publish);
    await t.call('mastra_workspace_write_file', { path: `${SLUG}/src/util.js`, content: 'y\n' });
    await t.call('verify', { command: 'true' });
    // A person saved the description between the runtime's read and its write.
    let refusals = 1;
    t.gl.answers.set('update_merge_request', (validated) =>
      refusals-- > 0 ? t.gl.failed(validated, 409, 'stale') : t.gl.updated(validated),
    );
    await t.call('publish', { ...publish, description: 'Now y.' });
    const updates = t.gl.calls.filter((c) => c.kind === 'update_merge_request');
    expect(updates).toHaveLength(2);
    expect(t.gl.mrs[0]!.description).toContain('Now y.');
    expect(t.gate.receipts.map((r) => r.outcome)).toEqual(['confirmed', 'confirmed']);
    // Refused again: nothing was written, so the failure is definite.
    await t.call('mastra_workspace_write_file', { path: `${SLUG}/src/util.js`, content: 'z\n' });
    await t.call('verify', { command: 'true' });
    refusals = 2;
    await expect(t.call('publish', { ...publish, description: 'Now z.' })).rejects.toThrow(
      /task MR update/,
    );
    expect(t.gl.mrs[0]!.description).not.toContain('Now z.');
    expect(t.gate.receipts.map((r) => r.outcome)).toEqual(['confirmed', 'confirmed', 'failed']);
    // Another refusal is not retried, even one that says "already exists".
    await t.call('mastra_workspace_write_file', { path: `${SLUG}/src/util.js`, content: 'w\n' });
    await t.call('verify', { command: 'true' });
    t.gl.answers.set('update_merge_request', (validated) =>
      t.gl.failed(validated, 422, 'Title already exists'),
    );
    const before = t.gl.calls.filter((c) => c.kind === 'update_merge_request').length;
    await expect(t.call('publish', publish)).rejects.toThrow(/task MR update/);
    expect(t.gl.calls.filter((c) => c.kind === 'update_merge_request')).toHaveLength(before + 1);
  });

  it("an MR that appears on the task branch while creating is not confirmed unless its section is the task's", async () => {
    const t = await publishFixture();
    await t.verifiedEdit();
    // A person opens an MR on the task branch first; GitLab's reads cut its long text.
    const theirs = `A person's notes.\n${'p'.repeat(20_000)}`;
    t.gl.answers.set('create_merge_request', (validated) => {
      t.gl.answers.delete('create_merge_request');
      if (validated.kind !== 'create_merge_request') throw new Error('not a creation');
      t.gl.mrs.push({
        iid: 1,
        project_id: 4242,
        source_project_id: 4242,
        target_project_id: 4242,
        web_url: `https://127.0.0.1/${PROJECT}/-/merge_requests/1`,
        source_branch: validated.source_branch,
        target_branch: validated.target_branch,
        state: 'opened',
        title: 'Their MR',
        draft: false,
        description: theirs,
      });
      return t.gl.created(validated);
    });
    await expect(t.call('publish', publish)).rejects.toThrow(
      /mark_merge_request_draft refused: not the task merge request/,
    );
    expect(t.gl.mrs).toHaveLength(1);
    expect(t.gl.mrs[0]!).toMatchObject({ title: 'Their MR', description: theirs });
    expect(t.gate.receipts.map((r) => r.outcome)).toEqual(['failed']);
  });

  it('a task marker or section marker quoted in the text or a verification command is text; follow-ups still publish', async () => {
    const t = await publishFixture();
    await t.verifiedEdit();
    await t.call('verify', { command: `true '${BOT_END}'` });
    await t.call('publish', { ...publish, description: `Like ${MARKER} before.` });
    const mr = t.gl.mrs[0]!;
    expect(mr.description.split(BOT_END)).toHaveLength(2);
    expect(mr.description.endsWith(`\n${MARKER}\n${BOT_END}`)).toBe(true);
    await t.call('mastra_workspace_write_file', { path: `${SLUG}/src/util.js`, content: 'y\n' });
    await t.call('verify', { command: 'true' });
    await t.call('verify', { command: `true '${BOT_END}'` });
    await t.call('publish', { ...publish, description: 'Now y.' });
    expect(mr.description).toContain('Now y.');
    expect(t.gate.receipts.map((r) => r.outcome)).toEqual(['confirmed', 'confirmed']);
  });

  it('a failed branch check after an acknowledged MR write is uncertain; the intent keeps the task MR', async () => {
    const t = await publishFixture();
    await t.verifiedEdit();
    const remote = path.join(t.root, 'remotes', 'app.git');
    // GitLab creates the MR; then the remote can't be read.
    t.gl.answers.set('create_merge_request', (validated) => {
      t.gl.answers.delete('create_merge_request');
      fs.renameSync(remote, `${remote}.away`);
      return t.gl.created(validated);
    });
    await expect(t.call('publish', publish)).rejects.toThrow(
      /task branch check after the MR write outcome uncertain/,
    );
    fs.renameSync(`${remote}.away`, remote);
    expect(t.gate.receipts.map((r) => r.outcome)).toEqual(['uncertain']);
    expect(readIntent(t.storageDir, WORKSPACE_ID, SLUG)).toMatchObject({ mrIid: 1 });
    expect(t.gl.mrs).toHaveLength(1);
  });

  it.each([
    [
      'merged',
      (mr: FakeMr) => Object.assign(mr, { state: 'merged' }),
      /was merged; publication stopped/,
    ],
    [
      'closed',
      (mr: FakeMr) => Object.assign(mr, { state: 'closed' }),
      /was closed; publication stopped/,
    ],
    [
      'retargeted',
      (mr: FakeMr) => Object.assign(mr, { target_branch: 'release' }),
      /was retargeted or replaced; publication stopped/,
    ],
    [
      'opened from a fork',
      (mr: FakeMr) => Object.assign(mr, { source_project_id: 9999 }),
      /was retargeted or replaced; publication stopped/,
    ],
  ])(
    'a task MR a person %s stops publication before any push or write',
    async (_, change, refusal) => {
      const t = await publishFixture();
      await t.verifiedEdit();
      await t.call('publish', publish);
      change(t.gl.mrs[0]!);
      const head = t.head();
      await t.call('mastra_workspace_write_file', {
        path: `${SLUG}/src/util.js`,
        content: 'later\n',
      });
      await t.call('verify', { command: 'true' });
      const writes = t.gl.writes().length;
      await expect(t.call('publish', publish)).rejects.toThrow(refusal);
      expect(t.gl.writes()).toHaveLength(writes);
      expect(t.head()).toBe(head);
      // A definite stop before any remote effect leaves no new receipt.
      expect(t.gate.receipts.map((r) => r.outcome)).toEqual(['confirmed']);
    },
  );
});
