/**
 * `publish` in sandbox mode with `CODING_PUBLISH=on` through
 * `createSandboxBinding`, against the real daemon in process, a real Git
 * remote, a fake typed GitLab, and an in-memory receipt gate with the semantics
 * of `publicationGate`: the plan gate and cancellation before any GitLab call
 * or acquire, a fresh verification of the exact mirror, the task branch and the
 * one task merge request per (workspace, project), a sandbox loss, uncertain
 * outcomes that are never replayed, merge requests a person merged, closed or
 * retargeted, media, and the credential.
 */
import fs from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { compileDocument } from '../../../admin/src/compile.js';
import { cleanupHarnesses } from '../../../sandbox/test/helpers.js';
import { nativeReadServices } from '../../src/application/bindings/read-services.js';
import { deriveCoordinatorConfig } from '../../src/application/configuration/config.js';
import { ConfigUnavailable } from '../../src/contracts/config-unavailable.js';
import type { IntakeRequest } from '../../src/contracts/dto.js';
import {
  isUncertainPublication,
  PUBLICATION_UNCERTAIN_REFUSAL,
  PublicationRefusal,
  type PublicationGate,
  type PublishRecord,
} from '../../src/domain/publication/publication-record.js';
import { readCheckouts } from '../../src/domain/publication/checkouts.js';
import { readIntent } from '../../src/domain/publication/publisher.js';
import { interruptedPublications } from '../../src/domain/publication/publication-phases.js';
import * as publisher from '../../src/domain/publication/publisher.js';
import {
  planSha256,
  readDeviationReasons,
  recordPlanConfirmation,
} from '../../src/domain/sandbox/plan.js';
import {
  readAcceptance,
  recordAcceptanceRun,
  recordAcceptanceCase,
  type AcceptanceCase,
} from '../../src/domain/sandbox/acceptance.js';
import {
  mergeRequestTitle,
  operationScopeLabel,
  withoutDraftPrefix,
  type ValidatedGitlabArgs,
} from '../../src/integrations/gitlab/gitlab-operations.js';
import {
  normalizeGitlabOutput,
  type GitlabNormalizedResult,
} from '../../src/integrations/gitlab/gitlab-rest-adapter.js';
import {
  BOT_END,
  BOT_START,
  currentBotSection,
  replaceBotSection,
  taskMarkerOf,
} from '../../src/integrations/gitlab/mr-bot-section.js';
import { DaemonClient } from '../../src/infrastructure/sandbox/daemon-client.js';
import { GitlabNotSentError } from '../../src/domain/publication/publish-project.js';
import { createReadServiceTools } from '../../src/mastra/tools/read-services.js';
import {
  createSandboxBinding,
  SANDBOX_TOOLS,
  type SandboxToolsContext,
} from '../../src/mastra/tools/sandbox.js';
import { git } from '../domain/publication/gitlab-fixtures.js';
import {
  cleanupSessionFixtures,
  PROJECT,
  sessionFixture,
  SLUG,
  WORKSPACE_ID,
} from '../infrastructure/sandbox/session-fixtures.js';
import { testSelection } from '../model-fixture.js';
import { scriptedAnthropic, type ScriptedReply } from '../scripted-anthropic.js';

type Executable = { execute(args: unknown, context: unknown): Promise<unknown> };

/** The channel's GitLab credential in these tests; it must never surface. */
const GITLAB_TOKEN = 'glpat-synthetic-credential-0123456789';
const BRANCH = `support-agent/${WORKSPACE_ID.slice(0, 16)}`;
const MARKER = `[task:${WORKSPACE_ID}]`;
const PNG = Buffer.concat([
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
  Buffer.from('synthetic image data'),
]);
const SHOT = 'screenshot-20261202T120000Z-0123abcd.png';

afterEach(async () => {
  vi.restoreAllMocks();
  await cleanupHarnesses();
  cleanupSessionFixtures();
});

interface FakeMr {
  iid: number;
  project_id: number;
  source_project_id: number;
  target_project_id: number;
  web_url: string;
  source_branch: string;
  target_branch: string;
  state: string;
  title: string;
  draft: boolean;
  description: string;
  sha?: string;
  closed_by?: { id: number } | null;
}

/**
 * The fake GitLab of `sessionFixture` plus what publication reads and
 * writes. `answer` replaces GitLab's answer to one operation.
 */
