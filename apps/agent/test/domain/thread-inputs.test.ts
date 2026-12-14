import { describe, expect, it } from 'vitest';
import { selectInputs, withSkippedInputs } from '../../src/domain/files/thread-inputs.js';
import {
  ineligibleInput,
  NATIVE_IMAGE_BYTES,
  NATIVE_INPUT_BYTES,
  NATIVE_INPUT_COUNT,
  NATIVE_PDF_PAGE_TOKENS,
  NATIVE_VIDEO_BYTES,
  NATIVE_VIDEO_TYPES,
  nativeInputDescriptors,
  nativeInputFiles,
} from '../../src/domain/files/native-inputs.js';
import type { SlackFileDescriptorDto } from '../../src/contracts/dto.js';

const file = (id: string, mime = 'image/png', bytes = 1000, sourceTs = '1.1') => ({
  id,
  sourceTs,
  name: `${id}.bin`,
  mime,
  bytes,
  revision: 'a'.repeat(64),
  hosted: true,
});
const message = (ts: string, ...files: object[]) => ({ userId: 'U2', botId: null, ts, files });
const tokens = 16_000;
const xlsx = 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet';
const none = new Map<string, SlackFileDescriptorDto>();
const held = (...files: SlackFileDescriptorDto[]) =>
  new Map(files.map((f) => [`${f.id}:${f.sourceTs}`, f]));

describe('input eligibility', () => {
  it('accepts text formats, PDFs and images within their caps and names the reason otherwise', () => {
    for (const mime of [
      'text/plain',
      'text/csv',
      'text/html',
      'application/json',
      'application/xml',
      'application/yaml',
      'application/x-yaml',
      'application/pdf',
      'image/png',
    ])
      expect(ineligibleInput(file('F1', mime))).toBeNull();
    expect(ineligibleInput(file('F1', xlsx))).toBe('unsupported type');
    expect(ineligibleInput({ ...file('F1'), hosted: false })).toBe('not a file stored in Slack');
    expect(ineligibleInput(file('F1', 'text/csv', 0))).toBe('empty file');
    expect(ineligibleInput(file('F1', 'image/png', NATIVE_IMAGE_BYTES + 1))).toBe('file too large');
    expect(ineligibleInput(file('F1', 'image/png', NATIVE_IMAGE_BYTES))).toBeNull();
    expect(ineligibleInput(file('F1', 'text/plain', NATIVE_INPUT_BYTES))).toBeNull();
    expect(ineligibleInput(file('F1', 'application/pdf', NATIVE_INPUT_BYTES))).toBeNull();
    expect(ineligibleInput(file('F1', 'application/pdf', NATIVE_INPUT_BYTES + 1))).toBe(
      'file too large',
    );
  });

  it('accepts MP4, QuickTime and WebM videos up to 15 MB', () => {
    for (const mime of NATIVE_VIDEO_TYPES) {
      expect(ineligibleInput(file('F1', mime, NATIVE_VIDEO_BYTES))).toBeNull();
      expect(ineligibleInput(file('F1', mime, NATIVE_VIDEO_BYTES + 1))).toBe('file too large');
    }
    expect(NATIVE_VIDEO_BYTES).toBe(15_000_000);
    expect(ineligibleInput(file('F1', 'video/x-msvideo'))).toBe('unsupported type');
  });

  it('refuses only malformed descriptors and keeps ineligible ones for the run to skip', () => {
    expect(
      nativeInputDescriptors([file('F1', xlsx), { ...file('F2'), hosted: false }], '1.1'),
    ).toHaveLength(2);
    for (const bad of [
      { ...file('F1'), sourceTs: '2.2' },
      { ...file('F1'), id: 'https://example.com' },
      { ...file('F1'), revision: 'x' },
      { ...file('F1'), name: 'a/b' },
      { ...file('F1'), bytes: 1.5 },
      { ...file('F1'), mime: 7 },
    ])
      expect(() => nativeInputDescriptors([bad], '1.1')).toThrow('native_input_invalid');
    expect(() => nativeInputDescriptors([file('F1'), file('F1')], '1.1')).toThrow();
    expect(() => nativeInputDescriptors({}, '1.1')).toThrow();
  });

  it('keeps the strict check of the input transport within the task limits', () => {
    expect(nativeInputFiles([file('F1', 'application/json', NATIVE_INPUT_BYTES)], '1.1')).toEqual([
      file('F1', 'application/json', NATIVE_INPUT_BYTES),
    ]);
    for (const files of [
      [file('F1', xlsx)],
      [{ ...file('F1'), hosted: false }],
      [
        file('F1', 'text/plain', NATIVE_INPUT_BYTES / 2 + 1),
        file('F2', 'text/plain', NATIVE_INPUT_BYTES / 2),
      ],
      Array.from({ length: NATIVE_INPUT_COUNT + 1 }, (_, i) => file(`F${i}`)),
    ])
      expect(() => nativeInputFiles(files, '1.1')).toThrow('native_input_');
  });
});

