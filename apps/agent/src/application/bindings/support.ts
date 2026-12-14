import type { GitlabNormalizedResult } from '../../integrations/gitlab/gitlab-rest-adapter.js';

export const message = (error: unknown) =>
  (error instanceof Error ? error.message : String(error)).slice(0, 200);

export const named = (mr: { projectId: number; mrIid: number }) => `mr=${mr.projectId}!${mr.mrIid}`;

export const positive = (value: unknown): value is number =>
  typeof value === 'number' && Number.isSafeInteger(value) && value > 0;

export function ok(result: GitlabNormalizedResult, what: string): unknown {
  if (!result.ok)
    throw new Error(
      `${what}: [${result.errorCategory ?? 'upstream'}] ${result.error ?? 'request failed'}`,
    );
  return result.data;
}

export interface GitlabUser {
  id: number;
  username: string;
}

/** The token's own user (`GET /user`), read once per `key`. */
export async function ownUser(
  known: Map<string, GitlabUser>,
  key: string,
  read: () => Promise<GitlabNormalizedResult>,
): Promise<GitlabUser> {
  const cached = known.get(key);
  if (cached !== undefined) return cached;
  const data = ok(await read(), "the token's user could not be read") as {
    id?: unknown;
    username?: unknown;
  };
  if (!positive(data.id) || typeof data.username !== 'string' || !data.username)
    throw new Error("GitLab answered no ID or username for the token's user");
  const user = { id: data.id, username: data.username };
  known.set(key, user);
  return user;
}
