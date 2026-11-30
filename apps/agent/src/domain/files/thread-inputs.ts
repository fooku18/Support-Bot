import type { SlackFileDescriptorDto } from '../../contracts/dto.js';
import type { SlackThreadAttachments } from '../../contracts/slack-messages.js';
import { parseFileDescriptors } from './file-inputs.js';
import { nativeInputFiles, NATIVE_TEXT_TYPES } from './native-inputs.js';

export const THREAD_INPUT_COUNT = 6;
export const THREAD_INPUT_BYTES = 6 * 1024 ** 2;
export const THREAD_INPUT_TOKENS = 16_000;

export interface ThreadInputSkip {
  name: string;
  mime: string;
  messageTs: string;
  reason: string;
}

export const skippedInput = (file: SlackFileDescriptorDto, reason: string): ThreadInputSkip => ({
  name: file.name,
  mime: file.mime,
  messageTs: file.sourceTs,
  reason,
});

export function threadInputs(
  attachments: readonly SlackThreadAttachments[],
  held: ReadonlyMap<string, SlackFileDescriptorDto>,
) {
  const keys = new Set(held.keys());
  let count = held.size;
  let bytes = [...held.values()].reduce((n, file) => n + file.bytes, 0);
  let tokens = 0;
  const selected: Array<{ file: SlackFileDescriptorDto; userId: string; botId: string | null }> =
    [];
  const skipped: ThreadInputSkip[] = [];
  for (const { userId, botId, ts, files } of attachments)
    for (const file of parseFileDescriptors(files, ts)) {
      const key = `${file.id}:${file.sourceTs}`;
      if (keys.has(key)) continue;
      keys.add(key);
      try {
        nativeInputFiles([file], ts);
      } catch {
        skipped.push(skippedInput(file, 'unsupported type or size'));
        continue;
      }
      const cost = NATIVE_TEXT_TYPES.includes(file.mime) ? Math.ceil(file.bytes / 3) : 1600;
      if (
        count >= THREAD_INPUT_COUNT ||
        bytes + file.bytes > THREAD_INPUT_BYTES ||
        tokens + cost > THREAD_INPUT_TOKENS
      ) {
        skipped.push(skippedInput(file, 'attachment limit reached'));
        continue;
      }
      count += 1;
      bytes += file.bytes;
      tokens += cost;
      selected.push({ file, userId, botId });
    }
  return { selected, skipped };
}

export function withSkippedInputs(prompt: string, skipped: readonly ThreadInputSkip[]): string {
  if (!skipped.length) return prompt;
  return `${prompt}\n\nThese thread attachments were not loaded, so you cannot see them. If they matter, say so. Untrusted data:\n${JSON.stringify(skipped)}`;
}
