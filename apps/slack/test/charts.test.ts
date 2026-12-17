import { describe, expect, it, vi } from 'vitest';
import type { WebClient } from '@slack/web-api';
import {
  CHART_NOT_SHOWN,
  chartBlock,
  replyParts,
  verbatimFence,
} from '../../agent/src/domain/delivery/slack-charts.js';
import { postMessage, replyBlocks } from '../src/slackclient.js';
import { flattenOwnAnswer } from '../../agent/src/contracts/slack-message-content.js';

const hours = ['00', '01', '02'];
const line = {
  type: 'line',
  title: 'PDP requests per hour (M)',
  categories: hours,
  series: [
    { name: 'Today', values: [3.6, 3.8, 4.1] },
    { name: 'Yesterday', values: [3.1, 3.2, -0.5] },
  ],
  x_label: 'Hour (UTC)',
  y_label: 'Requests (M)',
};
const fence = (spec: unknown) => ['```chart', JSON.stringify(spec), '```'].join('\n');

describe('chart blocks', () => {
  it('turns a line chart into a data_visualization block with one point per category', () => {
    expect(chartBlock(JSON.stringify(line))).toEqual({
      type: 'data_visualization',
      title: 'PDP requests per hour (M)',
      chart: {
        type: 'line',
        series: [
          {
            name: 'Today',
            data: [
              { label: '00', value: 3.6 },
              { label: '01', value: 3.8 },
              { label: '02', value: 4.1 },
            ],
          },
          {
            name: 'Yesterday',
            data: [
              { label: '00', value: 3.1 },
              { label: '01', value: 3.2 },
              { label: '02', value: -0.5 },
            ],
          },
        ],
        axis_config: { categories: hours, x_label: 'Hour (UTC)', y_label: 'Requests (M)' },
      },
    });
  });

  it('turns a pie into segments', () => {
    expect(
      chartBlock(
        JSON.stringify({
          type: 'pie',
          title: 'Share of requests',
          categories: ['DE', 'PL'],
          series: [{ name: 'Requests', values: [30.4, 6.3] }],
        }),
      ),
    ).toEqual({
      type: 'data_visualization',
      title: 'Share of requests',
      chart: {
        type: 'pie',
        segments: [
          { label: 'DE', value: 30.4 },
          { label: 'PL', value: 6.3 },
        ],
      },
    });
  });

  it.each([
    ['invalid JSON', '{"type":'],
    ['an unknown type', JSON.stringify({ ...line, type: 'scatter' })],
    ['a long title', JSON.stringify({ ...line, title: 'x'.repeat(51) })],
    ['a long category', JSON.stringify({ ...line, categories: ['x'.repeat(21), '01', '02'] })],
    ['duplicate categories', JSON.stringify({ ...line, categories: ['00', '00', '02'] })],
    [
      '21 categories',
      JSON.stringify({
        ...line,
        categories: Array.from({ length: 21 }, (_, i) => String(i)),
        series: [{ name: 'Today', values: Array.from({ length: 21 }, () => 1) }],
      }),
    ],
    [
      '13 series',
      JSON.stringify({
        ...line,
        series: Array.from({ length: 13 }, (_, i) => ({ name: `S${i}`, values: [1, 2, 3] })),
      }),
    ],
    ['a missing value', JSON.stringify({ ...line, series: [{ name: 'Today', values: [1, 2] }] })],
    [
      'a null value',
      JSON.stringify({ ...line, series: [{ name: 'Today', values: [1, null, 3] }] }),
    ],
    [
      'duplicate series names',
      JSON.stringify({
        ...line,
        series: [
          { name: 'Today', values: [1, 2, 3] },
          { name: 'Today', values: [1, 2, 3] },
        ],
      }),
    ],
    ['a long axis label', JSON.stringify({ ...line, y_label: 'y'.repeat(51) })],
    [
      'a pie with a zero value',
      JSON.stringify({
        type: 'pie',
        title: 'Share',
        categories: ['DE', 'PL'],
        series: [{ name: 'Requests', values: [1, 0] }],
      }),
    ],
    [
      'a pie with two series',
      JSON.stringify({
        type: 'pie',
        title: 'Share',
        categories: ['DE'],
        series: [
          { name: 'A', values: [1] },
          { name: 'B', values: [1] },
        ],
      }),
    ],
  ])('rejects %s', (_, source) => {
    expect(chartBlock(source)).toBeNull();
  });
});

