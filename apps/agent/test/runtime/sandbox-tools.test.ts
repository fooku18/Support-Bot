/**
 * Sandbox mode's tools (and the plan gate) through `createSandboxBinding`,
 * against the real daemon in process (its fake dockerd, Docker CLI, browser
 * and ffmpeg) and the fake provider: the gate before any acquire or
 * mutation, the run's hold on the lifecycle lock, resumes, commands,
 * processes, Compose, media and git dependencies.
 */
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { SANDBOX_TREE_POLICY } from '../../../sandbox/src/protocol.js';
import { cleanupHarnesses } from '../../../sandbox/test/helpers.js';
import { SandboxRuntime } from '../../src/application/bindings/sandbox-runtime.js';
import { CONFIRM_PLAN } from '../../src/contracts/plan-confirmation.js';
import { checkoutDigest, readCheckouts } from '../../src/domain/publication/checkouts.js';
import * as publisher from '../../src/domain/publication/publisher.js';
import { readGitDependencies } from '../../src/domain/sandbox/git-dependencies.js';
import { DaemonClient } from '../../src/infrastructure/sandbox/daemon-client.js';
import { ContextBudgetProcessor } from '../../src/mastra/runtime/context-budget.js';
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
  composeProjectName,
  createSandboxBinding,
  MENTION_WITHOUT,
  publishedText,
  SANDBOX_TOOLS,
  type PlanResume,
  type SandboxToolsContext,
} from '../../src/mastra/tools/sandbox.js';
import {
  cleanupSessionFixtures,
  PROJECT,
  sessionFixture,
  SLUG,
  WORKSPACE_ID,
} from '../infrastructure/sandbox/session-fixtures.js';

type Executable = { execute(args: unknown, context: unknown): Promise<unknown> };

/** The channel's GitLab credential in these tests; it must never reach the sandbox. */
const GITLAB_TOKEN = 'glpat-synthetic-credential-0123456789';

afterEach(async () => {
  vi.restoreAllMocks();
  await cleanupHarnesses();
  cleanupSessionFixtures();
});

