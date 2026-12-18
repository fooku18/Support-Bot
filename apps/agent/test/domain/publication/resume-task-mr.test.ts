/**
 * `CODING_MR_MENTIONS=on`: the checkout a mention run changes. The thread's
 * checkout goes on only when it is the tree its last confirmed publication
 * published at the merge request's head, and is cloned again after a push by
 * someone else only when it holds nothing else. A comment's author below
 * the Developer role on any project the workspace holds, a workspace whose
 * records name another host or no valid project, a checkout without a
 * confirmed publication or with unpublished changes, or a merge request
 * retargeted since it was opened, is refused before the checkout or the
 * publication record changes.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { SANDBOX_TREE_POLICY } from '../../../../sandbox/src/protocol.js';
import { buildCandidateManifestAsync } from '../../../src/domain/publication/candidate-manifest.js';
import {
  resumeTaskMergeRequest,
  type MentionRefusalReason,
} from '../../../src/domain/publication/publish-project.js';
import {
  createGitDependencyRecords,
  recordGitDependency,
} from '../../../src/domain/sandbox/git-dependencies.js';
import {
  readIntent,
  snapshotTreeHash,
  writeIntent,
  type PublicationIntent,
} from '../../../src/domain/publication/publisher.js';
import { workspacePaths } from '../../../src/domain/sandbox/workspace-paths.js';
import { CheckoutError } from '../../../src/domain/publication/checkouts.js';
import { trustedRuntimeRead } from '../../integrations/helpers/gitlab.js';

const WORKSPACE = '0123456789abcdef'.repeat(4);
const BRANCH = `support-agent/${WORKSPACE.slice(0, 16)}`;
const HEAD = 'a'.repeat(40);
const SLUG = 'app';

let storageDir: string;
beforeEach(() => {
  storageDir = fs.mkdtempSync(path.join(os.tmpdir(), 'resume-mr-'));
});
afterEach(() => fs.rmSync(storageDir, { recursive: true, force: true }));

const refused = (reason: MentionRefusalReason) =>
  expect.objectContaining({ name: 'MentionUnavailable', reason });

const AUTHOR = 7;
/** `get_project_member`'s answer for the comment's author: an active Developer. */
const developer = { id: AUTHOR, access_level: 30, state: 'active' };
type Membership = { ok: true; data: unknown } | { ok: false; errorCategory: string };

