/**
 * `publish` in sandbox mode with `CODING_PUBLISH=on`: the plan gate and
 * cancellation before any GitLab call or acquire, a fresh verification of the
 * exact mirror, the task branch and the one task merge request per
 * (workspace, project), and the plan comparison.
 */
import fs from 'node:fs';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanupHarnesses } from '../../../sandbox/test/helpers.js';
import {
  planSha256,
  readDeviationReasons,
  recordPlanConfirmation,
} from '../../src/domain/sandbox/plan.js';
import { recordAcceptanceCase } from '../../src/domain/sandbox/acceptance.js';
import { SANDBOX_TOOLS } from '../../src/mastra/tools/sandbox.js';
import { validateGitlabOperation } from '../../src/integrations/gitlab/gitlab-operations.js';
import { FAKE_KEY_LINES, pemLine } from '../integrations/helpers/secret-fixtures.js';
import { git } from '../domain/publication/gitlab-fixtures.js';
import {
  cleanupSessionFixtures,
  FILES,
  PROJECT,
  SLUG,
} from '../infrastructure/sandbox/session-fixtures.js';

import {
  BRANCH,
  MARKER,
  PNG,
  publishFixture,
  publish,
  CASE,
  SECRET_BASIC,
  SHOT,
} from './sandbox-publish-fixtures.js';

afterEach(async () => {
  vi.restoreAllMocks();
  await cleanupHarnesses();
  cleanupSessionFixtures();
});

