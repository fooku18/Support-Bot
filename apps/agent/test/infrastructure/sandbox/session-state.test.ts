/**
 * The sandbox sessions' durable state (`session-state.ts`): decision 89's
 * state per run ID, kept across sessions, and the safe answer for a file
 * that can't be read.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  claimLossDelivered,
  composeOverrideRecorded,
  pendingClaimLoss,
  recordClaimLoss,
  readRunStoreState,
  recordComposeOverride,
  updateRunStoreState,
} from '../../../src/infrastructure/sandbox/session-state.js';
import { workspacePaths } from '../../../src/infrastructure/storage/workspace-paths.js';

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true });
});

function paths() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'session-state-'));
  roots.push(root);
  return workspacePaths(root, 'abcdef0123456789abcdef0123456789');
}

describe('decision 89 state per run', () => {
  it('is kept per run ID, and a fresh workspace has none', () => {
    const p = paths();
    expect(readRunStoreState(p, 'run-1')).toEqual({ checkPending: false, resetDone: false });
    updateRunStoreState(p, 'run-1', { checkPending: true });
    updateRunStoreState(p, 'run-1', { resetDone: true });
    expect(readRunStoreState(p, 'run-1')).toEqual({ checkPending: true, resetDone: true });
    expect(readRunStoreState(p, 'run-2')).toEqual({ checkPending: false, resetDone: false });
  });

  it('a file that exists but cannot be read counts as the run’s reset used up', () => {
    const p = paths();
    fs.mkdirSync(p.root, { recursive: true });
    fs.writeFileSync(path.join(p.root, 'sandbox-session.json'), '{"version":1,"ru');
    expect(readRunStoreState(p, 'run-1')).toEqual({ checkPending: false, resetDone: true });
    // Rewritten from the safe answer: the pending check is kept, the reset stays used up.
    updateRunStoreState(p, 'run-1', { checkPending: true });
    expect(readRunStoreState(p, 'run-1')).toEqual({ checkPending: true, resetDone: true });
  });

  it('a file missing from a workspace sandbox mode has used gets the same safe answer, not an empty state', () => {
    const p = paths();
    updateRunStoreState(p, 'run-1', { checkPending: true });
    recordComposeOverride(p, 'app/docker-compose.support-agent.yml');
    // The workspace was used (a confirmed plan); then the file is lost.
    fs.writeFileSync(path.join(p.root, 'plan.json'), '{}');
    fs.rmSync(path.join(p.root, 'sandbox-session.json'));
    expect(readRunStoreState(p, 'run-1')).toEqual({ checkPending: false, resetDone: true });
    expect(composeOverrideRecorded(p, 'app/docker-compose.support-agent.yml')).toBe(false);
    expect(() => recordComposeOverride(p, 'app/docker-compose.support-agent.yml')).toThrow(
      /can't be read/,
    );
  });

  it('keeps the newest runs only', () => {
    const p = paths();
    for (let i = 0; i < 40; i += 1) updateRunStoreState(p, `run-${i}`, { resetDone: true });
    const stored = JSON.parse(
      fs.readFileSync(path.join(p.root, 'sandbox-session.json'), 'utf8'),
    ) as { runs: Record<string, unknown> };
    expect(Object.keys(stored.runs)).toHaveLength(32);
    expect(readRunStoreState(p, 'run-39').resetDone).toBe(true);
  });
});

describe('the Compose overrides compose_up wrote', () => {
  it('are recorded per file and kept with the other state; an unreadable file records nothing', () => {
    const p = paths();
    expect(composeOverrideRecorded(p, 'app/docker-compose.support-agent.yml')).toBe(false);
    recordComposeOverride(p, 'app/docker-compose.support-agent.yml');
    updateRunStoreState(p, 'run-1', { checkPending: true });
    expect(composeOverrideRecorded(p, 'app/docker-compose.support-agent.yml')).toBe(true);
    expect(composeOverrideRecorded(p, 'other/docker-compose.support-agent.yml')).toBe(false);
    fs.writeFileSync(path.join(p.root, 'sandbox-session.json'), '{"version":1,"ru');
    expect(composeOverrideRecorded(p, 'app/docker-compose.support-agent.yml')).toBe(false);
    expect(() => recordComposeOverride(p, 'app/docker-compose.support-agent.yml')).toThrow(
      /can't be read/,
    );
  });
});

describe('a lost sandbox’s notice owed to the model', () => {
  it('is owed for the claim that replaced the lost one until it is delivered for that claim', () => {
    const p = paths();
    expect(pendingClaimLoss(p, 'claim-2')).toBeNull();
    recordClaimLoss(p, { claimUid: 'claim-2', cause: 'claimLost' });
    expect(pendingClaimLoss(p, 'claim-2')).toBe('claimLost');
    expect(pendingClaimLoss(p, 'claim-3')).toBeNull();
    // Delivered for another claim: still owed.
    claimLossDelivered(p, 'claim-3');
    expect(pendingClaimLoss(p, 'claim-2')).toBe('claimLost');
    claimLossDelivered(p, 'claim-2');
    expect(pendingClaimLoss(p, 'claim-2')).toBeNull();
  });
});
