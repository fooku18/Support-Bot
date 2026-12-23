/**
 * Sandbox mode's tool list, the plan gate before any acquire or mutation,
 * `propose_plan`, the early route to the planning model and the acceptance
 * case, through `createSandboxBinding` against the real daemon in process.
 */
import fs from 'node:fs';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { SANDBOX_TREE_POLICY } from '../../../sandbox/src/protocol.js';
import { cleanupHarnesses } from '../../../sandbox/test/helpers.js';
import { git } from '../git-fixture.js';
import type { RunChecklist } from '../../src/contracts/run-status.js';
import { CONFIRM_PLAN } from '../../src/contracts/plan-confirmation.js';
import { checkoutDigest, readCheckouts } from '../../src/domain/publication/checkouts.js';
import * as publisher from '../../src/domain/publication/publisher.js';
import {
  planSha256,
  type PlanConfirmation,
  readPlanConfirmation,
  readPlanRun,
  recordPlanConfirmation,
} from '../../src/domain/sandbox/plan.js';
import {
  acceptanceVerdict,
  describeAcceptanceCase,
  readAcceptance,
  recordAcceptanceCase,
  type AcceptanceCase,
} from '../../src/domain/sandbox/acceptance.js';
import {
  MENTION_WITHOUT,
  PLAN_MAX_CHARS,
  PLAN_REPLY_MAX_CHARS,
  publishedText,
  SANDBOX_TOOLS,
  type PlanResume,
  type SandboxToolsContext,
} from '../../src/mastra/tools/sandbox.js';
import {
  cleanupSessionFixtures,
  PROJECT,
  SLUG,
  WORKSPACE_ID,
} from '../infrastructure/sandbox/session-fixtures.js';
import { tree, toolsFixture, MUTATING_CALLS, ACCEPTANCE } from './sandbox-tools-fixtures.js';

afterEach(async () => {
  vi.restoreAllMocks();
  await cleanupHarnesses();
  cleanupSessionFixtures();
});

describe('the sandbox tool list', () => {
  it('CI repair reads its watched checkout but cannot acquire channel repositories', async () => {
    const second = { id: 77, path: 'group/second', files: { 'SECOND.md': 'second\n' } };
    const t = await toolsFixture({ projects: [second] });
    await t.call('clone_repository', { project: PROJECT });
    t.confirm();
    const gitlab = vi.fn(t.gitlab);
    await t.nextRun({ fixOf: SLUG, gitlab });
    for (const tool of ['clone_repository', 'provide_git_dependency']) {
      await expect(t.call(tool, { project: second.path })).rejects.toThrow(
        /automatic CI repair cannot clone repositories or provide Git dependencies/,
      );
    }
    expect(gitlab).not.toHaveBeenCalled();
    expect(t.acquires()).toBe(0);
    expect(await t.text('mastra_workspace_read_file', { path: `${SLUG}/README.md` })).toContain(
      'readme',
    );
    expect(t.binding().tools.propose_plan).toBeUndefined();
  });

  it.each(['clone_repository', 'provide_git_dependency'])(
    'CI repair refuses pre-existing repository data from %s before reads or shell access',
    async (acquire) => {
      const second = { id: 77, path: 'group/second', files: { 'SECOND.md': 'second\n' } };
      const t = await toolsFixture({ projects: [second] });
      await t.call('clone_repository', { project: PROJECT });
      t.confirm();
      await t.nextRun();
      await t.call(acquire, { project: second.path });
      const before = t.acquires();
      const gitlab = vi.fn(t.gitlab);
      await t.nextRun({ fixOf: SLUG, gitlab });
      for (const [tool, args] of [
        ['mastra_workspace_list_files', { path: '/' }],
        ['find_references', { search: 'second' }],
        ['exec', { command: 'ls /workspace' }],
      ] as const) {
        await expect(t.call(tool, args)).rejects.toThrow(
          /automatic CI repair requires a workspace with only the watched checkout/,
        );
      }
      expect(await t.binding().rules(1000)).toBeNull();
      expect(t.acquires()).toBe(before);
      expect(gitlab).not.toHaveBeenCalled();
    },
  );

  it('gives a mention run no tool that acquires another repository, and no plan question', async () => {
    const t = await toolsFixture();
    t.confirm();
    await t.nextRun({ mention: { projectId: 42, mrIid: 3, targetBranch: 'main', userId: 7 } });
    const tools = Object.keys(t.binding().tools);
    expect(tools).toEqual(
      SANDBOX_TOOLS.filter(
        (name) => name !== 'propose_plan' && !(MENTION_WITHOUT as readonly string[]).includes(name),
      ),
    );
    expect(MENTION_WITHOUT).toEqual(['clone_repository', 'provide_git_dependency']);
  });
});

describe("a publication's tool result", () => {
  const record = (draft: boolean) => ({
    state: 'completed',
    publicationId: 'pub-1',
    project: 'group/app',
    commit: 'b'.repeat(40),
    tree: null,
    branch: 'support-agent/0123456789abcdef',
    targetBranch: 'main',
    projectId: 42,
    mrIid: 3,
    mrUrl: 'https://gitlab.example.com/group/app/-/merge_requests/3',
    media: [],
    created: false,
    draft,
    lastError: null,
  });
  const items = [
    {
      id: 'item-1',
      kind: 'not run' as const,
      job: 'lint',
      reason: 'job skipped',
      state: { kind: 'open' as const },
    },
  ];

  it('names the draft state GitLab confirmed, also with open items', () => {
    // A mention keeps a ready merge request ready despite its open items.
    const ready = publishedText(record(false), items);
    expect(ready).toMatch(/^Updated ready merge request !3 /);
    expect(ready).toContain('Open items: lint (job skipped).');
    expect(ready).toContain('The MR stays ready for review.');
    expect(ready).not.toMatch(/draft/);
    const draft = publishedText(record(true), items);
    expect(draft).toMatch(/^Updated draft merge request !3 /);
    expect(draft).toContain('The MR stays a draft until its open items clear');
  });
});

describe('the workspace tool guard', () => {
  it.each([false, true])(
    'a refused authority check stops a workspace read before any GitLab call (confirmed: %s)',
    async (confirmed) => {
      const t = await toolsFixture();
      await t.call('clone_repository', { project: PROJECT });
      if (confirmed) t.confirm();
      let projectReads = 0;
      await t.nextRun({
        authorize: async () => {
          throw new Error('service_binding_revoked');
        },
        gitlab: async (operation) => {
          if (operation.kind === 'get_project') projectReads++;
          return t.gitlab(operation);
        },
      });
      await expect(
        t.call('mastra_workspace_read_file', { path: `${SLUG}/README.md` }),
      ).rejects.toThrow('service_binding_revoked');
      expect(projectReads).toBe(0);
    },
  );
});

describe('the plan gate', () => {
  it('before the user confirms the plan: zero sandbox acquire and zero mutating calls, also with a mirror and a sandbox handle in the thread', async () => {
    const t = await toolsFixture();
    // An earlier run left a mirror checkout and a hot sandbox in this thread.
    t.confirm();
    await t.nextRun();
    await t.call('clone_repository', { project: PROJECT });
    await t.nextRun();
    fs.rmSync(path.join(t.paths.root, 'plan.json'));
    expect(t.provider.states.get(WORKSPACE_ID)).toBe('hot');
    const calls = [...t.provider.calls];
    const mirror = await t.mirrorDigest();
    const sandbox = tree(t.sandboxDir());
    for (const [name, args] of MUTATING_CALLS) {
      const refused = t.call(name, args);
      await expect(refused, name).rejects.toThrow(/plan is not confirmed[\s\S]*propose_plan/);
    }
    expect(t.provider.calls).toEqual(calls);
    expect(await t.mirrorDigest()).toBe(mirror);
    expect(tree(t.sandboxDir())).toEqual(sandbox);
    // Nothing was staged for a git dependency either.
    expect(fs.readdirSync(t.paths.tmp).filter((name) => name.startsWith('git-dep-'))).toEqual([]);
  });

  it('before the confirmation reads the mirror on the agent and clones into it only', async () => {
    const t = await toolsFixture({
      projects: [{ id: 77, path: 'group/second', files: { 'SECOND.md': 'second\n' } }],
    });
    expect(await t.text('clone_repository', { project: PROJECT })).toContain(`into ${SLUG}/`);
    expect(await t.text('clone_repository', { project: 'group/second' })).toContain(
      'into group__second/',
    );
    expect(await t.text('mastra_workspace_read_file', { path: `${SLUG}/src/index.js` })).toContain(
      'console.log(1);',
    );
    expect(await t.text('mastra_workspace_list_files', { path: '/' })).toContain('group__second');
    expect(
      await t.text('mastra_workspace_grep', { pattern: 'second', path: 'group__second' }),
    ).toContain('SECOND.md');
    expect(t.acquires()).toBe(0);
    expect(fs.existsSync(t.sandboxDir())).toBe(false);
  });

  it('clones only from a branch, the merge request target, before and after the confirmation', async () => {
    const t = await toolsFixture();
    const remote = path.join(t.root, 'remotes', 'app.git');
    git(remote, ['tag', 'v1', 'main']);
    git(remote, ['branch', 'develop', 'main']);
    const ref = (
      t.binding().tools.clone_repository as unknown as {
        inputSchema: { shape: { ref: { description?: string } } };
      }
    ).inputSchema.shape.ref.description;
    expect(ref).toContain('the merge request targets it');
    expect(ref).toContain('A ref in a linked file URL only shows where the user looked');
    const notBranch = `v1 is not a branch of ${PROJECT} (a tag or commit?). A merge request needs a branch. Omit ref for the default branch main, or name a branch.`;
    await expect(t.call('clone_repository', { project: PROJECT, ref: 'v1' })).rejects.toThrow(
      notBranch,
    );
    expect(readCheckouts(t.paths)).toEqual([]);
    t.confirm();
    await t.nextRun();
    await expect(t.call('clone_repository', { project: PROJECT, ref: 'v1' })).rejects.toThrow(
      notBranch,
    );
    expect(readCheckouts(t.paths)).toEqual([]);
    expect(await t.text('clone_repository', { project: PROJECT, ref: 'develop' })).toContain(
      'from develop at',
    );
    // The thread's base stays: another ref is refused before anything reaches the sandbox.
    await expect(t.call('clone_repository', { project: PROJECT, ref: 'main' })).rejects.toThrow(
      /already cloned in this thread from develop, and this thread cannot change its base/,
    );
  });

  it('limits grep context on the mirror and the confirmed workspace', async () => {
    const t = await toolsFixture();
    await t.call('clone_repository', { project: PROJECT });
    const grep = (contextLines: number) =>
      t.text('mastra_workspace_grep', { pattern: 'readme', path: SLUG, contextLines });
    expect(await grep(20)).toContain('README.md');
    expect(await grep(21)).toMatch(/^Error: grep supports at most 20 context lines/);
    expect(t.acquires()).toBe(0);

    t.confirm();
    await t.nextRun();
    expect(await grep(20)).toContain('README.md');
    expect(await grep(21)).toMatch(/Error: grep supports at most 20 context lines/);
    expect(t.acquires()).toBeGreaterThan(0);
  });

  it('a restarted run with a clone in the mirror but no record: no read access to it, with a clear message', async () => {
    const t = await toolsFixture({
      projects: [{ id: 77, path: 'group/second', files: { 'SECRET.md': 'second secret\n' } }],
    });
    await t.call('clone_repository', { project: PROJECT });
    await t.call('clone_repository', { project: 'group/second' });
    // The agent died between moving the second clone into checkouts/ and recording it.
    const file = path.join(t.paths.root, 'checkouts.json');
    const state = JSON.parse(fs.readFileSync(file, 'utf8')) as {
      checkouts: Array<{ slug: string }>;
    };
    state.checkouts = state.checkouts.filter((record) => record.slug !== 'group__second');
    fs.writeFileSync(file, JSON.stringify(state));
    expect(fs.existsSync(path.join(t.paths.checkouts, 'group__second', 'SECRET.md'))).toBe(true);
    await t.nextRun();
    const outcome = (name: string, args: unknown) =>
      t.text(name, args).catch((error: unknown) => `threw: ${(error as Error).message}`);
    const listing = await outcome('mastra_workspace_list_files', { path: '/' });
    expect(listing).toContain(SLUG);
    expect(listing).not.toContain('group__second');
    for (const [name, args] of [
      ['mastra_workspace_read_file', { path: 'group__second/SECRET.md' }],
      ['mastra_workspace_file_stat', { path: '/group__second/SECRET.md' }],
      ['mastra_workspace_list_files', { path: 'group__second' }],
      ['mastra_workspace_grep', { pattern: 'secret', path: 'group__second' }],
    ] as Array<[string, unknown]>)
      expect(await outcome(name, args), name).toMatch(
        /group__second is not a recorded checkout of this thread/,
      );
    for (const where of ['/', '**/*.md'])
      expect(
        await outcome('mastra_workspace_grep', { pattern: 'second secret', path: where }),
        where,
      ).not.toMatch(/SECRET\.md/);
    // A root glob still searches the recorded checkouts.
    expect(await outcome('mastra_workspace_grep', { pattern: 'readme', path: '**/*.md' })).toMatch(
      /README\.md/,
    );
    // A link in a recorded checkout doesn't lead into it either.
    fs.symlinkSync('../group__second/SECRET.md', path.join(t.mirrorDir, 'peek.md'));
    expect(await outcome('mastra_workspace_read_file', { path: `${SLUG}/peek.md` })).toMatch(
      /group__second is not a recorded checkout of this thread/,
    );
    // The recorded checkout stays readable.
    expect(await t.text('mastra_workspace_read_file', { path: `${SLUG}/README.md` })).toContain(
      'readme',
    );
    expect(t.acquires()).toBe(0);
  });

  it('checkout records that cannot be read refuse every mirror read instead of allowing all', async () => {
    const t = await toolsFixture();
    await t.call('clone_repository', { project: PROJECT });
    fs.writeFileSync(path.join(t.paths.root, 'checkouts.json'), '{"version":1,"checkouts":[{');
    await t.nextRun();
    for (const [name, args] of [
      ['mastra_workspace_read_file', { path: `${SLUG}/README.md` }],
      ['mastra_workspace_list_files', { path: '/' }],
      ['clone_repository', { project: PROJECT }],
    ] as Array<[string, unknown]>)
      await expect(t.call(name, args), name).rejects.toThrow(
        /checkout records can't be read \(not JSON\)/,
      );
  });

  it('after cancellation: zero sandbox acquire and zero mutating calls', async () => {
    const t = await toolsFixture();
    t.confirm();
    await t.call('clone_repository', { project: PROJECT });
    await t.nextRun();
    const calls = [...t.provider.calls];
    const sandbox = tree(t.sandboxDir());
    t.controller().abort(new Error('cancelled_no_replay'));
    for (const [name, args] of [
      ...MUTATING_CALLS,
      ['clone_repository', { project: PROJECT }] as [string, unknown],
      ['mastra_workspace_read_file', { path: `${SLUG}/README.md` }] as [string, unknown],
    ])
      await expect(t.call(name, args), name).rejects.toThrow(/cancelled_no_replay/);
    expect(t.provider.calls).toEqual(calls);
    expect(tree(t.sandboxDir())).toEqual(sandbox);
  });

  it('refuses every sandbox step while the lifecycle is unavailable, without an acquire', async () => {
    const t = await toolsFixture();
    t.confirm();
    await t.nextRun({
      sandbox: {
        provider: null,
        commandTimeoutMs: 1000,
        unavailable: () => 'the sandbox is unavailable: the service account may not create pods',
      },
    });
    await expect(t.call('exec', { command: 'true' })).rejects.toThrow(/may not create pods/);
    expect(t.acquires()).toBe(0);
  });

  it('refuses a thread whose earlier checkout is no longer readable with the current access', async () => {
    const t = await toolsFixture();
    t.confirm();
    await t.call('clone_repository', { project: PROJECT });
    await t.nextRun({
      gitlab: async (operation) => ({
        ok: false,
        operation: operation.kind,
        project: '4242',
        data: null,
        pagination: {},
        truncated: false,
        warnings: [],
        error: '404 Project Not Found',
      }),
    });
    const before = t.acquires();
    await expect(t.call('exec', { command: 'true' })).rejects.toThrow(
      /example-group\/app .* not readable/,
    );
    await expect(
      t.call('mastra_workspace_read_file', { path: `${SLUG}/README.md` }),
    ).rejects.toThrow(/not readable/);
    expect(t.acquires()).toBe(before);
  });
});

