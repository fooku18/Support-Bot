/** GENERATED from apps/agent/src/domain/authorization/trusted-bot-sender.ts; run npm run generate:protocol. */
/**
 * Trusted bot senders of one installation (configured in the admin service),
 * shared by intake and context retrieval: each is one bot accepted as a
 * person in its listed channels of that workspace, or with `allChannels`
 * in every channel of it.
 */
export interface TrustedBotSender {
  teamId: string;
  channelIds: string[];
  botId: string;
  allChannels?: true;
}

export function matchesTrustedBotSender(
  message: { bot_id?: string },
  teamId: string | undefined,
  channelId: string,
  senders: readonly TrustedBotSender[],
): boolean {
  return senders.some(
    (sender) =>
      teamId === sender.teamId &&
      (sender.allChannels === true || sender.channelIds.includes(channelId)) &&
      message.bot_id === sender.botId,
  );
}

export function isRequesterId(userId: string, authorBotId: string | null | undefined): boolean {
  return /^[UW][A-Z0-9]+$/.test(userId) || userId === authorBotId;
}