describe('input selection', () => {
  it('takes the request first, then thread files in order, and names the ones it leaves out', () => {
    const { selected, skipped } = selectInputs(
      [
        message('1.4', file('F0', 'application/json', 300, '1.4'), file('F9', xlsx)),
        message('1.1', file('F1'), file('F2', 'audio/mpeg')),
        message('1.3', file('F3', 'text/plain', 3 * tokens + 3)),
        message('1.2', file('F4', 'text/csv', 300)),
      ],
      [],
      none,
      tokens,
    );
    expect(selected.map((s) => [s.file.id, s.file.sourceTs, s.userId])).toEqual([
      ['F0', '1.4', 'U2'],
      ['F1', '1.1', 'U2'],
      ['F4', '1.2', 'U2'],
    ]);
    expect(skipped).toEqual([
      {
        name: 'F9.bin',
        mime: xlsx,
        bytes: 1000,
        messageTs: '1.4',
        reason: 'unsupported type',
      },
      {
        name: 'F2.bin',
        mime: 'audio/mpeg',
        bytes: 1000,
        messageTs: '1.1',
        reason: 'unsupported type',
      },
      {
        name: 'F3.bin',
        mime: 'text/plain',
        bytes: 3 * tokens + 3,
        messageTs: '1.3',
        reason: 'attachment limit for one request reached',
      },
    ]);
  });

  it('counts tokens over the request files too, a third of the text bytes or a flat cost per image', () => {
    const { selected, skipped } = selectInputs(
      [
        message('1.2', file('F1', 'text/plain', 3 * (tokens - 1600))),
        message('1.1', file('F2'), file('F3', 'text/plain', 3)),
      ],
      [],
      none,
      tokens,
    );
    expect(selected.map((s) => s.file.id)).toEqual(['F1', 'F2']);
    expect(skipped.map((s) => s.name)).toEqual(['F3.bin']);
  });

  it('budgets a PDF at one page before download and reports the tokens it selected', () => {
    const {
      selected,
      skipped,
      tokens: used,
    } = selectInputs(
      [
        message('1.2', file('F1', 'application/pdf', NATIVE_INPUT_BYTES / 2)),
        message('1.1', file('F2', 'application/pdf'), file('F3')),
      ],
      [],
      none,
      2 * NATIVE_PDF_PAGE_TOKENS + 1000,
    );
    expect(selected.map((s) => s.file.id)).toEqual(['F1', 'F2']);
    expect(skipped.map((s) => [s.name, s.reason])).toEqual([
      ['F3.bin', 'attachment limit for one request reached'],
    ]);
    expect(used).toBe(2 * NATIVE_PDF_PAGE_TOKENS);
  });

  it('reserves a video at its longest description, 4,000 tokens, and counts its bytes', () => {
    const video = file('F1', 'video/mp4', NATIVE_VIDEO_BYTES);
    const {
      selected,
      skipped,
      tokens: used,
    } = selectInputs(
      [
        message('1.2', video),
        message('1.1', file('F2', 'video/webm'), file('F3', 'text/plain', 3 * 7000)),
      ],
      [],
      none,
      8000,
    );
    expect(selected.map((s) => [s.file.id, s.tokens])).toEqual([
      ['F1', 4000],
      ['F2', 4000],
    ]);
    expect(used).toBe(8000);
    expect(skipped.map((s) => [s.name, s.reason])).toEqual([
      ['F3.bin', 'attachment limit for one request reached'],
    ]);
    const full = selectInputs(
      [message('1.1', file('F4', 'video/quicktime', NATIVE_INPUT_BYTES - NATIVE_VIDEO_BYTES + 1))],
      [],
      held(video),
      tokens,
    );
    expect(full.skipped.map((s) => s.reason)).toEqual([
      'attachment limit reached; start a new thread to include it',
    ]);
  });

  it('skips files the conversation already holds and stops at the files the task can hold', () => {
    const task = Array.from({ length: NATIVE_INPUT_COUNT - 2 }, (_, i) => file(`FH${i}`));
    const files = ['F0', 'F1', 'F2', 'F3'].map((id) => file(id));
    const { selected, skipped } = selectInputs(
      [message('1.1', ...files)],
      ['F0:1.1'],
      held(...task, files[0]!),
      tokens,
    );
    expect(selected.map((s) => s.file.id)).toEqual(['F1']);
    expect(skipped).toEqual(
      ['F2', 'F3'].map((id) => ({
        name: `${id}.bin`,
        mime: 'image/png',
        bytes: 1000,
        messageTs: '1.1',
        reason: 'attachment limit reached; start a new thread to include it',
      })),
    );
  });

  it('keeps a restarted conversation within the bytes of every file the task holds', () => {
    const earlier = file('FOLD', 'text/plain', NATIVE_INPUT_BYTES - 1000);
    const { selected, skipped } = selectInputs(
      [message('1.1', earlier, file('FNEW', 'image/png', 1001))],
      [],
      held(earlier),
      NATIVE_INPUT_BYTES,
    );
    expect(selected.map((s) => s.file.id)).toEqual(['FOLD']);
    expect(skipped.map((s) => [s.name, s.reason])).toEqual([
      ['FNEW.bin', 'attachment limit reached; start a new thread to include it'],
    ]);
  });

  it('adds a note only when something was left out', () => {
    expect(withSkippedInputs('q', [])).toBe('q');
    expect(
      withSkippedInputs('q', [
        { name: 'a', mime: 'video/mp4', bytes: 1, messageTs: '1.1', reason: 'r' },
      ]),
    ).toContain('"name":"a"');
  });
});
