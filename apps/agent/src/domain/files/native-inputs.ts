import type { IntakeRequest, SlackFileDescriptorDto } from '../../contracts/dto.js';
import type { MessageAuthor } from '../../contracts/message-author.js';
import { FILE_INVENTORY_LIMIT } from './file-inputs.js';

/** Native answer input contract. No URL, credential, output or sandbox handle. */
export type NativeInputIdentity = Pick<
  IntakeRequest,
  'installationId' | 'teamId' | 'channelId' | 'rootTs' | 'messageTs' | 'userId' | 'authorBotId'
> & { messageAuthor?: MessageAuthor };
export interface NativeInputReceipt {
  identity: NativeInputIdentity;
  file: SlackFileDescriptorDto;
  sha256: string;
}
export const NATIVE_INPUT_VERSION = 'answer-inputs@1';
export const NATIVE_INPUT_COUNT = 20;
export const NATIVE_INPUT_BYTES = 20_000_000;
export const NATIVE_IMAGE_BYTES = 3_500_000;
export const NATIVE_IMAGE_TYPES = ['image/png', 'image/jpeg', 'image/webp'];
export const NATIVE_PDF_PAGE_TOKENS = 3000;
export const NATIVE_VIDEO_BYTES = 15_000_000;
export const NATIVE_VIDEO_TYPES = ['video/mp4', 'video/quicktime', 'video/webm'];
export const NATIVE_VIDEO_DESCRIPTION_CHARS = 12_000;

export const isNativeTextType = (mime: string) =>
  mime.startsWith('text/') ||
  ['application/json', 'application/xml', 'application/yaml', 'application/x-yaml'].includes(mime);

export const nativeInputBytes = (mime: string) =>
  isNativeTextType(mime) || mime === 'application/pdf'
    ? NATIVE_INPUT_BYTES
    : NATIVE_IMAGE_TYPES.includes(mime)
      ? NATIVE_IMAGE_BYTES
      : NATIVE_VIDEO_TYPES.includes(mime)
        ? NATIVE_VIDEO_BYTES
        : 0;

export function ineligibleInput(file: SlackFileDescriptorDto): string | null {
  const limit = nativeInputBytes(file.mime);
  if (!limit) return 'unsupported type';
  if (!file.hosted) return 'not a file stored in Slack';
  if (file.bytes <= 0) return 'empty file';
  if (file.bytes > limit) return 'file too large';
  return null;
}

/** Reconstruct the public descriptors; event URL/token/extra fields never cross
 * this boundary. A malformed descriptor refuses the whole request. */
export function nativeInputDescriptors(
  value: unknown,
  messageTs: string,
): SlackFileDescriptorDto[] {
  if (value === undefined) return [];
  if (!Array.isArray(value) || value.length > FILE_INVENTORY_LIMIT)
    throw new Error('native_input_count_limit');
  const seen = new Set<string>();
  return value.map((raw) => {
    if (!raw || typeof raw !== 'object') throw new Error('native_input_invalid');
    const f = raw as SlackFileDescriptorDto;
    if (
      typeof f.id !== 'string' ||
      !/^F[A-Z0-9]{1,40}$/.test(f.id) ||
      f.sourceTs !== messageTs ||
      !/^[0-9]+\.[0-9]+$/.test(f.sourceTs) ||
      typeof f.revision !== 'string' ||
      !/^[a-f0-9]{64}$/.test(f.revision) ||
      typeof f.hosted !== 'boolean' ||
      typeof f.mime !== 'string' ||
      f.mime.length > 100 ||
      !Number.isSafeInteger(f.bytes) ||
      typeof f.name !== 'string' ||
      f.name.length > 160 ||
      /[\p{Cc}/\\]/u.test(f.name) ||
      seen.has(f.id)
    )
      throw new Error('native_input_invalid');
    seen.add(f.id);
    return {
      id: f.id,
      sourceTs: f.sourceTs,
      name: f.name,
      mime: f.mime,
      bytes: f.bytes,
      revision: f.revision,
      hosted: f.hosted,
    };
  });
}

export function nativeInputFiles(value: unknown, messageTs: string): SlackFileDescriptorDto[] {
  const files = nativeInputDescriptors(value, messageTs);
  if (files.length > NATIVE_INPUT_COUNT) throw new Error('native_input_count_limit');
  let total = 0;
  for (const file of files)
    if (ineligibleInput(file) || (total += file.bytes) > NATIVE_INPUT_BYTES)
      throw new Error('native_input_invalid_or_over_bounds');
  return files;
}
