import {
  botUserMention,
  withoutAttribution,
} from '../../agent/src/contracts/slack-message-content.js';
import type { SlackThreadMessage } from '../../agent/src/contracts/slack-messages.js';

export type ReplyDecision =
  | { reply: true; reason: 'decider' | 'files_only'; probability?: number; failure?: undefined }
  | {
      reply: false;
      reason: 'decider' | 'empty';
      probability?: number;
      failure?: undefined;
    }
  | { reply: boolean; reason: 'decider_unavailable'; failure: string; probability?: undefined };

export interface ThreadMessage {
  author: 'assistant' | 'requester' | 'other';
  text: string;
}

export type ReplyDecider = (
  text: string,
  hasFiles: boolean,
  requester: boolean,
  recent?: ThreadMessage[],
) => Promise<ReplyDecision>;

export type ModelReplyDecider = (
  message: {
    text: string;
    hasFiles: boolean;
    requester: boolean;
    writerId: string;
    botUserId: string;
  },
  earlier: () => Promise<SlackThreadMessage[]>,
) => Promise<ReplyDecision>;

const MAX_TEXT = 2000;
const MAX_RECENT = 3;
const MAX_THREAD = 8;
const MAX_RECENT_TEXT = 500;
const AUTHOR = {
  assistant: 'the assistant',
  requester: 'the person who asked the assistant',
  other: 'another person',
};

function readable(text: string) {
  return withoutAttribution(text)
    .replace(/<@[UW][A-Z0-9]+\|([^>]+)>/g, '@$1')
    .replace(/<@[UW][A-Z0-9]+>/g, '@someone')
    .replace(/<!subteam\^[A-Z0-9]+\|([^>]+)>/g, '$1')
    .replace(/<!subteam\^[A-Z0-9]+>/g, '@group')
    .replace(/<!(channel|here|everyone)(\|[^>]*)?>/g, '@$1')
    .trim();
}

function withoutUnlabelledLinks(text: string) {
  return text.replace(
    /\(\s*<?https?:\/\/[^\s<>)|]*>?\s*\)|<https?:\/\/[^\s<>)|]*>|(?<![<\w])https?:\/\/[^\s<>)|]*/g,
    '',
  );
}

function head(text: string, max: number) {
  return text.slice(0, max).replace(/[\uD800-\uDBFF]$/, '');
}

function linkLabels(text: string) {
  return text
    .replace(/<https?:\/\/[^\s<>|]*\|([^>]+)>/g, '$1')
    .replace(/<(https?:\/\/[^\s<>|]*)>/g, '$1');
}

const INTRO = 'A Slack thread with an AI assistant that does work on request.';

function describe(message: string, requester: boolean, recent: ThreadMessage[]) {
  const who = requester ? 'The person who asked the assistant' : 'Someone in the thread';
  const history = recent
    .slice(-MAX_RECENT)
    .map((m) => ({ ...m, text: head(linkLabels(readable(m.text)), MAX_RECENT_TEXT) }))
    .filter((m) => m.text)
    .map((m) => `${AUTHOR[m.author]}: ${m.text}`);
  const text = head(message, MAX_TEXT);
  if (!history.length)
    return `${INTRO} ${who} wrote this new message${requester ? ' in the thread' : ''}, without mentioning the assistant:\n${text}`;
  return `${INTRO} Recent messages, oldest first:\n${history.join('\n')}\n\n${who} now wrote this new message, without mentioning the assistant:\n${text}`;
}

export const USER_MENTION = /<@([UW][A-Z0-9]+)(?:\|[^>]*)?>/g;
const GROUP_MENTION = /<!subteam\^[A-Z0-9]+(?:\|([^>]+))?>/g;
const LEADING_MENTION = new RegExp(`^\\s*(?:${USER_MENTION.source}|${GROUP_MENTION.source})`);

export function addressedElsewhere(text: string, botUserId: string, leading = false) {
  const lines = withoutAttribution(text).split('\n');
  const scope = leading
    ? (LEADING_MENTION.exec(lines[0] ?? '')?.[0] ?? '')
    : lines.filter((line) => !/^\s*&gt;/.test(line)).join('\n');
  const users = [...scope.matchAll(USER_MENTION)].map((mention) => mention[1]);
  return !users.includes(botUserId) && (users.length > 0 || scope.search(GROUP_MENTION) >= 0);
}