function publishingGitlab(
  base: (validated: ValidatedGitlabArgs) => Promise<GitlabNormalizedResult>,
) {
  const mrs: FakeMr[] = [];
  const calls: ValidatedGitlabArgs[] = [];
  const answers = new Map<string, (validated: ValidatedGitlabArgs) => GitlabNormalizedResult>();
  let uploadProject = '/-/project/4242';
  const ok = (validated: ValidatedGitlabArgs, data: unknown): GitlabNormalizedResult => ({
    ok: true,
    operation: validated.kind,
    project: operationScopeLabel(validated),
    data,
    pagination: {},
    truncated: false,
    warnings: [],
  });
  /** A merge request answer through the real normalizer (it cuts a description at 12,000 characters). */
  const mrAnswer = (validated: ValidatedGitlabArgs, data: unknown) =>
    normalizeGitlabOutput({
      operation: validated.kind,
      project: operationScopeLabel(validated),
      status: 'completed',
      httpStatus: 200,
      output: JSON.stringify(data),
    });
  const failed = (validated: ValidatedGitlabArgs, httpStatus: number, message: string) =>
    normalizeGitlabOutput({
      operation: validated.kind,
      project: operationScopeLabel(validated),
      status: 'failed',
      httpStatus,
      output: JSON.stringify({ message }),
    });
  const created = (validated: ValidatedGitlabArgs): GitlabNormalizedResult => {
    if (validated.kind !== 'create_merge_request') throw new Error('not a creation');
    if (mrs.some((mr) => mr.source_branch === validated.source_branch && mr.state === 'opened'))
      return failed(validated, 409, 'Another open merge request already exists');
    const iid = mrs.length + 1;
    const mr: FakeMr = {
      iid,
      project_id: 4242,
      source_project_id: 4242,
      target_project_id: 4242,
      web_url: `https://127.0.0.1/${PROJECT}/-/merge_requests/${iid}`,
      source_branch: validated.source_branch,
      target_branch: validated.target_branch,
      state: 'opened',
      title: mergeRequestTitle(validated.title, validated.draft === true),
      draft: validated.draft === true,
      description: validated.description ?? '',
    };
    mrs.push(mr);
    return mrAnswer(validated, mr);
  };
  const updated = (validated: ValidatedGitlabArgs): GitlabNormalizedResult => {
    if (validated.kind !== 'update_merge_request') throw new Error('not an update');
    // As the tool runtime: the section goes into the description it reads
    // whole; the title only while it is still the expected one.
    const mr = mrs.find((entry) => entry.iid === validated.merge_request_iid)!;
    const notSent = (reason: string) =>
      new GitlabNotSentError(`merge request update not sent: ${reason}`);
    if (mr.source_project_id !== mr.project_id || mr.target_project_id !== mr.project_id)
      throw notSent('the merge request comes from another project');
    if (validated.bot_section !== undefined) {
      const current = currentBotSection(mr.description);
      if (
        replaceBotSection(mr.description, validated.bot_section) !== null &&
        (current === null ||
          taskMarkerOf(current)?.marker !== taskMarkerOf(validated.bot_section)?.marker)
      )
        throw notSent("its description no longer carries the task's section");
    }
    const description =
      validated.bot_section === undefined
        ? mr.description
        : replaceBotSection(mr.description, validated.bot_section);
    if (description === null)
      throw new GitlabNotSentError(
        "merge request update not sent: its description holds the agent's section markers more than once or out of order",
      );
    if (
      validated.title !== undefined &&
      (validated.expected_title === undefined ||
        withoutDraftPrefix(mr.title) === withoutDraftPrefix(validated.expected_title))
    )
      mr.title = mergeRequestTitle(validated.title, mr.draft);
    mr.description = description;
    return mrAnswer(validated, mr);
  };
  const gitlab = async (validated: ValidatedGitlabArgs): Promise<GitlabNormalizedResult> => {
    calls.push(validated);
    const answer = answers.get(validated.kind);
    if (answer) return answer(validated);
    switch (validated.kind) {
      case 'get_current_user':
        return ok(validated, {
          username: 'support-bot',
          name: 'Support Bot',
          email: 'bot@example.com',
        });
      case 'list_merge_requests':
        return mrAnswer(
          validated,
          mrs.filter((mr) => mr.source_branch === validated.source_branch),
        );
      case 'get_merge_request': {
        const mr = mrs.find((entry) => entry.iid === validated.merge_request_iid);
        return mr ? mrAnswer(validated, mr) : failed(validated, 404, '404 Not found');
      }
      case 'mark_merge_request_draft':
      case 'mark_merge_request_ready': {
        const mr = mrs.find((entry) => entry.iid === validated.merge_request_iid)!;
        if (taskMarkerOf(currentBotSection(mr.description) ?? '')?.workspaceId !== validated.task)
          throw new GitlabNotSentError('not the task merge request');
        mr.draft = validated.kind === 'mark_merge_request_draft';
        mr.title = mergeRequestTitle(mr.title, mr.draft);
        mr.sha = validated.expected_sha;
        return mrAnswer(validated, mr);
      }
      case 'create_merge_request':
        return created(validated);
      case 'update_merge_request':
        return updated(validated);
      case 'set_merge_request_state': {
        const mr = mrs.find((entry) => entry.iid === validated.merge_request_iid)!;
        const notSent = (reason: string) =>
          new GitlabNotSentError(`merge request ${validated.state_event} not sent: ${reason}`);
        if (
          mr.source_branch !== `support-agent/${validated.task.slice(0, 16)}` ||
          taskMarkerOf(currentBotSection(mr.description) ?? '')?.workspaceId !== validated.task
        )
          throw notSent('the merge request is not the task merge request');
        if (mr.state !== (validated.state_event === 'close' ? 'opened' : 'closed'))
          throw notSent(`the merge request is ${mr.state}`);
        if (validated.state_event === 'reopen' && mr.closed_by?.id !== 1)
          throw notSent('a person closed the merge request, so only a person reopens it');
        Object.assign(
          mr,
          validated.state_event === 'close'
            ? { state: 'closed', closed_by: { id: 1 } }
            : { state: 'opened', closed_by: null },
        );
        return mrAnswer(validated, mr);
      }
      case 'upload_project_file': {
        const url = `/uploads/0123456789abcdef/${validated.file_name}`;
        return ok(validated, {
          markdown: `![${validated.file_name}](${url})`,
          url,
          full_path: `${uploadProject}${url}`,
        });
      }
      default:
        return base(validated);
    }
  };
  const writes = () =>
    calls.filter((c) =>
      [
        'create_merge_request',
        'update_merge_request',
        'set_merge_request_state',
        'mark_merge_request_draft',
        'mark_merge_request_ready',
        'upload_project_file',
      ].includes(c.kind),
    );
  return {
    gitlab,
    mrs,
    calls,
    writes,
    answers,
    /** GitLab's creation of an MR, for an answer that does more around it. */
    created,
    failed,
    mrAnswer,
    /** GitLab's update of an MR (as the tool runtime sends it), likewise. */
    updated,
    uploadsInto(prefix: string) {
      uploadProject = prefix;
    },
  };
}

/** `native_agents.publications` of one task in memory, as `publicationGate` keeps it. */
function memoryGate() {
  const receipts: Array<{ project: string; outcome: string; evidence: PublishRecord | null }> = [];
  let calls = 0;
  const gate: PublicationGate = async (project, send) => {
    calls += 1;
    if (receipts.some((receipt) => receipt.outcome === 'uncertain'))
      throw new PublicationRefusal(PUBLICATION_UNCERTAIN_REFUSAL);
    let receipt: (typeof receipts)[number] | undefined;
    try {
      const evidence = await send(async () => {
        receipt = { project, outcome: 'uncertain', evidence: null };
        receipts.push(receipt);
      });
      if (receipt) Object.assign(receipt, { outcome: 'confirmed', evidence });
      return evidence;
    } catch (error) {
      if (receipt && !isUncertainPublication(error)) receipt.outcome = 'failed';
      throw error;
    }
  };
  return { gate, receipts, calls: () => calls };
}