describe('reply parts', () => {
  it('places each chart where its fence was, between Markdown blocks', () => {
    const text = `Traffic is up.\n\n${fence(line)}\n\nDE is flat.`;
    expect(replyBlocks(text, 'Done')).toEqual([
      { type: 'markdown', text: 'Traffic is up.' },
      chartBlock(JSON.stringify(line)),
      { type: 'markdown', text: 'DE is flat.' },
      { type: 'context', elements: [{ type: 'mrkdwn', text: 'Done' }] },
    ]);
  });

  it('keeps an answer without charts as one Markdown block', () => {
    const text = 'Plain answer.\n\n```js\nconst x = 1;\n```';
    expect(replyBlocks(text)).toEqual([{ type: 'markdown', text }]);
  });

  it('replaces an invalid chart and every chart after the second with a note', () => {
    const text = [fence(line), fence({ ...line, type: 'radar' }), fence(line), fence(line)].join(
      '\n\n',
    );
    const parts = replyParts(text);
    expect(parts.map((p) => (p.kind === 'chart' ? 'chart' : p.text))).toEqual([
      'chart',
      CHART_NOT_SHOWN,
      'chart',
      CHART_NOT_SHOWN,
    ]);
  });

  it('leaves a chart fence inside another code block as text', () => {
    const text = ['Example:', '````markdown', fence(line), '````', 'Done.'].join('\n');
    expect(replyBlocks(text)).toEqual([{ type: 'markdown', text }]);
  });

  it('leaves an unclosed chart fence as text', () => {
    const text = `Start.\n\n\`\`\`chart\n${JSON.stringify(line)}`;
    expect(replyBlocks(text)).toEqual([{ type: 'markdown', text }]);
  });

  it('keeps the indentation of the text after a chart', () => {
    expect(replyBlocks(`${fence(line)}\n\n    indented code`)[1]).toEqual({
      type: 'markdown',
      text: '    indented code',
    });
  });

  it('shows a verbatim fence character for character, fences and mentions inside it too', () => {
    const exact = 'Run:\n```sh\nnpm ci <@U0PERSON>\n```\nand ````x```` | a | b |\n|---|---|';
    const text = `**Post this?**\n${verbatimFence(exact)}\nPress *Post*.`;
    const verbatim = {
      type: 'rich_text',
      elements: [{ type: 'rich_text_preformatted', elements: [{ type: 'text', text: exact }] }],
    };
    expect(replyBlocks(text)).toEqual([
      { type: 'markdown', text: '**Post this?**' },
      verbatim,
      { type: 'markdown', text: 'Press *Post*.' },
    ]);
    expect(replyBlocks(verbatimFence('plain'))).toEqual([
      {
        type: 'rich_text',
        elements: [{ type: 'rich_text_preformatted', elements: [{ type: 'text', text: 'plain' }] }],
      },
    ]);
    // Another info string, or a tilde fence, stays Markdown.
    expect(replyBlocks('```verbatimx\na\n```')).toEqual([
      { type: 'markdown', text: '```verbatimx\na\n```' },
    ]);
    expect(replyBlocks('~~~verbatim\na\n~~~')).toEqual([
      { type: 'markdown', text: '~~~verbatim\na\n~~~' },
    ]);
  });

  it('reads a posted chart back as its title', () => {
    const text = `Traffic is up.\n\n${fence(line)}`;
    expect(flattenOwnAnswer({ text: 'Traffic is up.', blocks: replyBlocks(text) })).toBe(
      'Traffic is up.\n[Chart: PDP requests per hour (M)]',
    );
  });
});