export function describeThread(
  message: string,
  writerId: string,
  botUserId: string,
  earlier: SlackThreadMessage[],
) {
  const names = new Map([[writerId, 'Writer']]);
  const shown = earlier.slice(-MAX_THREAD).map((m) => {
    if (m.own) return { who: 'Assistant', text: m.text };
    if (m.botName !== null || !m.userId) return { who: 'App', text: m.text };
    if (!names.has(m.userId))
      names.set(m.userId, `Colleague ${String.fromCharCode(64 + names.size)}`);
    return { who: names.get(m.userId)!, text: m.text };
  });
  const text = (raw: string, max: number) =>
    head(
      linkLabels(
        withoutAttribution(raw)
          .replace(botUserMention(botUserId), '@Assistant')
          .replace(USER_MENTION, (_, id: string) => `@${names.get(id) ?? 'someone-else'}`)
          .replace(GROUP_MENTION, (_, name?: string) => name ?? '@a-team')
          .replace(/<!(channel|here|everyone)(\|[^>]*)?>/g, '@$1')
          .trim(),
      ),
      max,
    );
  const lines = shown
    .map((m) => ({ who: m.who, text: text(m.text, MAX_RECENT_TEXT) }))
    .filter((m) => m.text)
    .map((m) => `[${m.who}] ${m.text}`);
  const history = lines.length
    ? `Thread, oldest first (the last ${lines.length} messages before the newest):\n${lines.join('\n')}`
    : 'The thread has no earlier messages to show.';
  return `${history}\n\nNewest message, from Writer:\n${text(message, MAX_TEXT)}`;
}

const TIMEOUT_MS = 5000;
const NEW_THREAD_TIMEOUT_MS = 2000;
const NEW_THREAD_RETRY_TIMEOUT_MS = 15000;

const QUESTION = {
  reply: {
    type: 'choice',
    criteria: {
      reply:
        'The message tells the assistant to do work (for example create or close a merge request, implement, fix, go ahead), asks a question, answers its question, or reports a problem or correction about its reply or work.',
      silent:
        'The message asks for nothing: thanks, acknowledgement, reaction, small talk or a remark, also praise of the assistant. Or it is addressed to another person.',
    },
  },
};

const NEW_THREAD_START = 120;

const NEW_THREAD_QUESTION = {
  reply: {
    type: 'choice',
    criteria: {
      reply:
        'A new alert, a problem report or a question: the start describes a problem or asks something. An alert status update stays silent even when it repeats a problem. Otherwise, reply to a request to the assistant or a report of a problem with its work.',
      silent:
        'A status update on an alert: the start names who acted on an alert, such as "X acknowledged alert", "System closed alert", "System added note" or "Escalation added responder". Also an announcement, greeting or thanks. A third-person remark about the assistant, including praise, is silent if it asks for nothing and reports no problem.',
    },
  },
};

type NewThreadVerdict =
  | { reply: boolean; reason: 'decider'; probability?: number; failure?: undefined }
  | { reply: true; reason: 'empty'; probability?: undefined; failure?: undefined }
  | { reply: true; reason: 'decider_unavailable'; failure: string; probability?: undefined };

type NewThreadDecision =
  | NewThreadVerdict
  | {
      reply?: undefined;
      reason: 'retrying';
      failure: string;
      probability?: undefined;
      retry: Promise<NewThreadVerdict>;
    };

type NewThreadDecider = (text: string, fromApp: boolean) => Promise<NewThreadDecision>;

type Choice =
  | { choice: 'reply' | 'silent'; probability?: number; failure?: undefined }
  | { choice?: undefined; probability?: undefined; failure: string };

function createDeciderClient(env: NodeJS.ProcessEnv) {
  const url = env.THREAD_REPLY_DECIDER_URL?.trim();
  if (!url) return null;
  const parsed = new URL(url);
  if (parsed.protocol !== 'https:' || parsed.username || parsed.password)
    throw new Error('THREAD_REPLY_DECIDER_URL must be an https URL without credentials');
  const model = env.THREAD_REPLY_DECIDER_MODEL?.trim();
  if (!model) throw new Error('THREAD_REPLY_DECIDER_MODEL required');
  const clientId = env.THREAD_REPLY_DECIDER_CLIENT_ID?.trim();
  return async (state: string, questions: typeof QUESTION, timeoutMs: number): Promise<Choice> => {
    let response: Response;
    try {
      response = await fetch(url, {
        method: 'POST',
        redirect: 'error',
        headers: {
          'content-type': 'application/json',
          ...(clientId ? { 'x-client-id': clientId } : {}),
        },
        body: JSON.stringify({ model, state, questions }),
        signal: AbortSignal.timeout(timeoutMs),
      });
    } catch (error) {
      return {
        failure: error instanceof Error && error.name === 'TimeoutError' ? 'timeout' : 'network',
      };
    }
    if (!response.ok) {
      void response.body?.cancel().catch(() => {});
      return { failure: `http_${response.status}` };
    }
    try {
      const body = (await response.json()) as {
        answers?: { reply?: { choice?: unknown; probabilities?: { reply?: unknown } } };
      } | null;
      const answer = body?.answers?.reply;
      const probability =
        typeof answer?.probabilities?.reply === 'number' ? answer.probabilities.reply : undefined;
      if (answer?.choice === 'reply' || answer?.choice === 'silent')
        return { choice: answer.choice, probability };
    } catch {
      return { failure: 'malformed' };
    }
    return { failure: 'malformed' };
  };
}

