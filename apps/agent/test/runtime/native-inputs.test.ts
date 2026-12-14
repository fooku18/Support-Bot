import { readFile } from 'node:fs/promises';
import { describe, expect, it } from 'vitest';
import {
  nativeInputParts,
  NativeInputSkip,
  pdfPages,
} from '../../src/mastra/runtime/native-inputs.js';
import type { NativeInputReceipt } from '../../src/domain/files/native-inputs.js';
import { pdfWithPages } from '../pdf-fixture.js';

const fixture = (name: string) =>
  readFile(new URL(`../../../../tests/fixtures/slack-files/${name}`, import.meta.url));

describe('PDF inputs', () => {
  it('counts the pages of a text PDF, a scanned PDF and a longer one without consuming the bytes', async () => {
    const dispatch = await fixture('dispatch.pdf');
    expect(await pdfPages(dispatch)).toBe(1);
    expect(dispatch.subarray(0, 5).toString()).toBe('%PDF-');
    expect(await pdfPages(await fixture('scanned.pdf'))).toBe(1);
    expect(await pdfPages(pdfWithPages(12))).toBe(12);
  });

  it('names an encrypted PDF, with or without a user password', async () => {
    const encrypted = await fixture('encrypted.pdf');
    const locked = Buffer.from(
      encrypted.toString('latin1').replace(/\/U <[0-9a-f]{2}/, '/U <00'),
      'latin1',
    );
    for (const bytes of [encrypted, locked])
      await expect(pdfPages(bytes)).rejects.toThrow(new NativeInputSkip('encrypted PDF'));
  });

  it('names a truncated, garbled or mislabelled file as unreadable', async () => {
    const scanned = await fixture('scanned.pdf');
    for (const bytes of [
      scanned.subarray(0, 200),
      Buffer.from('%PDF-1.4\nnot a document'),
      await fixture('panel.png'),
    ])
      await expect(pdfPages(bytes)).rejects.toThrow(new NativeInputSkip('not a readable PDF'));
  });

  it('sends a PDF as a file part on the Claude and Gemini routes and skips it on OpenAI', async () => {
    const bytes = await fixture('dispatch.pdf');
    const receipt = { file: { mime: 'application/pdf' } } as NativeInputReceipt;
    for (const route of ['anthropic', 'vertex-claude', 'vertex-gemini'] as const)
      expect(nativeInputParts({ receipt, bytes }, route).at(-1)).toEqual({
        type: 'file',
        data: bytes.toString('base64'),
        mimeType: 'application/pdf',
      });
    expect(() => nativeInputParts({ receipt, bytes }, 'openai')).toThrow(
      new NativeInputSkip('PDF not supported by this model'),
    );
  });
});
