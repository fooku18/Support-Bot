import { describe, expect, it } from 'vitest';
import { parseFileDescriptors } from '../../src/domain/files/file-inputs.js';
import type { SlackFileDescriptorDto } from '../../src/contracts/dto.js';
const file = (id: string): SlackFileDescriptorDto => ({
  id,
  sourceTs: '1.1',
  name: 'fixture',
  mime: 'text/plain',
  bytes: 100,
  revision: 'rev',
  hosted: true,
});
describe('attachment inventory', () => {
  it('stores only safe descriptors, never download URLs or arbitrary IDs', () => {
    const parsed = parseFileDescriptors(
      [{ ...file('F1'), name: '../a\n', url_private: 'secret' }],
      '1.1',
    );
    expect(JSON.stringify(parsed)).not.toContain('secret');
    expect(parsed[0]?.name).toBe('.._a_');
    expect(() => parseFileDescriptors([{ id: 'https://evil.test' }], '1.1')).toThrow();
  });
});