function withoutText(hasFiles: boolean, requester: boolean): ReplyDecision {
  return hasFiles && requester
    ? { reply: true, reason: 'files_only' }
    : { reply: false, reason: 'empty' };
}

export function createReplyDecider(env: NodeJS.ProcessEnv): ReplyDecider | null {
  const ask = createDeciderClient(env);
  if (!ask) return null;
  return async (text, hasFiles, requester, recent = []) => {
    const message = linkLabels(readable(text));
    if (!message) return withoutText(hasFiles, requester);
    const answer = await ask(describe(message, requester, recent), QUESTION, TIMEOUT_MS);
    if (answer.failure !== undefined)
      return { reply: requester, reason: 'decider_unavailable', failure: answer.failure };
    return { reply: answer.choice === 'reply', reason: 'decider', probability: answer.probability };
  };
}

export function createModelReplyDecider(
  env: NodeJS.ProcessEnv,
  ask: (thread: string) => Promise<unknown>,
): ModelReplyDecider | null {
  if (!env.THREAD_REPLY_MODEL?.trim()) return null;
  return async (message, earlier) => {
    if (!linkLabels(readable(message.text)))
      return withoutText(message.hasFiles, message.requester);
    let failure = 'history';
    try {
      const thread = describeThread(
        message.text,
        message.writerId,
        message.botUserId,
        await earlier(),
      );
      failure = 'agent';
      const answer = (await ask(thread)) as { verdict?: unknown } | null;
      return { reply: answer?.verdict === 'reply', reason: 'decider' };
    } catch {
      return { reply: false, reason: 'decider_unavailable', failure };
    }
  };
}

export function createModelNewThreadDecider(
  env: NodeJS.ProcessEnv,
  ask: (message: string, channel: { teamId: string; channelId: string }) => Promise<unknown>,
) {
  if (!env.THREAD_REPLY_MODEL?.trim()) return null;
  return async (
    text: string,
    files: number,
    channel: { teamId: string; channelId: string },
  ): Promise<ReplyDecision> => {
    const message = [
      head(linkLabels(readable(text)), MAX_TEXT),
      ...(files ? [`Attached files: ${files}`] : []),
    ]
      .filter(Boolean)
      .join('\n');
    if (!message) return { reply: false, reason: 'empty' };
    try {
      const answer = (await ask(message, channel)) as { verdict?: unknown } | null;
      return { reply: answer?.verdict === 'reply', reason: 'decider' };
    } catch {
      return { reply: false, reason: 'decider_unavailable', failure: 'agent' };
    }
  };
}

/** Fails open: a new thread starts unless the model answers `silent`, also after a failed retry. */
export function createNewThreadDecider(env: NodeJS.ProcessEnv): NewThreadDecider | null {
  const ask = createDeciderClient(env);
  if (!ask) return null;
  return async (text, fromApp) => {
    const start = head(
      withoutUnlabelledLinks(readable(text)).replace(/\s+/g, ' ').trim(),
      NEW_THREAD_START,
    );
    if (!start) return { reply: true, reason: 'empty' };
    const state = `${fromApp ? 'An app' : 'A person'} posted a new message in a Slack channel. It starts with: ${start}`;
    const decide = async (timeoutMs: number): Promise<NewThreadVerdict> => {
      const answer = await ask(state, NEW_THREAD_QUESTION, timeoutMs);
      if (answer.failure !== undefined)
        return { reply: true, reason: 'decider_unavailable', failure: answer.failure };
      return {
        reply: answer.choice === 'reply',
        reason: 'decider',
        probability: answer.probability,
      };
    };
    const verdict = await decide(NEW_THREAD_TIMEOUT_MS);
    if (verdict.reason !== 'decider_unavailable') return verdict;
    return {
      reason: 'retrying',
      failure: verdict.failure,
      retry: decide(NEW_THREAD_RETRY_TIMEOUT_MS),
    };
  };
}
