import { createTool } from '@mastra/core/tools';
import { z } from 'zod';
import { CHART_LIMITS, CHART_TYPES, chartBlock } from '../../domain/delivery/slack-charts.js';

const name = z.string().trim().min(1).max(CHART_LIMITS.label);
const axisLabel = z.string().trim().min(1).max(CHART_LIMITS.axisLabel).optional();

export const chartSpec = z
  .object({
    type: z.enum(CHART_TYPES),
    title: z.string().trim().min(1).max(CHART_LIMITS.title),
    categories: z.array(name).min(1).max(CHART_LIMITS.categories),
    series: z
      .array(z.object({ name, values: z.array(z.number()) }))
      .min(1)
      .max(CHART_LIMITS.series)
      .describe('One number per category, in order. A pie has one series of positive values.'),
    x_label: axisLabel,
    y_label: axisLabel,
  })
  .refine(
    (spec) =>
      new Set(spec.categories).size === spec.categories.length &&
      new Set(spec.series.map((s) => s.name)).size === spec.series.length &&
      spec.series.every((s) => s.values.length === spec.categories.length) &&
      (spec.type !== 'pie' ||
        (spec.series.length === 1 && spec.series[0]!.values.every((v) => v > 0))),
    {
      message:
        'Each series needs one number per category; category and series names are unique; a pie has one series of positive values.',
    },
  );

export const chartTool = createTool({
  id: 'chart',
  description: `Draw a chart in the reply when it makes numbers clearer or the asker wants one. Returns a fenced chart block: paste it into the reply where the chart belongs, and Slack shows the chart in its place. Up to ${CHART_LIMITS.charts} charts per reply. Aggregate or pick a window to stay within the limits, and keep the key numbers in the text too.`,
  inputSchema: chartSpec,
  execute: async (spec) => {
    const source = JSON.stringify(spec);
    if (chartBlock(source)) return { block: `\`\`\`chart\n${source}\n\`\`\`` };
    return { error: 'Not a valid chart: delivery would not show it.' };
  },
});