async function setup(
  mr: Record<string, unknown> = {},
  options: {
    intent?: Partial<PublicationIntent>;
    checkouts?: Array<{ slug: string; projectId: number; host?: string }>;
    /** GitLab's answer through the tool runtime's redaction, as the trusted read gets it. */
    runtime?: boolean;
    /** The author's membership per project; an active Developer elsewhere. */
    members?: Record<number, Membership>;
    /** What the checkout list throws instead of listing. */
    listError?: Error;
  } = {},
) {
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
    ...options.intent,
  };
  writeIntent(storageDir, WORKSPACE, SLUG, intent);
  // Cloned again: the task branch at the head (a reviewer's commit).
  const rehydrate = vi.fn(async ({ head }: { head: string }) => {
    fs.rmSync(dir, { recursive: true, force: true });
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'greet.js'), `pushed at ${head}`);
    return {
      slug: SLUG,
      projectId: 42,
      project: intent.canonicalPath,
      baseBranch: intent.targetBranch,
    };
  });
  const reads = vi.fn();
  const members = vi.fn();
  const resume = (targetBranch = 'main') =>
    resumeTaskMergeRequest(
      {
        paths,
        storageDir,
        workspaceId: WORKSPACE,
        gitlabHost: 'gitlab.example.com',
        gitlab: async (validated) => {
          if (validated.kind === 'get_project_member') {
            members(Number(validated.project), validated.user_id);
            return (options.members?.[Number(validated.project)] ?? {
              ok: true,
              data: developer,
            }) as never;
          }
          reads();
          const data = {
            iid: 3,
            state: 'opened',
            source_branch: BRANCH,
            source_project_id: 42,
            target_branch: 'main',
            sha: HEAD,
            web_url: 'https://gitlab.example.com/group/app/-/merge_requests/3',
            ...mr,
          };
          if (options.runtime) return trustedRuntimeRead(validated, data);
          return { ok: true, data } as never;
        },
        assignment: intent.assignment,
        checkouts: {
          list: () => {
            if (options.listError) throw options.listError;
            return (options.checkouts ?? [{ slug: SLUG, projectId: 42 }]).map((entry) => ({
              host: 'gitlab.example.com',
              ...entry,
            }));
          },
          rehydrate,
        } as never,
        run: { runId: '00000000-0000-4000-8000-000000000002', runSeq: 2 },
        mirrorLock: (work) => work(),
      },
      { projectId: 42, mrIid: 3, targetBranch, userId: AUTHOR },
    );
  return {
    dir,
    paths,
    rehydrate,
    reads,
    members,
    resume,
    intent: () => readIntent(storageDir, WORKSPACE, SLUG),
  };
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
    await expect(resume()).rejects.toEqual(refused('unpublished_changes'));
    fs.writeFileSync(path.join(dir, 'greet.js'), 'published');
    fs.writeFileSync(path.join(dir, 'extra.txt'), 'a new file');
    await expect(resume()).rejects.toEqual(refused('unpublished_changes'));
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

  it('trusts no tree of a publication that failed or is open, even at the head', async () => {
    // A refused push left the previous head but recorded the attempted tree.
    for (const state of ['failed', 'publication_pending', 'mr_outcome_uncertain'] as const) {
      const { dir, resume, rehydrate, intent } = await setup({}, { intent: { state } });
      const before = intent();
      await expect(resume()).rejects.toEqual(refused('unconfirmed_publication'));
      expect(rehydrate).not.toHaveBeenCalled();
      expect(intent()).toEqual(before);
      expect(fs.readFileSync(path.join(dir, 'greet.js'), 'utf8')).toBe('published');
    }
    // A completed record whose commit isn't the head it pushed is no confirmation either.
    const { resume } = await setup({}, { intent: { commit: 'c'.repeat(40) } });
    await expect(resume()).rejects.toEqual(refused('unconfirmed_publication'));
  });

  it("keeps a failed or open publication's record when the checkout's directory is gone", async () => {
    // With the checkout's record, or only the publication record left.
    for (const checkouts of [undefined, []]) {
      for (const state of ['failed', 'publication_pending', 'mr_outcome_uncertain'] as const) {
        const { dir, resume, rehydrate, intent } = await setup(
          { sha: 'b'.repeat(40) },
          { intent: { state }, ...(checkouts ? { checkouts } : {}) },
        );
        fs.rmSync(dir, { recursive: true, force: true });
        const before = intent();
        await expect(resume(), state).rejects.toEqual(refused('unconfirmed_publication'));
        expect(rehydrate).not.toHaveBeenCalled();
        expect(intent()).toEqual(before);
      }
    }
    // A confirmed publication's: cloned again at the head, and adopted.
    for (const checkouts of [undefined, []]) {
      const { dir, resume, rehydrate, intent } = await setup({}, checkouts ? { checkouts } : {});
      fs.rmSync(dir, { recursive: true, force: true });
      await expect(resume()).resolves.toEqual({ slug: SLUG, rehydrated: true });
      expect(rehydrate).toHaveBeenCalledTimes(1);
      expect(intent()).toMatchObject({ state: 'completed', commit: HEAD, runSeq: 2 });
    }
  });

  it('keeps a checkout with unpublished changes when someone pushed to the branch', async () => {
    const pushed = 'b'.repeat(40);
    const { dir, resume, rehydrate, intent } = await setup({ sha: pushed });
    const before = intent();
    fs.writeFileSync(path.join(dir, 'greet.js'), 'unpublished Slack work');
    await expect(resume()).rejects.toEqual(refused('unpublished_changes'));
    expect(rehydrate).not.toHaveBeenCalled();
    expect(fs.readFileSync(path.join(dir, 'greet.js'), 'utf8')).toBe('unpublished Slack work');
    expect(intent()).toEqual(before);
  });

  it('clones an unchanged checkout again at the head someone pushed, and adopts it', async () => {
    const pushed = 'b'.repeat(40);
    const { dir, resume, rehydrate, intent } = await setup({ sha: pushed });
    await expect(resume()).resolves.toEqual({ slug: SLUG, rehydrated: true });
    expect(rehydrate).toHaveBeenCalledWith(
      expect.objectContaining({ projectId: 42, head: pushed, slug: SLUG }),
    );
    expect(fs.readFileSync(path.join(dir, 'greet.js'), 'utf8')).toBe(`pushed at ${pushed}`);
    expect(intent()).toMatchObject({
      state: 'completed',
      commit: pushed,
      expectedRemoteHead: pushed,
      runSeq: 2,
    });
    // The next mention finds it unchanged at the head.
    rehydrate.mockClear();
    await expect(resume()).resolves.toEqual({ slug: SLUG, rehydrated: false });
    expect(rehydrate).not.toHaveBeenCalled();
  });

  it('goes on through the runtime when the target branch and project path look like secrets', async () => {
    // Valid names that start like tokens: identity fields, read exactly.
    const target = ['release/xapp', 'integration-v2'].join('-');
    const project = ['group/glrt', 'deploy-tools'].join('-');
    const url = `https://gitlab.example.com/${project}/-/merge_requests/3`;
    const named = { target_branch: target, web_url: url };
    const options = { intent: { targetBranch: target, canonicalPath: project }, runtime: true };
    const same = await setup(named, options);
    await expect(same.resume(target)).resolves.toEqual({ slug: SLUG, rehydrated: false });
    // Someone pushed: cloned again, and the record keeps the real names.
    const pushed = 'b'.repeat(40);
    const moved = await setup({ ...named, sha: pushed }, options);
    await expect(moved.resume(target)).resolves.toEqual({ slug: SLUG, rehydrated: true });
    expect(moved.intent()).toMatchObject({
      commit: pushed,
      targetBranch: target,
      canonicalPath: project,
      mrUrl: url,
    });
    // Retargeted to another secret-looking branch that the free-text rules would
    // turn into the same text: refused before any checkout.
    const other = ['release/xapp', 'integration-v3'].join('-');
    const retargeted = await setup({ ...named, target_branch: other, sha: pushed }, options);
    await expect(retargeted.resume(target)).rejects.toThrow(
      `targets ${other} now, not ${target} as when it was opened`,
    );
    expect(retargeted.rehydrate).not.toHaveBeenCalled();
  });

  it("asks for the author's role on the merge request's project only, in a single-project thread", async () => {
    const single = await setup();
    await expect(single.resume()).resolves.toEqual({ slug: SLUG, rehydrated: false });
    expect(single.members.mock.calls).toEqual([[42, AUTHOR]]);
  });

  it("goes on when the author is a Developer on another project's checkout and git dependency", async () => {
    const both = await setup(
      {},
      {
        checkouts: [
          { slug: SLUG, projectId: 42 },
          { slug: 'other', projectId: 77 },
        ],
      },
    );
    createGitDependencyRecords(both.paths);
    recordGitDependency(both.paths, {
      host: 'GitLab.example.com',
      projectId: 78,
      project: 'group/lib',
      providedAtMs: 0,
    });
    await expect(both.resume()).resolves.toEqual({ slug: SLUG, rehydrated: false });
    // The merge request's project first, each project once.
    expect(both.members.mock.calls).toEqual([
      [42, AUTHOR],
      [77, AUTHOR],
      [78, AUTHOR],
    ]);
  });

  it.each<[string, Membership]>([
    ['below Developer', { ok: true, data: { ...developer, access_level: 20 } }],
    ['blocked', { ok: true, data: { ...developer, state: 'blocked' } }],
    ['awaiting', { ok: true, data: { ...developer, membership_state: 'awaiting' } }],
    ["another user's membership", { ok: true, data: { ...developer, id: AUTHOR + 1 } }],
    ['no member (404)', { ok: false, errorCategory: 'not_found' }],
    ['hidden (403)', { ok: false, errorCategory: 'forbidden' }],
  ])(
    'refuses an author %s on another project of the workspace, before any read',
    async (_, membership) => {
      const other = await setup(
        {},
        {
          checkouts: [
            { slug: SLUG, projectId: 42 },
            { slug: 'other', projectId: 77 },
          ],
          members: { 77: membership },
        },
      );
      await expect(other.resume()).rejects.toEqual(
        expect.objectContaining({ reason: 'workspace_access', refusal: 'workspace_access' }),
      );
      expect(other.reads).not.toHaveBeenCalled();
      expect(other.rehydrate).not.toHaveBeenCalled();

      const dependency = await setup({}, { members: { 77: membership } });
      createGitDependencyRecords(dependency.paths);
      recordGitDependency(dependency.paths, {
        host: 'gitlab.example.com',
        projectId: 77,
        project: 'group/lib',
        providedAtMs: 0,
      });
      await expect(dependency.resume()).rejects.toEqual(refused('workspace_access'));
      expect(dependency.reads).not.toHaveBeenCalled();
    },
  );

  it("refuses an author whose role on the merge request's project was withdrawn, with the access refusal", async () => {
    const withdrawn = await setup(
      {},
      { members: { 42: { ok: false, errorCategory: 'not_found' } } },
    );
    await expect(withdrawn.resume()).rejects.toEqual(
      expect.objectContaining({ reason: 'access', refusal: 'access' }),
    );
    expect(withdrawn.reads).not.toHaveBeenCalled();
    expect(withdrawn.rehydrate).not.toHaveBeenCalled();
  });

  it('refuses with `unavailable` when GitLab does not answer a membership read', async () => {
    const transient = await setup(
      {},
      {
        checkouts: [
          { slug: SLUG, projectId: 42 },
          { slug: 'other', projectId: 77 },
        ],
        members: { 77: { ok: false, errorCategory: 'timeout' } },
      },
    );
    await expect(transient.resume()).rejects.toEqual(
      expect.objectContaining({ reason: 'access_unconfirmed', refusal: 'unavailable' }),
    );
    expect(transient.reads).not.toHaveBeenCalled();
  });

  it.each<[string, Array<{ slug: string; projectId: number; host?: string }>]>([
    ['another host', [{ slug: 'other', projectId: 77, host: 'gitlab.other.example' }]],
    ['a project ID of 0', [{ slug: 'other', projectId: 0 }]],
    ['a negative project ID', [{ slug: 'other', projectId: -5 }]],
  ])(
    'refuses with `unavailable`, reading no membership, when a checkout record names %s',
    async (_, extra) => {
      const odd = await setup({}, { checkouts: [{ slug: SLUG, projectId: 42 }, ...extra] });
      await expect(odd.resume()).rejects.toEqual(
        expect.objectContaining({ reason: 'workspace_unreadable', refusal: 'unavailable' }),
      );
      expect(odd.members).not.toHaveBeenCalled();
      expect(odd.reads).not.toHaveBeenCalled();
    },
  );

  it('refuses with `unavailable`, reading no membership, when the git dependency records are unreadable or name another host', async () => {
    const foreign = await setup();
    createGitDependencyRecords(foreign.paths);
    recordGitDependency(foreign.paths, {
      host: 'gitlab.other.example',
      projectId: 77,
      project: 'group/lib',
      providedAtMs: 0,
    });
    await expect(foreign.resume()).rejects.toEqual(refused('workspace_unreadable'));
    expect(foreign.members).not.toHaveBeenCalled();

    // The same workspace, its records unreadable now.
    const unreadable = await setup();
    fs.writeFileSync(path.join(unreadable.paths.root, 'git-deps.json'), 'not json');
    await expect(unreadable.resume()).rejects.toEqual(refused('workspace_unreadable'));
    expect(unreadable.members).not.toHaveBeenCalled();

    // A file that holds only `null`.
    const nulled = await setup();
    fs.writeFileSync(path.join(nulled.paths.root, 'git-deps.json'), 'null');
    await expect(nulled.resume()).rejects.toEqual(refused('workspace_unreadable'));
    expect(nulled.members).not.toHaveBeenCalled();
  });

  it.each([
    ['a checkout error', new CheckoutError("this thread's checkout records can't be read")],
    ['any other error', new Error('EIO: i/o error, read')],
  ])(
    'refuses with `unavailable`, reading nothing, when the checkout list throws %s',
    async (_, error) => {
      const broken = await setup({}, { listError: error });
      await expect(broken.resume()).rejects.toEqual(
        expect.objectContaining({ reason: 'workspace_unreadable', refusal: 'unavailable' }),
      );
      expect(broken.members).not.toHaveBeenCalled();
      expect(broken.reads).not.toHaveBeenCalled();
      expect(broken.rehydrate).not.toHaveBeenCalled();
    },
  );
});
