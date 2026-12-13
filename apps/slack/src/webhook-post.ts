import { SLACK_MARKDOWN_CHARS } from './generated/long-answer.js';
import { mrkdwnEscape as mrkdwn, postMessage, type SlackDeps } from './slackclient.js';

const BROADCASTS =
  /<!(?:here|channel|everyone)(?:\|[^>]*)?>|(?<![\w@])@(?=(?:here|channel|everyone)\b)/gi;

const FOOTERS = { webhook: '⚡ Webhook', schedule: '⏰ Schedule' } as const;

export function postWebhookMessage(
  slack: SlackDeps,
  value: {
    channel: string;
    userId: string;
    kind: keyof typeof FOOTERS;
    name: string;
    text: string;
    deliveryId: string;
  },
) {
  let text = value.text;
  for (let previous = ''; previous !== text;) {
    previous = text;
    text = text.replace(BROADCASTS, '');
  }
  text = text.trim().slice(0, SLACK_MARKDOWN_CHARS);
  if (!text) throw new Error('webhook post empty');
  return postMessage(slack, {
    channel: value.channel,
    text,
    footer: `${FOOTERS[value.kind]} *${mrkdwn(value.name)}* · added by <@${value.userId}>`,
    delivery: { operationId: `${value.kind}:${value.deliveryId}`, revision: 1, answer: false },
  });
}
