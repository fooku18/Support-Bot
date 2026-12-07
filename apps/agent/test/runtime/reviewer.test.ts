import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  REVIEW_MAX_STEPS,
  REVIEW_SECTION_CHARS,
  reviewSection,
  runReview,
} from '../../src/mastra/agents/reviewer.js';
import {
  BoundedFilesystem,
  EXPLORE_WORKSPACE_TOOLS,
  readOnlyWorkspace,
} from '../../src/mastra/tools/coding.js';
import { scriptedAnthropic, type ScriptedReply } from '../scripted-anthropic.js';

const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0)) await cleanup();
});

async function scripted(replies: ScriptedReply[], effort?: 'high') {
  const model = await scriptedAnthropic(replies);
  cleanups.push(model.close);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'reviewer-'));
  cleanups.push(() => fs.rmSync(dir, { recursive: true, force: true }));
  fs.mkdirSync(path.join(dir, 'app'));
  fs.writeFileSync(path.join(dir, 'app', 'a.ts'), 'export const a = 1;\n');
  const workspace = readOnlyWorkspace(
    'reviewer-test',
    new BoundedFilesystem({ basePath: dir, contained: true, allowedPaths: [] }),
  );
  const review = (signal = new AbortController().signal, timeoutMs = 60_000) =>
    runReview({
      model: effort
        ? { ...model.binding, selection: { ...model.binding.selection, effort } }
        : model.binding,
      beforeDispatch: async () => {},
      workspace,
      input: 'Review the change.',
      signal,
      timeoutMs,
      outputTokens: 256,
    });
  return { requests: model.requests, review };
}

const finding = {
  severity: 'blocking' as const,
  file: 'app/a.ts',
  line: 1,
  reason: 'The export is never used.',
};

describe('runReview', () => {
  it('reads with the workspace tools and stops at the report', async () => {
    const { requests, review } = await scripted([
      { tool: 'mastra_workspace_read_file', input: { path: 'app/a.ts' } },
      { tool: 'report_review', input: { findings: [finding], summary: 'One problem.' } },
      { text: 'never requested' },
    ]);
    const outcome = await review();
    expect(outcome).toEqual({ report: { findings: [finding], summary: 'One problem.' } });
    expect(requests).toHaveLength(2);
    expect(JSON.stringify(requests[1]!.messages)).toContain('export const a = 1;');
    expect(JSON.stringify(requests[0]!.system)).toContain('independent reviewer');
    const tools = (requests[0]!.tools as Array<{ name: string }>).map((t) => t.name).sort();
    expect(tools).toEqual(['report_review', ...EXPLORE_WORKSPACE_TOOLS].sort());
  });

  it('forces the report on the last step and is unavailable without one', async () => {
    const { requests, review } = await scripted([
      { tool: 'mastra_workspace_list_files', input: { path: 'app' } },
    ]);
    expect(await review()).toEqual({ unavailable: 'no report' });
    expect(requests).toHaveLength(REVIEW_MAX_STEPS);
    expect(requests.at(-1)!.tool_choice).toMatchObject({ type: 'tool', name: 'report_review' });
    expect((requests.at(-1)!.tools as Array<{ name: string }>).map((t) => t.name)).toEqual([
      'report_review',
    ]);
    expect(requests.at(-2)!.tool_choice).not.toMatchObject({ type: 'tool' });
  });

  it('with an effort setting leaves only report_review on the last step without forcing it', async () => {
    const { requests, review } = await scripted(
      [{ tool: 'mastra_workspace_list_files', input: { path: 'app' } }],
      'high',
    );
    expect(await review()).toEqual({ unavailable: 'no report' });
    expect(requests).toHaveLength(REVIEW_MAX_STEPS);
    expect(requests.at(-1)!.tool_choice).not.toMatchObject({ type: 'tool' });
    expect((requests.at(-1)!.tools as Array<{ name: string }>).map((t) => t.name)).toEqual([
      'report_review',
    ]);
  });

  it('is unavailable on a provider error', async () => {
    const { review } = await scripted([{ status: 500 }]);
    expect(await review()).toEqual({ unavailable: 'model error' });
  });

  it('stops with the run when the run is cancelled', async () => {
    const { review } = await scripted([{ text: 'late' }]);
    await expect(review(AbortSignal.abort(new Error('cancelled')))).rejects.toThrow('cancelled');
  });
});

describe('reviewSection', () => {
  it('lists each finding on one line, collapsed, and mentions no one', () => {
    const text = reviewSection({
      report: {
        summary: '/close Looks fine\nmostly.',
        findings: [
          { ...finding, reason: 'Pings @jane.doe\n/close </details> & <!-- x\0' },
          { severity: 'follow-up', file: 'app/`b`.ts', reason: 'A nit.' },
        ],
      },
    });
    expect(text).toBe(
      [
        '## Independent review',
        '',
        '<details><summary>Advisory, does not block: 1 blocking, 1 follow-up</summary>',
        '',
        'Summary: /close Looks fine mostly.',
        '- **blocking** `app/a.ts:1`: Pings @\u200bjane.doe /close &lt;/details&gt; &amp; &lt;!-- x\\0',
        "- **follow-up** `app/'b'.ts`: A nit.",
        '',
        '</details>',
      ].join('\n'),
    );
  });

  it('says so when there are no findings or no report, and stays within its size', () => {
    expect(reviewSection({ report: { summary: '', findings: [] } })).toContain('No findings.');
    expect(reviewSection({ unavailable: 'timeout' })).toBe(
      '## Independent review\n\nReview: unavailable (timeout).',
    );
    const long = reviewSection({
      report: {
        summary: 'x',
        findings: Array.from({ length: 12 }, () => ({ ...finding, reason: 'r'.repeat(600) })),
      },
    });
    expect(long.length).toBeLessThanOrEqual(REVIEW_SECTION_CHARS);
    expect(long.endsWith('</details>')).toBe(true);
    const shown = long.split('\n- **blocking**').length - 1;
    expect(shown).toBeGreaterThan(0);
    expect(long).toContain(`\n- … and ${12 - shown} more findings\n`);
  });
});
