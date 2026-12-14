import type { GitBrokerTarget } from '../src/domain/publication/publisher.js';

/**
 * A synthetic Git broker target for tests whose remotes are local `file:`
 * repositories: git never reaches it there (no pins either).
 */
export const SYNTHETIC_GIT_BROKER: GitBrokerTarget = {
  url: 'http://cli-runtime.invalid:9877',
  token: 'synthetic-runtime-token-0123456789abcdef',
  instanceId: 'ti_0123456789abcdef',
  teamId: 'T0123456789',
  credentialVersion: 1,
};