describe('a sandbox that holds more than this thread recorded', () => {
  it('a confirmed restart with checkouts.json rolled back, a warm sandbox still holding the checkout and revoked access: nothing of it is readable', async () => {
    const t = await toolsFixture();
    t.confirm();
    await t.nextRun();
    await t.call('clone_repository', { project: PROJECT });
    await t.text('exec', { command: 'echo token=from-a-revoked-project > .env' });
    // The records are rolled back to before the clone (a deleted file is refused earlier,
    // see below); the sandbox stays hot with the checkout, and the access is revoked.
    fs.writeFileSync(path.join(t.paths.root, 'checkouts.json'), '{"version":1,"checkouts":[]}');
    await t.nextRun({
      gitlab: async (operation) => ({
        ok: false,
        operation: operation.kind,
        project: '4242',
        data: null,
        pagination: {},
        truncated: false,
        warnings: [],
        error: '404 Project Not Found',
      }),
    });
    expect(Object.keys((await t.client().workspace()).checkouts)).toEqual([SLUG]);
    const sandbox = tree(t.sandboxDir());
    const refused =
      /Refused: the sandbox holds a checkout this thread has no record of .*a new thread starts from scratch/;
    for (const [name, args] of [
      ['mastra_workspace_read_file', { path: `${SLUG}/README.md` }],
      ['mastra_workspace_read_file', { path: `${SLUG}/.env` }],
      ['mastra_workspace_list_files', { path: '/' }],
      ['mastra_workspace_list_files', { path: SLUG }],
      ['mastra_workspace_grep', { pattern: 'readme|token', path: '/' }],
      ['mastra_workspace_file_stat', { path: `${SLUG}/README.md` }],
      ['screenshot', { url: 'http://localhost:3000/' }],
      ['provide_git_dependency', { project: PROJECT }],
      // A command needs a recorded checkout first; it never reaches the sandbox either.
      ['exec', { command: `cat ../${SLUG}/README.md` }],
    ] as Array<[string, unknown]>) {
      const outcome = await t
        .call(name, args)
        .then((value) => JSON.stringify(value))
        .catch((error: unknown) => `threw: ${(error as Error).message}`);
      expect(outcome, name).toMatch(/^threw: /);
      expect(outcome, name).not.toMatch(/readme|from-a-revoked-project/);
    }
    await expect(
      t.call('mastra_workspace_read_file', { path: `${SLUG}/README.md` }),
    ).rejects.toThrow(refused);
    await expect(t.call('clone_repository', { project: PROJECT })).rejects.toThrow(refused);
    // Not even the checkout's name is told (it names a project the access may not read).
    const shot = await t
      .call('screenshot', { url: 'http://localhost:3000/' })
      .catch((error: unknown) => (error as Error).message);
    expect(shot).toMatch(refused);
    expect(shot).not.toContain('example-group');
    // Refused, not removed or changed: the user starts a new thread.
    expect(tree(t.sandboxDir())).toEqual(sandbox);
    // The mirror's directory without a record is no more readable than before the confirmation.
    expect(fs.existsSync(path.join(t.mirrorDir, 'README.md'))).toBe(true);
  });
});

