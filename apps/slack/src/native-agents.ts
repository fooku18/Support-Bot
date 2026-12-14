import { decideMention, type BotIdentity, type MentionEvent } from './intake.js';
import { postMessage, type QuestionChoices, type SlackDeps } from './slackclient.js';
import { fileDescriptors } from './file-descriptors.js';
import { longAnswerMessage, type AnswerFileReceipt } from './generated/long-answer.js';
import { botUserMention, flattenMessageContent } from './generated/slack-message-content.js';

const PROFILE_LOOKUP_MS = 2000;

export class NativeAgentRefusal extends Error {
  constructor(
    readonly operation: string,
    readonly code: string,
    status: number,
  ) {
    super(`Native agent ${operation} refused (${status} ${code})`);
  }
}

/** Ordinary thread messages reuse mention identity validation, but never start
 * an unrelated thread or process the message copy of an explicit mention. */
export function nativeThreadReply(event: MentionEvent, identity: BotIdentity): MentionEvent | null {
  if (
    event.type !== 'message' ||
    !event.thread_ts ||
    event.thread_ts === event.ts ||
    (event.subtype && !['file_share', 'bot_message', 'thread_broadcast'].includes(event.subtype))
  )
    return null;
  return unmentionedRequest(event, identity);
}

export function nativeNewThread(event: MentionEvent, identity: BotIdentity): MentionEvent | null {
  if (
    event.type !== 'message' ||
    (event.thread_ts !== undefined && event.thread_ts !== event.ts) ||
    (event.subtype && !['file_share', 'bot_message'].includes(event.subtype))
  )
    return null;
  return unmentionedRequest(event, identity);
}

function unmentionedRequest(event: MentionEvent, identity: BotIdentity): MentionEvent | null {
  const normalized = { ...event, type: 'app_mention' };
  const decision = decideMention(normalized, identity);
  if (
    decision.kind !== 'accept' ||
    botUserMention(identity.botUserId).test(
      flattenMessageContent(withoutForwards(event), Infinity),
    ) ||
    // Reserved channel commands require a direct mention. Never turn an
    // unmentioned command or typo into an automatic model request.
    /^\s*!/.test(decision.request.canonicalText)
  )
    return null;
  return normalized;
}

/** A mention inside a forwarded message never raises an `app_mention`. */
function withoutForwards(event: MentionEvent): MentionEvent {
  if (!Array.isArray(event.attachments)) return event;
  return {
    ...event,
    attachments: event.attachments.filter(
      (attachment: { is_share?: unknown } | null) => attachment?.is_share !== true,
    ),
  };
}