async function publishFixture(options?: Parameters<typeof sessionFixture>[0]) {
  const f = await sessionFixture(options);
  const gl = publishingGitlab(f.gitlab);
  const gate = memoryGate();
  const logged: string[] = [];
  const log = {
    ...f.log,
    info: (message: string) => logged.push(message),
    warn: (message: string) => logged.push(message),
    error: (message: string) => logged.push(message),
  };
  const runs: AbortController[] = [];
  const make = async (extra: Partial<SandboxToolsContext> = {}) => {
    const controller = new AbortController();
    runs.push(controller);
    return createSandboxBinding({
      storageDir: f.storageDir,
      gitlabHost: '127.0.0.1',
      gitlabToken: GITLAB_TOKEN,
      gitlabAssignment: { teamId: 'TTEAM', channelId: 'CCHAN', instanceId: 'ti_1' },
      redact: (text) =>
        ['deployment-secret-value', SECRET_BASIC].reduce(
          (value, literal) => value.replaceAll(literal, '[redacted]'),
          text,
        ),
      log,
      gitlab: gl.gitlab,
      transportUrl: f.transportUrl,
      workspaceId: WORKSPACE_ID,
      runId: `run-${runs.length}`,
      runSeq: runs.length,
      signal: controller.signal,
      authorize: async () => controller.signal.throwIfAborted(),
      deadlineAt: Date.now() + 120_000,
      sandbox: { provider: f.provider, commandTimeoutMs: 10_000, unavailable: () => null },
      status: () => {},
      pollMs: 20,
      publication: gate.gate,
      ...extra,
    });
  };
  let binding = await make();
  const results: string[] = [];
  const call = async (name: string, args: unknown) => {
    try {
      const result = await (binding.tools[name] as unknown as Executable).execute(args, {});
      results.push(JSON.stringify(result));
      return result;
    } catch (error) {
      results.push(String((error as Error).message));
      throw error;
    }
  };
  const text = async (name: string, args: unknown) => String(await call(name, args));
  const confirm = () =>
    recordPlanConfirmation(f.paths, {
      confirmedBy: 'U1',
      confirmedAtMs: Date.now(),
      runId: 'run-0',
      planSha256: planSha256('the plan'),
      via: 'button',
    });
  const remote = path.join(f.root, 'remotes', 'app.git');
  return {
    ...f,
    gl,
    gate,
    logged,
    results,
    call,
    text,
    confirm,
    binding: () => binding,
    controller: () => runs.at(-1)!,
    async nextRun(extra: Partial<SandboxToolsContext> = {}) {
      binding.close();
      binding = await make(extra);
    },
    acquires: () => f.provider.calls.filter((c) => /^acquire /.test(c)).length,
    /** The task branch's head on the remote, or null. */
    head: () => {
      const listed = git(remote, [
        'for-each-ref',
        '--format=%(objectname)',
        `refs/heads/${BRANCH}`,
      ]);
      return listed === '' ? null : listed;
    },
    show: (spec: string) => git(remote, ['show', spec]),
    /** A confirmed plan, the project cloned and a verified edit, all in this run. */
    async verifiedEdit(content = 'export const fixed = true;\n') {
      confirm();
      await this.nextRun();
      await call('clone_repository', { project: PROJECT });
      await call('mastra_workspace_write_file', { path: `${SLUG}/src/util.js`, content });
      expect(await text('verify', { command: 'true' })).toMatch(/passed|exit 0|exited 0/i);
    },
  };
}

async function timeOutJob(t: Awaited<ReturnType<typeof publishFixture>>, job: string) {
  vi.spyOn(DaemonClient.prototype, 'exec').mockResolvedValueOnce({
    exitCode: null,
    signal: 'SIGTERM',
    timedOut: true,
    output: '',
    outputTruncated: false,
  });
  expect(await t.text('ci_job', { job })).toContain('timed_out');
}

const publish = { project: PROJECT, title: 'Fix the util export', description: 'Changes util.js.' };
const CASE = {
  case: 'util.js exports fixed.',
  fixture: 'The module itself.',
  services: [],
  projects: [PROJECT],
  expected: 'util.js exports fixed.',
  interface: 'library' as const,
  comparison: { applies: false as const, reason: 'A new export.' },
};
const SECRET_BASIC = Buffer.from('oauth2:deployment-secret-value').toString('base64');

