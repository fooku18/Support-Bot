import { AsyncLocalStorage } from 'node:async_hooks';
import { createAdminConfigSync, transientConfigFailure } from './admin-sync.js';
import {
  deriveCoordinatorConfig,
  type CoordinatorConfig,
  type CoordinatorDeploymentConfig,
} from './config.js';

// A tool can consume a refusal as its result. Record it for the executing fix
// even when the binding handles the error before returning to the run.
export const fixConfigRefusal = new AsyncLocalStorage<() => void>();

export class ConfigUnavailable extends Error {
  constructor(
    readonly code: string,
    readonly transient: boolean,
  ) {
    super('current admin configuration unavailable');
  }
}

/** Reuse the trusted writer's validation/ETag transport without its legacy config
 * table. Each authority boundary revalidates the current admin document. An
 * outage refuses work, including a cold continuation; there is no policy seed. */
export function nativeConfiguration(options: {
  adminUrl: string;
  adminToken: string;
  deployment: CoordinatorDeploymentConfig;
}) {
  let current: CoordinatorConfig | undefined;
  const sync = createAdminConfigSync({
    ...options,
    async applyDocument(document) {
      const next = deriveCoordinatorConfig(document, options.deployment);
      if (
        current &&
        (next.version < current.version ||
          (next.version === current.version && next.hash !== current.hash))
      )
        throw new Error('admin configuration identity regressed');
      current = next;
    },
  });
  return async () => {
    const result = await sync.refresh();
    if (result.status === 'unavailable' || !current) {
      const transient = result.status === 'unavailable' && transientConfigFailure(result);
      if (transient) fixConfigRefusal.getStore()?.();
      throw new ConfigUnavailable(
        `CONFIG_${(result.status === 'unavailable' ? (result.code ?? result.reason) : 'NONE').toUpperCase()}`.slice(
          0,
          32,
        ),
        transient,
      );
    }
    return current;
  };
}
