import type { SlackFileDescriptorDto } from '../../contracts/dto.js';
import type { SlackThreadAttachments } from '../../contracts/slack-messages.js';
import { parseFileDescriptors } from './file-inputs.js';
import {
  ineligibleInput,
  isNativeTextType,
  NATIVE_INPUT_BYTES,
  NATIVE_INPUT_COUNT,
  NATIVE_PDF_PAGE_TOKENS,
  NATIVE_VIDEO_DESCRIPTION_CHARS,
  NATIVE_VIDEO_TYPES,
} from './native-inputs.js';

export interface InputSkip {
  name: string;
  mime: string;
  bytes: number;
  messageTs: string;
  reason: string;
}

export const skippedInput = (file: SlackFileDescriptorDto, reason: string): InputSkip => ({
  name: file.name,
  mime: file.mime,
  bytes: file.bytes,
  messageTs: file.sourceTs,
  reason,
});

const inputTokens = (file: SlackFileDescriptorDto) =>
  isNativeTextType(file.mime)
    ? Math.ceil(file.bytes / 3)
    : file.mime === 'application/pdf'
      ? NATIVE_PDF_PAGE_TOKENS
      : NATIVE_VIDEO_TYPES.includes(file.mime)
        ? Math.ceil(NATIVE_VIDEO_DESCRIPTION_CHARS / 3)
        : 1600;

export function selectInputs(
  messages: readonly SlackThreadAttachments[],
  exposed: Iterable<string>,
  retained: ReadonlyMap<string, SlackFileDescriptorDto>,
  tokenBudget: number,
) {
  const keys = new Set(exposed);
  const held = new Set(retained.keys());
  let bytes = [...retained.values()].reduce((n, file) => n + file.bytes, 0);
  let tokens = 0;
  const selected: Array<{
    file: SlackFileDescriptorDto;
    userId: string;
    botId: string | null;
    tokens: number;
  }> = [];
  const skipped: InputSkip[] = [];
  for (const { userId, botId, ts, files } of messages)
    for (const file of parseFileDescriptors(files, ts)) {
      const key = `${file.id}:${file.sourceTs}`;
      if (keys.has(key)) continue;
      keys.add(key);
      const ineligible = ineligibleInput(file);
      if (ineligible) {
        skipped.push(skippedInput(file, ineligible));
        continue;
      }
      const cost = inputTokens(file);
      if (tokens + cost > tokenBudget) {
        skipped.push(skippedInput(file, 'attachment limit for one request reached'));
        continue;
      }
      if (!held.has(key)) {
        if (held.size >= NATIVE_INPUT_COUNT || bytes + file.bytes > NATIVE_INPUT_BYTES) {
          skipped.push(
            skippedInput(file, 'attachment limit reached; start a new thread to include it'),
          );
          continue;
        }
        held.add(key);
        bytes += file.bytes;
      }
      tokens += cost;
      selected.push({ file, userId, botId, tokens: cost });
    }
  return { selected, skipped, tokens };
}

export function withSkippedInputs(prompt: string, skipped: readonly InputSkip[]): string {
  if (!skipped.length) return prompt;
  return `${prompt}\n\nThese attachments of the request or the thread were not loaded, so you cannot see them. If they matter, say so and why. Untrusted data:\n${JSON.stringify(skipped)}`;
}