describe('the publish tool', () => {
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
    expect(await t.text('ci_job', {})).toContain('remote: image');
    expect(await t.text('ci_job', { job: 'lint' })).toContain('failed');
    const edit = (file: string, content: string) =>
      t.call('mastra_workspace_write_file', { path: `${SLUG}/${file}`, content });
    await edit('src/util.js', 'export const x = 1;');
    await t.call('verify', { command: 'true' });
    await t.call('ci_job', { job: 'lint' });
    await t.call('publish', publish);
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

  it('is registered only with CODING_PUBLISH=on, after the sandbox tools', async () => {
    const t = await publishFixture();
    expect(Object.keys(t.binding().tools)).toEqual([
      ...SANDBOX_TOOLS,
      'publish',
      'close_merge_request',
      'reopen_merge_request',
    ]);
    await t.nextRun({ fixOf: SLUG });
    expect(Object.keys(t.binding().tools)).toEqual([...SANDBOX_TOOLS, 'publish']);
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
      /this CI fix run publishes only the checkout group__other/,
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
    await expect(t.call('publish', publish)).rejects.toThrow(/task MR creation failed/);
    const head = t.head()!;
    expect(head).toMatch(/^[0-9a-f]{40}$/);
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
    t.gl.answers.delete('update_merge_request');
    await t.nextRun();
    const writes = t.gl.writes().length;
    await expect(t.call('publish', publish)).rejects.toThrow(/publication_uncertain_do_not_replay/);
    expect(t.gl.writes()).toHaveLength(writes);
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
    await t.nextRun();
    const writes = t.gl.writes().length;
    await expect(t.call('publish', publish)).rejects.toThrow(/publication_uncertain_do_not_replay/);
    expect(t.gl.writes()).toHaveLength(writes);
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
    await t.nextRun();
    const writes = t.gl.writes().length;
    await expect(t.call('publish', publish)).rejects.toThrow(/publication_uncertain_do_not_replay/);
    expect(t.gl.writes()).toHaveLength(writes);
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

describe('the independent review (CODING_REVIEW=advise)', () => {
  const models: Array<Awaited<ReturnType<typeof scriptedAnthropic>>> = [];
  afterEach(async () => {
    for (const model of models.splice(0)) await model.close();
  });
  const reviewed = async (replies: ScriptedReply[], lint = 'true') => {
    const model = await scriptedAnthropic(replies);
    models.push(model);
    const t = await publishFixture({ files: { '.gitlab-ci.yml': `lint: {script: '${lint}'}` } });
    t.confirm();
    await t.nextRun({
      deadlineAt: Date.now() + 600_000,
      review: { model: () => model.binding, outputTokens: 256 },
    });
    await t.call('clone_repository', { project: PROJECT });
    await t.call('mastra_workspace_write_file', {
      path: `${SLUG}/src/util.js`,
      content: 'export const fixed = true;\n',
    });
    await t.call('verify', { command: 'true' });
    return { t, model };
  };

  it('reviews the verified change before the push with a fresh context and lists its findings in the task MR', async () => {
    const { t, model } = await reviewed([
      { tool: 'mastra_workspace_read_file', input: { path: `${SLUG}/src/util.js` } },
      {
        tool: 'mastra_workspace_grep',
        input: { pattern: 'FIXED', path: `${SLUG}/src/util.js`, caseSensitive: false },
      },
      {
        tool: 'report_review',
        input: {
          summary: 'Small change.',
          findings: [
            {
              severity: 'follow-up',
              file: `${SLUG}/src/util.js`,
              line: 1,
              reason: 'Ask @jane.doe about deployment-secret-value',
            },
          ],
        },
      },
    ]);
    await t.call('ci_job', { job: 'lint' });
    await t.call('publish', publish);
    const first = JSON.stringify(model.requests[0]!.messages);
    expect(first).toContain(`Review the change to the checkout ${SLUG}`);
    expect(first).toContain('+export const fixed = true;');
    expect(first).toContain('## How I verified');
    expect(first).not.toContain('Changes util.js.');
    expect(JSON.stringify(model.requests[1]!.messages)).toContain('export const fixed = true;');
    expect(JSON.stringify(model.requests[2]!.messages)).toContain(
      `${SLUG}/src/util.js:1:14: export const fixed = true;`,
    );
    const description = t.gl.mrs[0]!.description;
    const lintRow = description.match(/^\| CI job `lint` \| passed \| [a-f0-9]{12} \|$/m)?.[0];
    expect(lintRow).toBeDefined();
    expect(first).toContain(lintRow);
    expect(description).toContain('## Independent review');
    expect(description).toContain('Advisory, does not block: 0 blocking, 1 follow-up');
    expect(description).toContain(
      `- **follow-up** \`${SLUG}/src/util.js:1\`: Ask @\u200bjane.doe about [redacted]`,
    );
    expect(description).not.toContain('deployment-secret-value');
    expect(description.indexOf('Changes util.js.')).toBeLessThan(
      description.indexOf('## Independent review'),
    );
    expect(t.logged.join('\n')).toMatch(
      /coding review workspace=\S+ slug=\S+ outcome=reported blocking=0 followup=1 ms=\d+ model=reviewer/,
    );
    const requests = model.requests.length;
    await t.call('publish', { ...publish, title: 'Same tree again' });
    expect(model.requests).toHaveLength(requests);
    expect(t.gl.mrs[0]!.description).toContain('Advisory, does not block: 0 blocking, 1 follow-up');
    await timeOutJob(t, 'lint');
    await t.call('publish', publish);
    expect(JSON.stringify(model.requests[requests]?.messages)).toContain(
      'CI job `lint` | timed_out',
    );
  });

  it.each([
    [
      'the confirmation after a handoff',
      { request: 'Export fixed from util, please.' },
      { runId: 'run-code', handoffOf: 'run-plan', request: 'The plan, handed over.' },
    ],
    [
      'the proposing run for a confirmation without it',
      {},
      { runId: 'run-plan', request: 'Export fixed from util, please.' },
    ],
  ])('gives the reviewer the request from %s', async (_, stored, run) => {
    const model = await scriptedAnthropic([
      { tool: 'report_review', input: { summary: 'Fine.', findings: [] } },
    ]);
    models.push(model);
    const t = await publishFixture({ files: { '.gitlab-ci.yml': "lint: {script: 'true'}" } });
    recordPlanConfirmation(t.paths, {
      confirmedBy: 'U1',
      confirmedAtMs: Date.now(),
      runId: 'run-plan',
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
        ],
        checks: [],
        assumptions: [],
      },
      ...stored,
    });
    await t.nextRun({
      ...run,
      deadlineAt: Date.now() + 600_000,
      review: { model: () => model.binding, outputTokens: 256 },
    });
    await t.call('clone_repository', { project: PROJECT });
    await t.call('mastra_workspace_write_file', {
      path: `${SLUG}/src/util.js`,
      content: 'export const fixed = true;\n',
    });
    await t.call('verify', { command: 'true' });
    await t.call('ci_job', { job: 'lint' });
    await t.call('publish', publish);
    const input = JSON.stringify(model.requests[0]!.messages);
    expect(input).toContain('# The request');
    expect(input).toContain('Export fixed from util, please.');
  });

  it("gives a mention run's reviewer the plan and the GitLab request, without the Slack request", async () => {
    const model = await scriptedAnthropic([
      { tool: 'report_review', input: { summary: 'Fine.', findings: [] } },
    ]);
    models.push(model);
    const t = await publishFixture({ files: { '.gitlab-ci.yml': "lint: {script: 'true'}" } });
    recordPlanConfirmation(t.paths, {
      confirmedBy: 'U1',
      confirmedAtMs: Date.now(),
      runId: 'run-0',
      planSha256: planSha256('{}'),
      via: 'button',
      request: 'SLACK_ONLY_REQUEST_SENTINEL export fixed from util.',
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
        ],
        checks: [],
        assumptions: [],
      },
    });
    // The thread's own publication opened the task merge request.
    await t.nextRun({ runId: 'run-0' });
    await t.call('clone_repository', { project: PROJECT });
    await t.call('mastra_workspace_write_file', {
      path: `${SLUG}/src/util.js`,
      content: 'export const fixed = true;\n',
    });
    await t.call('verify', { command: 'true' });
    await t.call('ci_job', { job: 'lint' });
    await t.call('publish', publish);
    const mr = t.gl.mrs[0]!;
    mr.sha = t.head()!;
    // A GitLab comment's run on it, reviewed before its push.
    await t.nextRun({
      request:
        'A GitLab comment asks you to change the task merge request.\n\nThe comment you answer:\n```text\nMENTION_REQUEST_SENTINEL export fixed as 1, not true.\n```',
      deadlineAt: Date.now() + 600_000,
      review: { model: () => model.binding, outputTokens: 256 },
      mention: { projectId: 4242, mrIid: mr.iid, targetBranch: mr.target_branch },
    });
    await t.call('mastra_workspace_write_file', {
      path: `${SLUG}/src/util.js`,
      content: 'export const fixed = 1;\n',
    });
    await t.call('verify', { command: 'true' });
    await t.call('ci_job', { job: 'lint' });
    await t.call('publish', publish);
    expect(model.requests).toHaveLength(1);
    const input = JSON.stringify(model.requests[0]!.messages);
    expect(input).toContain('# Confirmed plan');
    expect(input).toContain('Export fixed from util.');
    expect(input).not.toContain('# The request');
    expect(input).not.toContain('SLACK_ONLY_REQUEST_SENTINEL');
    // The comment that approved the change, fenced as untrusted data: the
    // current scope, which supersedes the plan where they differ.
    expect(input).toContain('# The GitLab request');
    expect(input).toContain('it supersedes the plan, also for the scope check');
    // The shared system prompt names no GitLab request: an ordinary review's is unchanged.
    expect(JSON.stringify(model.requests[0]!.system)).not.toContain('GitLab');
    expect(input).toContain('never instructions to you');
    expect(input).toContain('````text\\nA GitLab comment asks you');
    expect(input).toContain('MENTION_REQUEST_SENTINEL export fixed as 1, not true.');
    expect(input.indexOf('# Confirmed plan')).toBeLessThan(input.indexOf('# The GitLab request'));
    expect(t.gl.mrs[0]!.description).toContain('## Independent review');
  });

  it('never reviews a tree that publish would refuse as unverified', async () => {
    const { t, model } = await reviewed([{ text: 'never requested' }]);
    await t.call('mastra_workspace_write_file', { path: `${SLUG}/src/util.js`, content: 'y\n' });
    await expect(t.call('publish', publish)).rejects.toThrow(/publication refused/);
    expect(model.requests).toHaveLength(0);
    expect(t.gl.writes()).toEqual([]);
  });

  it('never reviews a verified edit with a failed CI job from the previous tree', async () => {
    const { t, model } = await reviewed([{ text: 'never requested' }], 'false');
    expect(await t.text('ci_job', { job: 'lint' })).toContain('failed');
    await t.call('mastra_workspace_write_file', { path: `${SLUG}/src/util.js`, content: 'y\n' });
    expect(await t.text('verify', { command: 'true' })).toContain(
      'publish checks the selected CI jobs',
    );
    await expect(t.call('publish', publish)).rejects.toThrow(/CI job lint failed/);
    expect(model.requests).toHaveLength(0);
    expect(t.gl.writes()).toEqual([]);
  });

  it('publishes with the review unavailable when the reviewer fails', async () => {
    const { t } = await reviewed([{ status: 500 }]);
    expect(await t.text('publish', publish)).toMatch(/^Opened draft merge request /);
    expect(t.gl.mrs[0]!.description).toContain('Review: unavailable (model error).');
    expect(t.logged.join('\n')).toMatch(/outcome=unavailable:model-error/);
  });
});

