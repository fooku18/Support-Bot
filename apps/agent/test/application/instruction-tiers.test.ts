import { describe, expect, it } from 'vitest';
import { composeInstructions } from '../../src/application/instruction-tiers.js';

describe('composeInstructions', () => {
  it('sends the fixed rules alone when no tier is set', () => {
    expect(composeInstructions('Rules.', { workspace: null, channel: null, memory: '' })).toBe(
      'Rules.',
    );
  });

  it('labels each tier in order: workspace, channel, memory', () => {
    const memory = JSON.stringify([{ id: 'm1', text: 'Deploys run on Tuesdays.' }]);
    expect(
      composeInstructions('Rules.', {
        workspace: 'About the company.',
        channel: 'About the team.',
        memory,
      }),
    ).toBe(
      [
        'Rules.',
        '<workspace_instructions>\nAbout the company.\n</workspace_instructions>',
        '<channel_instructions>\nAbout the team.\n</channel_instructions>',
        `<channel_memory>\n${memory}\n</channel_memory>`,
      ].join('\n\n'),
    );
  });

  it('sends only the workspace prompt when the channel has none', () => {
    expect(
      composeInstructions('Rules.', { workspace: 'About the company.', channel: null, memory: '' }),
    ).toBe('Rules.\n\n<workspace_instructions>\nAbout the company.\n</workspace_instructions>');
  });

  it('sends only the channel prompt when the workspace has none', () => {
    expect(
      composeInstructions('Rules.', { workspace: null, channel: ' About the team. ', memory: ' ' }),
    ).toBe('Rules.\n\n<channel_instructions>\nAbout the team.\n</channel_instructions>');
  });
});
