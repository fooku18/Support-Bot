import { describe, expect, it } from 'vitest';
import {
  THREAD_INPUT_COUNT,
  threadInputs,
  withSkippedInputs,
} from '../../src/domain/files/thread-inputs.js';
import type { SlackFileDescriptorDto } from '../../src/contracts/dto.js';

const file = (id: string, mime = 'image/png', bytes = 1000) => ({
  id,
  name: `${id}.bin`,
  mime,
  bytes,
  revision: 'a'.repeat(64),
  hosted: true,
});
const message = (ts: string, ...files: object[]) => ({ userId: 'U2', botId: null, ts, files });
const tokens = 16_000;
const held = (...ids: string[]) =>
  new Map<string, SlackFileDescriptorDto>(
    ids.map((id) => [`${id}:1.1`, { ...file(id), sourceTs: '1.1' }]),
  );

describe('thread inputs', () => {
  it('takes supported files in order and names the ones it leaves out', () => {
    const { selected, skipped } = threadInputs(
      [
        message('1.1', file('F1'), file('F2', 'video/mp4')),
        message('1.3', file('F3', 'text/plain', 3 * tokens + 3)),
        message('1.2', file('F4', 'text/csv', 300)),
      ],
      held(),
      tokens,
    );
    expect(selected.map((s) => [s.file.id, s.file.sourceTs, s.userId])).toEqual([
      ['F1', '1.1', 'U2'],
      ['F4', '1.2', 'U2'],
    ]);
    expect(skipped).toEqual([
      { name: 'F2.bin', mime: 'video/mp4', messageTs: '1.1', reason: 'unsupported type or size' },
      { name: 'F3.bin', mime: 'text/plain', messageTs: '1.3', reason: 'attachment limit reached' },
    ]);
  });

  it('skips files the conversation already holds and stops at the thread file count', () => {
    const files = Array.from({ length: THREAD_INPUT_COUNT + 1 }, (_, i) => file(`F${i}`));
    const { selected, skipped } = threadInputs(
      [message('1.1', ...files)],
      held('F0', 'FX'),
      tokens,
    );
    expect(selected.map((s) => s.file.id)).toEqual(['F1', 'F2', 'F3', 'F4']);
    expect(skipped.map((s) => s.name)).toEqual(['F5.bin', 'F6.bin']);
  });

  it('adds a note only when something was left out', () => {
    expect(withSkippedInputs('q', [])).toBe('q');
    expect(
      withSkippedInputs('q', [{ name: 'a', mime: 'video/mp4', messageTs: '1.1', reason: 'r' }]),
    ).toContain('"name":"a"');
  });
});