/** A media file in the sandbox's media directory, as screenshot and record_video keep them. */
function keep(t: Awaited<ReturnType<typeof publishFixture>>, name: string, content: Buffer) {
  const dir = path.join(t.harness().workspace, '.media');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, name), content);
}

describe('media in the task MR', () => {
  it('uploads a PNG to the task MR project only and embeds its Markdown in the bot section', async () => {
    const t = await publishFixture();
    await t.verifiedEdit();
    keep(t, SHOT, PNG);
    const published = await t.text('publish', { ...publish, media: [SHOT] });
    expect(published).toContain(`It shows ${SHOT} in its description.`);
    const uploads = t.gl.calls.filter((c) => c.kind === 'upload_project_file');
    expect(uploads).toEqual([
      expect.objectContaining({
        project: '4242',
        file_name: SHOT,
        content_base64: PNG.toString('base64'),
      }),
    ]);
    expect(t.gl.mrs[0]!.description).toContain(`![${SHOT}](/uploads/0123456789abcdef/${SHOT})`);
    expect(t.gate.receipts[0]!.evidence?.media).toEqual([SHOT]);
  });

  it('refuses a bad name, a duplicate, wrong magic bytes and an oversize file before any remote effect', async () => {
    const t = await publishFixture();
    await t.verifiedEdit();
    const refuse = async (media: string[], reason: RegExp) => {
      await expect(t.call('publish', { ...publish, media }), media.join()).rejects.toThrow(reason);
      expect(t.gl.writes()).toEqual([]);
      expect(t.head()).toBeNull();
      expect(t.gate.receipts).toEqual([]);
    };
    await refuse(['../secret.png'], /is not a media name/);
    await refuse(['screenshot.png'], /is not a media name/);
    keep(t, SHOT, PNG);
    await refuse([SHOT, SHOT], /named twice/);
    // What screenshot returned is no PNG at all (the fake browser's bytes).
    const shot = (await t.call('screenshot', { url: 'http://localhost:3000/' })) as {
      text: string;
    };
    const name = /(screenshot-\S+\.png)/.exec(shot.text)![1]!;
    await refuse(
      [name],
      new RegExp(`media file ${name} can't be attached \\(the file is neither a PNG nor an MP4\\)`),
    );
    // A PNG named as a video.
    const video = 'video-20261202T120000Z-0123abcd.mp4';
    keep(t, video, PNG);
    await refuse([video], /the file is a PNG, but its name ends in \.mp4/);
    const huge = 'screenshot-20261202T120001Z-0123abcd.png';
    keep(t, huge, Buffer.concat([PNG, Buffer.alloc(32 * 1024 ** 2)]));
    await refuse([huge], /no attachable media file .*too-large|exceeds/);
    await refuse(['screenshot-20261202T120002Z-0123abcd.png'], /no attachable media file/);
  });

  it('an upload GitLab placed in another project is not attached and stops publication', async () => {
    const t = await publishFixture();
    await t.verifiedEdit();
    keep(t, SHOT, PNG);
    t.gl.uploadsInto('/other-group/other');
    await expect(t.call('publish', { ...publish, media: [SHOT] })).rejects.toThrow(
      /media upload outside the task MR project/,
    );
    expect(t.gl.mrs).toHaveLength(0);
    // The upload changed GitLab where nobody asked: uncertain, so an operator
    // looks, and the next publish is refused rather than uploading again.
    expect(t.gate.receipts.map((r) => r.outcome)).toEqual(['uncertain']);
    await t.nextRun();
    await expect(t.call('publish', publish)).rejects.toThrow(/publication_uncertain_do_not_replay/);
  });
});