describe('propose_plan', () => {
  const PLAN = {
    goal: 'Change the price label in group/app.',
    deliverable: 'sandbox_only',
    acceptance: ACCEPTANCE,
    changes: [
      {
        file: `${SLUG}/README.md`,
        what: 'Rename the label.',
        symbols: [],
        noSymbolsBecause: 'Only documentation text changes.',
      },
    ],
    checks: [{ cwd: SLUG, command: 'npm test' }],
    outOfScope: [],
    assumptions: [],
  };
  const CALLER_PLAN = {
    ...PLAN,
    changes: [
      {
        file: `${SLUG}/src/util.js`,
        what: 'Add a logger.',
        symbols: [{ name: 'console.log', new: false, search: 'console.log(', callers: [] }],
      },
    ],
  };
  const QUESTION_END =
    '\n\nTo start, press *Confirm plan* or reply `Confirm plan`. To change it, press *Change it* or reply with what to change.';
  /** propose_plan as the agent runs it: first the suspend, then the resume. */
  async function propose(
    t: Awaited<ReturnType<typeof toolsFixture>>,
    plan: object | string = PLAN,
    reply?: string,
  ) {
    const suspended: unknown[] = [];
    const result = await t.call(
      'propose_plan',
      { plan, ...(reply === undefined ? {} : { reply }) },
      {
        agent: {
          toolCallId: 'call-plan',
          suspend: async (payload: unknown) => void suspended.push(payload),
        },
      },
    );
    return { result, suspended };
  }
  const answer = (
    t: Awaited<ReturnType<typeof toolsFixture>>,
    value: string,
    plan: object | string = PLAN,
  ) => t.call('propose_plan', { plan }, { agent: { toolCallId: 'call-plan', resumeData: value } });
  const resumed = (
    via: PlanResume['via'],
    value: string,
    actor = 'U1',
    delivered = true,
  ): Partial<SandboxToolsContext> => ({
    resume: { toolCallId: 'call-plan', actor, via, answer: value, delivered },
  });
  /** The user's message on the open plan question, in the run's next segment. */
  async function remark(
    t: Awaited<ReturnType<typeof toolsFixture>>,
    plan: object | string = PLAN,
    delivered = true,
  ) {
    const text = 'Where is the label used?';
    await t.nextRun({ ...resumed('reply', text, 'U1', delivered), runId: 'run-1' });
    expect(String(await answer(t, text, plan))).toMatch(/Answer it first/);
  }

  it("posts the plan as a question with both ways to confirm, the button choices and complete case and project names, and records the confirmed plan's acceptance case", async () => {
    const t = await toolsFixture();
    await t.call('clone_repository', { project: PROJECT });
    const acceptance = {
      ...ACCEPTANCE,
      case: 'a'.repeat(399) + '!',
      projects: ['p'.repeat(199) + 'z'],
    };
    const plan = { ...PLAN, acceptance };
    const { result, suspended } = await propose(t, plan);
    expect(result).toBeUndefined();
    expect(suspended).toEqual([
      {
        question: [
          '*Goal:* Change the price label in group/app.',
          '*Changes*',
          `• \`${SLUG}\`: Rename the label.`,
          describeAcceptanceCase(acceptance),
          `*Checks in the sandbox:* \`npm test\` in \`${SLUG}\``,
          '*Deliverable:* Sandbox only',
          `*Callers checked:* 0 files for 0 symbols.${QUESTION_END}`,
        ].join('\n'),
        options: [{ label: 'Confirm plan' }, { label: 'Change it' }],
      },
    ]);
    const question = (suspended[0] as { question: string }).question;
    expect(question).toContain(acceptance.case);
    expect(question).toContain(acceptance.projects[0]);
    expect(readPlanConfirmation(t.paths)).toBeNull();
    expect(t.acquires()).toBe(0);
    await t.nextRun(resumed('button', CONFIRM_PLAN));
    await answer(t, CONFIRM_PLAN, plan);
    expect(readAcceptance(t.paths)?.case).toEqual(acceptance);
  });

  it('names the merge request target of a planned repository in the question', async () => {
    const t = await toolsFixture();
    git(path.join(t.root, 'remotes', 'app.git'), ['branch', 'develop', 'main']);
    await t.call('clone_repository', { project: PROJECT, ref: 'develop' });
    const { suspended } = await propose(t, { ...PLAN, deliverable: 'merge_request' });
    expect((suspended[0] as { question: string }).question).toContain(
      `*Deliverable:* Merge request per repository\n*Targets:* \`${SLUG}\`: MR into \`develop\`\n*Callers checked:*`,
    );
  });

  it('binds publication to the deliverable confirmed in this thread across resumes', async () => {
    const t = await toolsFixture();
    await t.call('clone_repository', { project: PROJECT });
    const publication = vi.fn();
    const resume = { ...resumed('button', CONFIRM_PLAN), publication };
    await t.nextRun(resume);
    await answer(t, CONFIRM_PLAN);
    const sandboxHash = readPlanConfirmation(t.paths)?.planSha256;
    const publish = () => t.call('publish', { title: 'Update the price label' });
    await expect(publish()).rejects.toThrow('the confirmed plan keeps this change in the sandbox');
    await t.nextRun(resume);
    await expect(publish()).rejects.toThrow(
      'call propose_plan again with deliverable merge_request and wait for confirmation',
    );
    expect(publication).not.toHaveBeenCalled();
    expect(t.acquires()).toBe(0);
    await answer(t, CONFIRM_PLAN, { ...PLAN, deliverable: undefined });
    const mr = { ...PLAN, deliverable: 'merge_request' };
    const mrHash = readPlanConfirmation(t.paths)?.planSha256;
    expect(mrHash).toBe(planSha256(JSON.stringify(mr)));
    expect(mrHash).not.toBe(sandboxHash);
  });

  it('refuses a plan that misses a caller three times per run, then posts it with the gap marked as not checked', async () => {
    const t = await toolsFixture();
    await t.call('clone_repository', { project: PROJECT });
    for (const attempt of [1, 2, 3])
      await expect(propose(t, CALLER_PLAN)).rejects.toThrow(
        new RegExp(`also matches \`${SLUG}/src/index\\.js\`[\\s\\S]*Caller check ${attempt} of 3`),
      );
    const { suspended } = await propose(t, CALLER_PLAN);
    expect((suspended[0] as { question: string }).question).toMatch(
      /\*Callers checked:\* 0 files for 1 symbols\.\n\*Not checked:\* 1 caller gap; the implementer gets the list/,
    );
    await t.nextRun(resumed('button', CONFIRM_PLAN));
    const result = String(await answer(t, CONFIRM_PLAN, CALLER_PLAN));
    expect(result).toMatch(
      /confirmed the plan[\s\S]*## Caller check\n\n- Not checked: .*src\/index\.js/,
    );
    expect(readPlanConfirmation(t.paths)).toMatchObject({
      searches: [
        {
          file: `${SLUG}/src/util.js`,
          search: 'console.log(',
          matches: 1,
          paths: [`${SLUG}/src/index.js`],
        },
      ],
      unchecked: [expect.stringMatching(/src\/index\.js/)],
    });
  });

  it('counts caller-check refusals per run across its segments, such as an ask_user resume', async () => {
    const t = await toolsFixture();
    await t.call('clone_repository', { project: PROJECT });
    await expect(propose(t, CALLER_PLAN)).rejects.toThrow(/Caller check 1 of 3/);
    await t.nextRun({ runId: 'run-1' });
    await expect(propose(t, CALLER_PLAN)).rejects.toThrow(/Caller check 2 of 3/);
    await t.nextRun({ runId: 'run-new', request: 'Another request.' });
    await expect(propose(t, CALLER_PLAN)).rejects.toThrow(/Caller check 1 of 3/);
  });

  it('keeps the request of the run a continuation continues, also across a second continuation', async () => {
    const t = await toolsFixture();
    await t.nextRun({ runId: 'run-1', request: 'The original request.' });
    await t.nextRun({ runId: 'run-2', request: 'Continue.', continues: 'run-1' });
    expect(readPlanRun(t.paths, 'run-2').request).toBe('The original request.');
    await t.nextRun({ runId: 'run-3', request: 'Continue.', continues: 'run-2' });
    expect(readPlanRun(t.paths, 'run-3').request).toBe('The original request.');
    await t.nextRun({ runId: 'run-4', request: 'Continue.', continues: 'run-gone' });
    expect(readPlanRun(t.paths, 'run-4').request).toBe('Continue.');
  });

  it('marks a search that could not run as a gap and tells only the planner to retry it', async () => {
    const t = await toolsFixture();
    await t.call('clone_repository', { project: PROJECT });
    await expect(propose(t, CALLER_PLAN)).rejects.not.toThrow(/not a fault of the plan/);
    const file = path.join(t.paths.root, 'checkouts.json');
    const state = JSON.parse(fs.readFileSync(file, 'utf8'));
    state.checkouts[0].baseCommit = '0'.repeat(40);
    fs.writeFileSync(file, JSON.stringify(state));
    await expect(propose(t, CALLER_PLAN)).rejects.toThrow(
      /its search `console\.log\(` could not run, so its callers are not checked\.\nA search that could not run is not a fault of the plan: keep it as it is and fix only the other gaps; propose_plan retries it\.\nCaller check 2 of 3/,
    );
  });

  it('refuses a plan outside the cloned checkouts and one too long for Slack every time', async () => {
    const t = await toolsFixture();
    await t.call('clone_repository', { project: PROJECT });
    for (let i = 0; i < 4; i++)
      await expect(
        propose(t, { ...PLAN, changes: [{ ...PLAN.changes[0], file: 'other/README.md' }] }),
      ).rejects.toThrow(/must be a path <checkout>\/<file> in a cloned checkout/);
    const long = {
      ...PLAN,
      changes: Array.from({ length: 12 }, (_, i) => ({
        ...PLAN.changes[0],
        file: `${SLUG}/doc-${i}.md`,
        what: `${i} ${'w'.repeat(250)}`,
      })),
    };
    await expect(propose(t, long)).rejects.toThrow(/characters over its limit of 2500/);
    const wide = {
      ...PLAN,
      changes: Array.from({ length: 3 }, (_, c) => ({
        file: `${SLUG}/src/wide-${c}.js`,
        what: 'Add helpers.',
        symbols: Array.from({ length: 6 }, (_, s) => ({
          name: `helper${c}${s}`,
          new: true,
          callers: Array.from({ length: 25 }, (_, k) => ({
            path: `${SLUG}/src/${'c'.repeat(250)}-${c}-${s}-${k}.js`,
            needsChange: false,
            why: 'w'.repeat(200),
          })),
        })),
      })),
    };
    await expect(propose(t, wide)).rejects.toThrow(
      /The plan as handed to the implementer is \d+ characters over its limit of 150000/,
    );
    expect(readPlanConfirmation(t.paths)).toBeNull();
  });

  const questionOf = (proposed: { suspended: unknown[] }) =>
    (proposed.suspended[0] as { question: string }).question;

  it('needs a reply once the user answered a plan of this run, also after an ask_user in between, and opens the message with it', async () => {
    const t = await toolsFixture();
    await t.call('clone_repository', { project: PROJECT });
    const first = questionOf(await propose(t));
    expect(first).toMatch(/^\*Goal:\*/);
    await remark(t);
    for (const reply of [undefined, '  '])
      await expect(propose(t, PLAN, reply)).rejects.toThrow(
        /the user already answered a plan of this run\. Call propose_plan again with reply: your answer to the user's last message/,
      );
    // A later segment of the same run: the answer to an ask_user (Change it, then the question).
    await t.nextRun({ runId: 'run-1' });
    await expect(propose(t)).rejects.toThrow(/already answered a plan/);
    const revised = { ...PLAN, assumptions: ['Yarn runs the tests.'] };
    const changed = questionOf(await propose(t, revised, 'Yes. The tests now run with yarn.'));
    expect(changed).toMatch(/^Yes\. The tests now run with yarn\.\n\n\*Goal:\*/);
    expect(changed).toContain('*Defaults I chose (reply to change one):* Yarn runs the tests.');
    expect(changed.endsWith(QUESTION_END)).toBe(true);
    // Another run, such as the next request after a cancel, starts without one.
    await t.nextRun({ runId: 'run-new', request: 'Try again.' });
    expect(questionOf(await propose(t, revised))).toMatch(/^\*Goal:\*/);
  });

  it('answers a question on an unchanged plan without posting the plan again, and Confirm plan on that message starts the work', async () => {
    const t = await toolsFixture();
    await t.call('clone_repository', { project: PROJECT });
    await propose(t);
    await remark(t);
    const { suspended } = await propose(t, PLAN, 'The label is only used in the README.');
    expect(suspended).toEqual([
      {
        question: `The label is only used in the README.\n\n*Goal:* ${PLAN.goal}\n\nThe plan is unchanged: it stays exactly as you saw it.${QUESTION_END}`,
        options: [{ label: 'Confirm plan' }, { label: 'Change it' }],
      },
    ]);
    await t.nextRun({ ...resumed('button', CONFIRM_PLAN), runId: 'run-1' });
    expect(String(await answer(t, CONFIRM_PLAN))).toMatch(/confirmed the plan/);
    // The reply is no part of the plan or its hash.
    expect(readPlanConfirmation(t.paths)).toMatchObject({
      planSha256: planSha256(JSON.stringify(PLAN)),
      plan: PLAN,
    });
  });

  it.each([true, false])(
    'does not repeat a plan whose hidden details alone changed, and the confirmation takes the newest ones (handoff: %s)',
    async (handed) => {
      const t = await toolsFixture();
      await t.call('clone_repository', { project: PROJECT });
      const first = { ...PLAN, notes: 'The label is in the first section.' };
      const newest = { ...PLAN, notes: 'The label is in the first line.' };
      await propose(t, first);
      await remark(t, first);
      expect(questionOf(await propose(t, newest, 'Only in the README.'))).toBe(
        `Only in the README.\n\n*Goal:* ${PLAN.goal}\n\nThe plan you saw still applies. Only internal details for the implementation changed.${QUESTION_END}`,
      );
      await remark(t, newest);
      expect(questionOf(await propose(t, newest, 'Yes.'))).toContain('The plan is unchanged');
      const handoff = vi.fn(async (_plan: string) => handed);
      await t.nextRun({ ...resumed('button', CONFIRM_PLAN), runId: 'run-1', handoff });
      expect(String(await answer(t, CONFIRM_PLAN, newest))).toMatch(/confirmed the plan/);
      expect(handoff.mock.calls[0]![0]).toContain(`## Notes\n\n${newest.notes}`);
      expect(readPlanConfirmation(t.paths)).toMatchObject({
        planSha256: planSha256(JSON.stringify(newest)),
        plan: newest,
      });
    },
  );

  it('posts the plan in full when a visible field changed, or a file its message shows only by directory', async () => {
    const t = await toolsFixture();
    await t.call('clone_repository', { project: PROJECT });
    const first = questionOf(await propose(t));
    await remark(t);
    const [change] = PLAN.changes;
    const visible = {
      ...PLAN,
      changes: [{ ...change, what: 'Rename both labels.' }],
      notes: 'Two.',
    };
    const shown = questionOf(await propose(t, visible, 'Both.'));
    expect(shown).toMatch(/^Both\.\n\n\*Goal:\*[\s\S]*Rename both labels\./);
    await remark(t, visible);
    await propose(t, PLAN, 'One.');
    await remark(t);
    const moved = { ...PLAN, changes: [{ ...change, file: `${SLUG}/OTHER.md` }] };
    expect(questionOf(await propose(t, moved, 'In OTHER.md.'))).toBe(`In OTHER.md.\n\n${first}`);
  });

  const FULL_PLAN = /^The README only\.\n\n\*Goal:\*[\s\S]*\*Changes\*/;
  const unasked = async (t: Awaited<ReturnType<typeof toolsFixture>>, plan: object) =>
    expect(
      t.call(
        'propose_plan',
        { plan, reply: 'The README only.' },
        {
          agent: {
            toolCallId: 'call-plan',
            suspend: async () => {
              throw new Error('suspend failed');
            },
          },
        },
      ),
    ).rejects.toThrow('suspend failed');

  it('posts a plan in full when the question that would have shown it was never asked', async () => {
    const t = await toolsFixture();
    await t.call('clone_repository', { project: PROJECT });
    await unasked(t, PLAN);
    expect(questionOf(await propose(t, PLAN, 'The README only.'))).toMatch(FULL_PLAN);
    // Also a revision of a plan the user saw and answered.
    await remark(t);
    const revised = { ...PLAN, assumptions: ['Yarn runs the tests.'] };
    await unasked(t, revised);
    await expect(propose(t, revised)).rejects.toThrow(/already answered a plan/);
    expect(questionOf(await propose(t, revised, 'The README only.'))).toMatch(FULL_PLAN);
  });

  it('takes the first plan again without a reply when the run died before its question was asked', async () => {
    const t = await toolsFixture();
    await t.call('clone_repository', { project: PROJECT });
    await propose(t);
    await t.nextRun({ runId: 'run-1' });
    expect(questionOf(await propose(t))).toMatch(/^\*Goal:\*[\s\S]*\*Changes\*/);
  });

  it('posts an unchanged plan in full while no post of it is confirmed, and still needs a reply', async () => {
    const t = await toolsFixture();
    await t.call('clone_repository', { project: PROJECT });
    await propose(t);
    await remark(t, PLAN, false);
    await expect(propose(t)).rejects.toThrow(/Call propose_plan again with reply/);
    expect(questionOf(await propose(t, PLAN, 'The README only.'))).toMatch(FULL_PLAN);
    await remark(t);
    expect(questionOf(await propose(t, PLAN, 'The README only.'))).toContain(
      'The plan is unchanged',
    );
  });

  it('posts an unchanged plan in full when its gaps changed', async () => {
    const t = await toolsFixture();
    await t.call('clone_repository', { project: PROJECT });
    for (let i = 0; i < 3; i++) await propose(t, CALLER_PLAN).catch(() => undefined);
    await propose(t, CALLER_PLAN);
    await remark(t, CALLER_PLAN);
    expect(questionOf(await propose(t, CALLER_PLAN, 'Nothing else.'))).toContain(
      'The plan is unchanged',
    );
    await remark(t, CALLER_PLAN);
    const file = path.join(t.paths.root, 'checkouts.json');
    const state = JSON.parse(fs.readFileSync(file, 'utf8'));
    state.checkouts[0].baseCommit = '0'.repeat(40);
    fs.writeFileSync(file, JSON.stringify(state));
    const shown = questionOf(await propose(t, CALLER_PLAN, 'Nothing else.'));
    expect(shown).not.toContain('The plan is unchanged');
    expect(shown).toMatch(/^Nothing else\.\n\n\*Goal:\*[\s\S]*\*Changes\*[\s\S]*\*Not checked:\*/);
  });

  it('posts an unchanged plan in full when a search became too broad to check, without a new gap', async () => {
    const files = Object.fromEntries(
      Array.from({ length: 26 }, (_, i) => [`log-${i}.js`, `console.log(${i});\n`]),
    );
    const t = await toolsFixture({ projects: [{ id: 77, path: 'group/second', files }] });
    await t.call('clone_repository', { project: PROJECT });
    const callers = [{ path: `${SLUG}/src/index.js`, needsChange: false, why: 'It only logs.' }];
    const [change] = CALLER_PLAN.changes;
    const plan = {
      ...CALLER_PLAN,
      changes: [{ ...change, symbols: [{ ...change!.symbols[0], callers }] }],
    };
    expect(questionOf(await propose(t, plan))).toContain('*Callers checked:* 1 files');
    await remark(t, plan);
    const before = readPlanRun(t.paths, 'run-1').checked!;
    await t.call('clone_repository', { project: 'group/second' });
    const shown = questionOf(await propose(t, plan, 'The README only.'));
    expect(shown).toMatch(FULL_PLAN);
    expect(shown).toContain('*Too broad to check:* `console.log` (27 files).');
    // Neither the plan nor its gaps tell the two apart.
    const { planSha256: hash, gaps } = readPlanRun(t.paths, 'run-1').checked!;
    expect({ hash, gaps }).toEqual({ hash: before.planSha256, gaps: [] });
    expect(before.gaps).toEqual([]);
  });

  it('posts an unchanged plan in full when its target branch changed, or no message was recorded', async () => {
    const t = await toolsFixture();
    await t.call('clone_repository', { project: PROJECT });
    const plan = { ...PLAN, deliverable: 'merge_request' };
    const edit = <T>(name: string, change: (value: T) => void) => {
      const file = path.join(t.paths.root, name);
      const value = JSON.parse(fs.readFileSync(file, 'utf8')) as T;
      change(value);
      fs.writeFileSync(file, JSON.stringify(value));
    };
    expect(questionOf(await propose(t, plan))).toContain(`\`${SLUG}\`: MR into \`main\``);
    await remark(t, plan);
    edit<{ checkouts: { baseBranch: string }[] }>('checkouts.json', (state) => {
      state.checkouts[0]!.baseBranch = 'release';
    });
    const shown = questionOf(await propose(t, plan, 'The README only.'));
    expect(shown).toMatch(FULL_PLAN);
    expect(shown).toContain(`\`${SLUG}\`: MR into \`release\``);
    await remark(t, plan);
    edit<{ checked: { cardSha256?: string } }>('plan-run.json', (run) => {
      delete run.checked.cardSha256;
    });
    expect(questionOf(await propose(t, plan, 'The README only.'))).toMatch(FULL_PLAN);
  });

  describe('with plan "unchanged"', () => {
    const HIDDEN = { ...PLAN, notes: 'The label is in the first line.' };
    const IN_FULL =
      /^No\.\n\nThe plan is unchanged\. Here it is in full:\n\n\*Goal:\*[\s\S]*\*Changes\*/;
    const SHORT = `No.\n\n*Goal:* ${PLAN.goal}\n\nThe plan is unchanged: it stays exactly as you saw it.${QUESTION_END}`;
    /** A cloned checkout and `plan` answered with a question. */
    async function asked(plan: object = HIDDEN, options?: Parameters<typeof toolsFixture>[0]) {
      const t = await toolsFixture(options);
      await t.call('clone_repository', { project: PROJECT });
      await propose(t, plan);
      await remark(t, plan);
      return t;
    }
    type Fixture = Awaited<ReturnType<typeof toolsFixture>>;
    // eslint-disable-next-line @typescript-eslint/no-explicit-any -- a stored record, damaged on purpose
    type Stored = any;
    const edit = (t: Fixture, name: string, change: (value: Stored) => void) => {
      const file = path.join(t.paths.root, name);
      const value = JSON.parse(fs.readFileSync(file, 'utf8'));
      change(value);
      fs.writeFileSync(file, JSON.stringify(value));
    };

    it.each([true, false])(
      'answers each question without the plan, and the confirmation takes the plan last asked about (handoff: %s)',
      async (handed) => {
        const t = await asked();
        for (let i = 0; i < 2; i++) {
          expect(questionOf(await propose(t, 'unchanged', 'No.'))).toBe(SHORT);
          await remark(t, 'unchanged');
        }
        await propose(t, 'unchanged', 'No.');
        const handoff = vi.fn(async (_plan: string) => handed);
        await t.nextRun({ ...resumed('button', CONFIRM_PLAN), runId: 'run-1', handoff });
        expect(String(await answer(t, CONFIRM_PLAN, 'unchanged'))).toMatch(/confirmed the plan/);
        expect(handoff.mock.calls[0]![0]).toContain(`## Notes\n\n${HIDDEN.notes}`);
        expect(readPlanConfirmation(t.paths)).toMatchObject({
          planSha256: planSha256(JSON.stringify(HIDDEN)),
          plan: HIDDEN,
        });
        expect(readAcceptance(t.paths)?.case).toEqual(ACCEPTANCE);
      },
    );

    it('confirms the changed plan after a change, not the one before it', async () => {
      const t = await asked();
      const changed = { ...HIDDEN, assumptions: ['The limit is 20.'] };
      expect(questionOf(await propose(t, changed, 'Now 20.'))).toContain('The limit is 20.');
      await remark(t, changed);
      expect(questionOf(await propose(t, 'unchanged', 'No.'))).toBe(SHORT);
      await t.nextRun({ ...resumed('button', CONFIRM_PLAN), runId: 'run-1' });
      await answer(t, CONFIRM_PLAN, 'unchanged');
      expect(readPlanConfirmation(t.paths)?.plan).toEqual(changed);
    });

    describe('and callers the plan does not list', () => {
      const files = { 'log.js': 'console.log(1);\n' };
      const listed = (...paths: string[]) => ({
        ...CALLER_PLAN,
        changes: CALLER_PLAN.changes.map((change) => ({
          ...change,
          symbols: change.symbols.map((symbol) => ({
            ...symbol,
            callers: paths.map((path) => ({ path, needsChange: false, why: 'It only logs.' })),
          })),
        })),
      });
      const plan = listed(`${SLUG}/src/index.js`);
      const second = /also matches `[^`]*second\/log\.js`/;
      /** The repository with another caller is cloned only to answer the question. */
      async function newCaller() {
        const t = await asked(plan, { projects: [{ id: 77, path: 'group/second', files }] });
        await t.call('clone_repository', { project: 'group/second' });
        return t;
      }

      it('refuses them like a full plan and takes the corrected one', async () => {
        const t = await newCaller();
        const error = await propose(t, 'unchanged', 'No.').catch(String);
        expect(error).toMatch(second);
        expect(error).toMatch(/send the full plan with them fixed[^\n]*\nCaller check 1 of 3/);
        expect(error).not.toContain('could not run');
        expect(readPlanRun(t.paths, 'run-1').checked).toMatchObject({ plan, gaps: [] });
        await expect(propose(t, plan, 'No.')).rejects.toThrow(/Caller check 2 of 3/);
        const slug = /`([^`]*second)\/log\.js`/.exec(error as string)![1]!;
        const fixed = listed(`${SLUG}/src/index.js`, `${slug}/log.js`);
        expect(questionOf(await propose(t, fixed, 'One more caller.'))).not.toContain(
          '*Not checked:*',
        );
      });

      it('posts the plan with the gap once the refusals are used up, then without it', async () => {
        const t = await newCaller();
        for (const attempt of [1, 2, 3])
          await expect(propose(t, 'unchanged', 'No.')).rejects.toThrow(
            `Caller check ${attempt} of 3`,
          );
        const shown = questionOf(await propose(t, 'unchanged', 'No.'));
        expect(shown).toMatch(IN_FULL);
        expect(shown).toContain('*Not checked:* 1 caller gap');
        await remark(t, 'unchanged');
        expect(questionOf(await propose(t, 'unchanged', 'No.'))).toBe(SHORT);
        await t.nextRun({ ...resumed('button', CONFIRM_PLAN), runId: 'run-1' });
        await answer(t, CONFIRM_PLAN, 'unchanged');
        expect(readPlanConfirmation(t.paths)).toMatchObject({
          plan,
          unchecked: [expect.stringMatching(second)],
        });
      });

      it('keeps the short form for the same gaps without using up a refusal', async () => {
        const t = await toolsFixture();
        await t.call('clone_repository', { project: PROJECT });
        for (let i = 0; i < 3; i++) await expect(propose(t, CALLER_PLAN)).rejects.toThrow();
        expect(questionOf(await propose(t, CALLER_PLAN))).toContain('*Not checked:* 1 caller gap');
        await remark(t, CALLER_PLAN);
        // As if a refusal were left: none may be taken.
        edit(t, 'plan-run.json', (run) => (run.refusals = {}));
        expect(questionOf(await propose(t, 'unchanged', 'No.'))).toContain('it stays exactly');
        expect(readPlanRun(t.paths, 'run-1').refusals).toEqual({});
      });

      it('lets "unchanged" be sent again after a search that could not run', async () => {
        const t = await asked(plan);
        let base = '0'.repeat(40);
        const swap = () =>
          edit(t, 'checkouts.json', ({ checkouts: [checkout] }) => {
            [checkout.baseCommit, base] = [base, checkout.baseCommit];
          });
        swap();
        const error = await propose(t, 'unchanged', 'No.').catch(String);
        expect(error).toMatch(
          /could not run, so its callers are not checked\.[\s\S]*not a fault of the plan: if no other gap is listed, pass "unchanged" again; propose_plan retries it\. Otherwise send the full plan with the other gaps fixed, and say in reply what changed\.\nCaller check 1 of 3/,
        );
        swap();
        expect(questionOf(await propose(t, 'unchanged', 'No.'))).toBe(SHORT);
      });
    });

    it('shows the plan in full for a changed target branch', async () => {
      const t = await asked({ ...PLAN, deliverable: 'merge_request' });
      edit(t, 'checkouts.json', (state) => (state.checkouts[0].baseBranch = 'release'));
      const shown = questionOf(await propose(t, 'unchanged', 'No.'));
      expect(shown).toMatch(IN_FULL);
      expect(shown).toContain('MR into `release`');
    });

    it('shows the plan in full when Slack never confirmed its post', async () => {
      const t = await toolsFixture();
      await t.call('clone_repository', { project: PROJECT });
      await propose(t);
      await remark(t, PLAN, false);
      expect(questionOf(await propose(t, 'unchanged', 'No.'))).toMatch(IN_FULL);
    });

    it('refuses a stored plan with a new problem and keeps it', async () => {
      const t = await asked();
      edit(t, 'checkouts.json', (state) => (state.checkouts[0].slug = 'group__renamed'));
      await expect(propose(t, 'unchanged', 'No.')).rejects.toThrow(
        /in a cloned checkout[\s\S]*no longer passes the check: send the full plan/,
      );
      expect(readPlanRun(t.paths, 'run-1').checked?.plan).toEqual(HIDDEN);
    });

    it('still means the plan last asked about after a refused call', async () => {
      const t = await asked();
      await expect(propose(t, CALLER_PLAN, 'Now the logger.')).rejects.toThrow(/Caller check 1/);
      expect(questionOf(await propose(t, 'unchanged', 'No.'))).toBe(SHORT);
      expect(readPlanRun(t.paths, 'run-1').checked?.plan).toEqual(HIDDEN);
    });

    it('is refused without a reply, before a first plan and in a new run', async () => {
      const t = await asked();
      await expect(propose(t, 'unchanged')).rejects.toThrow(
        /"unchanged" needs reply[\s\S]*If they asked for a change, send the full plan/,
      );
      await t.nextRun({ runId: 'run-new', request: 'Another request.' });
      await expect(propose(t, 'unchanged', 'No.')).rejects.toThrow(
        /no plan the user was asked about[\s\S]*with the full plan/,
      );
      expect(readPlanConfirmation(t.paths)).toBeNull();
    });

    describe("with an older version's record", () => {
      // No plan, and a message hash without the planned files.
      async function older() {
        const t = await toolsFixture();
        await t.call('clone_repository', { project: PROJECT });
        await propose(t, HIDDEN);
        edit(t, 'plan-run.json', ({ checked }) => {
          delete checked.plan;
          checked.cardSha256 = 'a'.repeat(64);
        });
        return t;
      }
      async function confirmed(t: Fixture, plan: object | string) {
        await t.nextRun({ ...resumed('button', CONFIRM_PLAN), runId: 'run-1' });
        expect(String(await answer(t, CONFIRM_PLAN, plan))).toMatch(/confirmed the plan/);
        return readPlanConfirmation(t.paths)?.plan;
      }

      it('confirms its plan', async () => {
        expect(await confirmed(await older(), HIDDEN)).toEqual(HIDDEN);
      });

      it('answers a question with the plan in full once, then without it', async () => {
        const t = await older();
        await remark(t, HIDDEN);
        expect(questionOf(await propose(t, 'unchanged', 'No.'))).toMatch(IN_FULL);
        await remark(t, 'unchanged');
        expect(questionOf(await propose(t, 'unchanged', 'No.'))).toBe(SHORT);
        expect(await confirmed(t, 'unchanged')).toEqual(HIDDEN);
      });

      it('takes a change', async () => {
        const t = await older();
        await remark(t, HIDDEN);
        const changed = { ...HIDDEN, assumptions: ['The limit is 20.'] };
        expect(questionOf(await propose(t, changed, 'Now 20.'))).toContain('The limit is 20.');
        expect(await confirmed(t, changed)).toEqual(changed);
      });
    });

    it.each([
      ['is missing', (run: Stored) => delete run.checked.plan],
      ["doesn't match its hash", (run: Stored) => (run.checked.plan.goal = 'Another goal.')],
      [
        "doesn't fit the schema",
        (run: Stored) => {
          delete run.checked.plan.acceptance;
          run.checked.planSha256 = planSha256(JSON.stringify(run.checked.plan));
        },
      ],
    ])('confirms nothing when the stored plan %s', async (_case, damage) => {
      const t = await asked();
      await propose(t, 'unchanged', 'No.');
      edit(t, 'plan-run.json', damage);
      await t.nextRun({ ...resumed('button', CONFIRM_PLAN), runId: 'run-1' });
      await expect(answer(t, CONFIRM_PLAN, 'unchanged')).rejects.toThrow(
        /nothing is confirmed[\s\S]*Confirm plan[\s\S]*with the full plan/,
      );
      expect(readPlanConfirmation(t.paths)).toBeNull();
      await expect(propose(t, 'unchanged', 'No.')).rejects.toThrow(/with the full plan/);
      expect(questionOf(await propose(t, HIDDEN, 'Please confirm again.'))).toContain('*Changes*');
    });

    it('tells the model what is wrong with another text and with a faulty plan', async () => {
      const t = await toolsFixture();
      const error = async (plan: object | string) =>
        JSON.stringify((await propose(t, plan)).result);
      expect(await error('no change')).toMatch(
        /plan: pass the full plan as an object, or exactly \\"unchanged\\"/,
      );
      const faulty = { ...PLAN, goal: undefined, changes: [{ ...PLAN.changes[0], file: 7 }] };
      expect(await error(faulty)).toMatch(/plan: goal: Invalid input[\s\S]*changes\.0\.file: /);
      // As JSON text, null counts as left out for an optional field only, not in a list.
      const text = JSON.stringify({ ...PLAN, notes: null, assumptions: ['Ten.', null] });
      expect(await error(text)).toMatch(/plan: assumptions\.1: Invalid input: expected string/);
    });
  });

  it('posts the longest reply and plan whole, below what Slack takes with room to spare', async () => {
    const t = await toolsFixture();
    await t.call('clone_repository', { project: PROJECT });
    await propose(t);
    const sized = (last: number) => ({
      ...PLAN,
      changes: Array.from({ length: 7 }, (_, i) => ({
        ...PLAN.changes[0],
        file: `${SLUG}/doc-${i}.md`,
        what: `${i}${'w'.repeat(i === 6 ? last : 280)}`,
      })),
    });
    const reply = 'r'.repeat(PLAN_REPLY_MAX_CHARS);
    const frame = reply.length + 2 + QUESTION_END.length;
    const base = questionOf(await propose(t, sized(1), reply)).length - frame;
    const last = 1 + PLAN_MAX_CHARS - base;
    expect(last).toBeLessThan(300);
    const shown = questionOf(await propose(t, sized(last), reply));
    expect(shown).toHaveLength(frame + PLAN_MAX_CHARS);
    expect(shown.startsWith(`${reply}\n\n*Goal:*`)).toBe(true);
    // Also with a line in front of the question; the notification text holds it whole too.
    expect(shown.length).toBeLessThan(3_900 - 200);
    await expect(propose(t, sized(last + 1), reply)).rejects.toThrow(/1 characters over its limit/);
    const long = await propose(t, sized(last), `${reply}r`);
    expect(long.suspended).toEqual([]);
    expect(JSON.stringify(long.result)).toMatch(/reply.*<=800 characters/);
  });

  it.each([true, false])(
    'tells the implementer not to run CI-only checks (handoff: %s) and refuses a plan with nothing else to run',
    async (handed) => {
      const t = await toolsFixture();
      await t.call('clone_repository', { project: PROJECT });
      const ciOnly = { cwd: SLUG, command: 'composer test', ciOnly: true };
      const mr = { ...PLAN, deliverable: 'merge_request' };
      await expect(propose(t, { ...mr, checks: [ciOnly] })).rejects.toThrow(
        /every check of `\S+` is ciOnly[\s\S]*ci_job or a smaller check/,
      );
      const plan = { ...mr, checks: [...PLAN.checks, ciOnly] };
      expect(questionOf(await propose(t, plan))).toContain(
        `*Checks in CI only:* \`composer test\` in \`${SLUG}\``,
      );
      const handoff = vi.fn(async (_plan: string) => handed);
      await t.nextRun({ ...resumed('button', CONFIRM_PLAN), handoff });
      const result = String(await answer(t, CONFIRM_PLAN, plan));
      const told = handed ? handoff.mock.calls[0]![0] : result;
      expect(told).toContain(
        `The sandbox can't run these. Don't run them: leave them to CI, and say in your final reply that you did not run them.\n\n- \`composer test\` in \`${SLUG}\``,
      );
    },
  );

  it.each([true, false])(
    'tells the implementer of a sandbox-only plan that no pipeline runs its CI-only checks (handoff: %s)',
    async (handed) => {
      const t = await toolsFixture();
      await t.call('clone_repository', { project: PROJECT });
      const plan = {
        ...PLAN,
        deliverable: 'sandbox_only',
        checks: [{ cwd: SLUG, command: 'composer test', ciOnly: true }],
      };
      await propose(t, plan);
      const handoff = vi.fn(async (_plan: string) => handed);
      await t.nextRun({ ...resumed('button', CONFIRM_PLAN), handoff });
      const result = String(await answer(t, CONFIRM_PLAN, plan));
      const told = handed ? handoff.mock.calls[0]![0] : result;
      expect(told).toContain(
        `The sandbox can't run these, and without a merge request no pipeline does. Don't run them, and say in your final reply that they were not run.\n\n- \`composer test\` in \`${SLUG}\``,
      );
      expect(told).not.toContain('leave them to CI');
    },
  );

  it('the button path: a press of Confirm plan records the confirmation with the plan', async () => {
    const t = await toolsFixture();
    await t.nextRun(resumed('button', CONFIRM_PLAN));
    expect(String(await answer(t, CONFIRM_PLAN))).toMatch(/confirmed the plan/);
    expect(readPlanConfirmation(t.paths)).toEqual({
      requiresAcceptance: true,
      confirmedBy: 'U1',
      confirmedAtMs: expect.any(Number),
      runId: 'run-2',
      planSha256: planSha256(JSON.stringify(PLAN)),
      via: 'button',
      plan: PLAN,
      searches: [],
      unchecked: [],
    });
    // The confirmed case is what the acceptance tool and publish work from.
    expect(readAcceptance(t.paths)).toMatchObject({
      planSha256: planSha256(JSON.stringify(PLAN)),
      case: ACCEPTANCE,
      baseline: null,
      candidate: null,
      blocked: null,
    });
    // The sandbox tools now run.
    await t.call('clone_repository', { project: PROJECT });
    expect(await t.text('exec', { command: 'echo ran' })).toContain('ran');
    expect(t.acquires()).toBeGreaterThan(0);
  });

  it('the exact phrase as a reply confirms', async () => {
    const t = await toolsFixture();
    await t.nextRun(resumed('reply', 'Confirm plan'));
    expect(String(await answer(t, 'Confirm plan'))).toMatch(/confirmed the plan/);
    expect(readPlanConfirmation(t.paths)).toMatchObject({ via: 'reply', confirmedBy: 'U1' });
  });

  it("the deployment's reply confirms and opens the sandbox tools: the bot's mention, the phrase and an app's attribution on one line", async () => {
    // 2026-12-02: Claude's Slack app posted `<@BOT> Confirm plan` for the
    // requester; Slack's text ended the line with the attribution, and the
    // model was told the plan was not confirmed.
    const reply = '<@UBOT> Confirm plan *Sent using* <@U0APP|Claude>';
    const t = await toolsFixture();
    await t.nextRun(resumed('reply', reply));
    expect(String(await answer(t, reply))).toMatch(/confirmed the plan/);
    expect(readPlanConfirmation(t.paths)).toMatchObject({ via: 'reply', confirmedBy: 'U1' });
    await t.call('clone_repository', { project: PROJECT });
    expect(await t.text('exec', { command: 'echo ran' })).toContain('ran');
    expect(t.acquires()).toBeGreaterThan(0);
  });

  it.each(['Confirm plan, but use yarn', 'Change it'])(
    'a near miss does not confirm and goes back to the model as feedback: %j',
    async (reply) => {
      const t = await toolsFixture();
      await t.nextRun(resumed(reply === 'Change it' ? 'button' : 'reply', reply));
      const result = String(await answer(t, reply));
      expect(result).toMatch(/did not confirm the plan/);
      expect(result).toContain(reply);
      expect(result).toMatch(/Answer it first .*call propose_plan again with that answer in reply/);
      expect(result).toMatch(
        /asks for no change, pass plan "unchanged"[\s\S]*Any change they ask for, however small, needs the full plan/,
      );
      expect(readPlanConfirmation(t.paths)).toBeNull();
      await expect(t.call('exec', { command: 'true' })).rejects.toThrow(/not confirmed/);
      expect(t.acquires()).toBe(0);
    },
  );

  it('an answer the resume authorization did not admit for this run confirms nothing', async () => {
    const t = await toolsFixture();
    // No admitted resume (an answer that did not come through the service's resume).
    expect(String(await answer(t, CONFIRM_PLAN))).toMatch(/did not confirm/);
    // A resume for another question, or with another answer.
    await t.nextRun({
      resume: {
        toolCallId: 'other-call',
        actor: 'U1',
        via: 'button',
        answer: CONFIRM_PLAN,
        delivered: true,
      },
    });
    expect(String(await answer(t, CONFIRM_PLAN))).toMatch(/did not confirm/);
    await t.nextRun(resumed('reply', 'ok'));
    expect(String(await answer(t, CONFIRM_PLAN))).toMatch(/did not confirm/);
    expect(readPlanConfirmation(t.paths)).toBeNull();
    expect(t.acquires()).toBe(0);
  });

  it('the confirmation records the check made when the plan was posted, without searching again', async () => {
    const t = await toolsFixture();
    await t.call('clone_repository', { project: PROJECT });
    for (let i = 0; i < 3; i++) await propose(t, CALLER_PLAN).catch(() => undefined);
    await propose(t, CALLER_PLAN);
    fs.rmSync(path.join(t.mirrorDir, '.git'), { recursive: true, force: true });
    await t.nextRun({ ...resumed('button', CONFIRM_PLAN), runId: 'run-1' });
    expect(String(await answer(t, CONFIRM_PLAN, CALLER_PLAN))).toMatch(/confirmed the plan/);
    expect(readPlanConfirmation(t.paths)).toMatchObject({
      searches: [{ matches: 1, paths: [`${SLUG}/src/index.js`] }],
      unchecked: [expect.stringMatching(/src\/index\.js/)],
    });
  });

  it('a confirmation whose stored arguments carry null for optional fields confirms the posted plan', async () => {
    const t = await toolsFixture();
    await t.call('clone_repository', { project: PROJECT });
    const symbol = { name: 'label', new: true, callers: [] };
    await propose(t, {
      ...PLAN,
      outOfScope: undefined,
      changes: [{ ...PLAN.changes[0], symbols: [symbol] }],
    });
    await t.nextRun({ ...resumed('button', CONFIRM_PLAN), runId: 'run-1' });
    const raw = JSON.stringify({
      ...PLAN,
      outOfScope: null,
      notes: null,
      changes: [{ ...PLAN.changes[0], symbols: [{ ...symbol, search: null }] }],
    });
    expect(String(await answer(t, CONFIRM_PLAN, raw))).toMatch(/confirmed the plan/);
    expect(readPlanConfirmation(t.paths)?.planSha256).toBe(
      readPlanRun(t.paths, 'run-1').checked?.planSha256,
    );
  });

  it('a later plan inherits what the thread changed before it', async () => {
    const t = await toolsFixture();
    await t.call('clone_repository', { project: PROJECT });
    await t.nextRun(resumed('button', CONFIRM_PLAN));
    await answer(t, CONFIRM_PLAN);
    await t.call('mastra_workspace_write_file', { path: `${SLUG}/src/follow.js`, content: 'f\n' });
    await t.call('exec', { command: 'mv src/index.js src/main.js' });
    await t.nextRun(resumed('button', CONFIRM_PLAN));
    await answer(t, CONFIRM_PLAN, {
      ...PLAN,
      changes: [{ ...PLAN.changes[0], file: `${SLUG}/src/util.js` }],
    });
    expect(readPlanConfirmation(t.paths)?.inherited).toEqual(
      expect.arrayContaining([`${SLUG}/src/follow.js`, `${SLUG}/src/index.js`]),
    );
  });

  it('a handoff gets the request of the planning run and the whole plan for the implementer', async () => {
    const t = await toolsFixture();
    const handed: string[] = [];
    await t.nextRun({ runId: 'run-plan', request: 'Rename the price label, please.' });
    await t.nextRun({
      runId: 'run-plan',
      ...resumed('button', CONFIRM_PLAN),
      handoff: async (plan) => (handed.push(plan), true),
    });
    expect(String(await answer(t, CONFIRM_PLAN))).toMatch(/Another model carries it out/);
    expect(handed).toHaveLength(1);
    await t.nextRun({
      runId: 'run-code',
      handoffOf: 'run-plan',
      request: handed[0],
      ...resumed('button', CONFIRM_PLAN),
    });
    expect(String(await answer(t, CONFIRM_PLAN))).toMatch(/Carry it out now/);
    expect(readPlanConfirmation(t.paths)).toMatchObject({
      runId: 'run-code',
      request: 'Rename the price label, please.',
    });
    for (const part of [
      '# The request\n\n',
      'Rename the price label, please.',
      '# Confirmed plan\n\nChange the price label in group/app.',
      `## ${describeAcceptanceCase(ACCEPTANCE)}`,
      `### \`${SLUG}/README.md\`\n\nRename the label.\n\nNo symbols: Only documentation text changes.`,
      `## Checks\n\n- \`npm test\` in \`${SLUG}\``,
    ])
      expect(handed[0]).toContain(part);
  });

  it('find_references lists the files that contain a string at the base commit, before and after the confirmation', async () => {
    const t = await toolsFixture();
    await t.call('clone_repository', { project: PROJECT });
    expect(await t.text('find_references', { search: 'console.log(' })).toBe(
      `1 files contain console.log(:\n${SLUG}/src/index.js`,
    );
    expect(await t.text('find_references', { search: 'nowhere at all' })).toBe(
      'No file of the cloned checkouts contains nowhere at all.',
    );
    t.confirm();
    await t.nextRun();
    await t.call('mastra_workspace_write_file', {
      path: `${SLUG}/src/later.js`,
      content: 'console.log(2);\n',
    });
    expect(await t.text('find_references', { search: 'console.log(' })).toMatch(/^1 files/);
  });

  it('a confirmation recorded before the plan contract, without the plan, still opens the sandbox', async () => {
    const t = await toolsFixture();
    t.confirm();
    expect(readPlanConfirmation(t.paths)).not.toHaveProperty('plan');
    await t.call('clone_repository', { project: PROJECT });
    expect(await t.text('exec', { command: 'echo legacy' })).toContain('legacy');
  });

  it('keeps the plan for follow-ups and requires confirmation again after requester cancellation', async () => {
    const t = await toolsFixture();
    await t.nextRun(resumed('button', CONFIRM_PLAN));
    await answer(t, CONFIRM_PLAN);
    await t.nextRun();
    await t.call('clone_repository', { project: PROJECT });
    const previous = readPlanConfirmation(t.paths)!;
    t.controller().abort();
    const cancelled = {
      planCancelled: async (record: PlanConfirmation) => record.runId === previous.runId,
    };
    await t.nextRun(cancelled);
    expect(readPlanConfirmation(t.paths)).toEqual(previous);
    const calls = [...t.provider.calls];
    for (const [name, args] of MUTATING_CALLS)
      await expect(t.call(name, args), name).rejects.toThrow(/plan is not confirmed/);
    expect(t.provider.calls).toEqual(calls);
    expect((await propose(t)).suspended).toHaveLength(1);
    await t.nextRun({ ...cancelled, ...resumed('button', CONFIRM_PLAN) });
    await answer(t, CONFIRM_PLAN);
    await t.nextRun(cancelled);
    expect(await t.text('exec', { command: 'echo again' })).toContain('again');
  });
});

