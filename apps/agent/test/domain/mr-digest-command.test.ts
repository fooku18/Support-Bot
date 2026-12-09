/**
 * The opt-in phrases of comment digests (`contracts/mr-digest-command.ts`):
 * `@<bot> watch !<iid>` and `@<bot> stop watching`, also with `!<iid>`, on the
 * first line, nothing else.
 */
import { describe, expect, it } from 'vitest';
import { parseMrDigestCommand } from '../../src/contracts/mr-digest-command.js';

const BOT = 'UBOT00001';
const parse = (text: string) => parseMrDigestCommand(text, BOT);

describe('parseMrDigestCommand', () => {
  it.each([
    ['<@UBOT00001> watch !12', { kind: 'watch', mrIid: 12 }],
    ['<@UBOT00001|bot> watch !12', { kind: 'watch', mrIid: 12 }],
    ['  <@UBOT00001>   Watch   !7  ', { kind: 'watch', mrIid: 7 }],
    ['\n<@UBOT00001> watch !7\n\n', { kind: 'watch', mrIid: 7 }],
    ['<@UBOT00001> watch !7 *Sent using* <@U0CLAUDE1|Claude>', { kind: 'watch', mrIid: 7 }],
    ['<@UBOT00001> watch !7\nSent using <@U0CLAUDE1>', { kind: 'watch', mrIid: 7 }],
    ['<@UBOT00001> stop watching', { kind: 'stop' }],
    ['<@UBOT00001> STOP  Watching', { kind: 'stop' }],
    ['<@UBOT00001> stop watching !12', { kind: 'stop', mrIid: 12 }],
    ['<@UBOT00001|bot>  Stop  Watching  !7  ', { kind: 'stop', mrIid: 7 }],
    ['<@UBOT00001> stop watching !7 *Sent using* <@U0CLAUDE1|Claude>', { kind: 'stop', mrIid: 7 }],
    ['<@UBOT00001> stop watching\n*Sent using* <@W0CLAUDE1|Claude>', { kind: 'stop' }],
  ])('reads %j', (text, command) => {
    expect(parse(text)).toEqual(command);
  });

  it.each([
    'watch !12',
    '<@UOTHER001> watch !12',
    '<@UBOT00001>watch !12',
    '<@UBOT00001> watch 12',
    '<@UBOT00001> watch !0',
    '<@UBOT00001> watch !12 please',
    '<@UBOT00001> please watch !12',
    '<@UBOT00001> watch group/app!12',
    '<@UBOT00001> watch !12\nand fix the typo',
    '<@UBOT00001> stop',
    '<@UBOT00001> stop watching it',
    '<@UBOT00001> stop watching 12',
    '<@UBOT00001> stop watching!12',
    '<@UBOT00001> stop watching !0',
    '<@UBOT00001> stop watching !12 please',
    '<@UBOT00001> stop watching !12 !13',
    '<@UBOT00001> stop watching !12\nand fix the typo',
    '&lt;@UBOT00001&gt; watch !12',
    '',
  ])('leaves %j an ordinary request', (text) => {
    expect(parse(text)).toBeNull();
  });

  it('reads commands with extra whitespace, however long', () => {
    const sent = '*Sent using* <@U0CLAUDE1|Claude>';
    for (const gap of [' \t  ', ' '.repeat(39_000)]) {
      const watch = { kind: 'watch', mrIid: 7 };
      expect(parse(`${gap}<@UBOT00001>${gap}watch${gap}!7${gap}`)).toEqual(watch);
      expect(parse(`<@UBOT00001> watch !7${gap}${sent}`)).toEqual(watch);
      expect(parse(`<@UBOT00001> stop${gap}watching${gap}${sent}`)).toEqual({ kind: 'stop' });
      expect(parse(`<@UBOT00001> stop${gap}watching${gap}!7${gap}${sent}`)).toEqual({
        kind: 'stop',
        mrIid: 7,
      });
      expect(parse(`<@UBOT00001> watch !7${gap}please`)).toBeNull();
      expect(parse(`<@UBOT00001> stop${gap}watching${gap}!7${gap}please`)).toBeNull();
    }
  });

  it('matches only the named bot', () => {
    expect(parseMrDigestCommand('<@UBOT00001> watch !1', 'UBOT0000')).toBeNull();
    expect(parseMrDigestCommand('<@U.*> watch !1', 'U.*')).toBeNull();
  });
});
