/**
 * A teammate's Create MR press. The run keeps the answered request's message
 * as its Slack source, which another person wrote: `userId` wrote the message
 * `messageTs`, and `pressedBy` pressed the button. Only the agent sets it; its
 * ingress drops the key from every request body.
 */
export interface MessageAuthor {
  messageTs: string;
  userId: string;
  pressedBy: string;
}

/**
 * Who must have written an identity's source message. `messageAuthor` counts
 * only for the message and the presser it names: an identity with another
 * message or another actor over it is judged by its own `userId`.
 */
export function sourceAuthor(identity: {
  userId: string;
  messageTs?: string;
  messageAuthor?: MessageAuthor;
}): string {
  const author = identity.messageAuthor;
  return author !== undefined &&
    author.messageTs === identity.messageTs &&
    author.pressedBy === identity.userId
    ? author.userId
    : identity.userId;
}

const PERSON = /^[UW][A-Z0-9]+$/;

export function isMessageAuthor(value: unknown): value is MessageAuthor {
  const author = value as Partial<Record<keyof MessageAuthor, unknown>> | null;
  return (
    typeof author === 'object' &&
    author !== null &&
    typeof author.messageTs === 'string' &&
    /^[0-9]+\.[0-9]+$/.test(author.messageTs) &&
    typeof author.userId === 'string' &&
    PERSON.test(author.userId) &&
    typeof author.pressedBy === 'string' &&
    PERSON.test(author.pressedBy)
  );
}
