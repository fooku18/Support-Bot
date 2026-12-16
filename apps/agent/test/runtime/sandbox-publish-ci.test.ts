/**
 * `publish` and the CI definitions it runs: base reproductions, timeouts,
 * unreadable job discovery and declared pre-existing failures.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanupHarnesses } from '../../../sandbox/test/helpers.js';
import { readCheckouts } from '../../src/domain/publication/checkouts.js';
import { interruptedPublications } from '../../src/domain/publication/publication-phases.js';
import * as publisher from '../../src/domain/publication/publisher.js';
import {
  cleanupSessionFixtures,
  PROJECT,
  SLUG,
} from '../infrastructure/sandbox/session-fixtures.js';

import { publishFixture, timeOutJob, publish } from './sandbox-publish-fixtures.js';

afterEach(async () => {
  vi.restoreAllMocks();
  await cleanupHarnesses();
  cleanupSessionFixtures();
});

describe('the publish tool', () => {
  it('says to stop calling ci_job when the listing has no runnable job', async () => {
    const t = await publishFixture({
      files: { '.gitlab-ci.yml': "remote: {image: php, script: 'php -v'}" },
    });
    t.confirm();
    await t.call('clone_repository', { project: PROJECT });
    const listing = await t.text('ci_job', {});
    expect(listing).toContain('remote: image');
    expect(listing).toMatch(
      /\nNone of these jobs can run in the sandbox: run the checks of \S+ with verify, and don't call ci_job for it again in this run unless you change its CI configuration or publish names a CI job\./,
    );
    await t.call('mastra_workspace_write_file', {
      path: `${SLUG}/.gitlab-ci.yml`,
      content: 'test: [',
    });
    const unreadable = await t.text('ci_job', {});
    expect(unreadable).toContain('could not be read completely');
    expect(unreadable).not.toContain("don't call ci_job");
  });

  it('runs CI definitions by name and refuses a different failure after a base reproduction', async () => {
    const t = await publishFixture({
      files: {
        '.gitlab-ci.yml': [
          "default: {before_script: ['export CHECK=enabled']}",
          'unit: {script: [\'test "$CHECK" = enabled\']}',
          "lint: {script: ['echo src/index.js:1:; cat src/index.js; exit 1']}",
          "remote: {image: php, script: 'php -v'}",
        ].join('\n'),
      },
    });
    t.confirm();
    await t.call('clone_repository', { project: PROJECT });
    const tool = t.binding().tools.ci_job as {
      inputSchema: { safeParse(args: unknown): { success: boolean } };
    };
    expect(tool.inputSchema.safeParse({ job: 'unit', command: 'true' }).success).toBe(false);
    const listing = await t.text('ci_job', {});
    expect(listing).toContain('remote: image');
    expect(listing).not.toContain("don't call ci_job");
    expect(await t.text('ci_job', { job: 'lint' })).toContain('failed');
    const edit = (file: string, content: string) =>
      t.call('mastra_workspace_write_file', { path: `${SLUG}/${file}`, content });
    await edit('src/util.js', 'export const x = 1;');
    await t.call('verify', { command: 'true' });
    await t.call('ci_job', { job: 'lint' });
    const published = await t.text('publish', publish);
    expect(published).toContain('Open items: unit (not run: no sandbox job result)');
    expect(published).not.toContain('remote (');
    const description = t.gl.mrs[0]!.description;
    expect(description).toContain('CI job `unit` | not run');
    expect(description).toContain('CI job `lint` | preexisting (reproduced on the unchanged base');
    expect(description).toContain('CI job `remote` | unknown');
    await edit('src/index.js', 'different diagnostic');
    expect(await t.text('ci_job', { job: 'unit' })).toContain('succeeded');
    await t.call('ci_job', { job: 'lint' });
    await t.call('verify', { command: 'true' });
    const head = t.head();
    await expect(t.call('publish', publish)).rejects.toThrow(/CI job lint failed/);
    expect(t.head()).toBe(head);
  });

  it('publishes a verified edit after a CI job timeout and shows the timeout in the MR', async () => {
    const t = await publishFixture({ files: { '.gitlab-ci.yml': "slow: {script: 'sleep 30'}" } });
    t.confirm();
    await t.call('clone_repository', { project: PROJECT });
    const slowTree = () =>
      readCheckouts(t.paths)[0]!
        .verifications.find((entry) => entry.ciJob?.name === 'slow')!
        .treeDigest.slice(0, 12);
    await timeOutJob(t, 'slow');
    const baseTree = slowTree();
    await t.call('mastra_workspace_write_file', {
      path: `${SLUG}/src/util.js`,
      content: 'export const x = 1;',
    });
    await t.call('verify', { command: 'true' });
    await t.call('publish', publish);
    expect(t.gl.mrs[0]!.description).toContain(
      `CI job \`slow\` | timed_out (rerun on the current tree) | ${baseTree} |`,
    );
    await t.call('mastra_workspace_write_file', {
      path: `${SLUG}/src/util.js`,
      content: 'export const x = 2;',
    });
    await timeOutJob(t, 'slow');
    await expect(t.call('publish', publish)).rejects.toThrow(/passed on an older tree/);
    await t.call('verify', { command: 'true' });
    await t.call('publish', publish);
    const candidateTree = slowTree();
    expect(candidateTree).not.toBe(baseTree);
    expect(t.gl.mrs[0]!.description).toContain(`CI job \`slow\` | timed_out | ${candidateTree} |`);
  });

  it.each([true, false])(
    'refuses removal of an unresolved failing job (in base: %s)',
    async (inBase) => {
      const ci = "lint: {script: 'false'}";
      const t = await publishFixture({ files: { '.gitlab-ci.yml': inBase ? ci : '{}' } });
      await t.verifiedEdit();
      if (!inBase)
        await t.call('mastra_workspace_write_file', {
          path: `${SLUG}/.gitlab-ci.yml`,
          content: ci,
        });
      expect(await t.text('ci_job', { job: 'lint' })).toContain('failed');
      await t.call('mastra_workspace_write_file', {
        path: `${SLUG}/.gitlab-ci.yml`,
        content: '{}',
      });
      await t.call('verify', { command: 'true' });
      await expect(t.call('publish', publish)).rejects.toThrow(
        /CI job lint failed and was removed/,
      );
      expect(t.head()).toBeNull();
    },
  );

  it('refuses to remove a failed candidate job when a later base rerun timed out', async () => {
    const t = await publishFixture({
      files: {
        '.gitlab-ci.yml': "lint: {script: 'grep -q good src/util.js'}",
        'src/util.js': 'good',
      },
    });
    await t.verifiedEdit('bad');
    expect(await t.text('ci_job', { job: 'lint' })).toContain('failed');
    const edit = (content: string) =>
      t.call('mastra_workspace_write_file', { path: `${SLUG}/src/util.js`, content });
    await edit('good');
    expect(await t.text('ci_job', { job: 'lint' })).toContain('succeeded');
    await timeOutJob(t, 'lint');
    await edit('bad');
    await t.call('mastra_workspace_write_file', { path: `${SLUG}/.gitlab-ci.yml`, content: '{}' });
    await t.call('verify', { command: 'true' });
    await expect(t.call('publish', publish)).rejects.toThrow(/CI job lint failed and was removed/);
    expect(t.head()).toBeNull();
  });

  it.each([
    'unconfirmed draft',
    'draft read-back mismatch',
    'refused push',
    'restore at another head',
    'lost restore acknowledgement',
    'lost push acknowledgement',
  ])('guards a ready follow-up on %s', async (outcome) => {
    const t = await publishFixture();
    await t.verifiedEdit();
    await t.call('publish', publish);
    const old = t.head()!;
    await t.nextRun({ runId: 'draft-followup' });
    const mr = t.gl.mrs[0]!;
    Object.assign(mr, { draft: false, title: 'Reviewed' });
    await t.call('mastra_workspace_write_file', {
      path: `${SLUG}/src/util.js`,
      content: 'changed',
    });
    await t.call('verify', { command: 'true' });
    const notice = () => interruptedPublications(t.paths.root, 'draft-followup', [])[0];
    let beforePush: string | undefined;
    let duringRestore: string | undefined;
    const push = vi.spyOn(publisher, 'pushTaskBranch').mockImplementation(async (request) => {
      expect(mr.draft).toBe(true);
      beforePush = notice();
      if (outcome === 'lost push acknowledgement') request.beforePush?.();
      throw new publisher.PublisherError(
        'test push result',
        outcome !== 'lost push acknowledgement',
        null,
        outcome === 'lost push acknowledgement',
      );
    });
    if (outcome === 'unconfirmed draft' || outcome === 'draft read-back mismatch') {
      if (outcome === 'unconfirmed draft')
        t.gl.answers.set('mark_merge_request_draft', (validated) =>
          t.gl.failed(validated, 403, 'denied'),
        );
      else
        t.gl.answers.set('mark_merge_request_draft', (validated) =>
          t.gl.mrAnswer(validated, { ...mr, draft: true }),
        );
      await expect(t.call('publish', publish)).rejects.toThrow(
        /draft transition.*no push was sent/,
      );
      expect(push).not.toHaveBeenCalled();
      expect(t.gate.receipts.at(-1)?.outcome).toBe(
        outcome === 'draft read-back mismatch' ? 'uncertain' : 'failed',
      );
      const state = outcome === 'draft read-back mismatch' ? 'is unconfirmed' : 'was refused';
      expect(notice()).toContain(`draft transition for !${mr.iid} (${mr.web_url}) ${state}`);
    } else if (outcome === 'refused push') {
      t.gl.answers.set('get_merge_request', (validated) =>
        t.gl.mrAnswer(validated, { ...mr, draft: undefined }),
      );
      await expect(t.call('publish', publish)).rejects.toThrow(
        /push was refused.*nothing new was published.*!1 is ready again/,
      );
      expect(mr.draft).toBe(false);
      expect(notice()).toContain(`!${mr.iid} (${mr.web_url}) was restored to ready`);
      expect(t.gl.calls.at(-2)).toMatchObject({
        kind: 'mark_merge_request_ready',
        expected_sha: old,
        restore: true,
      });
    } else if (
      outcome === 'restore at another head' ||
      outcome === 'lost restore acknowledgement'
    ) {
      const newer = 'c'.repeat(40);
      t.gl.answers.set('mark_merge_request_ready', (validated) => {
        duringRestore = notice();
        Object.assign(mr, { draft: false, title: 'Reviewed', sha: newer });
        if (outcome === 'lost restore acknowledgement') throw new Error('answer lost');
        return t.gl.mrAnswer(validated, mr);
      });
      const failure = t.call('publish', publish);
      await expect(failure).rejects.toThrow(
        /push was refused.*Ready restoration for !1 was unconfirmed/,
      );
      expect(duringRestore).toContain(
        `ready restoration for !${mr.iid} (${mr.web_url}) is unconfirmed`,
      );
      if (outcome === 'restore at another head')
        await expect(failure).rejects.toThrow(`GitLab reports !1 ready at ${newer}`);
      expect(t.gate.receipts.at(-1)?.outcome).toBe('uncertain');
    } else {
      await expect(t.call('publish', publish)).rejects.toThrow(
        /push of commit [0-9a-f]{40} is unconfirmed/,
      );
      expect(mr.draft).toBe(true);
      expect(t.gl.calls.some((call) => call.kind === 'mark_merge_request_ready')).toBe(false);
      expect(t.gate.receipts.at(-1)?.outcome).toBe('uncertain');
    }
    if (push.mock.calls.length) {
      expect(beforePush).toContain(`!${mr.iid} (${mr.web_url}) was set to draft`);
      expect(beforePush).toContain('No push was sent');
    }
    expect(t.head()).toBe(old);
  });

  it('keeps a known CI failure blocking when an edit makes job discovery unreadable', async () => {
    const t = await publishFixture({ files: { '.gitlab-ci.yml': "lint: {script: 'false'}" } });
    await t.verifiedEdit();
    expect(await t.text('ci_job', { job: 'lint' })).toContain('failed');
    await t.call('mastra_workspace_write_file', {
      path: `${SLUG}/.gitlab-ci.yml`,
      content: 'lint: [',
    });
    await t.call('verify', { command: 'true' });
    await expect(t.call('publish', publish)).rejects.toThrow(
      /CI job lint failed.*could not be read/,
    );
    expect(t.head()).toBeNull();
  });

  it('keeps a CI job the change removes as an open item', async () => {
    const t = await publishFixture({
      files: { '.gitlab-ci.yml': "lint: {script: 'true'}\nunit: {script: 'true'}" },
    });
    await t.verifiedEdit();
    await t.call('mastra_workspace_write_file', {
      path: `${SLUG}/.gitlab-ci.yml`,
      content: "lint: {script: 'true'}",
    });
    await t.call('ci_job', { job: 'lint' });
    await t.call('verify', { command: 'true' });
    const published = await t.text('publish', publish);
    expect(published).toContain(
      'Open items: unit (base definition: unknown: removed by this change)',
    );
    expect(t.gl.mrs[0]!.draft).toBe(true);
  });

  it('publishes after a failed job passes and a later edit makes job discovery unreadable', async () => {
    const t = await publishFixture({
      files: { '.gitlab-ci.yml': "lint: {script: 'grep -q good src/util.js'}" },
    });
    await t.verifiedEdit('bad');
    expect(await t.text('ci_job', { job: 'lint' })).toContain('failed');
    await t.call('mastra_workspace_write_file', { path: `${SLUG}/src/util.js`, content: 'good' });
    expect(await t.text('ci_job', { job: 'lint' })).toContain('succeeded');
    await t.call('mastra_workspace_write_file', {
      path: `${SLUG}/.gitlab-ci.yml`,
      content: 'lint: [',
    });
    await t.call('verify', { command: 'true' });
    await t.call('publish', publish);
    expect(t.gl.mrs[0]!.description).toContain('CI job `.gitlab-ci.yml` | unknown');
  });

  it('publishes the corrected candidate job when only the base CI configuration is unreadable', async () => {
    const t = await publishFixture({
      files: {
        '.gitlab-ci.yml': ".checks: {script: 'true'}\nlint: {script: !reference [.checks, script]}",
      },
    });
    t.confirm();
    await t.call('clone_repository', { project: PROJECT });
    const setLint = (file: string) =>
      t.call('mastra_workspace_write_file', {
        path: `${SLUG}/.gitlab-ci.yml`,
        content: `lint: {script: 'test -f ${file}'}`,
      });
    await setLint('src/indx.js');
    expect(await t.text('ci_job', { job: 'lint' })).toContain('failed');
    await setLint('src/index.js');
    expect(await t.text('ci_job', { job: 'lint' })).toContain('succeeded');
    await t.call('publish', publish);
    const description = t.gl.mrs[0]!.description;
    expect(description).toContain('CI job `lint` | passed');
    expect(description).toContain('CI job `.gitlab-ci.yml` (base definition) | unknown');
  });

  it('keeps a failure on the candidate after the same job passes on another tree', async () => {
    const t = await publishFixture({
      files: {
        '.gitlab-ci.yml': "lint: {script: 'grep -q good src/util.js'}",
        'src/util.js': 'good',
      },
    });
    await t.verifiedEdit('bad');
    expect(await t.text('ci_job', { job: 'lint' })).toContain('failed');
    const edit = (content: string) =>
      t.call('mastra_workspace_write_file', { path: `${SLUG}/src/util.js`, content });
    await edit('second bad tree');
    expect(await t.text('ci_job', { job: 'lint' })).toContain('failed');
    await edit('good');
    expect(await t.text('ci_job', { job: 'lint' })).toContain('succeeded');
    await edit('bad');
    await t.call('verify', { command: 'true' });
    await expect(t.call('publish', publish)).rejects.toThrow(/CI job lint failed/);
    await edit('good candidate');
    await t.call('verify', { command: 'true' });
    await t.call('ci_job', { job: 'lint' });
    await t.call('publish', publish);
    expect(t.gl.mrs[0]!.description).toContain('CI job `lint` | passed');
  });

  it('uses the post-edit tree as input for the second CI definition', async () => {
    const t = await publishFixture({ files: { '.gitlab-ci.yml': "lint: {script: 'true'}" } });
    await t.verifiedEdit();
    await t.call('mastra_workspace_write_file', {
      path: `${SLUG}/.gitlab-ci.yml`,
      content: "lint: {script: 'echo edit > src/util.js'}",
    });
    await t.call('ci_job', { job: 'lint' });
    const runs = readCheckouts(t.paths)[0]!.verifications.filter((r) => r.ciJob?.name === 'lint');
    expect(runs.map((r) => r.status)).toEqual(['failed', 'passed']);
  });

  it('keeps a changed job failure blocking when its base definition has a declared failure', async () => {
    const t = await publishFixture({
      files: { '.gitlab-ci.yml': "lint: {script: 'echo old failure; exit 1'}" },
    });
    await t.verifiedEdit();
    const setLint = (script: string) =>
      t.call('mastra_workspace_write_file', {
        path: `${SLUG}/.gitlab-ci.yml`,
        content: `lint: {script: '${script}'}`,
      });
    const reason = 'Target pipeline 311 reports old failure for lint.';
    const runLint = () => t.text('ci_job', { job: 'lint', preexisting: { reason } });
    await setLint('echo new failure; exit 1');
    await t.call('verify', { command: 'true' });
    const [candidate, base] = (await runLint()).split('\nCI job lint (base definition) failed');
    expect(candidate).toContain(
      '[preexisting not applied: this change runs a different script for this job than the base; fix the failure or restore the base script]',
    );
    expect(base).toContain('old failure');
    await expect(t.call('publish', publish)).rejects.toThrow(/CI job lint failed/);
    expect(t.head()).toBeNull();
    await setLint('true');
    await t.call('verify', { command: 'true' });
    await runLint();
    await t.call('publish', publish);
    const description = t.gl.mrs[0]!.description;
    expect(description).toContain('CI job `lint` | passed');
    expect(description).toContain(`CI job \`lint\` (base definition) | preexisting (${reason})`);
  });

  it.each([
    ['no base definition', {}],
    ['a passing base definition', { '.gitlab-ci.yml': "lint: {script: 'echo base'}" }],
  ] as const)('keeps a runner-only candidate failure blocking with %s', async (_label, files) => {
    const t = await publishFixture({ files });
    await t.verifiedEdit();
    const setCi = (content: string) =>
      t.call('mastra_workspace_write_file', { path: `${SLUG}/.gitlab-ci.yml`, content });
    await setCi("lint: {script: 'false'}");
    expect(await t.text('ci_job', { job: 'lint' })).toContain('failed');
    const runnerOnly = "lint: {image: php, script: 'true'}";
    await setCi(runnerOnly);
    await t.call('verify', { command: 'true' });
    await expect(t.call('publish', publish)).rejects.toThrow(
      /CI job lint failed.*restore a runnable definition/,
    );
    await setCi("lint: {script: 'true'}");
    expect(await t.text('ci_job', { job: 'lint' })).toContain('succeeded');
    await setCi(runnerOnly);
    await t.call('verify', { command: 'true' });
    await t.call('publish', publish);
    expect(t.gl.mrs[0]!.description).toContain('CI job `lint` | unknown');
  });

  it('keeps a failed CI job blocking after its rerun times out on the same tree', async () => {
    const t = await publishFixture({ files: { '.gitlab-ci.yml': "lint: {script: 'exit 1'}" } });
    await t.verifiedEdit();
    expect(await t.text('ci_job', { job: 'lint' })).toContain('failed');
    await timeOutJob(t, 'lint');
    await t.nextRun();
    await t.call('verify', { command: 'true' });
    await expect(t.call('publish', publish)).rejects.toThrow(/CI job lint failed/);
    expect(t.head()).toBeNull();
  });

  it('keeps an exec failure blocking when a named rerun of its command times out', async () => {
    const t = await publishFixture({
      files: { '.gitlab-ci.yml': "lint: {script: 'false && npm test'}" },
    });
    await t.verifiedEdit();
    await t.call('exec', { command: 'set -eo pipefail\nfalse && npm test' });
    await timeOutJob(t, 'lint');
    await expect(t.call('publish', publish)).rejects.toThrow(/failed in exec/);
    expect(t.head()).toBeNull();
  });

  it('publishes the same head from a fix run when its only failed job is declared pre-existing', async () => {
    const t = await publishFixture({
      files: { '.gitlab-ci.yml': "lint: {script: 'echo src/index.js:1:; exit 1'}\n" },
    });
    await t.verifiedEdit();
    await t.call('publish', publish);
    const head = t.head();
    await t.nextRun({ fixOf: SLUG });
    await t.call('ci_job', { job: 'lint' });
    await expect(t.call('publish', publish)).rejects.toThrow(
      /CI job lint failed.*restore the base tree.*preexisting.reason/,
    );
    const reason =
      'Target pipeline 311 reports the same src/index.js:1 failure in the import check on the unchanged target branch. Its final diagnostic is:\n  expected | received deployment-secret-value.';
    const renderedReason = reason
      .replace('\n  ', ' ')
      .replace('|', '\\|')
      .replace('deployment-secret-value', '[redacted]');
    await t.call('ci_job', { job: 'lint', preexisting: { reason } });
    await t.call('publish', publish);
    expect(t.head()).toBe(head);
    expect(t.gl.mrs).toHaveLength(1);
    expect(t.gl.mrs[0]!.description).toContain(`CI job \`lint\` | preexisting (${renderedReason})`);
  });
});
