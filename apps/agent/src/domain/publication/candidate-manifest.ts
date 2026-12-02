/**
 * Content manifests bind verification and publication to the exact
 * candidate. Restored from 79f4c4a (candidate-manifest.ts); the transfer
 * module is now the shared `apps/tree-transfer`, and only the asynchronous
 * builder returns: the mirror computes its digest after every sync, which
 * must not block the run's other connections.
 */
import {
  buildTreeManifestAsync,
  manifestDigest,
  type TransferPolicy,
  type TreeManifest,
} from '../../../../tree-transfer/src/transfer.js';

export interface WorkExecResult {
  status: 'completed' | 'failed' | 'timed_out' | 'not_run';
  exitCode: number | null;
  durationMs: number;
  output: string;
  truncated: boolean;
}

/** The manifest and tree digest of a checkout directory (`.git` excluded). */
export async function buildCandidateManifestAsync(
  workspaceDir: string,
  transfer: TransferPolicy,
): Promise<{ manifest: TreeManifest; digest: string }> {
  const manifest = await buildTreeManifestAsync(workspaceDir, transfer, 'checkout');
  return { manifest, digest: manifestDigest(manifest) };
}