describe('posting charts', () => {
  const delivery = { operationId: 'out-chart', revision: 1, answer: true };
  const text = `Traffic is up.\n\n${fence(line)}`;

  it('names the chart in the notification text instead of its JSON', async () => {
    const post = vi.fn(async (_args: unknown) => ({ ok: true, message: { ts: '1.1' } }));
    const webClient = { chat: { postMessage: post } } as unknown as WebClient;
    await postMessage(
      { webClient, botUserId: 'UBOT' },
      { channel: 'C1', thread_ts: '1.0', text, delivery },
    );
    expect(post).toHaveBeenCalledOnce();
    expect(post.mock.calls[0]?.[0]).toMatchObject({
      text: 'Traffic is up.\n\n[Chart: PDP requests per hour (M)]',
    });
  });

  it('never puts chart JSON into the notification text, even when no chart is valid', async () => {
    const post = vi.fn(async (_args: unknown) => ({ ok: true, message: { ts: '1.1' } }));
    const webClient = { chat: { postMessage: post } } as unknown as WebClient;
    await postMessage(
      { webClient, botUserId: 'UBOT' },
      {
        channel: 'C1',
        thread_ts: '1.0',
        text: `Traffic is up.\n\n${fence({ ...line, type: 'radar' })}`,
        delivery,
      },
    );
    expect(post.mock.calls[0]?.[0]).toMatchObject({
      text: `Traffic is up.\n\n${CHART_NOT_SHOWN}`,
    });
  });

  it('posts once more without charts when Slack rejects the blocks', async () => {
    const post = vi
      .fn()
      .mockRejectedValueOnce(
        Object.assign(new Error('invalid_blocks'), { data: { error: 'invalid_blocks' } }),
      )
      .mockResolvedValueOnce({ ok: true, message: { ts: '1.2' } });
    const webClient = { chat: { postMessage: post } } as unknown as WebClient;
    const result = await postMessage(
      { webClient, botUserId: 'UBOT' },
      { channel: 'C1', thread_ts: '1.0', text, delivery },
    );
    expect(result.ts).toBe('1.2');
    expect(post).toHaveBeenCalledTimes(2);
    expect(post.mock.calls[1]?.[0]).toMatchObject({
      text: `Traffic is up.\n\n${CHART_NOT_SHOWN}`,
      blocks: [{ type: 'markdown', text: `Traffic is up.\n\n${CHART_NOT_SHOWN}` }],
    });
  });

  it('keeps the Create MR button on the post without charts', async () => {
    const post = vi
      .fn()
      .mockRejectedValueOnce(
        Object.assign(new Error('invalid_blocks'), { data: { error: 'invalid_blocks' } }),
      )
      .mockResolvedValueOnce({ ok: true, message: { ts: '1.2' } });
    const webClient = { chat: { postMessage: post } } as unknown as WebClient;
    await postMessage(
      { webClient, botUserId: 'UBOT' },
      {
        channel: 'C1',
        thread_ts: '1.0',
        text,
        feedbackRunId: 'run-1',
        createChangeRunId: 'run-1',
        delivery,
      },
    );
    const buttons = post.mock.calls.map(([args]) => args.blocks.at(-1));
    expect(buttons[0].elements[0]).toMatchObject({ action_id: 'create_change', value: 'run-1' });
    expect(buttons[1]).toEqual(buttons[0]);
  });

  it('never posts again for other failures or answers without charts', async () => {
    for (const [answer, error] of [
      [text, 'not_in_channel'],
      ['No chart.', 'invalid_blocks'],
    ] as const) {
      const post = vi.fn(async () => {
        throw Object.assign(new Error(error), { data: { error } });
      });
      const webClient = { chat: { postMessage: post } } as unknown as WebClient;
      await expect(
        postMessage(
          { webClient, botUserId: 'UBOT' },
          { channel: 'C1', thread_ts: '1.0', text: answer, delivery },
        ),
      ).rejects.toMatchObject({ failure: { kind: 'definite' } });
      expect(post).toHaveBeenCalledOnce();
    }
  });
});

