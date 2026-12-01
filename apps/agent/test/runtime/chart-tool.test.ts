import { expect, it } from 'vitest';
import { replyParts } from '../../src/domain/delivery/slack-charts.js';
import { chartSpec, chartTool } from '../../src/mastra/tools/chart.js';

const run = (spec: unknown) =>
  chartTool.execute!(spec as never, {} as Parameters<NonNullable<typeof chartTool.execute>>[1]);

it('returns a chart block that delivery renders as a chart', async () => {
  const result = (await run({
    type: 'bar',
    title: 'Orders per day',
    categories: ['Mon', 'Tue'],
    series: [{ name: 'Orders', values: [3, 5] }],
  })) as { block: string };
  const parts = replyParts(`Orders rose.\n\n${result.block}`);
  expect(parts.map((part) => part.kind)).toEqual(['text', 'chart']);
});

it('refuses a chart delivery would not show', async () => {
  const result = await run({
    type: 'pie',
    title: 'Share',
    categories: ['a', 'b'],
    series: [{ name: 'Share', values: [1, -1] }],
  });
  expect(result).toMatchObject({ error: true });
  expect(JSON.stringify(result)).toContain('a pie has one series of positive values');
});

it('holds the limits in the input schema', () => {
  const parsed = chartSpec.safeParse({
    type: 'line',
    title: 'x'.repeat(51),
    categories: ['a'],
    series: [{ name: 's', values: [1] }],
  });
  expect(parsed.success).toBe(false);
});

it('holds the delivery rules in the input schema', () => {
  const parsed = chartSpec.safeParse({
    type: 'bar',
    title: 'Short series',
    categories: ['a', 'b'],
    series: [{ name: 's', values: [1] }],
  });
  expect(parsed.success).toBe(false);
});
