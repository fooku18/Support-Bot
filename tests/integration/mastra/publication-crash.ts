import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import {
  CheckoutManager,
  checkoutDigest,
} from '../../../apps/agent/src/domain/publication/checkouts.js';
import { publishCheckout } from '../../../apps/agent/src/domain/publication/publish-project.js';
import { PublicationPhases } from '../../../apps/agent/src/domain/publication/publication-phases.js';
import { workspacePaths } from '../../../apps/agent/src/domain/sandbox/workspace-paths.js';
import { createStageLogger } from '../../../apps/agent/src/infrastructure/logger.js';
import { SANDBOX_TREE_POLICY } from '../../../apps/sandbox/src/protocol.js';
import {
  fakeGitlab,
  makeRemote,
} from '../../../apps/agent/test/domain/publication/gitlab-fixtures.js';
import { git } from '../../../apps/agent/test/git-fixture.js';
import { SYNTHETIC_GIT_BROKER } from '../../../apps/agent/test/git-broker-fixture.js';

const boundaries = [
  'before-push',
  'push-sent',
  'branch-confirmed',
  'upload',
  'create',
  'published',
] as const;
type Boundary = (typeof boundaries)[number];

export function crashPublishers(store: string, workspaceId: string, runId: string) {
  for (const boundary of boundaries) {
    const child = spawnSync(
      process.execPath,
      [
        path.join(path.dirname(process.argv[1]!), 'publication-crash.mjs'),
        store,
        workspaceId,
        runId,
        boundary,
      ],
      { encoding: 'utf8', timeout: 30000 },
    );
    assert.equal(child.signal, 'SIGKILL', child.stderr + child.stdout);
    const remote = path.join(store, 'remotes', boundary + '.git');
    const heads = git(remote, ['for-each-ref', '--format=%(refname)', 'refs/heads/support-agent']);
    assert.equal(Boolean(heads), boundary !== 'before-push', boundary);
  }
}

export function assertPublicationNotices(text: string) {
  for (const [index, expected] of [
    /Stopped before pushing/,
    /push to .* is unconfirmed/,
    /was pushed .*No merge request was created/s,
    /upload of .*evidence.png.* is unconfirmed/s,
    /creation was sent but not confirmed/s,
    /Published !42 .*answer was not delivered/,
  ].entries()) {
    const project = 'fixtures/' + boundaries[index] + ' — ';
    const message = text.split(project)[1]?.split(/\nfixtures\//)[0] ?? '';
    assert.match(message, expected, project + message);
  }
}

async function publishUntilCrash(
  store: string,
  workspaceId: string,
  runId: string,
  boundary: Boundary,
) {
  const die = () => process.kill(process.pid, 'SIGKILL');
  const project = 'fixtures/' + boundary;
  const id = 1001 + boundaries.indexOf(boundary);
  const remote = makeRemote(store, boundary, { 'fact.txt': 'before\n' });
  const paths = workspacePaths(store, workspaceId);
  fs.mkdirSync(paths.checkouts, { recursive: true });
  const common = {
    paths,
    workspaceId,
    gitlabHost: '127.0.0.1',
    gitBroker: SYNTHETIC_GIT_BROKER,
    transportUrl: () => 'file://' + remote,
    log: createStageLogger('crash-fixture'),
  };
  const checkouts = new CheckoutManager({
    ...common,
    gitlab: fakeGitlab([{ id, path: project }]).gitlab,
  });
  assert.equal((await checkouts.clone(project)).ok, true);
  const record = checkouts.resolve(project);
  const dir = path.join(paths.checkouts, record.slug);
  fs.writeFileSync(path.join(dir, 'fact.txt'), 'after\n');
  const digest = await checkoutDigest(dir, SANDBOX_TREE_POLICY);
  record.verifications = [
    {
      command: 'test -s fact.txt',
      cwd: '',
      status: 'passed',
      exitCode: 0,
      treeDigest: digest,
      durationMs: 1,
      runSeq: 1,
      atMs: Date.now(),
    },
  ];
  assert.equal(spawnSync('test', ['-s', 'fact.txt'], { cwd: dir }).status, 0);
  checkouts.resolve = () => record;
  const phases = new PublicationPhases(paths.root, runId, randomUUID(), project, record.taskBranch);
  const settle = phases.settle.bind(phases);
  let branchConfirmed = false;
  phases.settle = (outcome, mr) => {
    if (!branchConfirmed && boundary === 'push-sent') die();
    settle(outcome, mr);
    branchConfirmed = true;
  };
  await publishCheckout(
    {
      ...common,
      phases,
      checkouts,
      storageDir: store,
      run: { runId, runSeq: 1 },
      assignment: { teamId: 'T', channelId: 'C', instanceId: 'test' },
      redact: (s) => s,
      mirrorLock: (work) => work(),
      beforeRemote: async () => {
        if (boundary === 'before-push') die();
      },
      authorize: async () => {
        if (branchConfirmed && boundary === 'branch-confirmed') die();
      },
      fetchMedia: async () => [
        { name: 'evidence.png', content: Buffer.from('89504e470d0a1a0a0000', 'hex') },
      ],
      gitlab: async (operation) => {
        let data: unknown;
        switch (operation.kind) {
          case 'get_current_user':
            data = { name: 'Fixture', email: 'test@localhost.example' };
            break;
          case 'list_merge_requests':
            data = [];
            break;
          case 'upload_project_file':
            if (boundary === 'upload') die();
            data = {
              markdown: '![shot](/uploads/1/evidence.png)',
              full_path: '/-/project/' + id + '/uploads/1/evidence.png',
            };
            break;
          case 'create_merge_request':
            if (boundary === 'create') die();
            data = {
              ...operation,
              iid: 42,
              project_id: id,
              source_project_id: id,
              target_project_id: id,
              web_url: 'https://127.0.0.1/' + project + '/-/merge_requests/42',
              state: 'opened',
            };
            break;
          default:
            throw new Error('unexpected operation ' + operation.kind);
        }
        return {
          ok: true,
          data,
          operation: operation.kind,
          project,
          warnings: [],
          pagination: {},
          truncated: false,
        };
      },
    },
    { project, title: 'Change the fixture' },
  );
  assert.equal(boundary, 'published');
  die();
}

if (path.basename(process.argv[1]!) === 'publication-crash.mjs') {
  const [, , store, workspaceId, runId, boundary] = process.argv;
  await publishUntilCrash(store!, workspaceId!, runId!, boundary as Boundary);
}
