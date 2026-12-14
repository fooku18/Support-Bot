/**
 * The fixture of the publish tool tests: `publish` in sandbox mode with
 * `CODING_PUBLISH=on` through `createSandboxBinding`, against the real daemon
 * in process, a real Git remote, a fake typed GitLab, and an in-memory receipt
 * gate with the semantics of `publicationGate`.
 */
import path from 'node:path';
import { expect, vi } from 'vitest';
import {
  isUncertainPublication,
  PUBLICATION_UNCERTAIN_REFUSAL,
  PublicationRefusal,
  type PublicationGate,
  type PublishRecord,
} from '../../src/domain/publication/publication-record.js';
import { planSha256, recordPlanConfirmation } from '../../src/domain/sandbox/plan.js';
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
  currentBotSection,
  replaceBotSection,
  taskMarkerOf,
} from '../../src/integrations/gitlab/mr-bot-section.js';
import { DaemonClient } from '../../src/infrastructure/sandbox/daemon-client.js';
import { GitlabNotSentError } from '../../src/domain/publication/publish-project.js';
import { createSandboxBinding, type SandboxToolsContext } from '../../src/mastra/tools/sandbox.js';
import { git } from '../domain/publication/gitlab-fixtures.js';
import { trustedRuntimeRead } from '../integrations/helpers/gitlab.js';
import {
  PROJECT,
  sessionFixture,
  SLUG,
  WORKSPACE_ID,
} from '../infrastructure/sandbox/session-fixtures.js';
import { SYNTHETIC_GIT_BROKER } from '../git-broker-fixture.js';

type Executable = { execute(args: unknown, context: unknown): Promise<unknown> };

/** The CLI runtime bearer the run's git may hold; it must never surface. */
export const RUNTIME_BEARER = SYNTHETIC_GIT_BROKER.token;
export const BRANCH = `support-agent/${WORKSPACE_ID.slice(0, 16)}`;
export const MARKER = `[task:${WORKSPACE_ID}]`;
export const PNG = Buffer.concat([
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
  Buffer.from('synthetic image data'),
]);
export const SHOT = 'screenshot-20261202T120000Z-0123abcd.png';

export interface FakeMr {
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
  /** Further projects' paths by ID, besides `PROJECT`. */
  projects: ReadonlyArray<{ id: number; path: string }> = [],
) {
  const pathOf = (project: string) =>
    projects.find((entry) => String(entry.id) === project)?.path ?? PROJECT;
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
  /**
   * A merge request answer as publication reads it: through the tool
   * runtime's redaction and the real normalizer (it cuts a description at
   * 12,000 characters).
   */
  const mrAnswer = (validated: ValidatedGitlabArgs, data: unknown) =>
    trustedRuntimeRead(validated, data);
  /** GitLab's answer to an upload stored as `name`, through the tool runtime's redaction. */
  const uploaded = (validated: ValidatedGitlabArgs, name: string) => {
    const url = `/uploads/0123456789abcdef/${name}`;
    return trustedRuntimeRead(validated, {
      alt: name,
      markdown: `![${name}](${url})`,
      url,
      full_path: `${uploadProject}${url}`,
    });
  };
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
    const projectId = /^\d+$/.test(validated.project) ? Number(validated.project) : 4242;
    const mr: FakeMr = {
      iid,
      project_id: projectId,
      source_project_id: projectId,
      target_project_id: projectId,
      web_url: `https://127.0.0.1/${pathOf(validated.project)}/-/merge_requests/${iid}`,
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
      case 'upload_project_file':
        return uploaded(validated, validated.file_name);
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
    uploaded,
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

export async function publishFixture(options?: Parameters<typeof sessionFixture>[0]) {
  const f = await sessionFixture(options);
  const gl = publishingGitlab(f.gitlab, options?.projects);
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
      gitBroker: SYNTHETIC_GIT_BROKER,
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

export async function timeOutJob(t: Awaited<ReturnType<typeof publishFixture>>, job: string) {
  vi.spyOn(DaemonClient.prototype, 'exec').mockResolvedValueOnce({
    exitCode: null,
    signal: 'SIGTERM',
    timedOut: true,
    output: '',
    outputTruncated: false,
  });
  expect(await t.text('ci_job', { job })).toContain('timed_out');
}

export const publish = {
  project: PROJECT,
  title: 'Fix the util export',
  description: 'Changes util.js.',
};
export const CASE = {
  case: 'util.js exports fixed.',
  fixture: 'The module itself.',
  services: [],
  projects: [PROJECT],
  expected: 'util.js exports fixed.',
  interface: 'library' as const,
  comparison: { applies: false as const, reason: 'A new export.' },
};
export const SECRET_BASIC = Buffer.from('oauth2:deployment-secret-value').toString('base64');
