/**
 * `CODING_MR_MENTIONS=on`: the checkout a mention run changes. The thread's
 * checkout goes on only when it is the tree its last publication published
 * at the merge request's head; a checkout with unpublished changes, or a
 * merge request retargeted since it was opened, is refused before the
 * checkout or the publication record changes.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { SANDBOX_TREE_POLICY } from '../../../../sandbox/src/protocol.js';
import { buildCandidateManifestAsync } from '../../../src/domain/publication/candidate-manifest.js';
import {
  resumeTaskMergeRequest,
  UnpublishedCheckoutChanges,
} from '../../../src/domain/publication/publish-project.js';
import {
  readIntent,
  snapshotTreeHash,
  writeIntent,
  type PublicationIntent,
} from '../../../src/domain/publication/publisher.js';
import { workspacePaths } from '../../../src/infrastructure/storage/workspace-paths.js';

const WORKSPACE = '0123456789abcdef'.repeat(4);
const BRANCH = `support-agent/${WORKSPACE.slice(0, 16)}`;
const HEAD = 'a'.repeat(40);
const SLUG = 'app';

let storageDir: string;
beforeEach(() => {
  storageDir = fs.mkdtempSync(path.join(os.tmpdir(), 'resume-mr-'));
});
afterEach(() => fs.rmSync(storageDir, { recursive: true, force: true }));

async function setup(mr: Record<string, unknown> = {}) {
  const paths = workspacePaths(storageDir, WORKSPACE);
  const dir = path.join(paths.checkouts, SLUG);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'greet.js'), 'published');
  const { manifest } = await buildCandidateManifestAsync(dir, SANDBOX_TREE_POLICY);
  const intent: PublicationIntent = {
    version: 1,
    assignment: { teamId: 'TTEAM', channelId: 'CCHAN', instanceId: 'ti_0000000000000001' },
    projectId: 42,
    canonicalPath: 'group/app',
    host: 'gitlab.example.com',
    taskBranch: BRANCH,
    targetBranch: 'main',
    transportUrl: 'https://gitlab.example.com/group/app.git',
    expectedRemoteHead: HEAD,
    testedTreeHash: snapshotTreeHash(manifest.files),
    commit: HEAD,
    tree: null,
    operationId: 'op',
    runId: '00000000-0000-4000-8000-000000000001',
    runSeq: 1,
    state: 'completed',
    mrIid: 3,
    mrUrl: 'https://gitlab.example.com/group/app/-/merge_requests/3',
    mrTitle: 'Fix it',
    lastError: null,
    updatedAtMs: 0,
  };
  writeIntent(storageDir, WORKSPACE, SLUG, intent);
  const rehydrate = vi.fn(async () => {
    throw new Error('not rehydrated in this test');
  });
  const resume = (targetBranch = 'main') =>
    resumeTaskMergeRequest(
      {
        paths,
        storageDir,
        workspaceId: WORKSPACE,
        gitlabHost: 'gitlab.example.com',
        gitlab: async () =>
          ({
            ok: true,
            data: {
              iid: 3,
              state: 'opened',
              source_branch: BRANCH,
              source_project_id: 42,
              target_branch: 'main',
              sha: HEAD,
              web_url: 'https://gitlab.example.com/group/app/-/merge_requests/3',
              ...mr,
            },
          }) as never,
        assignment: intent.assignment,
        checkouts: { list: () => [{ slug: SLUG, projectId: 42 }], rehydrate } as never,
        run: { runId: '00000000-0000-4000-8000-000000000002', runSeq: 2 },
        mirrorLock: (work) => work(),
      },
      { projectId: 42, mrIid: 3, targetBranch },
    );
  return { dir, rehydrate, resume, intent: () => readIntent(storageDir, WORKSPACE, SLUG) };
}

describe("a mention run's checkout", () => {
  it('goes on with the checkout its last publication published', async () => {
    const { resume, rehydrate } = await setup();
    await expect(resume()).resolves.toEqual({ slug: SLUG, rehydrated: false });
    expect(rehydrate).not.toHaveBeenCalled();
  });

  it('refuses a checkout a later Slack run changed, and builds no second one', async () => {
    const { dir, resume, rehydrate, intent } = await setup();
    const before = intent();
    fs.writeFileSync(path.join(dir, 'greet.js'), 'unpublished Slack work');
    await expect(resume()).rejects.toBeInstanceOf(UnpublishedCheckoutChanges);
    fs.writeFileSync(path.join(dir, 'greet.js'), 'published');
    fs.writeFileSync(path.join(dir, 'extra.txt'), 'a new file');
    await expect(resume()).rejects.toBeInstanceOf(UnpublishedCheckoutChanges);
    expect(rehydrate).not.toHaveBeenCalled();
    expect(intent()).toEqual(before);
    expect(fs.readFileSync(path.join(dir, 'extra.txt'), 'utf8')).toBe('a new file');
  });

  it('refuses a merge request retargeted since it was opened, before anything changes', async () => {
    // Also when someone pushed (the checkout would be cloned again).
    for (const mr of [
      { target_branch: 'release' },
      { target_branch: 'release', sha: 'b'.repeat(40) },
    ]) {
      const { resume, rehydrate, intent } = await setup(mr);
      const before = intent();
      await expect(resume()).rejects.toThrow(
        'the merge request !3 targets release now, not main as when it was opened',
      );
      expect(rehydrate).not.toHaveBeenCalled();
      expect(intent()).toEqual(before);
    }
    // The tracked target, not the merge request's current one, decides.
    const { resume } = await setup();
    await expect(resume('release')).rejects.toThrow(/targets main now, not release/);
  });
});
