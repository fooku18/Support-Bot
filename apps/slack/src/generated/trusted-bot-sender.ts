/** GENERATED from apps/agent/src/domain/authorization/trusted-bot-sender.ts; run npm run generate:protocol. */
/**
 * Trusted bot senders of one installation (configured in the admin service),
 * shared by intake and context retrieval: each is one bot/user pair accepted
 * as a person in its listed channels of that workspace.
 */
export interface TrustedBotSender {
  teamId: string;
  channelIds: string[];
  botId: string;
  userId: string;
}

export function matchesTrustedBotSender(
  message: { bot_id?: string; user?: string },
  teamId: string | undefined,
  channelId: string,
  senders: readonly TrustedBotSender[],
): boolean {
  return senders.some(
    (sender) =>
      teamId === sender.teamId &&
      sender.channelIds.includes(channelId) &&
      message.bot_id === sender.botId &&
      message.user === sender.userId,
  );
}

/** True when a configured trusted bot sender would be the application itself. */
export function isApplicationIdentity(
  sender: Pick<TrustedBotSender, 'botId' | 'userId'>,
  identity: { botId: string; botUserId: string },
): boolean {
  return sender.botId === identity.botId || sender.userId === identity.botUserId;
}
