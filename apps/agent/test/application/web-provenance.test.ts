import { describe, expect, it } from 'vitest';
import { humanUrlKeys, webUrlKey } from '../../src/application/web-access.js';
import { peopleTexts, personLinkTexts } from '../../src/application/web-provenance.js';
import { changeEventId } from '../../src/domain/sandbox/change.js';
import { followupEventId } from '../../src/domain/followup.js';
import { handoffEventId, routeEventId } from '../../src/domain/sandbox/plan.js';

const RUN = '00000000-0000-4000-8000-000000000001';
const MODEL_URL = 'https://example.com/model-chosen?leak=c2VjcmV0';
const PERSON_URL = 'https://example.org/person';
const linked = (texts: string[]) => humanUrlKeys(texts);

describe('links a person sent, by the run input', () => {
  it('counts the requester’s own request, also a retry of it and a trusted bot sender’s', () => {
    const request = `Read <${PERSON_URL}>`;
    for (const accepted of [
      { eventId: 'msg:C0123456789:1794740000.000100' },
      // A retry of a stopped answer: the stopped request's message after a fixed prefix.
      { eventId: 'msg:C0123456789:1794740000.000200' },
    ])
      expect(
        linked(personLinkTexts({ accepted, generated: false, input: { prompt: request } })),
      ).toEqual([webUrlKey(PERSON_URL)]);
  });

  it('never counts a prompt assembled from model output', () => {
    const prompt = `Retry the stopped request as a fresh run. Use the thread and confirmed receipts for context.\n\nThe fix is described at ${MODEL_URL}`;
    for (const [name, accepted, generated] of [
      ['Create MR', { eventId: changeEventId(RUN), changeOf: RUN }, false],
      // A stopped Create MR run, retried: a plain message event that keeps `changeOf`.
      ['Create MR retry', { eventId: 'msg:C0123456789:1794740000.000300', changeOf: RUN }, false],
      ['hand-off', { eventId: handoffEventId(RUN) }, false],
      ['route', { eventId: routeEventId(RUN) }, false],
      ['follow-up', { eventId: followupEventId(RUN) }, false],
      ['re-answer', { eventId: 'msg:C0123456789:1794740000.000400', reanswerOf: RUN }, false],
      ['GitLab mention or CI repair', { eventId: 'ci-fix:group__project:1' }, true],
    ] as const)
      expect(linked(personLinkTexts({ accepted, generated, input: { prompt } })), name).toEqual([]);
  });

  it('counts an answer to a question only as a free-text reply, never a button’s option', () => {
    const accepted = { eventId: 'msg:C0123456789:1794740000.000500' };
    // A latched run asked with options; the option the person pressed carries a URL.
    const option = `Use the guide at ${MODEL_URL}`;
    for (const via of ['button', undefined] as const)
      expect(
        linked(
          personLinkTexts({
            accepted,
            generated: false,
            input: { answer: option, toolCallId: 'ask-1', via } as never,
          }),
        ),
      ).not.toContain(webUrlKey(MODEL_URL));
    expect(
      linked(
        personLinkTexts({
          accepted,
          generated: false,
          input: { answer: `Use <${PERSON_URL}>`, via: 'reply' },
        }),
      ),
    ).toEqual([webUrlKey(PERSON_URL)]);
  });

  it('decodes a raw plan reply’s Slack entities once, and no other text again', () => {
    const accepted = { eventId: 'msg:C0123456789:1794740000.000550' };
    const reply = (answer: string, planReply?: boolean) =>
      linked(
        personLinkTexts({
          accepted,
          generated: false,
          input: { answer, via: 'reply' },
          ...(planReply ? { planReply } : {}),
        }),
      );
    // A plan reply arrives as Slack's raw `event.text`: `&amp;` stands for `&`.
    expect(reply('Change it, see <https://example.org/a?b=1&amp;c=2>', true)).toEqual([
      webUrlKey('https://example.org/a?b=1&c=2'),
    ]);
    // Every other answer arrives decoded: a typed `&amp;` stays as it is.
    expect(reply('See <https://example.org/a?b=1&amp;c=2>')).toEqual([
      webUrlKey('https://example.org/a?b=1&amp;c=2'),
    ]);
  });

  it('counts the thread’s people, never a bot’s, an app’s or this app’s own posts', () => {
    const message = (fields: object, text: string) => ({
      ts: '1794740000.000600',
      text,
      ...fields,
    });
    expect(
      peopleTexts([
        message({ userId: 'U0123456789' }, 'person'),
        message({ userId: 'U0123456789', botName: 'A trusted bot' }, 'bot'),
        message({ botName: 'An app' }, 'app'),
        message({ userId: 'U0123456789', own: true }, 'own'),
      ] as never),
    ).toEqual(['person']);
  });
});
