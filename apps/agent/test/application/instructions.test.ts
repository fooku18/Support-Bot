import { describe, expect, it } from 'vitest';
import { nativeInstructions, supportPlaybook } from '../../src/application/instructions.js';

const staging = { maxSteps: 12, timeoutMs: 120000 };

describe('support playbook', () => {
  it('is part of the built-in instructions every channel receives', () => {
    expect(nativeInstructions(staging)).toContain(supportPlaybook);
  });

  it('classifies requests and investigates per type', () => {
    for (const type of ['bug', 'question', 'data request', 'incident', 'routing', 'FYI'])
      expect(supportPlaybook).toContain(type);
  });

  it('separates verified facts from hypotheses and names what was not checked', () => {
    expect(supportPlaybook).toMatch(/verified/i);
    expect(supportPlaybook).toMatch(/hypothes[ie]s/i);
    expect(supportPlaybook).toMatch(/not check/i);
  });

  it('never settles an incident from one monitoring source and leaves severity to people', () => {
    expect(supportPlaybook).toMatch(/never confirm or deny/i);
    expect(supportPlaybook).toMatch(/single monitoring source/i);
    expect(supportPlaybook).toMatch(/monitoring itself/i);
    expect(supportPlaybook).toMatch(/same monitoring system count as one/i);
    expect(supportPlaybook).toMatch(/deployments/i);
    expect(supportPlaybook).toMatch(/severity/i);
  });

  it('hands off instead of guessing', () => {
    expect(supportPlaybook).toMatch(/instead of guessing/i);
  });

  it('links earlier reports of the same problem or says none were found', () => {
    expect(supportPlaybook).toMatch(/earlier reports/i);
    expect(supportPlaybook).toMatch(/one to three/i);
    expect(supportPlaybook).toMatch(/permalink/i);
    expect(supportPlaybook).toMatch(/no earlier report was found/i);
  });

  it('starts from leads already in the thread', () => {
    expect(supportPlaybook).toMatch(/leads already in the thread/i);
  });

  it('puts a possibly broken monitor first', () => {
    expect(supportPlaybook).toMatch(/monitoring itself is broken.*first sentence/i);
  });

  it('counts listed items before stating a number', () => {
    expect(supportPlaybook).toMatch(/count the items you list/i);
  });

  it('does not repeat personal data from the thread', () => {
    expect(supportPlaybook).toMatch(/do not repeat customer names, email or IP addresses/i);
  });

  it('stays compact because it is sent on every step', () => {
    expect(supportPlaybook.length).toBeLessThanOrEqual(2800);
  });
});

describe('run budget', () => {
  it('states the step and time limits the run is executed with', () => {
    expect(nativeInstructions(staging)).toContain('at most 12 steps and 120 seconds');
    expect(nativeInstructions({ maxSteps: 40, timeoutMs: 600000 })).toContain(
      'at most 40 steps and 600 seconds',
    );
  });

  it('says the last step allows no tool calls', () => {
    expect(nativeInstructions(staging)).toContain('the last step allows no tool calls');
  });
});

describe('sandbox instructions (handover B2-2: spike 8.2, 8.9, 8.10, 8.16; decision 95)', () => {
  const limits = { maxSteps: 80, timeoutMs: 3_600_000 };
  const sandbox = nativeInstructions(limits, { coding: 'sandbox' });

  it('appear only in sandbox mode; answer-only and explore are unchanged', () => {
    expect(nativeInstructions(limits)).not.toContain('propose_plan');
    expect(nativeInstructions(limits, { coding: 'explore' })).not.toContain('propose_plan');
    expect(sandbox).toContain('at most 80 steps and 3600 seconds');
    expect(sandbox).toContain(supportPlaybook);
  });

  it.each([
    // The plan-first flow with propose_plan and the gate.
    'call propose_plan with the plan',
    'Then stop and wait.',
    'The user confirms with the Confirm plan button or a reply "Confirm plan"',
    'any other answer is feedback: revise the plan and call propose_plan again',
    'Until a plan is confirmed in this thread, every tool that writes or runs anything',
    'A confirmed plan holds for this thread',
    // Discovery, as in explore.
    'Do not ask the user to list repositories.',
    // Spike 8.2: the local development doc and the localhost or single-package mode.
    "read the repository's local development documentation first",
    'prefer its localhost or single-package mode (for example task up PKG=<name>) over modes that need a VM',
    // Checks through verify (past exec's limit, bounded by the run), long commands as processes.
    "Run the repository's checks and test suites with verify",
    "may run longer than exec's limit, bounded by the run's remaining budget",
    'with start_process, then follow them with process_logs and wait for their exit or their port with wait_for_port',
    // The iteration: one full check, then scoped checks; builds take minutes.
    'Run the full check once per iteration; after a small fix, verify only the affected tests, lint and typecheck',
    'Expect a build to take minutes, even on a resumed sandbox.',
    // A resumed sandbox: check what runs first.
    'dockerd restarts containers with a restart policy by itself',
    "first check what runs (docker ps, the dev servers' ports)",
    // Spike 8.9: port clashes through the apps' own environment.
    "Resolve port clashes between repositories through the apps' own environment (APP_PORT, VITE_* URLs)",
    // Spike 8.10: the test entity first.
    'check through the API that the test entity you use',
    // Decision 95: formatters and linters from the package's directory.
    "Run formatters and linters from the package's own directory with its own configuration (lint:fix, Prettier), not from the repository root.",
    // A full claim.
    'On ENOSPC in /workspace the sandbox’s volume is full'.replace('’', "'"),
    'docker system prune -af',
    // Decision 68: git dependencies.
    'provide that one first with provide_git_dependency',
  ])('says: %s', (phrase) => {
    expect(sandbox).toContain(phrase);
  });
});
