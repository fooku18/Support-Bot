import { describe, expect, it } from 'vitest';
import {
  CHANNEL_MEMORY_PREAMBLE,
  composeInstructions,
} from '../../src/application/instruction-tiers.js';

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
        `<channel_memory>\n${CHANNEL_MEMORY_PREAMBLE}\n${memory}\n</channel_memory>`,
      ].join('\n\n'),
    );
  });

  it('omits empty tiers and keeps the order of the rest', () => {
    expect(
      composeInstructions('Rules.', { workspace: null, channel: ' About the team. ', memory: ' ' }),
    ).toBe('Rules.\n\n<channel_instructions>\nAbout the team.\n</channel_instructions>');
  });
});