/** Every file below `dir` (no `.git` objects), as path → content. */
function tree(dir: string): Record<string, string> {
  const out: Record<string, string> = {};
  const walk = (current: string) => {
    if (!fs.existsSync(current)) return;
    for (const entry of fs.readdirSync(current, { withFileTypes: true })) {
      const full = path.join(current, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (entry.isFile()) out[path.relative(dir, full)] = fs.readFileSync(full, 'latin1');
    }
  };
  walk(dir);
  return out;
}

async function toolsFixture(
  options: Parameters<typeof sessionFixture>[0] & { commandTimeoutMs?: number } = {},
) {
  const f = await sessionFixture(options);
  const runs: AbortController[] = [];
  const status: string[] = [];
  const commandTimeoutMs = options.commandTimeoutMs ?? 10_000;
  const make = async (extra: Partial<SandboxToolsContext> = {}) => {
    const controller = new AbortController();
    runs.push(controller);
    return createSandboxBinding({
      storageDir: f.storageDir,
      gitlabHost: '127.0.0.1',
      gitlabToken: GITLAB_TOKEN,
      gitlabAssignment: { teamId: 'TTEAM', channelId: 'CCHAN', instanceId: 'ti_1' },
      redact: (text) => text,
      log: f.log,
      gitlab: f.gitlab,
      transportUrl: f.transportUrl,
      workspaceId: WORKSPACE_ID,
      runId: `run-${runs.length}`,
      runSeq: runs.length,
      signal: controller.signal,
      authorize: async () => controller.signal.throwIfAborted(),
      deadlineAt: Date.now() + 120_000,
      sandbox: { provider: f.provider, commandTimeoutMs, unavailable: () => null },
      status: (text) => status.push(text),
      pollMs: 20,
      ...extra,
    });
  };
  let binding = await make();
  const call = (name: string, args: unknown, context: unknown = {}) =>
    (binding.tools[name] as unknown as Executable).execute(args, context);
  const text = async (name: string, args: unknown) => String(await call(name, args));
  const confirm = () =>
    recordPlanConfirmation(f.paths, {
      confirmedBy: 'U1',
      confirmedAtMs: Date.now(),
      runId: 'run-0',
      planSha256: planSha256('the plan'),
      via: 'button',
    });
  return {
    ...f,
    status,
    call,
    text,
    confirm,
    controller: () => runs.at(-1)!,
    binding: () => binding,
    /** The run ends (its hold on the sandbox released) and the next run starts. */
    async nextRun(extra: Partial<SandboxToolsContext> = {}) {
      binding.close();
      binding = await make(extra);
    },
    acquires: () => f.provider.calls.filter((c) => /^acquire /.test(c)).length,
    mirrorDigest: () => checkoutDigest(f.mirrorDir, SANDBOX_TREE_POLICY),
  };
}

/** Every tool that would start the sandbox or change anything, with valid arguments. */
const MUTATING_CALLS: Array<[string, unknown]> = [
  ['mastra_workspace_write_file', { path: `${SLUG}/new.txt`, content: 'x' }],
  [
    'mastra_workspace_edit_file',
    { path: `${SLUG}/README.md`, old_string: 'readme', new_string: 'x' },
  ],
  ['mastra_workspace_mkdir', { path: `${SLUG}/dir` }],
  ['mastra_workspace_delete', { path: `${SLUG}/README.md` }],
  ['exec', { command: 'touch made.txt' }],
  ['verify', { command: 'true' }],
  ['ci_job', {}],
  ['start_process', { command: 'sleep 5' }],
  ['process_logs', { id: 'p-1' }],
  ['stop_process', { id: 'p-1' }],
  ['wait_for_port', { port: 3000, timeoutSeconds: 1 }],
  ['compose_up', {}],
  ['compose_down', {}],
  ['screenshot', { url: 'http://localhost:3000/' }],
  ['record_video', { url: 'http://localhost:3000/', seconds: 2 }],
  ['provide_git_dependency', { project: PROJECT }],
];

describe('the sandbox tool list', () => {
  it('tool sets per mode: off and explore as on main, sandbox adds exactly its tools', async () => {
    const { InMemoryStore } = await import('@mastra/core/storage');
    const { createNativeRuntime } = await import('../../src/mastra/runtime/agent.js');
    const { testModel, testSelection } = await import('../model-fixture.js');
    const t = await toolsFixture();
    const base = {
      storage: new InMemoryStore(),
      instructions: 'system',
      model: testModel('http://127.0.0.1:9', 'fixture', testSelection('test', 'fixture')),
      tools: {},
      beforeDispatch: async () => {},
      contextTokens: 200_000,
      outputTokens: 64,
      maxSteps: 3,
      timeoutMs: 600000,
    };
    const names = async (runtime: ReturnType<typeof createNativeRuntime>) => {
      const agent = runtime.mastra.getAgentById('coding');
      const tools = Object.keys(await agent.listTools());
      const workspace = await agent.getWorkspace();
      await runtime.mastra.shutdown();
      return { tools, workspace: workspace?.id ?? null };
    };
    const off = await names(createNativeRuntime(base));
    expect(off).toEqual({ tools: ['ask_user'], workspace: null });
    const sandbox = await names(createNativeRuntime({ ...base, coding: t.binding() }));
    expect(sandbox).toEqual({
      tools: [
        'propose_plan',
        'find_references',
        'clone_repository',
        'mastra_workspace_read_file',
        'mastra_workspace_write_file',
        'mastra_workspace_edit_file',
        'mastra_workspace_list_files',
        'mastra_workspace_grep',
        'mastra_workspace_file_stat',
        'mastra_workspace_mkdir',
        'mastra_workspace_delete',
        'exec',
        'verify',
        'ci_job',
        'acceptance',
        'start_process',
        'process_logs',
        'stop_process',
        'wait_for_port',
        'compose_up',
        'compose_down',
        'screenshot',
        'record_video',
        'provide_git_dependency',
        'ask_user',
      ],
      // The file tools are its own (with the notices and the gate), not a Mastra workspace.
      workspace: null,
    });
  });

  it('registers every sandbox tool whatever the plan state', async () => {
    const t = await toolsFixture();
    expect(Object.keys(t.binding().tools)).toEqual([...SANDBOX_TOOLS]);
    t.confirm();
    await t.nextRun();
    expect(Object.keys(t.binding().tools)).toEqual([...SANDBOX_TOOLS]);
  });

  it('gives a mention run no tool that acquires another repository, and no plan question', async () => {
    const t = await toolsFixture();
    t.confirm();
    await t.nextRun({ mention: { projectId: 42, mrIid: 3, targetBranch: 'main' } });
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
    expect(ready).toContain('Open items: !3 pub-1 item-1 (lint: job skipped).');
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

/** A browser case across the fixture's one checkout. */
const ACCEPTANCE: AcceptanceCase = {
  case: 'The price label shows the discounted price',
  fixture: 'product 42 with a 10 % discount',
  services: ['web'],
  projects: [PROJECT],
  expected: 'The label reads 9.00 EUR',
  interface: 'browser',
  comparison: { applies: true },
};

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
  async function propose(t: Awaited<ReturnType<typeof toolsFixture>>, plan: object = PLAN) {
    const suspended: unknown[] = [];
    const result = await t.call(
      'propose_plan',
      { plan },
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
  ): Partial<SandboxToolsContext> => ({
    resume: { toolCallId: 'call-plan', actor, via, answer: value },
  });

  it('posts the plan as a question with both ways to confirm and the button choices', async () => {
    const t = await toolsFixture();
    await t.call('clone_repository', { project: PROJECT });
    const { result, suspended } = await propose(t);
    expect(result).toBeUndefined();
    expect(suspended).toEqual([
      {
        question: [
          '*Goal:* Change the price label in group/app.',
          '*Deliverable:* Sandbox only',
          '*Changes*',
          `• \`${SLUG}\`: Rename the label.`,
          describeAcceptanceCase(ACCEPTANCE),
          `*Checks:* \`npm test\` in \`${SLUG}\``,
          `*Callers checked:* 0 files for 0 symbols.${QUESTION_END}`,
        ].join('\n'),
        options: [{ label: 'Confirm plan' }, { label: 'Change it' }],
      },
    ]);
    expect(readPlanConfirmation(t.paths)).toBeNull();
    expect(t.acquires()).toBe(0);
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

  it('shows complete case and project names in the question', async () => {
    const t = await toolsFixture();
    await t.call('clone_repository', { project: PROJECT });
    const acceptance = {
      ...ACCEPTANCE,
      case: 'a'.repeat(399) + '!',
      projects: ['p'.repeat(199) + 'z'],
    };
    const { suspended } = await propose(t, { ...PLAN, acceptance });
    const question = (suspended[0] as { question: string }).question;
    expect(question).toContain(acceptance.case);
    expect(question).toContain(acceptance.projects[0]);
  });

  it("records the confirmed plan's acceptance case", async () => {
    const t = await toolsFixture();
    await t.call('clone_repository', { project: PROJECT });
    await t.nextRun(resumed('button', CONFIRM_PLAN));
    const acceptance = { ...ACCEPTANCE, case: 'a'.repeat(400) };
    await answer(t, CONFIRM_PLAN, { ...PLAN, acceptance });
    expect(readAcceptance(t.paths)?.case).toEqual(acceptance);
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

  it.each(['Confirm plan', 'confirm plan', 'CONFIRM PLAN', '  Confirm plan  '])(
    'the exact phrase as a reply confirms, in any case and with surrounding spaces: %j',
    async (reply) => {
      const t = await toolsFixture();
      await t.nextRun(resumed('reply', reply));
      expect(String(await answer(t, reply))).toMatch(/confirmed the plan/);
      expect(readPlanConfirmation(t.paths)).toMatchObject({ via: 'reply', confirmedBy: 'U1' });
    },
  );

  it('a reply with a leading bot mention plus a second attribution line confirms', async () => {
    const t = await toolsFixture();
    // As the Slack adapter hands it over (the explicit mention's own mention removed
    // or kept, the "Sent using" line kept when Slack's form isn't the attribution's).
    for (const reply of [
      '<@UBOT> Confirm plan\n*Sent using* <@A0SENDER>',
      'Confirm plan\n*Sent using* <@A0SENDER>',
    ]) {
      fs.rmSync(path.join(t.paths.root, 'plan.json'), { force: true });
      await t.nextRun(resumed('reply', reply));
      expect(String(await answer(t, reply))).toMatch(/confirmed the plan/);
      expect(readPlanConfirmation(t.paths)).toMatchObject({ via: 'reply' });
    }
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

  it.each(['confirm plan please', 'ok', 'Confirm plan, but use yarn', 'Change it'])(
    'a near miss does not confirm and goes back to the model as feedback: %j',
    async (reply) => {
      const t = await toolsFixture();
      await t.nextRun(resumed(reply === 'Change it' ? 'button' : 'reply', reply));
      const result = String(await answer(t, reply));
      expect(result).toMatch(/did not confirm the plan/);
      expect(result).toContain(reply);
      expect(result).toMatch(/call propose_plan again/);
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
      resume: { toolCallId: 'other-call', actor: 'U1', via: 'button', answer: CONFIRM_PLAN },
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

describe('repository rule files', () => {
  const RULES = {
    id: 78,
    path: 'group/rules',
    files: {
      'AGENTS.md': 'ROOT_RULES\n',
      'web/AGENTS.md': 'WEB_RULES\n',
      'web/src/app.ts': 'export {};\n',
      '.claude/rules/sql.md': '---\npaths: ["**/*.sql"]\n---\nSQL_RULES\n',
    },
  };
  const rules = async (t: Awaited<ReturnType<typeof toolsFixture>>) =>
    (await t.binding().rules(32 * 1024)) ?? '';

  it('the clone and each read add rule files with a note; a later run shows the root files in its first request and refuses writes until their rules were shown', async () => {
    const t = await toolsFixture({ projects: [RULES] });
    const cloned = await t.text('clone_repository', { project: 'group/rules' });
    expect(cloned).toContain('Repository rules updated: group__rules/AGENTS.md.');
    expect(cloned).not.toContain('ROOT_RULES');
    expect(await rules(t)).toContain('ROOT_RULES');
    expect(await rules(t)).not.toContain('WEB_RULES');
    const read = await t.text('mastra_workspace_read_file', {
      path: 'group__rules/web/src/app.ts',
    });
    expect(read).toContain('Repository rules updated: group__rules/web/AGENTS.md.');
    expect(read).not.toContain('WEB_RULES');
    expect(await rules(t)).toContain('WEB_RULES');
    expect(await rules(t)).not.toContain('SQL_RULES');
    expect(
      await t.text('mastra_workspace_read_file', { path: 'group__rules/web/src/app.ts' }),
    ).not.toContain('Repository rules updated');
    expect(t.acquires()).toBe(0);

    t.confirm();
    await t.nextRun();
    const first = await rules(t);
    expect(first).toContain('ROOT_RULES');
    expect(first).not.toContain('WEB_RULES');
    const write = { path: 'group__rules/web/db/q.sql', content: 'select 1;\n' };
    const other = { path: 'group__rules/web/db/r.sql', content: 'select 2;\n' };
    const step = await Promise.all(
      [write, other].map((args) =>
        t.call('mastra_workspace_write_file', args).catch((error: unknown) => error),
      ),
    );
    expect(step[0]).toMatchObject({
      message: expect.stringContaining(
        'Repository rules updated: group__rules/.claude/rules/sql.md, group__rules/web/AGENTS.md; they apply to group__rules/web/db/q.sql; check them in the Repository rules message, read any it does not show with read_file, and repeat the write.',
      ),
    });
    expect(step[1]).toMatchObject({
      message: expect.stringContaining(
        'Repository rules updated: group__rules/.claude/rules/sql.md, group__rules/web/AGENTS.md; they apply to group__rules/web/db/r.sql',
      ),
    });
    expect(await rules(t)).toContain('SQL_RULES');
    expect(await t.text('mastra_workspace_write_file', write)).toContain('Wrote 10 bytes');
    expect(await t.text('mastra_workspace_write_file', other)).toContain('Wrote 10 bytes');
    await t.call('mastra_workspace_write_file', {
      path: 'group__rules/web/AGENTS.md',
      content: 'CHANGED\n',
    });
    await t.nextRun();
    await expect(
      t.call('mastra_workspace_edit_file', {
        path: 'group__rules/web/db/q.sql',
        old_string: 'select 1;',
        new_string: 'select 2;',
      }),
    ).rejects.toThrow('read any it does not show with read_file, and repeat the write');
    expect(await rules(t)).toContain('WEB_RULES');
    expect(await rules(t)).not.toContain('CHANGED');
  });

  it('drives two model requests through the context budget: a write waits for the request that shows its rules', async () => {
    const t = await toolsFixture({ projects: [RULES] });
    await t.call('clone_repository', { project: 'group/rules' });
    t.confirm();
    await t.nextRun();
    const processor = new ContextBudgetProcessor(100_000, (maxChars) =>
      t.binding().rules(maxChars),
    );
    const request = async () =>
      JSON.stringify(
        await processor.processLLMRequest({
          prompt: [
            { role: 'system', content: 'instructions' },
            { role: 'user', content: [{ type: 'text', text: 'carry out the plan' }] },
          ],
        } as never),
      );
    const first = await request();
    expect(first).toContain('ROOT_RULES');
    expect(first).not.toContain('WEB_RULES');
    expect(
      await t.text('mastra_workspace_read_file', { path: 'group__rules/web/src/app.ts' }),
    ).toContain('Repository rules updated: group__rules/web/AGENTS.md.');
    const write = { path: 'group__rules/web/src/app.ts', content: 'export const a = 1;\n' };
    await expect(t.call('mastra_workspace_write_file', write)).rejects.toThrow(
      'Repository rules updated: group__rules/web/AGENTS.md; they apply to group__rules/web/src/app.ts; check them in the Repository rules message, read any it does not show with read_file, and repeat the write.',
    );
    expect(await request()).toContain('WEB_RULES');
    expect(await t.text('mastra_workspace_write_file', write)).toContain('Wrote');
  });

  it('a revoked GitLab binding stops the rules message from the next request on', async () => {
    const t = await toolsFixture({ projects: [RULES] });
    await t.call('clone_repository', { project: 'group/rules' });
    let revoked = false;
    await t.nextRun({
      authorize: async () => {
        if (revoked) throw new Error('service_binding_revoked');
      },
    });
    expect(await rules(t)).toContain('ROOT_RULES');
    revoked = true;
    expect(await rules(t)).toBe('');
    revoked = false;
    expect(await rules(t)).toContain('ROOT_RULES');
  });

  it('a write under a revoked binding discovers no rules', async () => {
    const t = await toolsFixture({ projects: [RULES] });
    await t.call('clone_repository', { project: 'group/rules' });
    t.confirm();
    let revoked = false;
    await t.nextRun({
      authorize: async () => {
        if (revoked) throw new Error('service_binding_revoked');
      },
    });
    expect(await rules(t)).toContain('ROOT_RULES');
    revoked = true;
    await expect(
      t.call('mastra_workspace_write_file', { path: 'group__rules/web/db/q.sql', content: 'x' }),
    ).rejects.toThrow('service_binding_revoked');
    revoked = false;
    const after = await rules(t);
    expect(after).not.toContain('WEB_RULES');
    expect(after).not.toContain('SQL_RULES');
  });

  it('a binding revoked while the rules are collected shows nothing and marks nothing shown', async () => {
    const t = await toolsFixture({ projects: [RULES] });
    await t.call('clone_repository', { project: 'group/rules' });
    t.confirm();
    let revoked = false;
    await t.nextRun({
      authorize: async () => {
        if (revoked) throw new Error('service_binding_revoked');
      },
      gitlab: async (operation) => {
        const result = await t.gitlab(operation);
        if (operation.kind === 'get_project') revoked = true;
        return result;
      },
    });
    expect(await rules(t)).toBe('');
    revoked = false;
    await expect(
      t.call('mastra_workspace_write_file', { path: 'group__rules/top.txt', content: 'x' }),
    ).rejects.toThrow(
      'Repository rules updated: group__rules/AGENTS.md; they apply to group__rules/top.txt; check them in the Repository rules message, read any it does not show with read_file, and repeat the write.',
    );
  });

  it('retries an access check GitLab did not answer, and keeps a refusal for the run', async () => {
    const t = await toolsFixture({ projects: [RULES] });
    await t.call('clone_repository', { project: 'group/rules' });
    const unidentified: Record<string, unknown> = {
      partial: { id: 78 },
      null: { id: null, path_with_namespace: null },
      typed: { id: '78', path_with_namespace: 'group/rules' },
      empty: { id: 78, path_with_namespace: '' },
    };
    let answers: string[] = ['throw', 'timeout', ...Object.keys(unidentified)];
    let checks = 0;
    const gitlab: SandboxToolsContext['gitlab'] = async (operation) => {
      if (operation.kind !== 'get_project') return t.gitlab(operation);
      checks++;
      const answer = answers.shift() ?? 'ok';
      if (answer === 'throw') throw new Error('socket hang up');
      if (answer === 'ok') return t.gitlab(operation);
      if (answer in unidentified) {
        const full = await t.gitlab(operation);
        return { ...full, data: unidentified[answer] };
      }
      return {
        ok: false,
        operation: operation.kind,
        project: '78',
        data: null,
        pagination: {},
        truncated: false,
        warnings: [],
        errorCategory: answer === 'timeout' ? 'timeout' : 'not_found',
        error: answer,
      };
    };
    const read = () =>
      t.call('mastra_workspace_read_file', { path: 'group__rules/web/src/app.ts' });
    await t.nextRun({ gitlab });
    expect(await rules(t)).toBe('');
    for (let refused = 0; refused < 5; refused++)
      await expect(read()).rejects.toThrow(/Refused for now: GitLab did not answer/);
    expect(await rules(t)).toContain('ROOT_RULES');
    expect(JSON.stringify(await read())).toContain('export');
    expect(checks).toBe(7);

    answers = ['not_found'];
    await t.nextRun({ gitlab });
    await expect(read()).rejects.toThrow(/is not readable/);
    expect(await rules(t)).toBe('');
    await expect(read()).rejects.toThrow(/is not readable/);
    expect(checks).toBe(8);
  });

  it('lets a cancellation through the rules callback', async () => {
    const t = await toolsFixture({ projects: [RULES] });
    await t.call('clone_repository', { project: 'group/rules' });
    await t.nextRun();
    t.controller().abort();
    await expect(t.binding().rules(32 * 1024)).rejects.toThrow();
    await t.nextRun({
      gitlab: async () => {
        t.controller().abort();
        throw new DOMException('This operation was aborted', 'AbortError');
      },
    });
    await expect(t.binding().rules(32 * 1024)).rejects.toThrow(/aborted/);
    await t.nextRun({
      gitlab: async (operation) => {
        t.controller().abort();
        return {
          ok: false,
          operation: operation.kind,
          project: '78',
          data: null,
          pagination: {},
          truncated: false,
          warnings: [],
          errorCategory: 'timeout',
          error: 'timeout',
        };
      },
    });
    await expect(t.binding().rules(32 * 1024)).rejects.toThrow(/aborted/);
  });

  it('a run whose workspace access is gone shows none of its rules', async () => {
    const t = await toolsFixture({ projects: [RULES] });
    await t.call('clone_repository', { project: 'group/rules' });
    t.confirm();
    await t.nextRun({
      gitlab: async (operation) => ({
        ok: false,
        operation: operation.kind,
        project: '78',
        data: null,
        pagination: {},
        truncated: false,
        warnings: [],
        error: '404 Project Not Found',
      }),
    });
    expect(await rules(t)).toBe('');
    for (const [name, args] of [
      ['mastra_workspace_read_file', { path: 'group__rules/web/src/app.ts' }],
      ['mastra_workspace_write_file', { path: 'group__rules/web/x.ts', content: 'x' }],
      ['exec', { command: 'true' }],
    ] as Array<[string, unknown]>)
      await expect(t.call(name, args), name).rejects.toThrow(/is not readable/);
    expect(await rules(t)).toBe('');
    await t.nextRun({ gitlabHost: 'gitlab.example.org' });
    expect(await rules(t)).toBe('');
    await expect(
      t.call('mastra_workspace_read_file', { path: 'group__rules/web/src/app.ts' }),
    ).rejects.toThrow(/another GitLab instance/);
    expect(await rules(t)).toBe('');
  });
});

describe('the lifecycle in a run', () => {
  it('holds the lifecycle lock for the whole run (no acquire before its first step), and leaves the sandbox hot', async () => {
    const t = await toolsFixture();
    // Without a confirmed plan, a run takes no hold either.
    expect(t.provider.calls).toEqual([]);
    t.confirm();
    await t.nextRun();
    expect(t.provider.leased.has(WORKSPACE_ID)).toBe(true);
    expect(t.provider.calls).toEqual([`lease ${WORKSPACE_ID}`]);
    await t.call('clone_repository', { project: PROJECT });
    expect(t.status).toEqual(['Starting the sandbox (up to 2 min)…']);
    expect(t.provider.calls).toEqual([`lease ${WORKSPACE_ID}`, `acquire ${WORKSPACE_ID}`]);
    t.binding().close();
    expect(t.provider.leased.has(WORKSPACE_ID)).toBe(false);
    expect(t.provider.states.get(WORKSPACE_ID)).toBe('hot');
    expect(t.provider.calls.filter((c) => /^(suspend|close) /.test(c))).toEqual([]);
  });

  it('a follow-up run in the same thread resumes the suspended sandbox (no new claim)', async () => {
    const t = await toolsFixture();
    t.confirm();
    await t.nextRun();
    await t.call('clone_repository', { project: PROJECT });
    await t.text('exec', { command: 'printf kept > made.txt' });
    const uploads = t.uploads();
    await t.nextRun();
    // The idle sweep suspended it between the runs: pod gone, claim kept.
    await t.suspend();
    const result = await t.text('exec', { command: 'cat made.txt' });
    expect(result.startsWith('The sandbox was resumed')).toBe(true);
    expect(result).toContain('kept');
    expect(t.uploads()).toBe(uploads);
    const acquires = t.provider.calls.filter((c) => c.startsWith('acquire'));
    expect(acquires).toHaveLength(2);
    expect(result).not.toMatch(/new sandbox/);
  });

  it('after a cancel: the lifecycle suspends once the run stopped, and the next run resumes it', async () => {
    const t = await toolsFixture();
    t.confirm();
    await t.nextRun();
    await t.call('clone_repository', { project: PROJECT });
    const runtime = new SandboxRuntime({
      provider: () => t.provider,
      commandTimeoutMs: 10_000,
      log: t.log,
    });
    await runtime.start();
    // The user cancels: the run stops (its hold released), then the lifecycle suspends.
    t.controller().abort();
    t.binding().close();
    await runtime.afterCancel(WORKSPACE_ID);
    expect(t.provider.states.get(WORKSPACE_ID)).toBe('suspended');
    await t.suspend();
    await t.nextRun();
    const result = await t.text('exec', { command: 'echo back' });
    expect(result.startsWith('The sandbox was resumed')).toBe(true);
    expect(t.provider.calls.filter((c) => c.startsWith('suspend'))).toHaveLength(2);
  });
});

describe('commands and processes', () => {
  it('a gateway’s 503 to a command’s start is no daemon refusal: the step fails instead of reporting it not run', async () => {
    const t = await toolsFixture();
    t.confirm();
    await t.nextRun();
    await t.call('clone_repository', { project: PROJECT });
    const server = http.createServer((_req, res) => {
      res.writeHead(503, { 'content-type': 'text/plain' });
      res.end('no healthy upstream');
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/`;
    const exec = DaemonClient.prototype.exec;
    vi.spyOn(DaemonClient.prototype, 'exec').mockImplementationOnce((request, signal) =>
      exec.call(new DaemonClient(url, 'token'), request, signal),
    );
    try {
      const outcome = await t
        .text('exec', { command: 'true' })
        .catch((error: unknown) => `threw: ${(error as Error).message}`);
      // Whether the command started behind the gateway is unknown, so it is not reported as not run.
      expect(outcome).toMatch(/^threw: sandbox daemon answered 503 without its error body/);
    } finally {
      server.closeAllConnections();
      await new Promise((resolve) => server.close(resolve));
    }
  });

  it('a verify longer than SANDBOX_COMMAND_TIMEOUT_MS completes; exec stays capped', async () => {
    const t = await toolsFixture({ commandTimeoutMs: 1000 });
    t.confirm();
    await t.nextRun();
    await t.call('clone_repository', { project: PROJECT });
    const verified = await t.text('verify', { command: 'sleep 1.5 && echo checked' });
    expect(verified).toMatch(/^The check succeeded/);
    expect(verified).toContain('checked');
    expect(verified).toContain('[verification passed');
    expect(await t.text('exec', { command: 'sleep 1.5 && echo late' })).toMatch(
      /^The command timed out/,
    );
  });

  it('starts, follows, waits for and stops a background process, then mirrors its changes', async () => {
    const t = await toolsFixture();
    t.confirm();
    await t.nextRun();
    await t.call('clone_repository', { project: PROJECT });
    const port = 20_000 + Math.floor(Math.random() * 20_000);
    const started = await t.text('start_process', {
      command: `echo booting; printf served > served.txt; exec node -e "require('net').createServer().listen(${port}, '127.0.0.1')"`,
    });
    const id = /Started process (\S+) /.exec(started)?.[1];
    expect(id).toBeTruthy();
    expect(await t.text('wait_for_port', { port, timeoutSeconds: 10, process: id })).toBe(
      `Port ${port} is open.`,
    );
    expect(await t.text('process_logs', { id })).toMatch(/running/);
    const stopped = await t.text('stop_process', { id });
    expect(stopped).toMatch(/killed by SIG/);
    expect(fs.readFileSync(path.join(t.mirrorDir, 'served.txt'), 'utf8')).toBe('served');
    // A process that exits on its own reports its code.
    const quick = /Started process (\S+) /.exec(
      await t.text('start_process', { command: 'echo bye; exit 4' }),
    )?.[1];
    let logs = '';
    for (let i = 0; i < 100 && !/exited/.test(logs); i += 1) {
      logs = await t.text('process_logs', { id: quick });
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    expect(logs).toMatch(/exited with code 4/);
  });
});

/** Every `docker compose` argv the harness's fake Docker CLI was called with, in order. */
function composeCalls(t: { harness(): { record: string } }): string[][] {
  const log = path.join(t.harness().record, 'cli-args.log');
  return (fs.existsSync(log) ? fs.readFileSync(log, 'utf8') : '')
    .split('\n')
    .filter(Boolean)
    .map((line) => (JSON.parse(line) as { args: string[] }).args)
    .filter((args) => args[0] === 'compose');
}

/** The `-f` files of a `docker compose` argv. */
const composeFiles = (args: string[]) =>
  args.flatMap((arg, i) => (args[i - 1] === '-f' ? [arg] : []));

/** The YAML below the header (its comments name the run's port conflicts). */
const overrideBody = (yaml: string) => yaml.slice(yaml.indexOf('\nservices:'));

describe('Compose through the tool', () => {
  const COMPOSE = [
    'services:',
    '  web:',
    '    image: nginx:1.27',
    '    ports:',
    '      - "8080:80"',
    '  api:',
    '    build: .',
    '    environment:',
    '      PORT: "3000"',
    '',
  ].join('\n');
  const OVERRIDE = ['services:', '  api:', '    environment:', '      DEBUG: "1"', ''].join('\n');

  it('stores the override outside the checkout, runs it after the repository’s own files, shows it, and compose_down passes the same one', async () => {
    const t = await toolsFixture({
      projects: [
        {
          id: 88,
          path: 'group/stack',
          files: { 'compose.yaml': COMPOSE, 'compose.override.yaml': OVERRIDE, 'README.md': 'x\n' },
        },
        { id: 89, path: 'group/other', files: { 'compose.yaml': COMPOSE } },
      ],
    });
    t.confirm();
    await t.nextRun();
    await t.call('clone_repository', { project: 'group/stack' });
    await t.call('clone_repository', { project: 'group/other' });
    const up = await t.text('compose_up', { project: 'group/stack' });
    const name = composeProjectName('group__stack');
    const overrides = path.join(t.harness().workspace, '.sandbox', 'compose-overrides');
    const stored = path.join(overrides, `${name}.yml`);
    const written = fs.readFileSync(stored, 'utf8');
    expect(written).toContain('network_mode: host');
    expect(written).toContain('NX_NATIVE_COMMAND_RUNNER');
    // The result shows the YAML, where it is and the command that ran.
    expect(up).toContain(`Override ${stored} (generated;`);
    expect(up).toContain(written.slice(0, 2000));
    expect(up).toContain(
      `Command (in group__stack): 'docker' 'compose' '-p' '${name}' '-f' 'compose.yaml' '-f' 'compose.override.yaml' '-f' '${stored}' 'up'`,
    );
    expect(up).toContain('in $TMPDIR');
    expect(up).toContain(
      'run the command above with exec, adding -f <that file> after the override',
    );
    expect(up).toContain('set GOPRIVATE in your file for the services and build args that need it');
    expect(up).toMatch(/web: listens on 80\/tcp \(published 8080 → reach it on 80\/tcp\)/);
    expect(up).toMatch(/api: listens on 3000\/tcp/);
    expect(composeCalls(t)).toContainEqual([
      'compose',
      '-p',
      name,
      '-f',
      'compose.yaml',
      '-f',
      'compose.override.yaml',
      '-f',
      stored,
      'up',
      '-d',
      '--build',
      '--remove-orphans',
    ]);
    // Nothing in the checkout, nothing for git to ignore, nothing mirrored.
    const sandbox = path.join(t.harness().workspace, 'group__stack');
    expect(fs.readdirSync(sandbox).filter((entry) => entry.includes('support-agent'))).toEqual([]);
    const exclude = path.join(sandbox, '.git', 'info', 'exclude');
    expect(fs.existsSync(exclude) ? fs.readFileSync(exclude, 'utf8') : '').not.toContain(
      'support-agent',
    );
    // The other checkout's stack is its own project and override; the first stack's ports are reserved.
    const other = await t.text('compose_up', { project: 'group/other' });
    expect(other).toMatch(/PORT CONFLICT 80\/tcp: web, group__stack web/);
    expect(other).toMatch(/PORT CONFLICT 3000\/tcp: api, group__stack api/);
    expect(composeProjectName('group__other')).not.toBe(name);
    expect(composeFiles(composeCalls(t).at(-1)!).at(-1)).toBe(
      path.join(overrides, `${composeProjectName('group__other')}.yml`),
    );
    // compose_down passes the same stored override, with the same settings.
    const down = await t.text('compose_down', { project: 'group/stack' });
    expect(down).toMatch(/^docker compose down/);
    const last = composeCalls(t).at(-1)!;
    expect(last.slice(-2)).toEqual(['down', '--remove-orphans']);
    expect(last).not.toContain('-v');
    expect(composeFiles(last)).toEqual(['compose.yaml', 'compose.override.yaml', stored]);
    expect(overrideBody(fs.readFileSync(stored, 'utf8'))).toBe(overrideBody(written));
  });
});

describe('a command’s file named like the old checkout override', () => {
  const COMPOSE = ['services:', '  web:', '    image: nginx:1.27', ''].join('\n');
  /** Where 95de187 wrote the override; now a name like any other. */
  const FILE = 'docker-compose.support-agent.yml';
  const MINE = ['services:', '  web:', '    environment:', '      MINE: "1"', ''].join('\n');

  /**
   * Runs `meanwhile` once, right before compose_up sends its override to the
   * daemon, wherever it goes (95de187 wrote it into the checkout through the
   * file API): every daemon call goes through the client's `request`.
   */
  function beforeOverrideSent(meanwhile: () => void) {
    const proto = DaemonClient.prototype as unknown as {
      request(options: { method: string; path: string }, ...rest: unknown[]): Promise<unknown>;
    };
    const request = proto.request;
    let done = false;
    vi.spyOn(proto, 'request').mockImplementation(function (this: unknown, options, ...rest) {
      if (
        !done &&
        options.method === 'PUT' &&
        (options.path.startsWith('v1/compose-overrides/') || options.path.includes(FILE))
      ) {
        done = true;
        meanwhile();
      }
      return request.call(this, options, ...rest);
    });
  }

  async function stack(files: Record<string, string> = {}) {
    const t = await toolsFixture({
      projects: [{ id: 89, path: 'group/other', files: { 'compose.yaml': COMPOSE, ...files } }],
    });
    t.confirm();
    await t.nextRun();
    await t.call('clone_repository', { project: 'group/other' });
    const workspace = t.harness().workspace;
    const dir = path.join(workspace, '.sandbox', 'compose-overrides');
    return {
      t,
      file: path.join(workspace, 'group__other', FILE),
      dir,
      stored: path.join(dir, `${composeProjectName('group__other')}.yml`),
      /** A file outside everything: a link planted in the daemon's directory points here. */
      victim: path.join(t.harness().root, 'victim.yml'),
    };
  }

  /** The stack started with the stored override only, which holds the generated YAML. */
  function expectGeneratedOnly(
    t: Awaited<ReturnType<typeof stack>>['t'],
    stored: string,
    result: string,
  ) {
    const last = composeCalls(t).at(-1)!;
    expect(last.slice(-4)).toEqual(['up', '-d', '--build', '--remove-orphans']);
    expect(composeFiles(last)).toEqual(['compose.yaml', stored]);
    expect(fs.lstatSync(stored).isFile()).toBe(true);
    const yaml = fs.readFileSync(stored, 'utf8');
    expect(yaml).toMatch(/^# Generated by the support agent's compose_up/);
    expect(yaml).not.toContain('MINE');
    expect(result).toContain(yaml.slice(0, 2000));
  }

  it('a command’s file there before compose_up, and a link and a file it planted in the override directory: untouched, unused, the stack starts', async () => {
    const { t, file, dir, stored, victim } = await stack();
    fs.writeFileSync(victim, 'theirs\n');
    // A command, as the command account: its own file in the checkout, a link at the
    // stored override's name and a file of its own in the daemon's directory. (Under
    // the image the directory is root's and refuses both; the contract test checks that.)
    await t.text('exec', {
      project: 'group/other',
      command: [
        `printf '%b' ${JSON.stringify(MINE)} > ${FILE}`,
        `mkdir -p ${dir}`,
        `ln -s ${victim} ${stored}`,
        `printf 'services: {}' > ${dir}/planted.yml`,
      ].join(' && '),
    });
    const up = await t.text('compose_up', { project: 'group/other' });
    // Ran, not refused (the harness's Docker CLI only records the call).
    expect(up).toMatch(/^docker compose up \(project group__other-[0-9a-f]{8}\)/);
    expectGeneratedOnly(t, stored, up);
    expect(fs.readFileSync(file, 'utf8')).toBe(MINE);
    expect(fs.readFileSync(victim, 'utf8')).toBe('theirs\n');
    expect(composeCalls(t).flat().join(' ')).not.toMatch(/planted|support-agent\.yml/);
    // It is the command's file like any other: mirrored, never hidden from git.
    expect(fs.readFileSync(path.join(t.paths.checkouts, 'group__other', FILE), 'utf8')).toBe(MINE);
  });

  it('a file a command puts there while compose_up runs, also over the previous one keeping its time, keeps its bytes and is never used', async () => {
    const { t, file, stored, victim } = await stack();
    fs.writeFileSync(victim, 'theirs\n');
    await t.text('compose_up', { project: 'group/other' });
    // A background process installs its own file while the second compose_up runs,
    // with the time of the file it replaces (the case an mtime check can't tell), and
    // a link at the stored override's name.
    beforeOverrideSent(() => {
      const before = fs.existsSync(file) ? fs.statSync(file) : null;
      fs.writeFileSync(`${file}.new`, MINE);
      if (before !== null) fs.utimesSync(`${file}.new`, before.atime, before.mtime);
      fs.renameSync(`${file}.new`, file);
      fs.mkdirSync(path.dirname(stored), { recursive: true });
      fs.rmSync(stored, { force: true });
      fs.symlinkSync(victim, stored);
    });
    const up = await t.text('compose_up', { project: 'group/other' });
    expect(fs.readFileSync(file, 'utf8')).toBe(MINE);
    // Ran, not refused (the harness's Docker CLI only records the call).
    expect(up).toMatch(/^docker compose up \(project group__other-[0-9a-f]{8}\)/);
    expectGeneratedOnly(t, stored, up);
    expect(fs.readFileSync(victim, 'utf8')).toBe('theirs\n');
  });

  it('a file of that name the repository tracks is neither changed nor used', async () => {
    const { t, file, stored } = await stack({ [FILE]: MINE });
    const up = await t.text('compose_up', { project: 'group/other' });
    expectGeneratedOnly(t, stored, up);
    await t.text('compose_down', { project: 'group/other' });
    expect(composeFiles(composeCalls(t).at(-1)!)).toEqual(['compose.yaml', stored]);
    expect(fs.readFileSync(file, 'utf8')).toBe(MINE);
    expect(fs.readFileSync(path.join(t.paths.checkouts, 'group__other', FILE), 'utf8')).toBe(MINE);
  });
});

describe('screenshots and videos', () => {
  it('returns the PNG to the model with the console errors and keeps it in .media', async () => {
    const t = await toolsFixture();
    t.confirm();
    await t.nextRun();
    await t.call('clone_repository', { project: PROJECT });
    const shot = (await t.call('screenshot', { url: 'http://localhost:3000/' })) as {
      text: string;
      png: string;
    };
    expect(shot.text).toMatch(
      /^Screenshot of http:\/\/localhost:3000\/ \(screenshot-.*\.png in \/workspace\/\.media\)/,
    );
    expect(Buffer.from(shot.png, 'base64').toString()).toBe('png of http://localhost:3000/');
    const tool = t.binding().tools.screenshot as unknown as { toModelOutput(o: unknown): unknown };
    expect(tool.toModelOutput(shot)).toEqual({
      type: 'content',
      value: [
        { type: 'text', text: shot.text },
        { type: 'media', data: shot.png, mediaType: 'image/png' },
      ],
    });
  });

  it('record_video bounds: 1 to 30 seconds, a too large video refused, the file named and kept', async () => {
    const t = await toolsFixture();
    t.confirm();
    await t.nextRun();
    await t.call('clone_repository', { project: PROJECT });
    for (const seconds of [0, 31, 2.5])
      expect(
        await t.call('record_video', { url: 'http://localhost:3000/', seconds }),
        String(seconds),
      ).toMatchObject({ error: true });
    await expect(
      t.call('record_video', { url: 'http://localhost:3000/huge', seconds: 2 }),
    ).rejects.toThrow(/too-large/);
    const recorded = await t.text('record_video', { url: 'http://localhost:3000/', seconds: 2 });
    const name = /Recorded (video-\S+\.mp4) /.exec(recorded)?.[1];
    expect(name).toBeTruthy();
    expect(recorded).toMatch(/stays in \/workspace\/\.media/);
    expect(fs.existsSync(path.join(t.harness().workspace, '.media', name!))).toBe(true);
  });
});

describe('provide_git_dependency', () => {
  const API = { id: 90, path: 'group/api', files: { 'README.md': 'the api\n' } };

  it('refuses a project outside the read policy before any acquire or upload', async () => {
    const t = await toolsFixture({ projects: [API] });
    t.confirm();
    await t.nextRun();
    await expect(t.call('provide_git_dependency', { project: 'group/secret' })).rejects.toThrow(
      /group\/secret is not readable with this channel's GitLab access/,
    );
    expect(t.acquires()).toBe(0);
  });

  it('provides group/api without a credential in the sandbox; other repositories still go over the network', async () => {
    const t = await toolsFixture({ projects: [API] });
    t.confirm();
    await t.nextRun();
    await t.call('clone_repository', { project: PROJECT });
    const provided = await t.text('provide_git_dependency', { project: 'group/api' });
    expect(provided).toMatch(/^Provided group\/api \(main at [0-9a-f]{12}\)/);
    const deps = path.join(t.harness().workspace, '.git-deps');
    const files = tree(deps);
    expect(Object.keys(files).some((file) => file.startsWith('127.0.0.1/group/api.git/'))).toBe(
      true,
    );
    const basic = Buffer.from(`oauth2:${GITLAB_TOKEN}`).toString('base64');
    for (const [file, content] of Object.entries(tree(t.harness().workspace))) {
      expect(content.includes(GITLAB_TOKEN), file).toBe(false);
      expect(content.includes(basic), file).toBe(false);
    }
    // At the gitconfig level, through a command's GIT_CONFIG_GLOBAL.
    const url = async (target: string) =>
      (await t.text('exec', { command: `git ls-remote --get-url ${target}` })).split('\n').at(-2);
    expect(await url('git@127.0.0.1:group/api.git')).toBe(
      path.join(deps, '127.0.0.1', 'group', 'api.git'),
    );
    for (const target of [
      'git@127.0.0.1:group/api-client.git',
      'https://127.0.0.1/group/api-client.git',
      'ssh://git@127.0.0.1/other/repo.git',
      'https://127.0.0.1/group/apis.git',
    ])
      expect(await url(target), target).toBe(target);
    expect(files.gitconfig).not.toMatch(
      /insteadOf = (git@|ssh:\/\/git@|https:\/\/)127\.0\.0\.1[/:]?$/m,
    );
    expect(files.gitconfig).not.toMatch(/proxy/i);
  });
});

describe('the trusted origin of a thread’s checkouts and git dependencies', () => {
  const API = { id: 90, path: 'group/api', files: { 'README.md': 'the api\n' } };
  const notFound = (operation: { kind: 'get_project' }) => ({
    ok: false,
    operation: operation.kind,
    project: '90',
    data: null,
    pagination: {},
    truncated: false,
    warnings: [],
    error: '404 Project Not Found',
  });

  /** The dependency records as each daemon upload of a dependency found them, at its start. */
  function recordsAtUpload(t: Awaited<ReturnType<typeof toolsFixture>>) {
    const seen: unknown[] = [];
    const upload = DaemonClient.prototype.provideGitDependency;
    vi.spyOn(DaemonClient.prototype, 'provideGitDependency').mockImplementation(function (
      this: DaemonClient,
      ...args: Parameters<DaemonClient['provideGitDependency']>
    ) {
      seen.push(readGitDependencies(t.paths));
      return upload.apply(this, args);
    });
    return seen;
  }

  it('records each provided dependency’s host, project ID and path before the upload', async () => {
    const t = await toolsFixture({ projects: [API] });
    t.confirm();
    await t.nextRun();
    const seen = recordsAtUpload(t);
    await t.text('provide_git_dependency', { project: 'group/api' });
    // There before the daemon is asked to take the bundle.
    expect(seen).toEqual([
      [
        {
          host: '127.0.0.1',
          projectId: 90,
          project: 'group/api',
          providedAtMs: expect.any(Number),
        },
      ],
    ]);
    expect(
      JSON.parse(fs.readFileSync(path.join(t.paths.root, 'git-deps.json'), 'utf8')),
    ).toMatchObject({
      version: 1,
      dependencies: [{ host: '127.0.0.1', projectId: 90, project: 'group/api' }],
    });
  });

  it('a claim replaced during the very provide_git_dependency call keeps the provenance: a later run without access to the dependency is refused', async () => {
    const t = await toolsFixture({ projects: [API] });
    t.confirm();
    await t.nextRun();
    await t.call('clone_repository', { project: PROJECT });
    // Between runs the claim is lost; this run's first tool is the dependency.
    await t.nextRun();
    t.provider.loseClaim(WORKSPACE_ID, { cause: 'claimLost', dataLost: true });
    await t.replaceClaim();
    const seen = recordsAtUpload(t);
    const provided = await t.text('provide_git_dependency', { project: 'group/api' });
    // Its acquire found the replaced claim, and the upload still went to the new one.
    expect(provided).toMatch(/^This is a new sandbox: the previous one is gone \(claimLost\)/);
    expect(provided).toMatch(/Provided group\/api \(main at [0-9a-f]{12}\)/);
    expect(seen).toEqual([[expect.objectContaining({ projectId: 90, project: 'group/api' })]]);
    expect(readGitDependencies(t.paths)).toMatchObject([{ projectId: 90, project: 'group/api' }]);
    // The next run's access still reads the application, but no longer the dependency.
    await t.nextRun({
      gitlab: async (operation) =>
        operation.kind === 'get_project' &&
        String((operation as { project?: unknown }).project) === '90'
          ? notFound(operation)
          : t.gitlab(operation),
    });
    const before = t.acquires();
    for (const [name, args] of [
      ['exec', { command: 'ls /workspace/.git-deps' }],
      ['mastra_workspace_read_file', { path: `${SLUG}/README.md` }],
    ] as Array<[string, unknown]>)
      await expect(t.call(name, args), name).rejects.toThrow(
        /group\/api \(provided as a git dependency in this thread earlier\) is not readable with this channel's current GitLab access/,
      );
    expect(t.acquires()).toBe(before);
  });

  it('a dependency the current access no longer reads refuses the workspace before anything is exposed', async () => {
    const t = await toolsFixture({ projects: [API] });
    t.confirm();
    await t.nextRun();
    await t.call('clone_repository', { project: PROJECT });
    await t.text('provide_git_dependency', { project: 'group/api' });
    // The channel's access still reads the application, but no longer its dependency.
    await t.nextRun({
      gitlab: async (operation) =>
        operation.kind === 'get_project' &&
        String((operation as { project?: unknown }).project) === '90'
          ? notFound(operation)
          : t.gitlab(operation),
    });
    const before = t.acquires();
    for (const [name, args] of [
      ['exec', { command: 'ls /workspace/.git-deps' }],
      ['mastra_workspace_read_file', { path: `${SLUG}/README.md` }],
      ['provide_git_dependency', { project: 'group/api' }],
    ] as Array<[string, unknown]>)
      await expect(t.call(name, args), name).rejects.toThrow(
        /group\/api \(provided as a git dependency in this thread earlier\) is not readable with this channel's current GitLab access/,
      );
    expect(t.acquires()).toBe(before);
  });

  it('another GitLab instance with a matching project ID and path is another project: the workspace is refused', async () => {
    // A checkout.
    const t = await toolsFixture();
    t.confirm();
    await t.nextRun();
    await t.call('clone_repository', { project: PROJECT });
    await t.nextRun({ gitlabHost: 'gitlab.example.org' });
    await expect(t.call('exec', { command: 'true' })).rejects.toThrow(
      /example-group\/app \(cloned in this thread earlier\) comes from another GitLab instance than this channel's current one/,
    );
    // A dependency alone.
    const d = await toolsFixture({ projects: [API] });
    d.confirm();
    await d.nextRun();
    await d.text('provide_git_dependency', { project: 'group/api' });
    await d.nextRun({ gitlabHost: 'gitlab.example.org' });
    const before = d.acquires();
    await expect(d.call('provide_git_dependency', { project: 'group/api' })).rejects.toThrow(
      /group\/api \(provided as a git dependency in this thread earlier\) comes from another GitLab instance/,
    );
    expect(d.acquires()).toBe(before);
  });
});

describe('the record files of a workspace sandbox mode has used', () => {
  const API = { id: 90, path: 'group/api', files: { 'README.md': 'the api\n' } };
  const revoked = (t: Awaited<ReturnType<typeof toolsFixture>>, id: string) =>
    (async (operation) =>
      operation.kind === 'get_project' &&
      String((operation as { project?: unknown }).project) === id
        ? {
            ok: false,
            operation: operation.kind,
            project: id,
            data: null,
            pagination: {},
            truncated: false,
            warnings: [],
            error: '404 Project Not Found',
          }
        : t.gitlab(operation)) as SandboxToolsContext['gitlab'];
  const missing = (name: string) =>
    new RegExp(
      `^Refused: this thread's sandbox records \\(${name.replace('.', '\\.')}\\) are missing although its workspace was used, .*a new thread starts from scratch\\.$`,
    );
  const stored = (t: Awaited<ReturnType<typeof toolsFixture>>, file: string) =>
    JSON.parse(fs.readFileSync(path.join(t.paths.root, file), 'utf8')) as unknown;

  it('a fresh workspace: the first run creates the empty records before any tool, and they work', async () => {
    const t = await toolsFixture({ projects: [API] });
    // There once the run's tools exist: before a clone, a confirmation or a dependency.
    expect(stored(t, 'git-deps.json')).toEqual({ version: 1, dependencies: [] });
    expect(stored(t, 'checkouts.json')).toEqual({ version: 3, checkouts: [] });
    expect(stored(t, 'sandbox-session.json')).toMatchObject({ version: 1, runs: {} });
    expect(readGitDependencies(t.paths)).toEqual([]);
    expect(await t.text('clone_repository', { project: PROJECT })).toContain(`into ${SLUG}/`);
    t.confirm();
    await t.nextRun();
    expect(await t.text('exec', { command: 'cat README.md' })).toContain('readme');
    await t.text('provide_git_dependency', { project: 'group/api' });
    expect(readGitDependencies(t.paths)).toMatchObject([{ projectId: 90 }]);
    // A later run's initialization replaces nothing.
    await t.nextRun();
    expect(readGitDependencies(t.paths)).toMatchObject([{ projectId: 90 }]);
    expect(await t.text('exec', { command: 'true' })).toBeDefined();
  });

  it('a restart after git-deps.json was lost, on a workspace that had a provided dependency whose access is revoked: refused before anything is exposed', async () => {
    const t = await toolsFixture({ projects: [API] });
    t.confirm();
    await t.nextRun();
    await t.call('clone_repository', { project: PROJECT });
    await t.text('provide_git_dependency', { project: 'group/api' });
    const deps = tree(path.join(t.harness().workspace, '.git-deps'));
    // The inventory is lost; the claim keeps the dependency, and the access to it is revoked.
    fs.rmSync(path.join(t.paths.root, 'git-deps.json'));
    await t.nextRun({ gitlab: revoked(t, '90') });
    const before = t.acquires();
    for (const [name, args] of [
      ['exec', { command: 'ls /workspace/.git-deps' }],
      ['mastra_workspace_read_file', { path: `${SLUG}/README.md` }],
      ['mastra_workspace_list_files', { path: '/' }],
      ['clone_repository', { project: PROJECT }],
      ['provide_git_dependency', { project: PROJECT }],
    ] as Array<[string, unknown]>)
      await expect(t.call(name, args), name).rejects.toThrow(missing('git-deps.json'));
    // A new confirmation does not start the workspace over either.
    fs.rmSync(path.join(t.paths.root, 'plan.json'));
    await t.nextRun({ gitlab: revoked(t, '90') });
    await expect(
      t.call('mastra_workspace_read_file', { path: `${SLUG}/README.md` }),
    ).rejects.toThrow(missing('git-deps.json'));
    t.confirm();
    await t.nextRun({ gitlab: revoked(t, '90') });
    await expect(t.call('exec', { command: 'ls /workspace/.git-deps' })).rejects.toThrow(
      missing('git-deps.json'),
    );
    expect(t.acquires()).toBe(before);
    expect(fs.existsSync(path.join(t.paths.root, 'git-deps.json'))).toBe(false);
    expect(tree(path.join(t.harness().workspace, '.git-deps'))).toEqual(deps);
  });

  it('checkouts.json lost on a used workspace whose claim is gone too: refused, and the mirror keeps its unpublished edit', async () => {
    const t = await toolsFixture();
    t.confirm();
    await t.nextRun();
    await t.call('clone_repository', { project: PROJECT });
    await t.text('exec', { command: 'echo unpublished > EDITED.md' });
    expect(fs.readFileSync(path.join(t.mirrorDir, 'EDITED.md'), 'utf8')).toBe('unpublished\n');
    // The records are lost and the claim with them: the new sandbox reports no checkout.
    fs.rmSync(path.join(t.paths.root, 'checkouts.json'));
    t.provider.loseClaim(WORKSPACE_ID, { cause: 'claimLost', dataLost: true });
    await t.replaceClaim();
    await t.nextRun({ gitlab: revoked(t, '4242') });
    const before = t.acquires();
    for (const [name, args] of [
      ['clone_repository', { project: PROJECT }],
      ['mastra_workspace_read_file', { path: `${SLUG}/EDITED.md` }],
      ['exec', { command: 'true' }],
    ] as Array<[string, unknown]>)
      await expect(t.call(name, args), name).rejects.toThrow(missing('checkouts.json'));
    expect(t.acquires()).toBe(before);
    expect(fs.readFileSync(path.join(t.mirrorDir, 'EDITED.md'), 'utf8')).toBe('unpublished\n');
  });

  it('sandbox-session.json lost on a used workspace: refused, not started over', async () => {
    const t = await toolsFixture();
    t.confirm();
    await t.nextRun();
    await t.call('clone_repository', { project: PROJECT });
    fs.rmSync(path.join(t.paths.root, 'sandbox-session.json'));
    await t.nextRun();
    const before = t.acquires();
    await expect(t.call('exec', { command: 'true' })).rejects.toThrow(
      missing('sandbox-session.json'),
    );
    expect(t.acquires()).toBe(before);
    expect(fs.existsSync(path.join(t.paths.root, 'sandbox-session.json'))).toBe(false);
  });
});

describe('a broken Docker store', () => {
  const BROKEN = {
    id: `sha256:${'b7'.repeat(32)}`,
    tags: ['app:dev'],
    labels: null,
    fault: 'snapshot' as const,
  };
  const SIGNATURE = 'failed to get reader from content store: content digest sha256:ab not found';
  const checks = (t: Awaited<ReturnType<typeof toolsFixture>>) =>
    t.harness().lines.filter((l) => l.event === 'docker-check' && l.at === 'request').length;
  const resets = (t: Awaited<ReturnType<typeof toolsFixture>>) =>
    t.events().filter((e) => e === 'docker-reset-requested').length;

  async function confirmedRun(images = [BROKEN]) {
    const t = await toolsFixture({ images });
    t.confirm();
    await t.nextRun();
    await t.call('clone_repository', { project: PROJECT });
    return t;
  }

  it('a failing command with the signature and a failing check: exactly one reset per run', async () => {
    const t = await confirmedRun();
    await t.text('exec', { command: `echo '${SIGNATURE}'; exit 1` });
    expect(checks(t)).toBe(0);
    // The next sandbox step checks first; the check names the image, so the agent resets.
    const next = await t.text('exec', { command: 'echo next' });
    expect(checks(t)).toBe(1);
    expect(resets(t)).toBe(1);
    expect(next).toMatch(
      /^Docker's content store was broken \(image:sha256:(?:b7){32}\) and has been reset: Docker's images, containers and build cache are gone \(named volumes are kept\)\. Run the setup/,
    );
    expect(next).toContain('next');
    // A second signature in the same run is only reported, with the failed command itself.
    const reported = await t.text('verify', { command: `echo '${SIGNATURE}'; exit 1` });
    expect(reported).toMatch(/already reset in this run/);
    await t.text('exec', { command: 'true' });
    expect(checks(t)).toBe(1);
    expect(resets(t)).toBe(1);
    // The reset's notice was delivered: the next run adopts the pod without repeating it.
    await t.nextRun();
    expect(await t.text('exec', { command: 'echo later' })).toMatch(/^The command succeeded/);
  });

  it('a reset that fails ends this step; the next step acquires (resumes) the sandbox again', async () => {
    const t = await confirmedRun();
    // The daemon's reset failed: it exits with docker-reset-failed.
    const reset = vi
      .spyOn(DaemonClient.prototype, 'dockerReset')
      .mockResolvedValue({ running: false, ok: false, error: 'rename failed: EBUSY' });
    await t.text('exec', { command: `echo '${SIGNATURE}'; exit 1` });
    const acquires = t.provider.calls.filter((c) => c.startsWith('acquire')).length;
    await expect(t.call('exec', { command: 'true' })).rejects.toThrow(
      /its reset failed \(rename failed: EBUSY\)\. The sandbox restarts: the next sandbox step resumes it/,
    );
    reset.mockRestore();
    expect(await t.text('exec', { command: 'echo resumed' })).toContain('resumed');
    expect(t.provider.calls.filter((c) => c.startsWith('acquire'))).toHaveLength(acquires + 1);
    // At most once per run: the next signature is only reported.
    expect(await t.text('exec', { command: `echo '${SIGNATURE}'; exit 1` })).toMatch(
      /already reset in this run/,
    );
  });

  it('a daemon that disconnects during the store check keeps it pending: after the reacquire it runs before any command', async () => {
    const t = await confirmedRun();
    await t.text('exec', { command: `echo '${SIGNATURE}'; exit 1` });
    // The pod dies just as the check is sent.
    const check = DaemonClient.prototype.dockerCheck;
    vi.spyOn(DaemonClient.prototype, 'dockerCheck').mockImplementationOnce(async function (
      this: DaemonClient,
      ...args: Parameters<DaemonClient['dockerCheck']>
    ) {
      await t.kill();
      return check.apply(this, args);
    });
    await expect(t.call('exec', { command: 'touch ran-unchecked' })).rejects.toThrow(
      /^The sandbox stopped answering/,
    );
    expect(checks(t)).toBe(0);
    await t.resume();
    const mark = t.harness().lines.length;
    const next = await t.text('exec', { command: 'echo next' });
    expect(checks(t)).toBe(1);
    expect(resets(t)).toBe(1);
    expect(next).toMatch(/^Docker's content store was broken/);
    // The check came before the reacquired sandbox ran anything.
    const order = t
      .harness()
      .lines.slice(mark)
      .filter(
        (line) =>
          (line.event === 'docker-check' && line.at === 'request') ||
          line.event === 'process-started',
      )
      .map((line) => line.event);
    expect(order[0]).toBe('docker-check');
    expect(fs.existsSync(path.join(t.sandboxDir(), 'ran-unchecked'))).toBe(false);
  });

  /** A server that answers every request with `answer`: what stands in for the daemon's check. */
  async function badCheckAnswer(answer: (res: http.ServerResponse) => void) {
    const server = http.createServer((_req, res) => answer(res));
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    servers.push(server);
    const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/`;
    // The next check goes through the real client to that answer.
    vi.spyOn(DaemonClient.prototype, 'dockerCheck').mockImplementationOnce((signal) =>
      check.call(new DaemonClient(url, 'token'), signal),
    );
  }
  const check = DaemonClient.prototype.dockerCheck;
  const servers: http.Server[] = [];
  afterEach(async () => {
    for (const server of servers.splice(0)) {
      server.closeAllConnections();
      await new Promise((resolve) => server.close(resolve));
    }
  });

  const NO_VERDICT: Record<string, (res: http.ServerResponse) => void> = {
    'an NDJSON stream that ends without a result': (res) => {
      res.writeHead(200, { 'content-type': 'application/x-ndjson' });
      res.end('{}\n');
    },
    'a gateway’s 502 without the daemon’s error body': (res) => {
      res.writeHead(502, { 'content-type': 'text/plain' });
      res.end('upstream connect error or disconnect/reset before headers');
    },
    'a malformed final line': (res) => {
      res.writeHead(200, { 'content-type': 'application/x-ndjson' });
      res.end('{}\n{"result":{"ok":fal\n');
    },
    'the daemon’s refusal while it stops (not a refusal of the check)': (res) => {
      res.writeHead(503, { 'content-type': 'application/json' });
      res.end('{"error":{"code":"stopping","message":"the sandbox is stopping"}}');
    },
  };
  for (const [what, answer] of Object.entries(NO_VERDICT))
    it(`${what} during the store check keeps it pending: the step fails, and after the reacquire the check runs before any command`, async () => {
      const t = await confirmedRun();
      await t.text('exec', { command: `echo '${SIGNATURE}'; exit 1` });
      await badCheckAnswer(answer);
      const acquires = t.acquires();
      await expect(t.call('exec', { command: 'touch ran-unchecked' })).rejects.toThrow(
        /^Docker's store check, owed after a failed command, got no answer from the sandbox's daemon \(sandbox daemon .*\)\. It runs first at the next sandbox step/,
      );
      expect(checks(t)).toBe(0);
      expect(fs.existsSync(path.join(t.sandboxDir(), 'ran-unchecked'))).toBe(false);
      const mark = t.harness().lines.length;
      const next = await t.text('exec', { command: 'echo next' });
      expect(t.acquires()).toBe(acquires + 1);
      expect(checks(t)).toBe(1);
      expect(resets(t)).toBe(1);
      expect(next).toMatch(/^Docker's content store was broken/);
      const order = t
        .harness()
        .lines.slice(mark)
        .filter(
          (line) =>
            (line.event === 'docker-check' && line.at === 'request') ||
            line.event === 'process-started',
        )
        .map((line) => line.event);
      expect(order[0]).toBe('docker-check');
      expect(fs.existsSync(path.join(t.sandboxDir(), 'ran-unchecked'))).toBe(false);
    });

  it('the daemon’s explicit refusal of the check (docker-unavailable) answers it: reported once, not checked again', async () => {
    const t = await confirmedRun();
    await t.text('exec', { command: `echo '${SIGNATURE}'; exit 1` });
    await badCheckAnswer((res) => {
      res.writeHead(200, { 'content-type': 'application/x-ndjson' });
      res.end(
        '{}\n{"error":{"code":"docker-unavailable","message":"the Docker API does not answer"}}\n',
      );
    });
    const acquires = t.acquires();
    const step = await t.text('exec', { command: 'echo next' });
    expect(step).toMatch(
      /^A failed command's output named a broken Docker content store, but the store check could not run \(sandbox daemon: docker-unavailable: the Docker API does not answer\)\./,
    );
    expect(step).toContain('next');
    await t.text('exec', { command: 'true' });
    expect(checks(t)).toBe(0);
    expect(resets(t)).toBe(0);
    expect(t.acquires()).toBe(acquires);
  });

  it('a signature in the output of a command that exits 0 leads to no check at all', async () => {
    const t = await confirmedRun();
    await t.text('verify', { command: `echo 'expected: ${SIGNATURE}'` });
    await t.text('exec', { command: `echo '${SIGNATURE}'` });
    await t.text('exec', { command: 'true' });
    expect(checks(t)).toBe(0);
    expect(resets(t)).toBe(0);
  });

  it('a question and its resume between two qualifying failures: still one reset per run', async () => {
    const t = await confirmedRun();
    await t.text('exec', { command: `echo '${SIGNATURE}'; exit 1` });
    await t.text('exec', { command: 'true' });
    expect(resets(t)).toBe(1);
    // The run asks the user and is suspended meanwhile, and the store breaks again;
    // the answer resumes the same run (run-2) with a new binding and session.
    await t.nextRun({ runId: 'run-2' });
    await t.suspend(() => t.harness().damage((engine) => engine.images.push(BROKEN)));
    expect(await t.text('exec', { command: `echo '${SIGNATURE}'; exit 1` })).toMatch(
      /already reset in this run/,
    );
    await t.text('exec', { command: 'true' });
    expect(checks(t)).toBe(1);
    expect(resets(t)).toBe(1);
    // Another run of the thread has its own reset.
    await t.nextRun();
    await t.text('exec', { command: `echo '${SIGNATURE}'; exit 1` });
    await t.text('exec', { command: 'true' });
    expect(resets(t)).toBe(2);
  });

  it('a pending store check survives a question and its resume', async () => {
    const t = await confirmedRun();
    await t.text('exec', { command: `echo '${SIGNATURE}'; exit 1` });
    expect(checks(t)).toBe(0);
    await t.nextRun({ runId: 'run-2' });
    const next = await t.text('exec', { command: 'echo next' });
    expect(checks(t)).toBe(1);
    expect(resets(t)).toBe(1);
    expect(next).toMatch(/^Docker's content store was broken/);
  });

  it('exit 0 with the signature and a change set too large to mirror: no check, no reset', async () => {
    const t = await confirmedRun();
    // The check fails (its changes were not mirrored), but its process exited 0.
    const verified = await t.text('verify', {
      command: `echo 'expected: ${SIGNATURE}'; head -c ${17 * 1024 ** 2} /dev/zero > big.bin`,
    });
    expect(verified).toMatch(/^The check failed/);
    expect(verified).toMatch(/changes not mirrored/);
    await t.text('exec', { command: 'true' });
    expect(checks(t)).toBe(0);
    expect(resets(t)).toBe(0);
  });

  it('a failing command whose own output lacks the signature leads to no check, whatever its command text', async () => {
    const t = await confirmedRun();
    // The result text quotes the command; only the process output counts.
    const verified = await t.text('verify', { command: `: '${SIGNATURE}'; exit 1` });
    expect(verified).toContain(SIGNATURE);
    await t.text('exec', { command: 'true' });
    expect(checks(t)).toBe(0);
    expect(resets(t)).toBe(0);
  });

  it('a signature with a passing check leads to no reset', async () => {
    const t = await confirmedRun([]);
    await t.text('exec', { command: `echo '${SIGNATURE}' >&2; exit 2` });
    const next = await t.text('exec', { command: 'echo next' });
    expect(checks(t)).toBe(1);
    expect(resets(t)).toBe(0);
    expect(next).toMatch(/store check passed: the store is intact/);
  });

  it('scans a background process that failed, as process_logs reads it', async () => {
    const t = await confirmedRun();
    const id = /Started process (\S+) /.exec(
      await t.text('start_process', { command: `echo '${SIGNATURE}'; exit 3` }),
    )?.[1];
    let logs = '';
    for (let i = 0; i < 100 && !/exited/.test(logs); i += 1) {
      logs = await t.text('process_logs', { id });
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    expect(logs).toMatch(/exited with code 3/);
    await t.text('exec', { command: 'true' });
    expect(resets(t)).toBe(1);
  });

  it('bounds a terminal drain and resumes at the last consumed offset', async () => {
    const t = await confirmedRun();
    const id = 'p-paged';
    const page = 'x'.repeat(256 * 1024);
    const lastOffset = 20 * page.length;
    const poll = vi
      .spyOn(DaemonClient.prototype, 'processStatus')
      .mockImplementation(async (processId, offset = 0) => {
        const output = offset < lastOffset ? page : offset === lastOffset ? 'final page' : '';
        return {
          id: processId,
          running: false,
          exitCode: 0,
          signal: null,
          timedOut: false,
          output,
          nextOffset: offset + output.length,
          outputTruncated: false,
        };
      });

    const first = await t.text('process_logs', { id });
    expect(first).toContain('Output drain limit reached');
    expect(first).not.toContain('final page');
    expect(first).toContain('x'.repeat(16_000));
    expect(first).not.toContain('x'.repeat(16_001));
    const next = poll.mock.lastCall![1]! + page.length;

    poll.mockClear();
    const second = await t.text('process_logs', { id });
    expect(poll.mock.calls[0]?.slice(0, 2)).toEqual([id, next]);
    expect(second).toContain('final page');
    expect(second).not.toContain('Output drain limit reached');
  });

  it('drains a failed background process: the signature on its second terminal page counts', async () => {
    const t = await confirmedRun();
    // More than one page (256 KiB) of output before the diagnostic.
    const id = /Started process (\S+) /.exec(
      await t.text('start_process', {
        command: `head -c 300000 /dev/zero | tr '\\0' x; echo; echo '${SIGNATURE}'; exit 3`,
      }),
    )?.[1];
    expect(id).toBeTruthy();
    // It has ended before its first process_logs: every page is a terminal one.
    for (let i = 0; i < 200 && (await t.client().processStatus(id!, 0)).running; i += 1)
      await new Promise((resolve) => setTimeout(resolve, 20));
    const logs = await t.text('process_logs', { id });
    expect(logs).toMatch(/exited with code 3/);
    await t.text('exec', { command: 'true' });
    expect(checks(t)).toBe(1);
    expect(resets(t)).toBe(1);
    // The model got the drained end too.
    expect(logs).toContain(SIGNATURE);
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
      expect(spawnSync('git', args, { cwd: mirror }).status).toBe(0);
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
    // The thread cloned project 4242; a comment on project 42's merge request.
    const unavailable = vi.fn(async () => {});
    await t.nextRun({
      mention: { projectId: 42, mrIid: 3, targetBranch: 'main' },
      mentionUnavailable: unavailable,
    });
    expect(unavailable).toHaveBeenCalledTimes(1);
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
      mention: { projectId: 4242, mrIid: 3, targetBranch: 'main' },
      mentionUnavailable: other,
    });
    expect(other).not.toHaveBeenCalled();
    await expect(
      t.call('acceptance', { phase: 'blocked', reason: 'the fixture database is down' }),
    ).rejects.toThrow(/can't be prepared/);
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
