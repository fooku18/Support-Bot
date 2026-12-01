import type { Logger } from '../log.js';
import { SENTINEL_IMAGE, type DockerCheckResult } from '../protocol.js';
import { cliOutput, type CliResult, type DockerCli } from './cli.js';

/** A full volume: reported as `ENOSPC`, never a reset. */
const ENOSPC_RE = /no space left on device|\bENOSPC\b|disk quota exceeded/i;
/**
 * A broken claim mount: reported as `mount`, never a reset (a fresh root on
 * the same mount would not help).
 */
const MOUNT_RE =
  /read-only file system|\bEROFS\b|input\/output error|\bEIO\b|transport endpoint is not connected|stale (?:nfs )?file handle/i;
/** Docker's own words for missing content or snapshots: the only evidence of a damaged store. */
const STORE_ERROR_RE =
  /(?:snapshot|content|blob|layer|digest|RWLayer)\b[^\n]*?(?:does not exist|not found|unexpectedly nil|missing)|failed to (?:prepare|get|read|open)\b[^\n]*?(?:snapshot|content|blob|layer)/i;

export type FailureKind = 'ENOSPC' | 'mount' | 'store' | 'other';

/** What a failure's output says, in the order that never resets on a full or broken volume. */
export function classifyFailure(output: string): FailureKind {
  if (ENOSPC_RE.test(output)) return 'ENOSPC';
  if (MOUNT_RE.test(output)) return 'mount';
  if (STORE_ERROR_RE.test(output)) return 'store';
  return 'other';
}

/** The Docker API did not answer a call; never a failed check. */
export class DockerUnavailableError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'DockerUnavailableError';
  }
}

/** Every listed image ID (intermediate images too), once each. */
export async function listImages(cli: DockerCli): Promise<string[]> {
  const result = await cli.run(['image', 'ls', '--all', '--quiet', '--no-trunc']);
  if (result.code !== 0) throw new DockerUnavailableError(`docker image ls: ${cliOutput(result)}`);
  return [...new Set(result.stdout.split('\n').map((line) => line.trim()))].filter(Boolean);
}

async function imageId(cli: DockerCli, ref: string): Promise<string | null> {
  const result = await cli.run(['image', 'inspect', '--format', '{{.Id}}', ref]);
  return result.code === 0 ? result.stdout.trim() : null;
}

/**
 * A container from the image without starting it proves its snapshots
 * exist; it is removed at once. The command is explicit so an image without
 * one can be created too.
 */
async function createAndRemove(cli: DockerCli, id: string): Promise<CliResult> {
  const created = await cli.run([
    'create',
    '--pull',
    'never',
    '--network',
    'none',
    '--entrypoint',
    'true',
    id,
  ]);
  const container = created.stdout.trim();
  if (created.code === 0 && container !== '') {
    await cli.run(['rm', '--volumes', '--force', container]);
  }
  return created;
}

/**
 * Positive evidence only, never an inventory comparison: if the sentinel is
 * listed, `docker save` of it succeeds (its content blobs are readable), and
 * a container can be created (and removed) from every listed image, by ID.
 * A failure counts only when the image is still listed afterwards and a
 * second attempt fails with a content-store or snapshot error, so an image a
 * prune or a build removed in between never counts. `ENOSPC` and mount
 * errors are reported as such. A failing `docker image ls` throws
 * `DockerUnavailableError`.
 */
export async function checkStore(
  cli: DockerCli,
  log: Logger,
  listed?: string[],
): Promise<DockerCheckResult> {
  const images = listed ?? (await listImages(cli));
  const confirm = async (
    id: string,
    attempt: () => Promise<CliResult>,
  ): Promise<DockerCheckResult | null> => {
    const first = await attempt();
    if (first.code === 0) return null;
    const firstKind = classifyFailure(cliOutput(first));
    if (firstKind === 'ENOSPC' || firstKind === 'mount') return { ok: false, reason: firstKind };
    if ((await imageId(cli, id)) === null) {
      log('docker-check-image-gone', { image: id });
      return null;
    }
    const second = await attempt();
    if (second.code === 0) return null;
    const output = cliOutput(second);
    const kind = classifyFailure(output);
    if (kind === 'ENOSPC' || kind === 'mount') return { ok: false, reason: kind };
    if (kind === 'store') {
      log('docker-check-image-failed', { image: id, error: output });
      return { ok: false, reason: `image:${id}` };
    }
    // Not evidence of a damaged store (a daemon error, a timeout).
    log('docker-check-inconclusive', { image: id, error: output });
    return null;
  };
  const sentinel = await imageId(cli, SENTINEL_IMAGE);
  if (sentinel !== null) {
    const failed = await confirm(sentinel, () =>
      cli.run(['save', SENTINEL_IMAGE], { discardStdout: true }),
    );
    if (failed !== null) return failed;
  }
  for (const id of images) {
    const failed = await confirm(id, () => createAndRemove(cli, id));
    if (failed !== null) return failed;
  }
  return { ok: true, reason: null };
}