describe('the early route to the planning model', () => {
  it('is a tool only where the run may route; it hands the request over without the sandbox', async () => {
    const t = await toolsFixture();
    expect(Object.keys(t.binding().tools)).not.toContain('route_to_coding');
    const routed: Array<{ request: string; summary: string }> = [];
    await t.nextRun({ route: async (handoff) => void routed.push(handoff) });
    expect(Object.keys(t.binding().tools)).toContain('route_to_coding');
    expect(
      await t.text('route_to_coding', {
        request: 'Make the button grey for an empty cart',
        summary: 'The button is in src/Cart.tsx.',
      }),
    ).toMatch(
      /planning model, which starts a new run in this thread now\. Make no more tool calls/,
    );
    expect(routed).toEqual([
      {
        request: 'Make the button grey for an empty cart',
        summary: 'The button is in src/Cart.tsx.',
      },
    ]);
    // Routing grants nothing: no sandbox, and every mutating tool still refuses.
    expect(t.acquires()).toBe(0);
    await expect(t.call('exec', { command: 'touch made.txt' })).rejects.toThrow(/confirm/i);
    expect(t.acquires()).toBe(0);
  });

  it('refuses once a plan is confirmed: that plan is carried out instead', async () => {
    const t = await toolsFixture();
    const routed: unknown[] = [];
    t.confirm();
    await t.nextRun({ route: async (handoff) => void routed.push(handoff) });
    await expect(
      t.call('route_to_coding', { request: 'Something else', summary: '' }),
    ).rejects.toThrow(/already has a confirmed plan/);
    expect(routed).toEqual([]);
  });
});

