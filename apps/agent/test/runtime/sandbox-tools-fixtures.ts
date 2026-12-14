/**
 * The fixture of the sandbox tool tests: sandbox mode's tools through
 * `createSandboxBinding`, against the real daemon in process (its fake
 * dockerd, Docker CLI, browser and ffmpeg) and the fake provider.
 */
import fs from 'node:fs';
import path from 'node:path';
import { SANDBOX_TREE_POLICY } from '../../../sandbox/src/protocol.js';
import { checkoutDigest } from '../../src/domain/publication/checkouts.js';
import { planSha256, recordPlanConfirmation } from '../../src/domain/sandbox/plan.js';
import { type AcceptanceCase } from '../../src/domain/sandbox/acceptance.js';
import { createSandboxBinding, type SandboxToolsContext } from '../../src/mastra/tools/sandbox.js';
import {
  PROJECT,
  sessionFixture,
  SLUG,
  WORKSPACE_ID,
} from '../infrastructure/sandbox/session-fixtures.js';
import { SYNTHETIC_GIT_BROKER } from '../git-broker-fixture.js';

type Executable = { execute(args: unknown, context: unknown): Promise<unknown> };

/** The CLI runtime bearer the run's git may hold; it must never reach the sandbox. */
export const RUNTIME_BEARER = SYNTHETIC_GIT_BROKER.token;

export function tree(dir: string): Record<string, string> {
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

export async function toolsFixture(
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
      gitBroker: SYNTHETIC_GIT_BROKER,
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
export const MUTATING_CALLS: Array<[string, unknown]> = [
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

/** A browser case across the fixture's one checkout. */
export const ACCEPTANCE: AcceptanceCase = {
  case: 'The price label shows the discounted price',
  fixture: 'product 42 with a 10 % discount',
  services: ['web'],
  projects: [PROJECT],
  expected: 'The label reads 9.00 EUR',
  interface: 'browser',
  comparison: { applies: true },
};
