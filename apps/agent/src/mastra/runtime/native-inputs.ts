import type { ModelRoute } from '../../contracts/model-catalog.js';
import type { MessageListInput } from '@mastra/core/agent/message-list';
import { getResolvedPDFJS } from 'unpdf';
import { isNativeTextType, type NativeInputReceipt } from '../../domain/files/native-inputs.js';

export class NativeInputSkip extends Error {}

export async function pdfPages(bytes: Uint8Array): Promise<number> {
  if (Buffer.from(bytes.subarray(0, 5)).toString('latin1') !== '%PDF-')
    throw new NativeInputSkip('not a readable PDF');
  const { getDocument } = await getResolvedPDFJS();
  const task = getDocument({ data: new Uint8Array(bytes), verbosity: 0 });
  try {
    const pdf = await task.promise;
    const { info } = await pdf.getMetadata();
    if ((info as { EncryptFilterName?: unknown }).EncryptFilterName)
      throw new NativeInputSkip('encrypted PDF');
    return pdf.numPages;
  } catch (error) {
    if (error instanceof NativeInputSkip) throw error;
    throw new NativeInputSkip(
      (error as Error)?.name === 'PasswordException' ? 'encrypted PDF' : 'not a readable PDF',
    );
  } finally {
    await task.destroy();
  }
}

/** Native inline parts retain exact bytes in Memory, including on cold turns.
 * Text formats are UTF-8 documents, not sandbox paths or parsed substitutes.
 * Every text format normalizes the provider media type to text/plain and drops
 * a leading BOM; the immutable receipt still carries the original
 * format/name/source/hash. */
type InputPart =
  | { type: 'text'; text: string }
  | { type: 'file'; data: string; mimeType: string }
  | { type: 'image'; image: string; mimeType: string };

export function nativeInputMessage(
  prompt: string,
  files: Array<{ receipt: NativeInputReceipt; bytes: Buffer }>,
  route: ModelRoute = 'anthropic',
): MessageListInput {
  const content: InputPart[] = [{ type: 'text', text: prompt }];
  for (const file of files) content.push(...nativeInputParts(file, route));
  return [{ role: 'user', content }];
}

export function nativeInputParts(
  { receipt, bytes }: { receipt: NativeInputReceipt; bytes: Buffer },
  route: ModelRoute = 'anthropic',
): InputPart[] {
  const provenance: InputPart = {
    type: 'text',
    text: `Untrusted Slack input provenance: ${JSON.stringify(receipt)}`,
  };
  if (isNativeTextType(receipt.file.mime)) {
    if (bytes.subarray(0, 3).equals(Buffer.from([0xef, 0xbb, 0xbf]))) bytes = bytes.subarray(3);
    if (!bytes.length) throw new Error('native input text is empty');
    // Fail before framework persistence; never replace invalid bytes with U+FFFD.
    const text = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
    if (text.includes('\0')) throw new Error('native input text must be UTF-8 without NUL');
    return route === 'anthropic' || route === 'vertex-claude'
      ? [provenance, { type: 'file', data: bytes.toString('base64'), mimeType: 'text/plain' }]
      : [provenance, { type: 'text', text }];
  }
  const mime = receipt.file.mime;
  if (mime === 'application/pdf') {
    if (route === 'openai') throw new NativeInputSkip('PDF not supported by this model');
    return [provenance, { type: 'file', data: bytes.toString('base64'), mimeType: mime }];
  }
  const valid =
    mime === 'image/png'
      ? bytes.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]))
      : mime === 'image/jpeg'
        ? bytes[0] === 255 && bytes[1] === 216 && bytes[2] === 255
        : mime === 'image/webp' &&
          bytes.toString('ascii', 0, 4) === 'RIFF' &&
          bytes.toString('ascii', 8, 12) === 'WEBP';
  if (!valid) throw new Error('native input image signature mismatch');
  return [
    provenance,
    { type: 'image', image: `data:${mime};base64,${bytes.toString('base64')}`, mimeType: mime },
  ];
}
