import { studioStore } from '../infrastructure/storage/studio-store.js';
import { nativeAdapterCall, startNativeAnswerProcess } from './application.js';
import { required, serviceUrl } from './settings.js';
import { createNativeStudio, listenForStudio } from '../application/studio.js';
import { coordinatorAdminSnapshot } from '../application/configuration/config.js';

const env = process.env;
if (env.NATIVE_STUDIO !== 'testing' || !env.STUDIO_TEAM_ID || !env.STUDIO_CHANNEL_ID)
  throw new Error('Use npm run studio -- --instance-dir <designated test instance>');
const port = Number(env.STUDIO_PORT ?? 4111);
if (!Number.isSafeInteger(port) || port < 1024 || port > 65535)
  throw new Error('invalid Studio port');
const adapter = nativeAdapterCall(
  serviceUrl(required(env, 'NATIVE_ADAPTER_URL'), 'NATIVE_ADAPTER_URL'),
  required(env, 'SERVICE_TOKEN'),
);
const application = await startNativeAnswerProcess(env, async (setup) => {
  await setup.transport.readiness?.();
  const cfg = await setup.service.configuration();
  const installation = coordinatorAdminSnapshot(cfg).document.installations.find(
    (i) => i.teamId === env.STUDIO_TEAM_ID,
  );
  const senders = installation?.trustedBotSenders ?? [];
  const sender =
    senders.find((candidate) => candidate.channelIds.includes(env.STUDIO_CHANNEL_ID ?? '')) ??
    senders.find((candidate) => candidate.allChannels === true);
  if (!installation || !sender) throw new Error('designated test sender unavailable');
  const identity = {
    installationId: installation.botUserId,
    teamId: env.STUDIO_TEAM_ID!,
    channelId: env.STUDIO_CHANNEL_ID!,
    userId: sender.botId,
    authorBotId: sender.botId,
    // Local Studio scope only. This is never submitted as a Slack source event.
    rootTs: '1000000000.000001',
    messageTs: '1000000000.000001',
    eventId: 'studio',
    text: '',
    canonicalText: '',
  };
  const studio = await createNativeStudio({
    service: {
      ...setup.service,
      storage: setup.service.observability
        ? setup.service.storage
        : studioStore(setup.service.pool),
    },
    port,
    publicOrigin: env.STUDIO_PUBLIC_ORIGIN,
    identity,
    authority: async () => {
      const { installationId, teamId, channelId, rootTs, userId } = identity;
      await adapter('/native-authority/studio', {
        installationId,
        teamId,
        channelId,
        rootTs,
        userId,
      });
    },
  });
  try {
    const server = await listenForStudio(studio.mastra);
    return {
      server: {
        async close() {
          const closed = new Promise<void>((resolve) => server.close(() => resolve()));
          try {
            await studio.close();
          } finally {
            server.closeAllConnections();
            await closed;
          }
        },
      },
    };
  } catch (error) {
    await studio.close();
    throw error;
  }
});
let stopping = false;
for (const signal of ['SIGTERM', 'SIGINT'] as const)
  process.on(signal, () => {
    if (stopping) return;
    stopping = true;
    void application.close().then(() => process.exit(0));
  });
