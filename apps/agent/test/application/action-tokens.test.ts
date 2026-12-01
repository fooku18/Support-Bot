import { describe, expect, it } from 'vitest';
import { createActionTokenMemory } from '../../src/application/action-tokens.js';

const alice = { taskKey: 'thread-1', userId: 'UALICE', authorBotId: null };
const bob = { taskKey: 'thread-1', userId: 'UBOB', authorBotId: null };

describe('action token memory', () => {
  it('returns the newest token of the same person in the same thread', () => {
    let now = 1000;
    const memory = createActionTokenMemory({ now: () => now });
    memory.remember(alice, 'first', '1.1');
    now = 2000;
    memory.remember(alice, 'second', '1.2');
    expect(memory.recall(alice)).toEqual({ token: 'second', receivedAt: 2000, messageTs: '1.2' });
  });

  it('never hands one person token to another person or thread', () => {
    const memory = createActionTokenMemory();
    memory.remember(alice, 'alice-token', '1.1');
    expect(memory.recall(bob)).toBeUndefined();
    expect(memory.recall({ ...alice, taskKey: 'thread-2' })).toBeUndefined();
    expect(memory.recall({ ...alice, authorBotId: 'BBOT' })).toBeUndefined();
  });

  it('drops a token past the maximum age', () => {
    let now = 0;
    const memory = createActionTokenMemory({ now: () => now, maxAgeMs: 100 });
    memory.remember(alice, 'token', '1.1');
    now = 100;
    expect(memory.recall(alice)?.token).toBe('token');
    now = 101;
    expect(memory.recall(alice)).toBeUndefined();
    expect(memory.size).toBe(0);
  });

  it('forgets a rejected token but keeps a newer one', () => {
    const memory = createActionTokenMemory();
    memory.remember(alice, 'old', '1.1');
    memory.forget(alice, 'old');
    expect(memory.recall(alice)).toBeUndefined();
    memory.remember(alice, 'new', '1.2');
    memory.forget(alice, 'old');
    expect(memory.recall(alice)?.token).toBe('new');
  });

  it('evicts the least recently stored thread beyond the entry limit', () => {
    const memory = createActionTokenMemory({ maxEntries: 2 });
    memory.remember(alice, 'a', '1.1');
    memory.remember(bob, 'b', '1.2');
    memory.remember(alice, 'a2', '1.3');
    memory.remember({ ...alice, taskKey: 'thread-2' }, 'c', '2.1');
    expect(memory.size).toBe(2);
    expect(memory.recall(bob)).toBeUndefined();
    expect(memory.recall(alice)?.token).toBe('a2');
  });
});