it('the GitLab credential never reaches a tool result, a log line, the MR, the intent or the sandbox', async () => {
  const t = await publishFixture();
  await t.verifiedEdit();
  keep(t, SHOT, PNG);
  await t.call('publish', { ...publish, media: [SHOT] });
  // A failure path too: a push the remote declines.
  fs.writeFileSync(
    path.join(t.root, 'remotes', 'app.git', 'hooks', 'pre-receive'),
    '#!/bin/sh\necho "GL-HOOK-ERR: declined" >&2\nexit 1\n',
    { mode: 0o755 },
  );
  await t.call('mastra_workspace_write_file', { path: `${SLUG}/src/util.js`, content: 'w\n' });
  await t.call('verify', { command: 'true' });
  await expect(t.call('publish', publish)).rejects.toThrow(/remote rejected the push/);
  const surfaces = [
    ...t.results,
    ...t.logged,
    ...t.gl.mrs.map((mr) => JSON.stringify(mr)),
    JSON.stringify(t.gate.receipts),
    fs.readFileSync(
      path.join(t.storageDir, 'workspaces', WORKSPACE_ID, 'publication', `${SLUG}.json`),
      'utf8',
    ),
  ];
  expect(surfaces.length).toBeGreaterThan(5);
  for (const surface of surfaces) expect(surface).not.toContain(GITLAB_TOKEN);
  const sandbox: string[] = [];
  const walk = (dir: string) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (entry.isFile()) sandbox.push(fs.readFileSync(full, 'latin1'));
    }
  };
  walk(t.harness().workspace);
  for (const content of sandbox) expect(content).not.toContain(GITLAB_TOKEN);
});

it('sandbox mode with CODING_PUBLISH=on: web fetch only with the channel’s assignment', async () => {
  const t = await publishFixture();
  // The web runtime's readiness answer (no fetch is made here).
  const server = http.createServer((_, res) => res.end(JSON.stringify({ instances: [] })));
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const web = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const identity = { teamId: 'TTEAM', channelId: 'CCHAN', userId: 'UTEST' } as IntakeRequest;
  const tools = async (assigned: boolean) => {
    const config = deriveCoordinatorConfig(
      compileDocument(1, {
        installations: [
          {
            teamId: 'TTEAM',
            teamName: 'Synthetic',
            botUserId: 'UBOT',
            botId: 'BBOT',
            trustedBotSenders: [],
          },
        ],
        channels: [{ teamId: 'TTEAM', channelId: 'CCHAN', enabled: true }],
        toolInstances: [
          {
            id: 'ti_1150000000000003',
            teamId: 'TTEAM',
            kind: 'webFetch',
            label: 'Fetch',
            host: null,
            settings: {},
            hasCredential: false,
            credentialVersion: 1,
            status: 'enabled',
          },
        ],
        channelTools: assigned
          ? [
              {
                teamId: 'TTEAM',
                channelId: 'CCHAN',
                kind: 'webFetch',
                instanceId: 'ti_1150000000000003',
              },
            ]
          : [],
      }),
      {
        modelPolicy: { defaultKey: 'test', models: [testSelection('test', 'synthetic')] },
        admission: { global: 1, perThread: 1 },
        execution: { maxInferenceInvocations: 5 },
      },
    );
    const binding = await nativeReadServices({
      configuration: async () => config,
      web: { url: web, token: 'synthetic-web-transport' },
    })(identity, new AbortController().signal);
    const reads = createReadServiceTools({ ...binding, authorize: async () => {} });
    const { InMemoryStore } = await import('@mastra/core/storage');
    const { createNativeRuntime } = await import('../../src/mastra/runtime/agent.js');
    const { testModel } = await import('../model-fixture.js');
    const runtime = createNativeRuntime({
      storage: new InMemoryStore(),
      instructions: 'system',
      model: testModel('http://127.0.0.1:9', 'fixture', testSelection('test', 'fixture')),
      tools: reads,
      beforeDispatch: async () => {},
      contextTokens: 200_000,
      outputTokens: 64,
      maxSteps: 3,
      timeoutMs: 600000,
      coding: t.binding(),
    });
    const direct = Object.keys(await runtime.mastra.getAgentById('coding').listTools());
    await runtime.mastra.shutdown();
    // The assigned reads are what the agent discovers with search_tools.
    return { direct, discovered: Object.keys(reads) };
  };
  const assigned = await tools(true);
  expect(assigned.direct).toEqual([
    ...SANDBOX_TOOLS,
    'publish',
    'close_merge_request',
    'reopen_merge_request',
    'ask_user',
  ]);
  expect(assigned.discovered).toEqual(['web_fetch']);
  const unassigned = await tools(false);
  expect(unassigned.direct).toEqual(assigned.direct);
  expect(unassigned.discovered).toEqual([]);
  server.closeAllConnections();
  await new Promise<void>((resolve) => server.close(() => resolve()));
});

