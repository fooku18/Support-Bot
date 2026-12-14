/**
 * The wire contract of the CLI runtime's Git broker (`apps/tool-runtime/src/
 * git-broker.ts`), shared by the agent's Git transport and `admin-cli
 * gitlab-probe`.
 *
 * The agent's git talks Smart HTTP to
 * `<CLI_RUNTIME_URL>/git/<instance>/<canonical project path>.git`; the broker
 * adds the instance's GitLab credential upstream. Git sends the runtime
 * bearer and these pinned headers (through `http.extraHeader` in its
 * environment only), and the broker refuses a request whose pins don't match
 * the instance it serves.
 */

/** Header names (lowercase, as Node exposes them). */
export const GIT_BROKER_HEADERS = {
  /** The run's Slack workspace, which must own the instance. */
  team: 'x-support-agent-team',
  /** The instance's credential version the run pinned. */
  credentialVersion: 'x-support-agent-credential-version',
  /** The instance's GitLab host the run pinned. */
  host: 'x-support-agent-gitlab-host',
  /**
   * The coding workspace of a push: the broker lets a receive-pack POST
   * update only that workspace's task branch. Ignored on other requests.
   */
  workspace: 'x-support-agent-workspace',
} as const;

/** The two Git services the broker serves. */
export const GIT_BROKER_SERVICES = ['git-upload-pack', 'git-receive-pack'] as const;
export type GitBrokerService = (typeof GIT_BROKER_SERVICES)[number];

/**
 * The first words of the broker's `503` body (busy, instance not ready):
 * its own refusal before any upstream request, `<marker>: <reason>`. Git
 * shows the body of a refused `info/refs` as `remote: <marker>: <reason>`
 * before `fatal: unable to access`; only that shape proves a push never
 * sent its receive-pack request (see `classifyGitFailure`).
 */
export const GIT_BROKER_NOT_SENT_MARKER = 'support-agent-git-broker refused before upstream';

/**
 * The reason of the broker's busy `503` (all its git slots are taken), after
 * the marker. It is the only refusal a read retries: capacity comes back
 * within seconds; an instance that is not ready does not.
 */
export const GIT_BROKER_BUSY_REASON = 'git broker busy';

/** Instance IDs the broker route admits (the admin service issues `ti_<hex>`). */
export const GIT_BROKER_INSTANCE = /^[A-Za-z0-9_-]{1,64}$/;

/**
 * A GitLab project path as the broker route admits it: at least two
 * segments, none starting with a dot or a dash, no traversal, no percent
 * encoding (the same shape `identityFromProject` accepts from GitLab).
 */
export const GIT_BROKER_PROJECT = /^[A-Za-z0-9_][A-Za-z0-9_.-]*(\/[A-Za-z0-9_][A-Za-z0-9_.-]*)+$/;

/**
 * The longest project path: the GitLab operations' bound, so a path the
 * broker routes also passes its `get_project` resolution.
 */
export const GITLAB_PROJECT_PATH_MAX = 255;

/** The repository URL of a project behind the broker at `baseUrl` (the CLI runtime). */
export function gitBrokerRepositoryUrl(
  baseUrl: string,
  instanceId: string,
  canonicalPath: string,
): string {
  const base = new URL(baseUrl);
  if (
    (base.protocol !== 'http:' && base.protocol !== 'https:') ||
    base.username ||
    base.password ||
    base.search ||
    base.hash
  )
    throw new Error('the CLI runtime URL is not a plain http(s) URL');
  if (!GIT_BROKER_INSTANCE.test(instanceId)) throw new Error('invalid GitLab instance ID');
  if (!GIT_BROKER_PROJECT.test(canonicalPath) || canonicalPath.length > GITLAB_PROJECT_PATH_MAX)
    throw new Error('invalid GitLab project path');
  return `${base.origin}${base.pathname.replace(/\/+$/, '')}/git/${instanceId}/${canonicalPath}.git`;
}
