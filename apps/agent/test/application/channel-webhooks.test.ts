import { describe, expect, it, vi } from 'vitest';
import { channelWebhooksTool } from '../../src/mastra/tools/channel-webhooks.js';

const row = {
  id: 'w1',
  name: 'Deploys',
  instructions: 'Post each deploy.',
  enabled: true,
  creatorUserId: 'U0123456789',
};

function fixture(
  refuse?: string,
  clicked: { toolCallId: string; answer: string } | null = {
    toolCallId: 'call-1',
    answer: 'Apply',
  },
) {
  const calls: Array<Record<string, unknown>> = [];
  const authorize = vi.fn(async () => {
    if (refuse) throw new Error(refuse);
  });
  const tool = channelWebhooksTool({
    authorize,
    ...(clicked ? { clicked } : {}),
    manage: async (body) => {
      calls.push(body);
      if (body.action === 'list') return { webhooks: [row] };
      if (body.action === 'delete') return { deleted: body.id };
      return { webhook: { ...row, id: 'w2', name: body.name } };
    },
  });
  const run = async (input: Record<string, unknown>, resumeData?: string) => {
    const suspend = vi.fn(async () => {});
    const start = calls.length;
    const result = await tool.execute!(
      input as never,
      {
        agent: { suspend, resumeData, toolCallId: 'call-1', messages: [] },
      } as never,
    );
    return { result, suspend, writes: calls.slice(start).filter((c) => c.action !== 'list') };
  };
  return { run, authorize };
}

describe('channel_webhooks tool', () => {
  it('lists at once and never asks', async () => {
    const { run, authorize } = fixture();
    const { result, suspend } = await run({ action: 'list' });
    expect(result).toEqual({ webhooks: [row] });
    expect(suspend).not.toHaveBeenCalled();
    expect(authorize).toHaveBeenCalled();
  });

  it('asks before every write and applies it only on Apply', async () => {
    const { run } = fixture();
    const add = { action: 'add', name: 'Alerts', instructions: 'Ping <!subteam^S1> on ```fire```' };
    const asked = await run(add);
    expect(asked.writes).toEqual([]);
    const [payload] = asked.suspend.mock.calls[0] as unknown as [
      { question: string; options: unknown[] },
    ];
    expect(payload.options).toEqual([{ label: 'Apply' }, { label: 'Cancel' }]);
    expect(payload.question).toContain('Add the webhook "Alerts"');
    expect(payload.question).toContain("```\nPing <!subteam^S1> on '''fire'''\n```");

    const applied = await run(add, 'Apply');
    expect(applied.suspend).not.toHaveBeenCalled();
    expect(applied.writes).toEqual([{ ...add, id: undefined, enabled: undefined }]);

    const cancelled = await fixture(undefined, { toolCallId: 'call-1', answer: 'Cancel' }).run(
      add,
      'Cancel',
    );
    expect(cancelled.writes).toEqual([]);
    expect(cancelled.result).toContain('not applied');

    for (const input of [
      { action: 'edit', id: 'w1', instructions: 'Only failed deploys.' },
      { action: 'switch', id: 'w1', enabled: false },
      { action: 'delete', id: 'w1' },
    ]) {
      const write = await run(input);
      expect(write.suspend).toHaveBeenCalledOnce();
      expect(write.writes).toEqual([]);
      expect((await run(input, 'Apply')).writes).toHaveLength(1);
    }
  });

  it('applies nothing on a typed reply, also one that says Apply', async () => {
    const { run } = fixture(undefined, null);
    const typed = await run({ action: 'delete', id: 'w1' }, 'Apply');
    expect(typed.writes).toEqual([]);
    expect(typed.result).toContain("only the requester's Apply button");
  });

  it("applies nothing on another call's click or a Cancel click", async () => {
    for (const clicked of [
      { toolCallId: 'call-0', answer: 'Apply' },
      { toolCallId: 'call-1', answer: 'Cancel' },
    ]) {
      const { run } = fixture(undefined, clicked);
      expect((await run({ action: 'delete', id: 'w1' }, 'Apply')).writes).toEqual([]);
    }
  });

  it('names the stored webhook, not the one the model gives', async () => {
    const { run } = fixture();
    const { suspend } = await run({ action: 'delete', id: 'w1', name: 'Something else' });
    const [payload] = suspend.mock.calls[0] as unknown as [{ question: string }];
    expect(payload.question).toContain('Delete the webhook "Deploys"?');
    const { writes } = await run(
      { action: 'edit', id: 'w1', name: ' ', instructions: 'New.' },
      'Apply',
    );
    expect(writes).toEqual([
      { action: 'edit', id: 'w1', name: undefined, instructions: 'New.', enabled: undefined },
    ]);
  });

  it('refuses an unknown ID or a missing field without asking', async () => {
    const { run } = fixture();
    for (const input of [
      { action: 'delete', id: 'nope' },
      { action: 'add', name: 'Alerts' },
      { action: 'edit', id: 'w1' },
      { action: 'switch', id: 'w1' },
    ]) {
      const { result, suspend } = await run(input);
      expect(result).toHaveProperty('error');
      expect(suspend).not.toHaveBeenCalled();
    }
  });

  it('takes only a one-line name and instructions that fit the question', async () => {
    const { run } = fixture();
    for (const input of [
      { action: 'add', name: 'Ops\n```chart', instructions: 'Post it.' },
      { action: 'add', name: 'Ops', instructions: 'x'.repeat(2501) },
    ]) {
      const { result, suspend, writes } = await run(input);
      expect(result).toHaveProperty('validationErrors');
      expect(suspend).not.toHaveBeenCalled();
      expect(writes).toEqual([]);
    }
  });

  it('stops when the run guard refuses', async () => {
    const { run } = fixture('requester membership revoked');
    await expect(run({ action: 'list' })).rejects.toThrow('requester membership revoked');
  });
});
