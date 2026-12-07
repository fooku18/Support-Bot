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

const APP_ATTRIBUTION = /\*?Sent using\*?\s*<@[UW][A-Z0-9]+(\|[^>]*)?>/gi;
const MAX_TEXT = 2000;
const MAX_RECENT = 3;
const MAX_RECENT_TEXT = 500;
const AUTHOR = {
  assistant: 'the assistant',
  requester: 'the person who asked the assistant',
  other: 'another person',
};

export function withoutAttribution(text: string) {
  return text.replace(APP_ATTRIBUTION, '').trim();
}

function readable(text: string) {
  return text
    .replace(APP_ATTRIBUTION, '')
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

const TIMEOUT_MS = 5000;
const NEW_THREAD_TIMEOUT_MS = 2000;
const NEW_THREAD_RETRY_TIMEOUT_MS = 15000;

const QUESTION = {
  reply: {
    type: 'choice',
    criteria: {
      reply:
        'The person wants the assistant to do something, also about its earlier reply or work, gives feedback on that reply or work such as a correction, a problem found in it or something missing, answers its question, or asks it a new question, so the assistant should reply. A request to the assistant or a report of a problem with its work takes precedence over a remark.',
      silent:
        'Thanks, acknowledgement, reaction, small talk, a remark, or a message meant for other people, such as a reply or question to another participant, so the assistant should stay silent. A third-person remark about the assistant, including praise, is silent if it asks for nothing and reports no problem.',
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

export function createReplyDecider(env: NodeJS.ProcessEnv): ReplyDecider | null {
  const ask = createDeciderClient(env);
  if (!ask) return null;
  return async (text, hasFiles, requester, recent = []) => {
    const message = linkLabels(readable(text));
    if (!message)
      return hasFiles && requester
        ? { reply: true, reason: 'files_only' }
        : { reply: false, reason: 'empty' };
    const answer = await ask(describe(message, requester, recent), QUESTION, TIMEOUT_MS);
    if (answer.failure !== undefined)
      return { reply: requester, reason: 'decider_unavailable', failure: answer.failure };
    return { reply: answer.choice === 'reply', reason: 'decider', probability: answer.probability };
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