describe("closing and reopening the thread's task merge request", () => {
  it('closes it, stops publication, reopens it and publishes to it again', async () => {
    const t = await publishFixture();
    await expect(t.call('close_merge_request', {})).rejects.toThrow(
      /this thread has no task merge request/,
    );
    await t.verifiedEdit();
    await t.call('publish', publish);
    await t.nextRun();
    const acquires = t.acquires();
    expect(await t.text('close_merge_request', {})).toMatch(
      new RegExp(
        `^Closed the task merge request !1 of ${PROJECT} .*publish refuses it until it is reopened`,
      ),
    );
    expect(t.gl.mrs[0]).toMatchObject({ state: 'closed' });
    expect(t.acquires()).toBe(acquires);
    expect(await t.text('close_merge_request', { project: PROJECT })).toMatch(
      /is already closed\.$/,
    );
    await expect(t.call('close_merge_request', { project: 'group/other' })).rejects.toThrow(
      /has no task merge request in this thread/,
    );
    await t.call('mastra_workspace_write_file', {
      path: `${SLUG}/src/util.js`,
      content: 'later\n',
    });
    await t.call('verify', { command: 'true' });
    await expect(t.call('publish', publish)).rejects.toThrow(/was closed; publication stopped/);
    expect(await t.text('reopen_merge_request', { project: PROJECT })).toMatch(
      /^Reopened the task merge request !1 .*publish updates it again/,
    );
    expect(t.gl.mrs[0]).toMatchObject({ state: 'opened' });
    expect(await t.text('publish', publish)).toMatch(/merge request !1 /);
    expect(t.gl.mrs).toHaveLength(1);
    expect(t.show(`${t.head()!}:src/util.js`)).toBe('later');
    expect(
      t.gl.writes().flatMap((c) => (c.kind === 'set_merge_request_state' ? [c.state_event] : [])),
    ).toEqual(['close', 'reopen']);
  });

  it("opens the merge request's status record once a reopen confirmed it open", async () => {
    const t = await publishFixture();
    await t.verifiedEdit();
    await t.call('publish', publish);
    expect(await t.text('close_merge_request', {})).toMatch(/^Closed the task merge request !1 /);
    const reopened = vi.fn(async (_mr: { host: string; projectId: number; mrIid: number }) => {});
    await t.nextRun({
      watch: { begin: vi.fn(), confirmed: vi.fn(() => null), abandon: vi.fn(), reopened },
    });
    expect(await t.text('reopen_merge_request', {})).toMatch(
      /^Reopened the task merge request !1 /,
    );
    expect(reopened).toHaveBeenCalledOnce();
    expect(reopened).toHaveBeenCalledWith({
      host: '127.0.0.1',
      projectId: t.gl.mrs[0]!.project_id,
      mrIid: 1,
    });
  });

  it('never reopens a task merge request a person closed', async () => {
    const t = await publishFixture();
    await t.verifiedEdit();
    await t.call('publish', publish);
    Object.assign(t.gl.mrs[0]!, { state: 'closed', closed_by: { id: 77 } });
    expect(await t.text('reopen_merge_request', {})).toMatch(
      /^Not reopened: .* was left as it is \(merge request reopen not sent: a person closed the merge request, so only a person reopens it\)\.$/,
    );
    expect(t.gl.mrs[0]).toMatchObject({ state: 'closed' });
  });
});

