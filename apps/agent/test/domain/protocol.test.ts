import { describe, expect, it } from 'vitest';
import { transitionReply } from '../../src/domain/delivery/replies.js';
import {
  buildTaskKey,
  compareTs,
  displayTaskId,
  parseTaskKey,
  TaskKeyError,
} from '../../src/contracts/protocol.js';

/**
 * Golden vectors. The Slack adapter carries a verbatim copy of these helpers
 * (apps/slack/src/taskkey.ts), which `npm run generate:protocol -- --check` keeps identical.
 */
const GOLDEN_KEYS: Array<{
  identity: { installationId: string; teamId: string; channelId: string; rootTs: string };
  key: string;
  display: string;
}> = [
  {
    identity: {
      installationId: 'B0123456789',
      teamId: 'T0123456789',
      channelId: 'C0123456789',
      rootTs: '1716234567.123456',
    },
    key: 'v1:B0123456789:T0123456789:C0123456789:1716234567.123456',
    display: 'C0123456789:1716234567.123456',
  },
  {
    identity: {
      installationId: 'B0123456789',
      teamId: 'T0123456789',
      channelId: 'G02TEST',
      rootTs: '999.001',
    },
    key: 'v1:B0123456789:T0123456789:G02TEST:999.001',
    display: 'G02TEST:999.001',
  },
];

describe('task identity (golden vectors)', () => {
  for (const vector of GOLDEN_KEYS) {
    it(`builds and displays ${vector.key}`, () => {
      expect(buildTaskKey(vector.identity)).toBe(vector.key);
      expect(displayTaskId(vector.key)).toBe(vector.display);
      expect(parseTaskKey(vector.key)).toEqual(vector.identity);
    });
  }

  it('rejects malformed components with sanitized errors', () => {
    expect(() => buildTaskKey({ ...GOLDEN_KEYS[0]!.identity, installationId: 'bot!' })).toThrow(
      TaskKeyError,
    );
    expect(() => buildTaskKey({ ...GOLDEN_KEYS[0]!.identity, rootTs: '12345' })).toThrow(
      TaskKeyError,
    );
    expect(() => buildTaskKey({ ...GOLDEN_KEYS[0]!.identity, channelId: 'x' })).toThrow(
      TaskKeyError,
    );
    expect(parseTaskKey('v0:B:T:C:1.1')).toBeUndefined();
    expect(parseTaskKey('nonsense')).toBeUndefined();
  });
});

describe('timestamp comparison', () => {
  it('compares numerically, not lexicographically', () => {
    expect(compareTs('90.001', '100.001')).toBe(-1);
    expect(compareTs('100.001', '90.001')).toBe(1);
    expect(compareTs('1716234567.123456', '1716234567.12345')).toBe(1);
    expect(compareTs('1716234567.12345', '1716234567.123450')).toBe(0);
    expect(compareTs('100.002', '100.001')).toBe(1);
    expect(compareTs('999.999999', '1000.000001')).toBe(-1);
  });
});

it('names the destination and its next action on a route and a confirmed handoff', () => {
  expect(transitionReply('route', 'Planner')).toBe(
    'Planner takes over in a new run to propose a plan.',
  );
  expect(transitionReply('plan', 'Coder')).toBe(
    'Plan confirmed. Coder carries it out in a new run.',
  );
});
