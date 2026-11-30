/**
 * The one way this process acquires a GitLab credential for git over HTTPS
 * (explore clones and `admin-cli gitlab-probe`). Adapted from the 79f4c4a
 * coding binding: the instance must be ready in the CLI runtime with the same
 * host and credential version before and after the admin service hands out
 * the secret, and the secret must belong to that team and kind. The admin
 * service records every secret read in its audit log.
 */
import { fetchToolSecret } from '../../integrations/tools/tool-instances.js';
import {
  fetchCliRuntimeReadiness,
  verifyGitlabInstance,
} from '../../integrations/tools/tool-runtime-readiness.js';
import type { EffectiveGitlab } from '../../integrations/tools/tool-profile.js';

export interface GitlabCredentialSource {
  adminUrl: string;
  adminToken: string;
  /** CLI runtime service (`CLI_RUNTIME_URL`, `CLI_RUNTIME_TOKEN`). */
  url: string;
  token: string;
  /**
   * `ADMIN_CODING_SECRET_TOKEN`: lets the admin service release GitLab
   * credentials (only those) to this process when it requires
   * `ADMIN_SECRET_TOKEN`, which stays with the CLI runtime.
   */
  codingToken?: string;
}

export interface GitlabCredential {
  host: string;
  credential: string;
  /** Removes the credential (raw and as Git's Basic header) from text. */
  redact(text: string): string;
}

/** Throws when the CLI runtime doesn't serve the pinned instance as it should. */
export async function checkGitlabRuntime(
  source: GitlabCredentialSource,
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

/**
 * The pinned instance's credential, or a refusal naming the reason (never the
 * value). `check` runs between the steps (for example a run's authorization).
 */
export async function resolveGitlabCredential(
  source: GitlabCredentialSource,
  pinned: EffectiveGitlab,
  teamId: string,
  check: () => Promise<void> = async () => {},
): Promise<GitlabCredential> {
  await check();
  await checkGitlabRuntime(source, pinned, teamId);
  const secret = await fetchToolSecret(
    {
      adminUrl: source.adminUrl,
      adminToken: source.adminToken,
      caller: 'runner',
      ...(source.codingToken ? { codingToken: source.codingToken } : {}),
    },
    pinned.instanceId,
  );
  await checkGitlabRuntime(source, pinned, teamId);
  await check();
  if (
    secret.teamId !== teamId ||
    secret.kind !== 'gitlab' ||
    secret.credentialVersion !== pinned.credentialVersion
  )
    throw new Error('the admin service returned another GitLab credential; retry shortly');
  const encoded = Buffer.from(`oauth2:${secret.credential}`).toString('base64');
  return {
    host: pinned.host,
    credential: secret.credential,
    redact: (text) =>
      [secret.credential, encoded].reduce(
        (value, literal) => value.replaceAll(literal, '[redacted]'),
        text,
      ),
  };
}