describe('the acceptance case', () => {
  /** A flow that records itself and passes once fixed.txt exists (the change). */
  const FLOW =
    "mkdir -p .acceptance && printf '\\032\\105\\337\\243 a recorded flow' > .acceptance/flow.webm && test -f fixed.txt";
  const ready = async (acceptance: AcceptanceCase = ACCEPTANCE) => {
    const t = await toolsFixture();
    t.confirm();
    recordAcceptanceCase(t.paths, acceptance, 'plan');
    await t.nextRun();
    await t.call('clone_repository', { project: PROJECT });
    return t;
  };

  it('refuses before the confirmation without an acquire, and without a recorded case', async () => {
    const t = await toolsFixture();
    await expect(t.call('acceptance', { phase: 'candidate', command: 'true' })).rejects.toThrow(
      /not confirmed/,
    );
    expect(t.acquires()).toBe(0);
    t.confirm();
    await t.nextRun();
    await expect(t.call('acceptance', { phase: 'candidate', command: 'true' })).rejects.toThrow(
      /has no acceptance case/,
    );
    expect(t.acquires()).toBe(0);
  });

  it('a browser defect: the baseline reproduces it on the base with its Before video, the candidate passes with After, and publish evidence goes stale on an edit', async () => {
    const t = await ready();
    const status = vi.spyOn(publisher, 'changedPaths');
    const baseline = await t.text('acceptance', {
      phase: 'baseline',
      command: FLOW,
      video: '.acceptance/flow.webm',
    });
    expect(status.mock.calls[0]?.[2]).toBe(t.controller().signal);
    expect(baseline).toMatch(/The baseline failed as expected/);
    expect(baseline).toMatch(/Kept the recording as video-\d{8}T\d{6}Z-[0-9a-f]{8}\.mp4/);
    const base = readAcceptance(t.paths)!.baseline!;
    expect(base).toMatchObject({ status: 'failed', atBase: true, slug: SLUG });
    expect(base.video).toMatch(/^video-/);

    await t.call('mastra_workspace_write_file', { path: `${SLUG}/fixed.txt`, content: 'fix\n' });
    const candidate = await t.text('acceptance', {
      phase: 'candidate',
      command: FLOW,
      video: '.acceptance/flow.webm',
    });
    expect(candidate).toMatch(/The candidate passed/);
    const after = readAcceptance(t.paths)!.candidate!;
    const mirror = path.join(t.paths.checkouts, SLUG);
    const digest = await checkoutDigest(mirror, SANDBOX_TREE_POLICY);
    expect(after).toMatchObject({ status: 'passed', exitCode: 0 });
    expect(after.revisions).toEqual([
      expect.objectContaining({ slug: SLUG, project: PROJECT, treeDigest: digest }),
    ]);
    expect(after.video).not.toBe(base.video);
    // Both recordings are fetchable media for publish.
    const verdict = acceptanceVerdict(
      readAcceptance(t.paths),
      SLUG,
      new Map([[SLUG, digest]]),
      readCheckouts(t.paths),
    );
    expect(verdict).toMatchObject({
      refusal: null,
      media: [
        { name: base.video, label: 'Before (base revisions)' },
        { name: after.video, label: 'After (this change)' },
      ],
    });
    // A later edit makes the candidate stale.
    await t.call('mastra_workspace_write_file', { path: `${SLUG}/fixed.txt`, content: 'fix 2\n' });
    const edited = await checkoutDigest(mirror, SANDBOX_TREE_POLICY);
    expect(
      acceptanceVerdict(
        readAcceptance(t.paths),
        SLUG,
        new Map([[SLUG, edited]]),
        readCheckouts(t.paths),
      ).refusal,
    ).toMatch(/stale/);
  });

  it('a baseline after an edit is recorded as off the base revisions, naming the changed files', async () => {
    const t = await ready();
    await t.call('mastra_workspace_write_file', { path: `${SLUG}/fixed.txt`, content: 'fix\n' });
    const result = await t.text('acceptance', { phase: 'baseline', command: 'false' });
    expect(result).toMatch(/not on the base revisions: example-group__app\/fixed\.txt/);
    expect(readAcceptance(t.paths)!.baseline).toMatchObject({ atBase: false });
  });

  it('a baseline on a checkout past its recorded base is off the base revisions, though its status is clean', async () => {
    const t = await ready();
    // As a checkout cloned at a merge request's head after a person's push:
    // its base is the merge base, and the head holds their change committed.
    await t.call('mastra_workspace_write_file', { path: `${SLUG}/pushed.txt`, content: 'push\n' });
    const mirror = path.join(t.paths.checkouts, SLUG);
    for (const args of [
      ['add', '-A'],
      ['-c', 'user.name=t', '-c', 'user.email=t@example.com', 'commit', '-qm', 'push'],
    ])
      git(mirror, args);
    const result = await t.text('acceptance', { phase: 'baseline', command: 'false' });
    expect(result).toMatch(/not on the base revisions: example-group__app\/pushed\.txt/);
    expect(readAcceptance(t.paths)!.baseline).toMatchObject({ atBase: false });
  });

  it('blocks acceptance when another participant cannot mirror the tree the command tested', async () => {
    const second = 'group/second';
    const t = await toolsFixture({
      projects: [{ id: 77, path: second, files: { 'SECOND.md': 'second' } }],
    });
    t.confirm();
    recordAcceptanceCase(t.paths, { ...ACCEPTANCE, projects: [PROJECT, second] }, 'plan');
    await t.nextRun();
    for (const project of [PROJECT, second]) await t.call('clone_repository', { project });
    await expect(
      t.call('acceptance', {
        phase: 'candidate',
        project: PROJECT,
        command:
          "head -c 17825792 /dev/zero > ../group__second/big.bin; echo 'failed to get reader from content store: content digest sha256:ab not found'; exit 1",
      }),
    ).rejects.toThrow(/could not be mirrored/);
    expect(readAcceptance(t.paths)!.blocked).not.toBeNull();
    await t.text('exec', { project: PROJECT, command: 'rm -f ../group__second/big.bin' });
    expect(
      t.harness().lines.some((line) => line.event === 'docker-check' && line.at === 'request'),
    ).toBe(true);
  });

  it('blocks a passing command that changes the tested source before exiting', async () => {
    const t = await ready();
    await expect(
      t.call('acceptance', { phase: 'candidate', command: 'true && touch changed.txt' }),
    ).rejects.toThrow(/changed the source tree/);
    expect(readAcceptance(t.paths)!.blocked).not.toBeNull();
    await t.call('acceptance', { phase: 'candidate', command: 'test -f changed.txt' });
    expect(readAcceptance(t.paths)!.candidate?.status).toBe('passed');
  });

  it('requires the current case command to produce its recording', async () => {
    const t = await ready();
    await t.text('acceptance', {
      phase: 'baseline',
      command: FLOW,
      video: '.acceptance/flow.webm',
    });
    await t.text('acceptance', {
      phase: 'candidate',
      command: 'true',
      video: '.acceptance/flow.webm',
    });
    expect(readAcceptance(t.paths)!.candidate).toMatchObject({ status: 'passed', video: null });
  });

  it('a refused mention run reads and records no acceptance evidence, and reads no checkout', async () => {
    const t = await ready();
    const before = readAcceptance(t.paths);
    /** GitLab's answer: the comment's author (7) is a Developer on `developer` only. */
    const members =
      (...developer: number[]): typeof t.gitlab =>
      async (validated) =>
        validated.kind === 'get_project_member'
          ? ({
              ok: true,
              data: {
                id: validated.user_id,
                state: 'active',
                access_level: developer.includes(Number(validated.project)) ? 30 : 10,
              },
            } as never)
          : t.gitlab(validated);
    // The thread cloned project 4242; a comment on project 42's merge request,
    // by a Developer of project 42 only.
    const unavailable = vi.fn(async () => {});
    await t.nextRun({
      mention: { projectId: 42, mrIid: 3, targetBranch: 'main', userId: 7 },
      mentionUnavailable: unavailable,
      gitlab: members(42),
    });
    expect(unavailable.mock.calls).toEqual([['workspace_access']]);
    const refused = /can't be changed for this comment here/;
    for (const args of [
      { phase: 'blocked', reason: 'the fixture database is down' },
      { phase: 'candidate', command: 'true' },
    ])
      await expect(t.call('acceptance', args)).rejects.toThrow(refused);
    expect(readAcceptance(t.paths)).toEqual(before);
    await expect(t.call('find_references', { search: 'readme' })).rejects.toThrow(refused);
    await expect(
      t.call('mastra_workspace_read_file', { path: `${SLUG}/README.md` }),
    ).rejects.toThrow(refused);
    expect(await t.binding().rules(10_000)).toBeNull();

    // Any other preparation refusal (here: the merge request can't be read) holds the same way.
    const other = vi.fn(async () => {});
    await t.nextRun({
      mention: { projectId: 4242, mrIid: 3, targetBranch: 'main', userId: 7 },
      mentionUnavailable: other,
      gitlab: members(4242),
    });
    expect(other).not.toHaveBeenCalled();
    await expect(
      t.call('acceptance', { phase: 'blocked', reason: 'the fixture database is down' }),
    ).rejects.toThrow(/can't be prepared/);
    expect(readAcceptance(t.paths)).toEqual(before);

    // A refusal that can't be made durable fails the binding: no run goes on
    // with tools or without them.
    const unrecorded = new Error('the refusal marker could not be written');
    await expect(
      t.nextRun({
        mention: { projectId: 42, mrIid: 3, targetBranch: 'main', userId: 7 },
        mentionUnavailable: vi.fn(async () => {
          throw unrecorded;
        }),
        gitlab: members(42),
      }),
    ).rejects.toBe(unrecorded);
    expect(readAcceptance(t.paths)).toEqual(before);
  });

  it('records a blocked case, and refuses a baseline where the comparison does not apply', async () => {
    const t = await ready({
      ...ACCEPTANCE,
      interface: 'api',
      comparison: { applies: false, reason: 'internal refactor' },
    });
    await expect(t.call('acceptance', { phase: 'baseline', command: 'true' })).rejects.toThrow(
      /no base comparison \(internal refactor\)/,
    );
    expect(
      await t.text('acceptance', { phase: 'blocked', reason: 'the fixture database is down' }),
    ).toMatch(/blocked/);
    expect(readAcceptance(t.paths)!.blocked).toMatchObject({
      reason: 'the fixture database is down',
    });
  });

  it('a recording that is no video is reported, the run still recorded; a path outside the scratch directory is refused', async () => {
    const t = await ready();
    const result = await t.text('acceptance', {
      phase: 'baseline',
      command: 'mkdir -p .acceptance && echo text > .acceptance/notes.txt; false',
      video: '.acceptance/notes.txt',
    });
    expect(result).toMatch(/could not be kept \(.*not a WebM or MP4/);
    expect(readAcceptance(t.paths)!.baseline).toMatchObject({ video: null });
    await expect(
      t.call('acceptance', { phase: 'candidate', command: 'true', video: '../escape.webm' }),
    ).rejects.toThrow(/\.acceptance\/ directory/);
    // Outside the scratch directory the recording would be published with the change.
    await expect(
      t.call('acceptance', { phase: 'candidate', command: 'true', video: 'e2e/flow.webm' }),
    ).rejects.toThrow(/would be published with the change\. Nothing ran/);
  });
});

describe('deterministic coding checklist hooks', () => {
  const planArgs = (project = PROJECT, slug = SLUG) => ({
    goal: 'Update readme text',
    deliverable: 'merge_request' as const,
    acceptance: { ...ACCEPTANCE, interface: 'cli' as const, projects: [project] },
    changes: [
      {
        file: `${slug}/README.md`,
        what: 'Update readme',
        symbols: [],
        noSymbolsBecause: 'documentation file with no exported symbols',
      },
    ],
    checks: [{ cwd: slug, command: 'true' }],
    assumptions: [],
  });

  it('seeds on single-model confirmation, suppresses on two-model handoff, and seeds the handoff run', async () => {
    // Two-model handoff: closing planning run does NOT seed; handoff run DOES seed.
    const t = await toolsFixture();
    await t.call('clone_repository', { project: PROJECT });
    const planningLists: RunChecklist[] = [];
    const onPlanConfirmed = vi.fn();
    await t.nextRun({
      runId: 'run-plan',
      resume: {
        toolCallId: 'tc-1',
        actor: 'U1',
        via: 'button',
        answer: CONFIRM_PLAN,
        delivered: true,
      },
      handoff: async () => true,
      onPlanConfirmed,
      onCodingChecklist: (list) => planningLists.push(list),
    });
    await t.call(
      'propose_plan',
      { plan: planArgs() },
      { agent: { resumeData: CONFIRM_PLAN, toolCallId: 'tc-1' } },
    );
    expect(onPlanConfirmed).not.toHaveBeenCalled();
    expect(planningLists).toEqual([]);

    // Handoff implementing run seeds immediately.
    const handoffLists: RunChecklist[] = [];
    await t.nextRun({
      runId: 'run-code',
      handoffOf: 'run-plan',
      publication: async (_p, fn) => fn(async () => {}),
      onCodingChecklist: (list) => handoffLists.push(list),
      readRunPublications: async () => [],
    });
    expect(t.binding().implementing).toBe(true);
    expect(handoffLists.at(-1)?.steps).toEqual([
      { title: 'Reproduce baseline', status: 'pending' },
      { title: 'Implement changes (1 file)', status: 'pending' },
      { title: 'Verify changes', status: 'pending' },
      { title: 'Publish merge request', status: 'pending' },
    ]);

    // Follow-up run on the same confirmed thread does NOT seed.
    const followupLists: RunChecklist[] = [];
    await t.nextRun({
      runId: 'run-followup',
      onCodingChecklist: (list) => followupLists.push(list),
    });
    expect(t.binding().implementing).toBe(false);
    expect(followupLists).toEqual([]);

    // Single-model confirmation (handoff returns false) seeds immediately.
    const singleLists: RunChecklist[] = [];
    const singleConfirmed = vi.fn();
    await t.nextRun({
      runId: 'run-single',
      resume: {
        toolCallId: 'tc-2',
        actor: 'U1',
        via: 'button',
        answer: CONFIRM_PLAN,
        delivered: true,
      },
      handoff: async () => false,
      onPlanConfirmed: singleConfirmed,
      onCodingChecklist: (list) => singleLists.push(list),
    });
    await t.call(
      'propose_plan',
      { plan: planArgs() },
      { agent: { resumeData: CONFIRM_PLAN, toolCallId: 'tc-2' } },
    );
    expect(singleConfirmed).toHaveBeenCalledTimes(1);
    expect(singleLists.at(-1)?.steps).toEqual([
      { title: 'Reproduce baseline', status: 'pending' },
      { title: 'Implement changes (1 file)', status: 'pending' },
      { title: 'Verify changes', status: 'pending' },
    ]);
  });

  it('tracks live baseline, refused writes, newly cloned checkout exec edits via syncLocked, and verification', async () => {
    const second = { id: 77, path: 'group/second', files: { 'SECOND.md': 'second\n' } };
    const t = await toolsFixture({ projects: [second] });
    await t.call('clone_repository', { project: PROJECT });
    const lists: RunChecklist[] = [];
    await t.nextRun({
      runId: 'run-live',
      resume: {
        toolCallId: 'tc-live',
        actor: 'U1',
        via: 'button',
        answer: CONFIRM_PLAN,
        delivered: true,
      },
      onCodingChecklist: (list) => lists.push(list),
    });
    await t.call(
      'propose_plan',
      { plan: planArgs() },
      { agent: { resumeData: CONFIRM_PLAN, toolCallId: 'tc-live' } },
    );
    expect(lists.at(-1)?.steps[0]).toEqual({ title: 'Reproduce baseline', status: 'pending' });

    // Refused write to unrecorded path must NOT mark edited (Baseline stays pending, not skipped).
    await expect(
      t.call('mastra_workspace_write_file', { path: 'unknown/file.txt', content: 'x' }),
    ).rejects.toThrow();
    expect(lists.at(-1)?.steps[0]).toEqual({ title: 'Reproduce baseline', status: 'pending' });

    // Baseline fails on base -> recorded as done, Implement in_progress.
    await t.call('acceptance', { phase: 'baseline', project: PROJECT, command: 'false' });
    expect(lists.at(-1)?.steps.slice(0, 2)).toEqual([
      { title: 'Reproduce baseline', status: 'done' },
      { title: 'Implement changes (1 file)', status: 'in_progress' },
    ]);

    // Clone a second repo after confirmation: clone itself must not trigger edited,
    // while a subsequent exec edit in that repo is detected via onCheckoutSeeded + onSync.
    const countBeforeClone = lists.length;
    await t.call('clone_repository', { project: second.path });
    expect(lists.length).toBe(countBeforeClone);
    await t.call('exec', { project: second.path, command: 'echo changed >> SECOND.md' });
    // Now edit the primary repo too, verify only the primary repo + candidate -> Verify stays in_progress
    // because the exec-edited second repo is still unverified.
    await t.call('mastra_workspace_write_file', {
      path: `${SLUG}/README.md`,
      content: 'updated\n',
    });
    await t.call('verify', { project: PROJECT, command: 'true' });
    await t.call('acceptance', { phase: 'candidate', project: PROJECT, command: 'true' });
    expect(lists.at(-1)?.steps[2]).toEqual({ title: 'Verify changes', status: 'in_progress' });
    await t.call('verify', { project: second.path, command: 'true' });
    expect(lists.at(-1)?.steps).toEqual([
      { title: 'Reproduce baseline', status: 'done' },
      { title: 'Implement changes (1 file)', status: 'done' },
      { title: 'Verify changes', status: 'done' },
    ]);
  });

  it('excludes confirmation.inherited on resume, maps current-run publication receipts, and falls back on missing/damaged plan or acceptance', async () => {
    const t = await toolsFixture();
    await t.call('clone_repository', { project: PROJECT });
    // Write a file belonging to an earlier plan, then confirm a new plan whose inherited list includes it.
    fs.writeFileSync(path.join(t.mirrorDir, 'README.md'), 'from earlier plan\n');
    const plan = planArgs();
    const sha = planSha256(JSON.stringify(plan));
    recordPlanConfirmation(t.paths, {
      confirmedBy: 'U1',
      confirmedAtMs: Date.now(),
      runId: 'run-resume',
      planSha256: sha,
      via: 'button',
      plan,
      inherited: [`${SLUG}/README.md`],
    });
    recordAcceptanceCase(t.paths, plan.acceptance, sha);

    // Resume with a confirmed receipt for this run + an uncertain receipt from another run.
    let receipts: Array<{ run_id: string; project: string; outcome: string }> = [
      { run_id: 'other-run', project: PROJECT, outcome: 'uncertain' },
      { run_id: 'run-resume', project: PROJECT, outcome: 'confirmed' },
    ];
    const lists: RunChecklist[] = [];
    await t.nextRun({
      runId: 'run-resume',
      publication: async (_p, fn) => fn(async () => {}),
      onCodingChecklist: (list) => lists.push(list),
      readRunPublications: async () => receipts,
    });
    // Inherited edit does NOT skip Baseline, and confirmed receipt marks Publish done.
    expect(lists.at(-1)?.steps[0]).toEqual({ title: 'Reproduce baseline', status: 'pending' });
    expect(lists.at(-1)?.steps[3]).toEqual({ title: 'Publish merge request', status: 'done' });

    // Repeat publish replaced confirmed with uncertain -> resume shows Publish failed (never stale done).
    receipts = [{ run_id: 'run-resume', project: PROJECT, outcome: 'uncertain' }];
    const failedLists: RunChecklist[] = [];
    await t.nextRun({
      runId: 'run-resume',
      publication: async (_p, fn) => fn(async () => {}),
      onCodingChecklist: (list) => failedLists.push(list),
      readRunPublications: async () => receipts,
    });
    expect(failedLists.at(-1)?.steps[3]).toEqual({
      title: 'Publish merge request',
      status: 'failed',
    });

    // Damaged acceptance.json logs warning and never fails binding creation.
    fs.writeFileSync(path.join(t.paths.root, 'acceptance.json'), '{broken json');
    const damagedLists: RunChecklist[] = [];
    await t.nextRun({
      runId: 'run-resume',
      onCodingChecklist: (list) => damagedLists.push(list),
    });
    expect(t.binding().implementing).toBe(true);
    expect(damagedLists).toEqual([]);

    // Legacy confirmation without `plan` falls back cleanly without implementing.
    recordPlanConfirmation(t.paths, {
      confirmedBy: 'U1',
      confirmedAtMs: Date.now(),
      runId: 'run-legacy',
      planSha256: sha,
      via: 'button',
    });
    const legacyLists: RunChecklist[] = [];
    await t.nextRun({
      runId: 'run-legacy',
      onCodingChecklist: (list) => legacyLists.push(list),
    });
    expect(t.binding().implementing).toBe(false);
    expect(legacyLists).toEqual([]);

    // Structurally incomplete stored plan (empty changes, missing assumptions/acceptance fields)
    // must not acquire coding ownership.
    recordPlanConfirmation(t.paths, {
      confirmedBy: 'U1',
      confirmedAtMs: Date.now(),
      runId: 'run-incomplete',
      planSha256: sha,
      via: 'button',
      plan: { ...plan, changes: [], assumptions: undefined } as unknown as NonNullable<
        PlanConfirmation['plan']
      >,
    });
    const incompleteLists: RunChecklist[] = [];
    await t.nextRun({
      runId: 'run-incomplete',
      onCodingChecklist: (list) => incompleteLists.push(list),
    });
    expect(t.binding().implementing).toBe(false);
    expect(incompleteLists).toEqual([]);
  });

  it('marks Verify failed immediately on a failed exec check on an unchanged verified tree, and marks Publish failed on early publish refusal then recovers', async () => {
    const t = await toolsFixture();
    await t.call('clone_repository', { project: PROJECT });
    const plan = planArgs();
    const sha = planSha256(JSON.stringify(plan));
    recordPlanConfirmation(t.paths, {
      confirmedBy: 'U1',
      confirmedAtMs: Date.now(),
      runId: 'run-regress',
      planSha256: sha,
      via: 'button',
      plan,
    });
    recordAcceptanceCase(t.paths, plan.acceptance, sha);

    const receipts: Array<{ run_id: string; project: string; outcome: string }> = [
      { run_id: 'run-regress', project: PROJECT, outcome: 'confirmed' },
    ];
    const lists: RunChecklist[] = [];
    await t.nextRun({
      runId: 'run-regress',
      publication: async (_p, fn) => fn(async () => {}),
      onCodingChecklist: (list) => lists.push(list),
      readRunPublications: async () => receipts,
    });
    // Seeded with confirmed receipt -> Publish starts done.
    expect(lists.at(-1)?.steps[3]).toEqual({ title: 'Publish merge request', status: 'done' });

    // Early publish refusal (invalid media) must flip Publish from done to failed.
    await expect(
      t.call('publish', { project: PROJECT, title: 'Retry', media: ['../escape.png'] }),
    ).rejects.toThrow(/is not a media name/);
    expect(lists.at(-1)?.steps[3]).toEqual({ title: 'Publish merge request', status: 'failed' });

    // Refused check calls that throw before running a check must NOT clear publishRefused.
    await expect(t.call('ci_job', { project: PROJECT, job: 'does-not-exist' })).rejects.toThrow(
      /No runnable definition/,
    );
    expect(lists.at(-1)?.steps[3]).toEqual({ title: 'Publish merge request', status: 'failed' });
    await expect(
      t.call('verify', { project: PROJECT, command: 'true', cwd: '../escape' }),
    ).rejects.toThrow();
    expect(lists.at(-1)?.steps[3]).toEqual({ title: 'Publish merge request', status: 'failed' });
    await expect(
      t.call('acceptance', {
        phase: 'candidate',
        project: PROJECT,
        command: 'true',
        cwd: '../escape',
      }),
    ).rejects.toThrow();
    expect(lists.at(-1)?.steps[3]).toEqual({ title: 'Publish merge request', status: 'failed' });

    // Subsequent edit + verify + candidate clears publishRefused and marks Verify done.
    await t.call('mastra_workspace_write_file', { path: `${SLUG}/README.md`, content: 'v2\n' });
    await t.call('verify', { project: PROJECT, command: 'true' });
    await t.call('acceptance', { phase: 'candidate', project: PROJECT, command: 'true' });
    expect(lists.at(-1)?.steps[2]).toEqual({ title: 'Verify changes', status: 'done' });
    expect(lists.at(-1)?.steps[3]).toEqual({ title: 'Publish merge request', status: 'done' });

    // Failing recognized check via exec on the unchanged verified tree must immediately mark Verify failed.
    await t.call('exec', { project: PROJECT, command: 'npm test' });
    expect(lists.at(-1)?.steps[2]).toEqual({ title: 'Verify changes', status: 'failed' });
  });
});