/** Native agent transport for the authenticated Slack receiver. */
export function createNativeAgentAdapter(options: {
  baseUrl: string;
  token: string;
  identity: BotIdentity;
  slack: SlackDeps;
}) {
  async function call(operation: string, body: unknown) {
    const response = await fetch(`${options.baseUrl}/agents/${operation}`, {
      method: 'POST',
      redirect: 'error',
      headers: { authorization: `Bearer ${options.token}`, 'content-type': 'application/json' },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(120000),
    });
    if (!response.ok) {
      if (
        (response.status === 409 && ['followup', 'start', 'resume'].includes(operation)) ||
        (response.status === 503 && ['start', 'followup', 'resume'].includes(operation))
      ) {
        const refusal = (await response.json().catch(() => ({}))) as { error?: unknown };
        if (
          typeof refusal?.error === 'string' &&
          (response.status === 503
            ? refusal.error === 'native_agent_fenced'
            : // A resume exposes only `thread_muted`: its other refusals keep the generic notice.
              operation === 'resume'
              ? refusal.error === 'thread_muted'
              : /^[a-z_]{1,64}$/.test(refusal.error))
        )
          throw new NativeAgentRefusal(operation, refusal.error, response.status);
      }
      throw new Error(`Native agent ${operation} refused (${response.status})`);
    }
    return response.json();
  }
  async function requesterTimeZone(user: string) {
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const response = await Promise.race([
        options.slack.receiptWebClient?.users.info({ user }),
        new Promise<undefined>((resolve) => {
          timer = setTimeout(() => resolve(undefined), PROFILE_LOOKUP_MS);
        }),
      ]);
      return typeof response?.user?.tz === 'string' ? response.user.tz : undefined;
    } catch {
      return undefined;
    } finally {
      clearTimeout(timer);
    }
  }
  return {
    /** A person's IANA time zone from their Slack profile, when it can be read in time. */
    timeZone: requesterTimeZone,
    async mention(
      event: MentionEvent,
      eventId: string,
      expectedOwner?: string,
      anyParticipant = false,
      newThread = false,
    ) {
      const decision = decideMention(event, options.identity);
      if (decision.kind !== 'accept') throw new Error('Mention identity refused');
      const accepted = decision.request;
      const files = fileDescriptors(event.files, accepted.messageTs);
      const timeZone = accepted.authorBotId ? undefined : await requesterTimeZone(accepted.userId);
      return call(expectedOwner ? 'followup' : 'start', {
        ...accepted,
        ...(timeZone ? { timeZone } : {}),
        ...(typeof event.action_token === 'string' ? { actionToken: event.action_token } : {}),
        eventId,
        ...(files.length ? { files } : {}),
        ...(expectedOwner ? { expectedOwner } : {}),
        ...(expectedOwner && anyParticipant ? { anyParticipant } : {}),
        ...(!expectedOwner && newThread ? { newThread } : {}),
      });
    },
    resume(input: {
      runId: string;
      actor: string;
      owner: string;
      toolCallId: string;
      answer: string;
      /** How the answer came: a question button or a thread reply (plan confirmation). */
      via?: 'button' | 'reply';
      /** An unmentioned thread reply: refused with `thread_muted` while the thread is muted. */
      unprompted?: true;
    }) {
      return call('resume', input);
    },
    cancel(input: { runId: string; actor: string; owner: string }) {
      return call('cancel', input);
    },
    result(input: { runId: string; actor: string; owner: string }) {
      return call('result', input);
    },
    inspect(input: { runId: string; actor: string; owner: string }) {
      return call('inspect', input);
    },
    deliver(input: { runId: string; actor: string; owner: string }) {
      return call('deliver', input);
    },
  };
}

/** Reuse Slack's actual rendering, bounded transport and effect metadata. The
 * application service admits this once and retains unknown sends as uncertain. */
export function nativeAgentSender(slack: SlackDeps) {
  return (value: {
    operationId: string;
    taskKey: string;
    channel: string;
    rootTs: string;
    text: string;
    footer?: string;
    choices?: QuestionChoices;
    feedbackRunId?: string;
    resumeStopRunId?: string;
    createChangeRunId?: string;
    /** Set for a long answer: `text` is its preview, the file its full text. */
    answerFileReceipt?: AnswerFileReceipt;
  }) =>
    postMessage(slack, {
      channel: value.channel,
      thread_ts: value.rootTs,
      text: value.answerFileReceipt
        ? longAnswerMessage(value.text, value.answerFileReceipt.attached)
        : value.text,
      footer: value.footer ?? null,
      choices: value.choices,
      feedbackRunId: value.feedbackRunId,
      resumeStopRunId: value.resumeStopRunId,
      // The change is the whole answer: no button when only its preview arrived.
      createChangeRunId:
        value.answerFileReceipt?.attached === false ? undefined : value.createChangeRunId,
      delivery: {
        operationId: value.operationId,
        answer: true,
        revision: 1,
        ...(value.answerFileReceipt?.attached
          ? {
              resultFiles: [
                { id: value.answerFileReceipt.fileId, sha256: value.answerFileReceipt.sha256 },
              ],
            }
          : {}),
      },
    });
}

/** Receiver integration seam: pass as the existing Socket Mode receiver's
 * `intake`. The receiver already verifies installation and channel membership;
 * the service registers/checks the independent root and current policy itself.
 * No generic coordinator intake/claim/qualification is involved. */
export function nativeAgentIntake(options: { baseUrl: string; token: string }) {
  return async (
    event: MentionEvent,
    eventId: string | undefined,
    installation: import('./installations.js').Installation,
  ): Promise<void> => {
    if (!eventId) throw new Error('Authenticated Slack event ID required');
    await createNativeAgentAdapter({
      ...options,
      identity: installation.identity,
      slack: installation.slack,
    }).mention(event, eventId);
  };
}
