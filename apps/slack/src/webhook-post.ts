import { SLACK_MARKDOWN_CHARS } from './generated/long-answer.js';
import { postMessage, type SlackDeps } from './slackclient.js';

const BROADCASTS =
  /<!(?:here|channel|everyone)(?:\|[^>]*)?>|(?<![\w@])@(?=(?:here|channel|everyone)\b)/gi;

const mrkdwn = (text: string) =>
  text.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;');

export function postWebhookMessage(
  slack: SlackDeps,
  value: { channel: string; userId: string; name: string; text: string; deliveryId: string },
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
    footer: `⚡ Webhook *${mrkdwn(value.name)}* · added by <@${value.userId}>`,
    delivery: { operationId: `webhook:${value.deliveryId}`, revision: 1, answer: false },
  });
}
