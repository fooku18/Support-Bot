/** GENERATED from apps/agent/src/domain/files/file-inputs.ts; run npm run generate:protocol. */
import type { SlackFileDescriptorDto } from './protocol.js';

export const FILE_INVENTORY_LIMIT = 200;
export function parseFileDescriptors(value: unknown, sourceTs: string): SlackFileDescriptorDto[] {
  if (value === undefined) return [];
  if (!Array.isArray(value) || value.length > FILE_INVENTORY_LIMIT)
    throw new Error('file inventory exceeds 200 entries');
  return value.map((raw) => {
    if (!raw || typeof raw !== 'object') throw new Error('invalid file descriptor');
    const file = raw as Record<string, unknown>;
    if (typeof file.id !== 'string' || !/^F[A-Z0-9]+$/.test(file.id))
      throw new Error('invalid Slack file ID');
    return {
      id: file.id,
      sourceTs,
      name:
        typeof file.name === 'string'
          ? file.name.replace(/[\p{Cc}/\\]/gu, '_').slice(0, 160)
          : 'attachment',
      mime: typeof file.mime === 'string' ? file.mime.slice(0, 100) : 'application/octet-stream',
      bytes: typeof file.bytes === 'number' && Number.isSafeInteger(file.bytes) ? file.bytes : 0,
      revision: typeof file.revision === 'string' ? file.revision.slice(0, 200) : '',
      hosted: file.hosted === true,
    };
  });
}