describe('the publish tool', () => {
  it('is registered only with CODING_PUBLISH=on, after the sandbox tools, whatever the plan state', async () => {
    const t = await publishFixture();
    expect(Object.keys(t.binding().tools)).toEqual([
      ...SANDBOX_TOOLS,
      'publish',
      'close_merge_request',
      'reopen_merge_request',
    ]);
    await t.nextRun({ fixOf: SLUG });
    expect(Object.keys(t.binding().tools)).toEqual([
      ...SANDBOX_TOOLS.filter((name) => name !== 'propose_plan'),
      'publish',
    ]);
    await t.nextRun({ publication: undefined });
    expect(Object.keys(t.binding().tools)).toEqual([...SANDBOX_TOOLS]);
    t.confirm();
    await t.nextRun({ publication: undefined });
    expect(Object.keys(t.binding().tools)).toEqual([...SANDBOX_TOOLS]);
  });

  it('before the plan is confirmed and after a cancel: refused with zero GitLab calls and zero acquires', async () => {
    const t = await publishFixture();
    await expect(t.call('publish', publish)).rejects.toThrow(/plan is not confirmed/);
    t.confirm();
    await t.nextRun();
    await t.call('clone_repository', { project: PROJECT });
    await t.nextRun();
    const calls = t.gl.calls.length;
    const acquires = t.acquires();
    t.controller().abort(new Error('cancelled_no_replay'));
    await expect(t.call('publish', publish)).rejects.toThrow(/cancelled_no_replay/);
    expect(t.gl.calls.length).toBe(calls);
    expect(t.gl.calls.map((c) => c.kind)).not.toContain('get_current_user');
    expect(t.acquires()).toBe(acquires);
    expect(t.gate.calls()).toBe(0);
    expect(t.head()).toBeNull();
  });

  it('refuses publication on the next run when the retained confirmation was cancelled', async () => {
    const t = await publishFixture();
    t.confirm();
    await t.nextRun({ planCancelled: async (record) => record.runId === 'run-0' });
    expect(t.binding().confirmed()).toBe(false);
    await expect(t.call('publish', publish)).rejects.toThrow(/plan is not confirmed/);
    expect(t.gate.calls()).toBe(0);
    expect(t.acquires()).toBe(0);
  });

  it('publishes the verified mirror to the task branch and one task MR; an edit needs a fresh verify; a follow-up updates the same MR', async () => {
    const t = await publishFixture();
    // Without any verification: refused before any remote effect.
    t.confirm();
    await t.nextRun();
    await t.call('clone_repository', { project: PROJECT });
    await t.call('mastra_workspace_write_file', { path: `${SLUG}/src/util.js`, content: 'x\n' });
    await expect(t.call('publish', publish)).rejects.toThrow(/publication refused/);
    expect(t.gl.writes()).toEqual([]);
    expect(t.gate.receipts).toEqual([]);
    expect(await t.text('verify', { command: 'true' })).toBeTruthy();
    const published = await t.text('publish', {
      ...publish,
      description: 'Changes util.js. deployment-secret-value',
    });
    expect(published).toMatch(/^Opened draft merge request !1 /);
    const head = t.head()!;
    expect(t.show(`${head}:src/util.js`)).toBe('x');
    expect(t.show(`${head}^:src/util.js`)).toBe('export {};');
    expect(
      git(path.join(t.root, 'remotes', 'app.git'), ['log', '-1', '--format=%an <%ae>', head]),
    ).toBe('Support Bot <bot@example.com>');
    expect(t.gl.mrs).toHaveLength(1);
    const mr = t.gl.mrs[0]!;
    expect(mr).toMatchObject({
      source_branch: BRANCH,
      target_branch: 'main',
      title: 'Draft: Fix the util export',
      draft: true,
    });
    expect(mr.description).toContain('Changes util.js. [redacted]');
    expect(mr.description).not.toContain('deployment-secret-value');
    expect(mr.description).toContain(MARKER);
    expect(mr.description).toContain(`Commit: ${head}`);
    expect(mr.description).toContain('## How I verified');
    expect(mr.description).toMatch(/\| `true` \| passed \| [0-9a-f]{12} \|/);
    expect(mr.description).toContain(
      'until its pipeline passes and its open verification items clear',
    );
    expect(mr.description).not.toContain('Independent review');
    expect(t.gate.receipts).toEqual([
      {
        project: PROJECT,
        outcome: 'confirmed',
        evidence: expect.objectContaining({ mrIid: 1, commit: head }),
      },
    ]);

    // An accepted edit after the verification: refused until verify runs again.
    await t.call('mastra_workspace_write_file', { path: `${SLUG}/src/util.js`, content: 'y\n' });
    const writes = t.gl.writes().length;
    await expect(t.call('publish', publish)).rejects.toThrow(/publication refused/);
    expect(t.gl.writes()).toHaveLength(writes);
    expect(t.head()).toBe(head);

    // A person edits the MR around the bot section; the follow-up keeps their text.
    mr.description = `Reviewer notes.\n\n${mr.description}`;
    await t.call('verify', { command: 'true' });
    await t.call('publish', { ...publish, title: 'Second round', description: 'Now y.' });
    expect(t.gl.mrs).toHaveLength(1);
    expect(t.show(`${t.head()}:src/util.js`)).toBe('y');
    expect(git(path.join(t.root, 'remotes', 'app.git'), ['rev-parse', `${t.head()}^`])).toBe(head);
    expect(mr.title).toBe('Draft: Second round');
    expect(mr.description.startsWith('Reviewer notes.\n\n')).toBe(true);
    expect(mr.description).toContain('Now y.');
    expect(mr.description).not.toContain('Changes util.js.');
    expect(mr.description.split(MARKER)).toHaveLength(2);

    // A title a person changed stays theirs.
    mr.title = 'Fix util (reviewed)';
    await t.call('mastra_workspace_write_file', { path: `${SLUG}/src/util.js`, content: 'z\n' });
    await t.call('verify', { command: 'true' });
    await t.call('publish', { ...publish, title: 'Third round' });
    expect(mr.title).toBe('Fix util (reviewed)');
    expect(t.gl.mrs).toHaveLength(1);
  });

  it("keeps its task MR when the target branch looks like a secret and a person's key header has no END line", async () => {
    // GitLab's answers reach publication through the runtime's redaction.
    const t = await publishFixture();
    // A valid branch name that starts like a Slack app token: an identity field, read exactly.
    const target = ['release/xapp', 'integration-v2'].join('-');
    git(path.join(t.root, 'remotes', 'app.git'), ['branch', target, 'main']);
    t.confirm();
    await t.nextRun();
    await t.call('clone_repository', { project: PROJECT, ref: target });
    await t.call('mastra_workspace_write_file', { path: `${SLUG}/src/util.js`, content: 'x\n' });
    await t.call('verify', { command: 'true' });
    expect(await t.text('publish', publish)).toMatch(/merge request !1 /);
    const mr = t.gl.mrs[0]!;
    expect(mr.target_branch).toBe(target);
    const read = validateGitlabOperation('get_merge_request', {
      project: '4242',
      merge_request_iid: 1,
    });
    expect(t.gl.mrAnswer(read, mr).data).toMatchObject({ target_branch: target });
    const url = `https://127.0.0.1/${PROJECT}/-/merge_requests/1`;
    expect(t.gate.receipts).toEqual([
      expect.objectContaining({
        outcome: 'confirmed',
        evidence: expect.objectContaining({ mrIid: 1, mrUrl: url, targetBranch: target }),
      }),
    ]);

    // A person pastes a key header without its END line above the agent's section.
    mr.description = `Reviewer notes.\n${pemLine('BEGIN', 'RSA ')}\n${FAKE_KEY_LINES[0]}\n\n${mr.description}`;
    const answered = t.gl.mrAnswer(read, mr).data as { description: string };
    expect(answered.description).not.toContain(FAKE_KEY_LINES[0]);
    expect(answered.description).toContain(MARKER);
    await t.call('mastra_workspace_write_file', { path: `${SLUG}/src/util.js`, content: 'y\n' });
    await t.call('verify', { command: 'true' });
    await t.call('publish', { ...publish, title: 'Second round', description: 'Now y.' });
    expect(t.gl.mrs).toHaveLength(1);
    expect(mr.description.startsWith('Reviewer notes.\n')).toBe(true);
    expect(mr.description).toContain('Now y.');
    expect(t.gate.receipts.map((receipt) => receipt.outcome)).toEqual(['confirmed', 'confirmed']);
    expect(t.gate.receipts[1]?.evidence).toMatchObject({ mrIid: 1, mrUrl: url });
  });

  it('publishes to a secret-looking project path and target branch, read exactly through the runtime', async () => {
    // Valid names that start like a GitLab runner token and a Slack app token.
    const project = ['example-group/glrt', 'deploy-tools'].join('-');
    const target = ['release/xapp', 'integration-v2'].join('-');
    const t = await publishFixture({ projects: [{ id: 4343, path: project, files: FILES }] });
    git(path.join(t.root, 'remotes', 'project-4343.git'), ['branch', target, 'main']);
    // GitLab names the upload by the project's path.
    t.gl.uploadsInto(`/${project}`);
    t.confirm();
    await t.nextRun();
    expect(await t.text('clone_repository', { project, ref: target })).toContain(
      `cloned ${project} (project 4343)`,
    );
    const slug = 'example-group__glrt-deploy-tools';
    await t.call('mastra_workspace_write_file', { path: `${slug}/src/util.js`, content: 'x\n' });
    await t.call('verify', { command: 'true' });
    keepMedia(t, SHOT, PNG);
    expect(await t.text('publish', { ...publish, project, media: [SHOT] })).toMatch(
      /merge request !1 /,
    );
    const mr = t.gl.mrs[0]!;
    const url = `https://127.0.0.1/${project}/-/merge_requests/1`;
    expect(mr).toMatchObject({ project_id: 4343, target_branch: target, web_url: url });
    const read = validateGitlabOperation('get_merge_request', {
      project: '4343',
      merge_request_iid: 1,
    });
    expect(t.gl.mrAnswer(read, mr).data).toMatchObject({ target_branch: target, web_url: url });
    expect(mr.description).toContain(`![${SHOT}](/uploads/0123456789abcdef/${SHOT})`);
    expect(t.gate.receipts).toEqual([
      expect.objectContaining({
        outcome: 'confirmed',
        evidence: expect.objectContaining({ mrIid: 1, mrUrl: url, targetBranch: target }),
      }),
    ]);
  });

  it('stops before any push, upload or reply when its task MR moved between two secret-looking branches', async () => {
    // Two valid branches that the free-text rules would both turn into `release/[redacted]`.
    const target = ['release/xapp', 'integration-v2'].join('-');
    const other = ['release/xapp', 'integration-v3'].join('-');
    const t = await publishFixture();
    const remote = path.join(t.root, 'remotes', 'app.git');
    git(remote, ['branch', target, 'main']);
    git(remote, ['branch', other, 'main']);
    t.confirm();
    await t.nextRun();
    await t.call('clone_repository', { project: PROJECT, ref: target });
    await t.call('mastra_workspace_write_file', { path: `${SLUG}/src/util.js`, content: 'x\n' });
    await t.call('verify', { command: 'true' });
    await t.call('publish', publish);
    // A person retargets the task MR.
    t.gl.mrs[0]!.target_branch = other;
    const head = t.head();
    await t.call('mastra_workspace_write_file', { path: `${SLUG}/src/util.js`, content: 'y\n' });
    await t.call('verify', { command: 'true' });
    keepMedia(t, SHOT, PNG);
    const writes = t.gl.writes().length;
    await expect(t.call('publish', { ...publish, media: [SHOT] })).rejects.toThrow(
      /was retargeted or replaced; publication stopped/,
    );
    expect(t.gl.writes()).toHaveLength(writes);
    expect(t.gl.calls.filter((c) => c.kind === 'reply_to_merge_request_discussion')).toEqual([]);
    expect(t.head()).toBe(head);
    expect(t.gate.receipts.map((receipt) => receipt.outcome)).toEqual(['confirmed']);
  });

  it('with draft merge requests: opens a draft, keeps the draft state on follow-ups and lists pre-existing failures', async () => {
    const t = await publishFixture();
    const draft = { draftMergeRequests: { reviewers: ['codereviewer'] } };
    t.confirm();
    await t.nextRun(draft);
    await t.call('clone_repository', { project: PROJECT });
    await t.call('mastra_workspace_write_file', { path: `${SLUG}/src/util.js`, content: 'x\n' });
    await t.call('verify', { command: 'true' });
    const reason = 'the same job fails on main with deployment-secret-value';
    await t.call('verify', { command: 'false', preexisting: { reason } }).catch(() => {});
    const opened = await t.text('publish', { ...publish, title: 'Draft: Fix the util export' });
    expect(opened).toMatch(/^Opened draft merge request !1 /);
    expect(opened).toContain('no acceptance case');
    const mr = t.gl.mrs[0]!;
    expect(mr).toMatchObject({ title: 'Draft: Fix the util export', draft: true });
    expect(t.gl.calls.find((c) => c.kind === 'create_merge_request')).toMatchObject({
      title: 'Fix the util export',
      draft: true,
    });
    expect(mr.description).toMatch(/\| `false` \| failed \(pre-existing\) \| [0-9a-f]{12} \|/);
    expect(mr.description).toContain(
      'Pre-existing failures:\n- `false`: the same job fails on main with [redacted]',
    );
    expect(mr.description).not.toContain('deployment-secret-value');
    expect(mr.description).toContain(
      'until its pipeline passes and its open verification items clear',
    );
    expect(t.gate.receipts[0]!.evidence).toMatchObject({ created: true, draft: true });

    await t.call('mastra_workspace_write_file', { path: `${SLUG}/src/util.js`, content: 'y\n' });
    await t.call('verify', { command: 'true' });
    await t.call('verify', { command: 'false', preexisting: { reason } }).catch(() => {});
    const updated = await t.text('publish', { ...publish, title: 'Second round' });
    expect(updated).toMatch(/^Updated draft merge request !1 /);
    expect(mr.title).toBe('Draft: Second round');

    Object.assign(mr, { title: 'Second round', draft: false });
    await t.call('mastra_workspace_write_file', { path: `${SLUG}/src/util.js`, content: 'z\n' });
    await t.call('verify', { command: 'true' });
    await t.call('verify', { command: 'false', preexisting: { reason } }).catch(() => {});
    const ready = await t.text('publish', { ...publish, title: 'Third round' });
    expect(ready).toMatch(/^Updated draft merge request !1 /);
    expect(ready).toContain('no acceptance case');
    expect(mr).toMatchObject({ title: 'Draft: Third round', draft: true });
    expect(mr.description).toContain(
      'until its pipeline passes and its open verification items clear',
    );
  });

  it('keeps a clean follow-up ready after a confirmed case passes on the candidate', async () => {
    const t = await publishFixture();
    await t.verifiedEdit();
    expect(await t.text('publish', publish)).toContain('no acceptance case');
    recordPlanConfirmation(t.paths, {
      confirmedBy: 'U1',
      confirmedAtMs: Date.now(),
      via: 'button',
      runId: 'run-1',
      planSha256: planSha256('new case'),
      requiresAcceptance: true,
    });
    recordAcceptanceCase(t.paths, CASE, planSha256('new case'));
    await expect(t.call('publish', publish)).rejects.toThrow(/has no candidate run/);
    await t.call('acceptance', { phase: 'candidate', command: 'true' });
    const mr = t.gl.mrs[0]!;
    Object.assign(mr, { draft: false, title: 'Reviewed' });
    expect(await t.text('publish', publish)).toContain('Published');
    expect(t.gl.calls.some((call) => call.kind === 'mark_merge_request_draft')).toBe(false);
    expect(mr.draft).toBe(false);
  });

  it('redacts the checks of the verification section before cutting them', async () => {
    const t = await publishFixture();
    await t.verifiedEdit();
    const long = `true ${'x'.repeat(110)} deployment-secret-value`;
    await t.call('verify', { command: long });
    await t.call('verify', { command: 'true deployment-secret-value' });
    await t.text('publish', publish);
    const description = t.gl.mrs[0]!.description;
    expect(description).toContain('| `true [redacted]` | passed |');
    expect(description).toContain(`| \`true ${'x'.repeat(110)} [red\` | passed |`);
    expect(description).not.toContain('deployment-');
  });

  it('redacts a secret in a check directory, in a long pre-existing reason and in both of its forms', async () => {
    const t = await publishFixture();
    await t.verifiedEdit();
    await t.call('mastra_workspace_write_file', {
      path: `${SLUG}/deployment-secret-value/keep.txt`,
      content: 'x\n',
    });
    await t.call('verify', { command: 'true' });
    await t.call('verify', { command: 'true', cwd: 'deployment-secret-value' });
    await t.call('verify', { command: `true ${SECRET_BASIC}deployment-secret-value` });
    const reason = `${'r'.repeat(200)} deployment-secret-value`;
    await t.call('verify', { command: 'false', preexisting: { reason } }).catch(() => {});
    await t.text('publish', publish);
    const description = t.gl.mrs[0]!.description;
    expect(description).toContain('| `true` in `[redacted]` | passed |');
    expect(description).toContain('| `true [redacted][redacted]` | passed |');
    expect(description).toContain(`- \`false\`: ${'r'.repeat(200)} [redacted]`);
    expect(description).not.toContain('deployment-');
    expect(description).not.toContain(SECRET_BASIC.slice(0, 12));
  });

  it('refuses to publish while a check that failed in exec has no later verify', async () => {
    const t = await publishFixture();
    await t.verifiedEdit();
    expect(await t.text('exec', { command: 'false && npx knip' })).toContain(
      'this check failed: publish waits until verify runs it again',
    );
    await expect(t.call('publish', publish)).rejects.toThrow(
      /`false && npx knip` failed in exec \(run it with verify: fixed, or declared preexisting; or replace it on a changed tree\)/,
    );
    expect(t.gl.writes()).toEqual([]);
    await t
      .call('verify', {
        command: 'false && npx knip',
        preexisting: { reason: 'knip reports the same unused export on main' },
      })
      .catch(() => {});
    expect(await t.text('publish', publish)).toMatch(/^Opened draft merge request /);
  });

  it('checks the verification before the plan, so its refusal costs no plan refusal and keeps no reason', async () => {
    const t = await publishFixture();
    recordPlanConfirmation(t.paths, {
      confirmedBy: 'U1',
      confirmedAtMs: Date.now(),
      runId: 'run-2',
      planSha256: planSha256('{}'),
      via: 'button',
      plan: {
        goal: 'Document it.',
        acceptance: CASE,
        changes: [
          {
            file: `${SLUG}/README.md`,
            what: 'Document it.',
            symbols: [],
            noSymbolsBecause: 'Documentation only.',
          },
        ],
        checks: [],
        assumptions: [],
      },
    });
    await t.nextRun();
    await t.call('clone_repository', { project: PROJECT });
    await t.call('mastra_workspace_write_file', { path: `${SLUG}/src/util.js`, content: 'x\n' });
    const deviations = [{ file: `${SLUG}/src/util.js`, reason: 'The fix lives here.' }];
    await expect(t.call('publish', { ...publish, planDeviations: deviations })).rejects.toThrow(
      /publication refused: .* has no verification/,
    );
    expect(readDeviationReasons(t.paths, planSha256('{}'))).toEqual({});
    await t.call('verify', { command: 'true' });
    await expect(t.call('publish', publish)).rejects.toThrow(/Refusal 1 of 2/);
  });

  it('compares the changed files with the confirmed plan: the run that confirmed it refuses twice with the criteria, then lists them; a follow-up and a handoff run', async () => {
    const t = await publishFixture();
    recordPlanConfirmation(t.paths, {
      confirmedBy: 'U1',
      confirmedAtMs: Date.now(),
      runId: 'run-2',
      planSha256: planSha256('{}'),
      via: 'button',
      plan: {
        goal: 'Export fixed from util.',
        acceptance: CASE,
        changes: [
          {
            file: `${SLUG}/src/util.js`,
            what: 'Export fixed.',
            symbols: [],
            noSymbolsBecause: 'A new constant without callers.',
          },
          {
            file: `${SLUG}/README.md`,
            what: 'Document it.',
            symbols: [],
            noSymbolsBecause: 'Documentation only.',
          },
          {
            file: 'group__other/x.js',
            what: 'Use fixed.',
            symbols: [],
            noSymbolsBecause: 'Another checkout.',
          },
        ],
        checks: [],
        assumptions: [],
      },
    });
    await t.nextRun();
    await t.call('clone_repository', { project: PROJECT });
    await t.call('mastra_workspace_write_file', { path: `${SLUG}/src/util.js`, content: 'x\n' });
    await t.call('mastra_workspace_write_file', { path: `${SLUG}/src/extra.js`, content: 'e\n' });
    await t.call('mastra_workspace_write_file', {
      path: `${SLUG}/package-lock.json`,
      content: '{}\n',
    });
    await t.call('exec', { command: 'mv src/index.js src/main.js' });
    await t.call('verify', { command: 'true' });
    const missing =
      /differ from the confirmed plan; nothing was published[\s\S]*`example-group__app\/src\/extra\.js` \(not in the plan\), `example-group__app\/src\/index\.js` \(not in the plan\), `example-group__app\/src\/main\.js` \(not in the plan\), `example-group__app\/README\.md` \(planned, unchanged\)/;
    await expect(t.call('publish', publish)).rejects.toThrow(missing);
    expect(t.results.at(-1)).toMatch(
      /Refusal 1 of 2[\s\S]*Acceptance case: util\.js exports fixed\./,
    );
    expect(t.gl.writes()).toEqual([]);
    await expect(
      t.call('publish', {
        ...publish,
        planDeviations: [
          { file: `${SLUG}/src/extra.js`, reason: 'A shared helper.' },
          { file: `${SLUG}/src/never.js`, reason: 'Not changed at all.' },
          { file: 'group__other/x.js', reason: 'Another checkout.' },
        ],
      }),
    ).rejects.toThrow(
      /each of: `example-group__app\/src\/index\.js` \(not in the plan\), `example-group__app\/src\/main\.js` \(not in the plan\), `example-group__app\/README\.md` \(planned, unchanged\)\. \(Refusal 2 of 2/,
    );
    expect(t.gate.receipts).toEqual([]);
    expect(Object.keys(readDeviationReasons(t.paths, planSha256('{}')))).toEqual([
      `${SLUG}/src/extra.js`,
    ]);
    await t.call('publish', {
      ...publish,
      planDeviations: [
        { file: `/workspace/${SLUG}/src/main.js`, reason: 'Renamed to match the entry point.' },
      ],
    });
    expect(t.results.at(-1)).toContain(
      'The confirmed plan also changes files in group__other, with no merge request in this thread yet',
    );
    const mr = t.gl.mrs[0]!;
    expect(mr.description).toContain(
      [
        'Changes util.js.',
        '',
        '## Changes beyond the plan',
        '',
        '- `example-group__app/src/extra.js` (not in the plan): A shared helper.',
        '- `example-group__app/src/index.js` (not in the plan): no reason given',
        '- `example-group__app/src/main.js` (not in the plan): Renamed to match the entry point.',
        '- `example-group__app/README.md` (planned, unchanged): no reason given',
      ].join('\n'),
    );
    expect(mr.description).not.toContain('package-lock.json');

    await t.nextRun();
    await t.call('mastra_workspace_write_file', { path: `${SLUG}/src/more.js`, content: 'm\n' });
    await t.call('verify', { command: 'true' });
    await t.call('publish', { ...publish, description: 'Adds more.' });
    expect(mr.description).toContain(
      '- `example-group__app/src/more.js` (not in the plan): no reason given',
    );
    expect(mr.description).toContain(
      '- `example-group__app/src/extra.js` (not in the plan): A shared helper.',
    );

    await t.nextRun({ fixOf: SLUG });
    await t.call('mastra_workspace_write_file', { path: `${SLUG}/src/fix.js`, content: 'f\n' });
    await t.call('verify', { command: 'true' });
    await t.call('publish', publish);
    expect(t.results.at(-1)).toContain('merge request !1');
    expect(t.results.at(-1)).not.toContain('The confirmed plan also changes');

    await t.nextRun({ handoffOf: 'run-2' });
    await t.call('mastra_workspace_write_file', { path: `${SLUG}/src/most.js`, content: 'm\n' });
    await t.call('verify', { command: 'true' });
    await expect(t.call('publish', publish)).rejects.toThrow(/Refusal 1 of 2/);
  });
});

/** A media file in the sandbox's media directory, as screenshot and record_video keep them. */
function keepMedia(t: Awaited<ReturnType<typeof publishFixture>>, name: string, content: Buffer) {
  const dir = path.join(t.harness().workspace, '.media');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, name), content);
}
