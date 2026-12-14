/**
 * The registry proxy's request surface: `GET` and `HEAD` on `/v2/` and on
 * `/v2/<repository>/manifests/<tag or digest>` and
 * `/v2/<repository>/blobs/<digest>` of an allowed repository. Everything
 * else is refused before anything goes upstream: other methods, other paths
 * (tags lists, the catalog, uploads), query strings, percent-encoding and
 * repositories outside the allowed prefixes.
 */

/** A repository path segment, as the distribution reference grammar has it. */
const SEGMENT = /^[a-z0-9]+(?:(?:[._]|__|-+)[a-z0-9]+)*$/;
const MAX_REPOSITORY = 255;
const TAG = /^[A-Za-z0-9_][A-Za-z0-9_.-]{0,127}$/;
const DIGEST = /^(?:sha256:[a-f0-9]{64}|sha512:[a-f0-9]{128})$/;

/** The segments of a repository path, or null when it is not one. */
export function parseRepositoryName(name: string): string[] | null {
  if (name.length === 0 || name.length > MAX_REPOSITORY) return null;
  const segments = name.split('/');
  return segments.every((segment) => SEGMENT.test(segment)) ? segments : null;
}

/** Whether a repository lies under one of the prefixes, on whole path segments. */
export function allowedRepository(
  repository: readonly string[],
  prefixes: readonly (readonly string[])[],
): boolean {
  return prefixes.some(
    (prefix) =>
      prefix.length <= repository.length && prefix.every((segment, i) => repository[i] === segment),
  );
}

export type Route =
  | { kind: 'ping' }
  | { kind: 'manifest' | 'blob'; repository: string; segments: string[]; reference: string };

export type Refusal = {
  status: 400 | 403 | 404 | 405;
  code: 'UNSUPPORTED' | 'NAME_INVALID' | 'DENIED' | 'NAME_UNKNOWN' | 'DIGEST_INVALID';
  reason: 'method' | 'query' | 'path' | 'reference' | 'repository';
  message: string;
  /** Set once the path named a repository, for the log line. */
  repository?: string;
};

/** The route of one request, or why it is refused. */
export function route(
  method: string | undefined,
  target: string | undefined,
  prefixes: readonly (readonly string[])[],
): Route | Refusal {
  if (method !== 'GET' && method !== 'HEAD')
    return {
      status: 405,
      code: 'UNSUPPORTED',
      reason: 'method',
      message: 'the registry proxy serves GET and HEAD only',
    };
  const url = target ?? '';
  if (url.includes('?') || url.includes('#'))
    return {
      status: 400,
      code: 'UNSUPPORTED',
      reason: 'query',
      message: 'the registry proxy takes no query string',
    };
  if (url === '/v2/') return { kind: 'ping' };
  const match = /^\/v2\/(.+)\/(manifests|blobs)\/([^/]+)$/.exec(url);
  const segments = match === null ? null : parseRepositoryName(match[1] ?? '');
  if (match === null || segments === null)
    return {
      status: 404,
      code: 'NAME_UNKNOWN',
      reason: 'path',
      message: 'the registry proxy serves manifests and blobs only',
    };
  const repository = segments.join('/');
  const kind = match[2] === 'manifests' ? 'manifest' : 'blob';
  const reference = match[3] ?? '';
  if (!(DIGEST.test(reference) || (kind === 'manifest' && TAG.test(reference))))
    return {
      status: 400,
      code: kind === 'blob' ? 'DIGEST_INVALID' : 'NAME_INVALID',
      reason: 'reference',
      message: kind === 'blob' ? 'not a blob digest' : 'not a tag or digest',
      repository,
    };
  if (!allowedRepository(segments, prefixes))
    return {
      status: 403,
      code: 'DENIED',
      reason: 'repository',
      message: `the registry proxy does not serve ${repository}: not under an allowed prefix`,
      repository,
    };
  return { kind, repository, segments, reference };
}