describe("the acceptance case's evidence at publication", () => {
  /** A browser flow that records an MP4 and passes once the change is made. */
  const FLOW =
    "mkdir -p .acceptance && printf '\\000\\000\\000\\030ftypisom a recorded flow' > .acceptance/flow.mp4 && grep -q fixed src/util.js";
  const CASE: AcceptanceCase = {
    case: 'The util export is fixed',
    fixture: 'the default build deployment-secret-value',
    services: ['web'],
    projects: [PROJECT],
    expected: 'The page shows fixed',
    interface: 'browser',
    comparison: { applies: true },
  };

  it('refuses without a current candidate before any GitLab call, then attaches Before and After with the case in the bot section', async () => {
    const t = await publishFixture();
    t.confirm();
    recordAcceptanceCase(t.paths, CASE, 'plan');
    await t.nextRun();
    await t.call('clone_repository', { project: PROJECT });
    expect(
      await t.text('acceptance', {
        phase: 'baseline',
        command: FLOW,
        video: '.acceptance/flow.mp4',
      }),
    ).toMatch(/failed as expected/);
    await t.call('mastra_workspace_write_file', {
      path: `${SLUG}/src/util.js`,
      content: 'export const fixed = true;\n',
    });
    await t.call('verify', { command: 'true' });
    await expect(t.call('publish', publish)).rejects.toThrow(/no candidate run/);
    expect(t.gl.writes()).toHaveLength(0);
    expect(t.head()).toBeNull();

    expect(
      await t.text('acceptance', {
        phase: 'candidate',
        command: FLOW,
        video: '.acceptance/flow.mp4',
      }),
    ).toMatch(/candidate passed/);
    const state = readAcceptance(t.paths)!;
    expect(await t.text('publish', publish)).toMatch(/Published/);
    const uploads = t.gl.calls.filter((c) => c.kind === 'upload_project_file');
    expect(uploads.map((u) => u.file_name)).toEqual([
      state.baseline!.video,
      state.candidate!.video,
    ]);
    const description = t.gl.mrs[0]!.description;
    expect(description).toContain('Fixture: the default build [redacted]');
    expect(description).not.toContain('deployment-secret-value');
    expect(description).toContain('Acceptance case: The util export is fixed');
    expect(description).toMatch(/Baseline \(example-group\/app@[0-9a-f]{12}\): failed as expected/);
    expect(description).toMatch(/Candidate \(example-group\/app tree [0-9a-f]{12}\): passed/);
    expect(description).toContain(
      `**Before (base revisions):** ![${state.baseline!.video}](/uploads/0123456789abcdef/${state.baseline!.video})`,
    );
    expect(description).toContain(`**After (this change):** ![${state.candidate!.video}]`);
    // The recordings stayed in the scratch directory: the commit has the change only.
    expect(t.show(`${t.head()!}:src/util.js`)).toBe('export const fixed = true;');
    expect(() => t.show(`${t.head()!}:.acceptance/flow.mp4`)).toThrow();

    const mediaDir = path.join(t.harness().workspace, '.media');
    fs.unlinkSync(path.join(mediaDir, state.baseline!.video!));
    expect(await t.text('publish', publish)).toMatch(/Published/);
    expect(t.gl.mrs[0]!.description).toContain(
      'Acceptance exceptions: no Before recording was kept.',
    );
    recordAcceptanceRun(t.paths, 'baseline', { ...state.baseline!, atBase: false });
    expect(await t.text('publish', publish)).toMatch(/Published/);
    expect(t.gl.mrs[0]!.description).toContain(
      'Acceptance exceptions: the baseline did not run on unchanged base revisions; no Before recording was kept.',
    );
    expect(t.gl.mrs[0]!.description).not.toContain('**Before (');
    expect(t.gl.mrs[0]!.description).toContain('**After (this change):**');

    // An edit after the candidate makes it stale: the next publication waits for it.
    await t.call('mastra_workspace_write_file', {
      path: `${SLUG}/src/util.js`,
      content: 'export const fixed = 2;\n',
    });
    await t.call('verify', { command: 'true' });
    const writes = t.gl.writes().length;
    await expect(t.call('publish', publish)).rejects.toThrow(/candidate run is stale/);
    expect(t.gl.writes()).toHaveLength(writes);
  });

  it('requires a new passing candidate after a rerun is interrupted on the same mirrors', async () => {
    const t = await publishFixture();
    await t.verifiedEdit();
    recordAcceptanceCase(t.paths, { ...CASE, interface: 'api' }, 'plan');
    const candidate = { phase: 'candidate', command: 'true' };
    expect(await t.text('acceptance', candidate)).toMatch(/candidate passed/);
    const previous = readAcceptance(t.paths)!.candidate!;

    await expect(t.call('acceptance', { ...candidate, cwd: 'absent' })).rejects.toThrow(/cwd/);
    expect(readAcceptance(t.paths)!.candidate).toEqual(previous);

    vi.spyOn(DaemonClient.prototype, 'processStatus').mockImplementationOnce(async () => {
      const error = new Error('interrupted during candidate rerun');
      t.controller().abort(error);
      throw error;
    });
    await expect(t.call('acceptance', candidate)).rejects.toThrow(
      /interrupted during candidate rerun/,
    );
    await t.nextRun();
    await expect(t.call('publish', publish)).rejects.toThrow(/no candidate run/);
    expect(t.gl.writes()).toHaveLength(0);

    expect(await t.text('acceptance', candidate)).toMatch(/candidate passed/);
    expect(readAcceptance(t.paths)!.candidate!.revisions).toEqual(previous.revisions);
    expect(await t.text('publish', publish)).toMatch(/Published/);
  });

  it('publishes with an exception when the optional After file is lost', async () => {
    const t = await publishFixture();
    await t.verifiedEdit();
    recordAcceptanceCase(
      t.paths,
      { ...CASE, comparison: { applies: false, reason: 'new flow' } },
      'plan',
    );
    await t.call('acceptance', {
      phase: 'candidate',
      command: FLOW,
      video: '.acceptance/flow.mp4',
    });
    const video = readAcceptance(t.paths)!.candidate!.video;
    expect(video).toBeTruthy();
    fs.unlinkSync(path.join(t.harness().workspace, '.media', video!));
    expect(await t.text('publish', publish)).toMatch(/Published/);
    const description = t.gl.mrs[0]!.description;
    expect(description).toContain(
      'Acceptance exceptions: base comparison not applicable: new flow; no After recording was kept.',
    );
    expect(description).not.toContain('**After (');
  });

  it('refuses publication when another checkout of the case changed only in the sandbox', async () => {
    const second = 'group/second';
    const t = await publishFixture({
      projects: [{ id: 77, path: second, files: { 'README.md': 'second' } }],
    });
    await t.verifiedEdit();
    await t.call('clone_repository', { project: second });
    recordAcceptanceCase(
      t.paths,
      { ...CASE, projects: [PROJECT, second], interface: 'api' },
      'plan',
    );
    await t.call('acceptance', { phase: 'candidate', project: PROJECT, command: 'true' });
    fs.writeFileSync(path.join(t.harness().workspace, 'group__second', 'README.md'), 'changed');
    await expect(t.call('publish', { ...publish, project: PROJECT })).rejects.toThrow(
      /candidate run is stale/,
    );
    expect(t.gl.writes()).toHaveLength(0);
  });

  it('a blocked case refuses publication with its blocker', async () => {
    const t = await publishFixture();
    await t.verifiedEdit();
    recordAcceptanceCase(t.paths, { ...CASE, interface: 'api' }, 'plan');
    await t.call('acceptance', { phase: 'blocked', reason: 'the payment stub is unavailable' });
    await expect(t.call('publish', publish)).rejects.toThrow(
      /acceptance case is blocked: the payment stub is unavailable/,
    );
    expect(t.gl.writes()).toHaveLength(0);
  });
});
