import { describe, expect, it, vi } from 'vitest';
import { channelSchedulesTool } from '../../src/mastra/tools/channel-schedules.js';

const row = {
  id: 's1',
  name: 'Morning alerts',
  instructions: 'List the open alerts.',
  cron: '0 9 * * 1-5',
  timezone: 'Europe/Berlin',
  enabled: true,
  creatorUserId: 'U0123456789',
  nextRun: '2026-12-14T08:00:00.000Z',
};

function fixture(clicked: { toolCallId: string; answer: string } | null = null) {
  const calls: Array<Record<string, unknown>> = [];
  const tool = channelSchedulesTool({
    authorize: vi.fn(async () => {}),
    ...(clicked ? { clicked } : {}),
    manage: async (body) => {
      calls.push(body);
      if (body.action === 'list') return { schedules: [row] };
      return { schedule: { ...row, id: 's2' } };
    },
  });
  return async (input: Record<string, unknown>, resumeData?: string) => {
    const suspend = vi.fn(async () => {});
    const start = calls.length;
    const result = await tool.execute!(
      input as never,
      { agent: { suspend, resumeData, toolCallId: 'call-1', messages: [] } } as never,
    );
    const question = (suspend.mock.calls[0] as unknown as [{ question: string }] | undefined)?.[0]
      .question;
    return { result, question, writes: calls.slice(start).filter((c) => c.action !== 'list') };
  };
}

describe('channel_schedules tool', () => {
  it('lists at once and never asks', async () => {
    const { result, question } = await fixture()({ action: 'list' });
    expect(result).toEqual({ schedules: [row] });
    expect(question).toBeUndefined();
  });

  it('shows the times and instructions before adding, and adds only on Apply', async () => {
    const add = {
      action: 'add',
      name: 'Review queue',
      instructions: 'List the MRs waiting for review.',
      cron: '0 8 * * 1',
      timezone: 'Europe/Berlin',
    };
    const asked = await fixture()(add);
    expect(asked.writes).toEqual([]);
    expect(asked.question).toContain(
      'Add the schedule "Review queue" to this channel? It runs as you at `0 8 * * 1` (Europe/Berlin)',
    );
    expect(asked.question).toContain('```\nList the MRs waiting for review.\n```');
    const applied = await fixture({ toolCallId: 'call-1', answer: 'Apply' })(add, 'Apply');
    expect(applied.writes).toEqual([{ ...add, id: undefined, enabled: undefined }]);
  });

  it('reads back changed times with the stored value for the part left out', async () => {
    const { question } = await fixture()({ action: 'edit', id: 's1', cron: '30 9 * * 1-5' });
    expect(question).toContain('New times: `30 9 * * 1-5` (Europe/Berlin)');
  });

  it('refuses a missing field or a cron that could break the question', async () => {
    const run = fixture();
    for (const input of [
      { action: 'add', name: 'Alerts', instructions: 'Post.', cron: '0 9 * * *' },
      { action: 'edit', id: 's1' },
    ])
      expect((await run(input)).result).toHaveProperty('error');
    const fenced = await run({
      action: 'add',
      name: 'Alerts',
      instructions: 'Post.',
      cron: '0 9 * * *`',
      timezone: 'UTC',
    });
    expect(fenced.result).toHaveProperty('validationErrors');
    expect(fenced.question).toBeUndefined();
  });
});