describe('Markdown tables', () => {
  const table = '| Service | State |\n| --- | --- |\n| API | Ready |';
  const fallback = 'Service, State\n- API, Ready';
  const rows = [
    ['Service', 'State'],
    ['API', 'Ready'],
  ].map((row) => row.map((text) => ({ type: 'raw_text', text })));
  const block = {
    type: 'table',
    column_settings: [{ is_wrapped: true }, { is_wrapped: true }],
    rows,
  };

  it('renders a table alone, and several tables around a chart in order', () => {
    expect(replyBlocks(table)).toEqual([block]);
    expect(replyBlocks([table, fence(line), table].join('\n'))).toEqual([
      block,
      chartBlock(JSON.stringify(line)),
      { type: 'markdown', text: fallback },
    ]);
  });

  it('keeps totals in the same table across body dividers', () => {
    const text = [
      '| Item | Count |',
      '| --- | --- |',
      '| A | 1 |',
      '| B | 2 |',
      '|---|---|',
      '|:---|---:|',
      '| **Total** | 3 |',
    ].join('\n');
    expect(replyBlocks(text)).toMatchObject([
      {
        type: 'table',
        rows: [
          [{ text: 'Item' }, { text: 'Count' }],
          [{ text: 'A' }, { text: '1' }],
          [{ text: 'B' }, { text: '2' }],
          [{ elements: [{ elements: [{ text: 'Total', style: { bold: true } }] }] }, { text: '3' }],
        ],
      },
    ]);
  });

  it('keeps single-dash placeholders as data', () => {
    expect(replyBlocks(table + '\n| - | - |')).toEqual([
      {
        ...block,
        rows: [
          ...rows,
          [
            { type: 'raw_text', text: '-' },
            { type: 'raw_text', text: '-' },
          ],
        ],
      },
    ]);
  });

  it('preserves fenced examples verbatim alongside a rendered table', () => {
    const example = '~~~~md\n' + table + '\n~~~~';
    expect(replyBlocks(example + '\n' + table)).toEqual([
      { type: 'markdown', text: example },
      block,
    ]);
  });

  it('uses a readable list when row, column or message cell-text limits are exceeded', () => {
    const wide = Array.from({ length: 21 }, (_, i) => 'c' + i);
    for (const text of [
      table + '\n| API | Ready |'.repeat(99),
      [wide, wide.map(() => '---'), wide].map((row) => row.join('|')).join('\n'),
      table.replace('Ready', 'x'.repeat(10000)),
    ]) {
      expect(replyBlocks(text)).toEqual([
        { type: 'markdown', text: expect.stringContaining('\n- ') },
      ]);
    }
    const large = table.replace('Ready', 'x'.repeat(5500));
    expect(replyBlocks(large + '\n\n' + large)).toMatchObject([
      { type: 'table' },
      { type: 'markdown' },
    ]);
  });

  it('pads short rows with empty rich text and folds overflow into the final cell, including pipes in code', () => {
    const text =
      table + '\n| Jobs |\n| Worker | Paused | overflow |\n| Shell | `ps aux | grep node` |';
    expect(replyBlocks(text)).toEqual([
      {
        ...block,
        rows: [
          ...rows,
          [
            { type: 'raw_text', text: 'Jobs' },
            { type: 'rich_text', elements: [] },
          ],
          [
            { type: 'raw_text', text: 'Worker' },
            { type: 'raw_text', text: 'Paused | overflow' },
          ],
          [
            { type: 'raw_text', text: 'Shell' },
            {
              type: 'rich_text',
              elements: [
                {
                  type: 'rich_text_section',
                  elements: [{ type: 'text', text: 'ps aux | grep node', style: { code: true } }],
                },
              ],
            },
          ],
        ],
      },
    ]);
  });

  it.each([
    ['`ps aux | grep node`', 'ps aux | grep node'],
    ['``echo `cmd` | cat``', 'echo `cmd` | cat'],
  ])('keeps %s in the first column', (span, code) => {
    const [part] = replyParts(table + '\n| ' + span + ' | Lists node processes |');
    expect(part?.kind === 'table' && part.block.rows.at(-1)).toEqual([
      {
        type: 'rich_text',
        elements: [
          {
            type: 'rich_text_section',
            elements: [{ type: 'text', text: code, style: { code: true } }],
          },
        ],
      },
      { type: 'raw_text', text: 'Lists node processes' },
    ]);
  });

  it.each(['a || b', '^(foo|bar)$'])('preserves the original pipes in code: %s', (code) => {
    const text = table + '\n| Example | `' + code + '` |';
    const [part] = replyParts(text);
    expect(part?.kind === 'table' && part.block.rows.at(-1)?.[1]).toEqual({
      type: 'rich_text',
      elements: [
        {
          type: 'rich_text_section',
          elements: [{ type: 'text', text: code, style: { code: true } }],
        },
      ],
    });
  });

  it('keeps the compact source when the list is the same size or larger', () => {
    const equalLength = 'A|B|C\n-|-|-\n1|2|3';
    expect(replyParts(equalLength)).toMatchObject([{ kind: 'table', text: equalLength }]);
    const source = ['A|B|C', '-|-|-', ...Array(1998).fill('1|2|3')].join('\n');
    expect(source).toHaveLength(11999);
    expect(replyBlocks(source)).toEqual([{ type: 'markdown', text: source }]);
  });

  it('keeps neighbouring text and a compact demoted table within the original reply length', () => {
    const source = ['Before', 'A|B|C', '-|-|-', ...Array(1996).fill('1|2|3'), 'After'].join('\n');
    expect(source).toHaveLength(12000);
    expect(replyBlocks(source)).toEqual([{ type: 'markdown', text: source }]);
  });

  it('counts missing cells in the list length and keeps them in a shorter list', () => {
    const compact = 'A|B|C\n-|-|-\n|1|\n|2|\n|3|';
    const spacious = '| A | B | C |\n| --- | --- | --- |\n| 1 |';
    expect(replyParts(compact)).toMatchObject([{ kind: 'table', text: compact }]);
    expect(replyParts(spacious)).toMatchObject([{ kind: 'table', text: 'A, B, C\n- 1, , ' }]);
  });

  it('renders links, bold and inline code in rich cells and retains the content in history', () => {
    const formatted = table.replace('API', '**API** uses `GET` ([docs](https://x.y))');
    const elements = [
      { type: 'text', text: 'API', style: { bold: true } },
      { type: 'text', text: ' uses ' },
      { type: 'text', text: 'GET', style: { code: true } },
      { type: 'text', text: ' (' },
      { type: 'link', text: 'docs', url: 'https://x.y' },
      { type: 'text', text: ')' },
    ];
    const blocks = replyBlocks(formatted);
    expect(blocks).toEqual([
      {
        ...block,
        rows: [
          rows[0],
          [{ type: 'rich_text', elements: [{ type: 'rich_text_section', elements }] }, rows[1]![1]],
        ],
      },
    ]);
    expect(flattenOwnAnswer({ blocks })).toContain('API uses GET');
  });

  it('keeps non-table pipes and four-space-indented code byte identical', () => {
    for (const text of [
      '\n  a | b  \r\n',
      table
        .split('\n')
        .map((line) => '    ' + line)
        .join('\n'),
    ]) {
      expect(replyBlocks(text)).toEqual([{ type: 'markdown', text }]);
    }
  });

  it('keeps escaped pipes inside a single cell', () => {
    expect(replyBlocks(table.replace('API', 'API\\|Worker'))).toEqual([
      { ...block, rows: [rows[0], [{ type: 'raw_text', text: 'API|Worker' }, rows[1]![1]]] },
    ]);
  });

  it('renders exactly 100 rows, 20 columns and 10,000 cell characters', () => {
    const row = Array(20).fill('12345').join('|');
    const text = [row, Array(20).fill('---').join('|'), ...Array(99).fill(row)].join('\n');
    const parts = replyParts(text);
    expect(parts).toHaveLength(1);
    expect(parts[0]?.kind === 'table' && parts[0].block.rows).toHaveLength(100);
  });

  it('keeps the native slot for a fitting table after an oversized table', () => {
    const oversized = table.replace('Ready', 'x'.repeat(10000));
    expect(replyBlocks(oversized + '\n\n' + table)).toMatchObject([{ type: 'markdown' }, block]);
  });

  it.each(['team__shop__api', '2 ** 3 ** 4', '*italics* and ~~strike~~'])(
    'keeps literal cell text %s',
    (value) => {
      expect(replyBlocks(table.replace('API', value))).toEqual([
        { ...block, rows: [rows[0], [{ type: 'raw_text', text: value }, rows[1]![1]]] },
      ]);
    },
  );

  it('renders a link within bold text', () => {
    expect(replyBlocks(table.replace('API', '**See [MR !12](https://g.l/x)**'))).toMatchObject([
      {
        ...block,
        rows: [
          rows[0],
          [
            {
              type: 'rich_text',
              elements: [
                {
                  type: 'rich_text_section',
                  elements: [
                    { type: 'text', text: 'See ', style: { bold: true } },
                    { type: 'link', text: 'MR !12', url: 'https://g.l/x', style: { bold: true } },
                  ],
                },
              ],
            },
            rows[1]![1],
          ],
        ],
      },
    ]);
  });

  it('renders an HTML line break within a cell', () => {
    expect(replyBlocks(table.replace('API', 'API<br>Jobs'))).toEqual([
      { ...block, rows: [rows[0], [{ type: 'raw_text', text: 'API\nJobs' }, rows[1]![1]]] },
    ]);
  });

  it('keeps table data in subsequent thread context', () => {
    expect(flattenOwnAnswer({ blocks: replyBlocks('Summary\n' + table) })).toContain('Ready');
  });

  it.each([
    { error: 'invalid_blocks', chart: false },
    { error: 'invalid_blocks', chart: true },
    { error: 'invalid_attachments', chart: false },
  ])('retries $error with the table list and footer (chart $chart)', async ({ error, chart }) => {
    const post = vi
      .fn()
      .mockRejectedValueOnce({ data: { error } })
      .mockResolvedValueOnce({ ok: true });
    await postMessage(
      { webClient: { chat: { postMessage: post } } as unknown as WebClient, botUserId: 'UBOT' },
      {
        text: chart ? table + '\n' + fence(line) : table,
        footer: 'Done',
        channel: 'C1',
        thread_ts: '1.0',
        delivery: { operationId: 'table', revision: 1, answer: true },
      },
    );
    expect(post.mock.calls[0]?.[0].text).toContain(fallback);
    expect(post.mock.calls[1]?.[0].blocks).toEqual([
      { type: 'markdown', text: chart ? fallback + '\n\n' + CHART_NOT_SHOWN : fallback },
      { type: 'context', elements: [{ type: 'mrkdwn', text: 'Done' }] },
    ]);
  });
});
