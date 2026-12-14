/**
 * `publish` with the independent review, media in the task MR, the GitLab
 * credential, web fetch, closing and reopening the task merge request, and
 * the acceptance case's evidence.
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
import type { IntakeRequest } from '../../src/contracts/dto.js';
import { planSha256, recordPlanConfirmation } from '../../src/domain/sandbox/plan.js';
import {
  readAcceptance,
  recordAcceptanceRun,
  recordAcceptanceCase,
  type AcceptanceCase,
} from '../../src/domain/sandbox/acceptance.js';
import { DaemonClient } from '../../src/infrastructure/sandbox/daemon-client.js';
import { createReadServiceTools } from '../../src/mastra/tools/read-services.js';
import { SANDBOX_TOOLS } from '../../src/mastra/tools/sandbox.js';
import {
  cleanupSessionFixtures,
  PROJECT,
  SLUG,
  WORKSPACE_ID,
} from '../infrastructure/sandbox/session-fixtures.js';
import { testSelection } from '../model-fixture.js';
import { scriptedAnthropic, type ScriptedReply } from '../scripted-anthropic.js';

import {
  RUNTIME_BEARER,
  PNG,
  SHOT,
  publishFixture,
  timeOutJob,
  publish,
  CASE,
} from './sandbox-publish-fixtures.js';

afterEach(async () => {
  vi.restoreAllMocks();
  await cleanupHarnesses();
  cleanupSessionFixtures();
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
    expect(t.logged.join('\n')).toMatch(/outcome=reported /);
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

  it('embeds an upload whose stored file name looks like a token, read exactly through the runtime', async () => {
    // The publish tool uploads only sandbox media names; GitLab's answer
    // may still name the stored file anything the operation allows.
    const stored = ['sk', 'checkout-flow.png'].join('-');
    const t = await publishFixture();
    t.gl.answers.set('upload_project_file', (validated) => t.gl.uploaded(validated, stored));
    await t.verifiedEdit();
    keep(t, SHOT, PNG);
    await t.text('publish', { ...publish, media: [SHOT] });
    expect(t.gl.mrs[0]!.description).toContain(`![${stored}](/uploads/0123456789abcdef/${stored})`);
    expect(t.gate.receipts.map((receipt) => receipt.outcome)).toEqual(['confirmed']);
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
    // The upload changed GitLab where nobody asked: uncertain, so an operator looks.
    expect(t.gate.receipts.map((r) => r.outcome)).toEqual(['uncertain']);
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
  for (const surface of surfaces) expect(surface).not.toContain(RUNTIME_BEARER);
  const sandbox: string[] = [];
  const walk = (dir: string) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (entry.isFile()) sandbox.push(fs.readFileSync(full, 'latin1'));
    }
  };
  walk(t.harness().workspace);
  for (const content of sandbox) expect(content).not.toContain(RUNTIME_BEARER);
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
    const agent = runtime.mastra.getAgentById('coding');
    const direct = Object.keys(await agent.listTools());
    expect((await agent.getWorkspace())?.id ?? null).toBeNull();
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
