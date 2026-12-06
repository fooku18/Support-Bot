import { describe, expect, it } from 'vitest';
import { underTaskLock } from '../../src/application/agent-support.js';
import { CoordinatorError } from '../../src/application/errors.js';

describe('underTaskLock', () => {
  it("returns the action's result when the unlock after it fails, and logs the failure", async () => {
    const warnings: string[] = [];
    const locks = {
      taskLock: async () => 'lock',
      unlock: async () => {
        throw new Error('connection lost');
      },
    };
    await expect(
      underTaskLock(
        locks,
        'task',
        async () => 'sent',
        (line) => warnings.push(line),
      ),
    ).resolves.toEqual({ held: true, value: 'sent' });
    expect(warnings).toEqual(['task unlock failed reason=Error']);
  });

  it("keeps the action's own error when the unlock after it fails too", async () => {
    const locks = {
      taskLock: async () => 'lock',
      unlock: async () => {
        throw new Error('connection lost');
      },
    };
    await expect(
      underTaskLock(
        locks,
        'task',
        async () => {
          throw new Error('the write failed');
        },
        () => {},
      ),
    ).rejects.toThrow('the write failed');
  });

  it('answers a busy task without running the action', async () => {
    let ran = false;
    const locks = {
      taskLock: async (): Promise<string> => {
        throw new CoordinatorError(409, 'task_busy');
      },
      unlock: async () => {},
    };
    await expect(
      underTaskLock(
        locks,
        'task',
        async () => {
          ran = true;
        },
        () => {},
      ),
    ).resolves.toEqual({ held: false, reason: 'task_busy' });
    expect(ran).toBe(false);
  });
});
