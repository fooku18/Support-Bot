/**
 * Whether the CLI runtime serves a run's pinned GitLab instance as it should
 * (ready, same host and credential version, same team). The agent holds no
 * GitLab credential: typed GitLab operations and Git (through the runtime's
 * Git broker) both go through the runtime, which owns it.
 */
import {
  fetchCliRuntimeReadiness,
  verifyGitlabInstance,
} from '../../integrations/tools/tool-runtime-readiness.js';
import type { EffectiveGitlab } from '../../integrations/tools/tool-profile.js';

/** The CLI runtime service (`CLI_RUNTIME_URL`, `CLI_RUNTIME_TOKEN`). */
export interface GitlabRuntimeSource {
  url: string;
  token: string;
}

/** Throws when the CLI runtime doesn't serve the pinned instance as it should. */
export async function checkGitlabRuntime(
  source: GitlabRuntimeSource,
  pinned: EffectiveGitlab,
  teamId: string,
): Promise<void> {
  const ready = await fetchCliRuntimeReadiness(source.url, source.token);
  if (ready.syncError) throw new Error('tool configuration unavailable');
  verifyGitlabInstance(
    ready.instances.find((i) => i.instanceId === pinned.instanceId),
    pinned,
    teamId,
  );
}
