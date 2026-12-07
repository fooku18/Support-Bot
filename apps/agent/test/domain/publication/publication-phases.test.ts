import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import {
  interruptedPublications,
  PublicationPhases,
} from '../../../src/domain/publication/publication-phases.js';

const temp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'publication-phases-'));
let root: string;
afterEach(() => {
  vi.restoreAllMocks();
  fs.rmSync(root, { recursive: true, force: true });
});

it('separates refused pushes, acknowledged uploads and a same-head MR update across attempts', () => {
  root = temp();
  const project = 'group/one';
  const branch = 'support-agent/task';
  const commit = 'a'.repeat(40);
  const known = { iid: 42, url: 'https://gitlab.example/group/one/-/merge_requests/42' };
  const failed = new PublicationPhases(root, 'run', 'one', project, branch);
  failed.foundMr(known);
  expect(interruptedPublications(root, 'run', [])[0]).toContain(known.url);
  failed.sent({ kind: 'push', commit });
  expect(interruptedPublications(root, 'run', [])[0]).toContain(known.url);
  failed.settle('refused');
  const update = new PublicationPhases(root, 'run', 'two', project, branch);
  update.foundMr(known);
  update.alreadyPresent(commit);
  expect(interruptedPublications(root, 'run', []).join('\n')).toContain(
    'No update was sent by this attempt.',
  );
  update.sent({ kind: 'upload', name: 'attached.png' });
  update.settle('confirmed');
  update.sent({ kind: 'update', mr: known });
  const reports = interruptedPublications(root, 'run', [
    { run_id: 'earlier', project: 'group/unrelated', outcome: 'uncertain', evidence: null },
    { run_id: 'run', project, outcome: 'uncertain', evidence: { publicationId: 'two' } },
  ]);
  expect(reports).toHaveLength(2);
  expect(reports[0]).toContain('was refused. Nothing new was pushed.');
  expect(reports[0]).toContain(known.url);
  expect(reports[1]).toContain('No push was sent');
  expect(reports[1]).toContain('update of !42 (' + known.url + ') was sent but not confirmed');
  expect(reports[1]).not.toContain('attached.png');
  update.settle('confirmed', known);
  expect(interruptedPublications(root, 'run', [])[1]).toContain(
    'final branch check is unconfirmed',
  );
});

it('omits empty preparations superseded in the same project but keeps a final before-push attempt', () => {
  root = temp();
  let time = 0;
  vi.spyOn(Date, 'now').mockImplementation(() => ++time);
  const attempt = (id: string, project = 'group/app') =>
    new PublicationPhases(root, 'run', id, project, 'branch');
  attempt('first');
  attempt('second');
  attempt('other', 'group/other');
  attempt('third').sent({ kind: 'push', commit: 'a'.repeat(40) });
  const reports = interruptedPublications(root, 'run', []);
  expect(reports).toHaveLength(2);
  expect(reports[0]).toContain('group/other — Stopped before pushing');
  expect(reports[1]).toMatch(/group\/app — The push .* is unconfirmed/);
});

it('uses the generic interruption notice when phase evidence is missing or unreadable', () => {
  root = temp();
  const project = 'group/one';
  const receipts = [
    {
      run_id: 'run',
      project,
      outcome: 'uncertain',
      evidence: { publicationId: 'attempt' },
    },
  ];
  const gap = ['Some publication evidence could not be read. Check GitLab.'];
  expect(interruptedPublications(root, 'run', [])).toEqual([]);
  expect(interruptedPublications(root, 'run', receipts)).toEqual(gap);
  expect(
    interruptedPublications(root, 'run', [
      {
        run_id: 'run',
        project,
        outcome: 'confirmed',
        evidence: { mrIid: 2, mrUrl: 'https://gitlab.example/mr/2' },
      },
    ]),
  ).toEqual(gap);
  new PublicationPhases(root, 'run', 'attempt', project, 'branch');
  const file = path.join(root, 'publication', 'runs', 'run', 'attempt.json');
  const attempt = JSON.parse(fs.readFileSync(file, 'utf8'));
  for (const broken of [
    '{',
    JSON.stringify({ ...attempt, workspaceId: 'another-task' }),
    JSON.stringify({ ...attempt, project: 'group/wrong' }),
    JSON.stringify({
      ...attempt,
      steps: [
        {
          effect: { kind: 'restore', mr: { iid: 42, url: 'https://gitlab.example/mr/42' } },
          outcome: 'confirmed',
        },
      ],
    }),
    JSON.stringify({
      ...attempt,
      steps: [{ effect: { kind: 'push', commit: 'a'.repeat(40) }, outcome: 'invalid' }],
    }),
  ]) {
    fs.writeFileSync(file, broken);
    expect(interruptedPublications(root, 'run', receipts)).toEqual(gap);
  }
  new PublicationPhases(root, 'run', 'healthy', 'group/other', 'branch');
  const reports = interruptedPublications(root, 'run', receipts);
  expect(reports.join('\n')).toContain('group/other — Stopped before pushing');
  expect(reports.join('\n')).toContain('could not be read');
  expect(reports.join('\n')).not.toContain('group/one — Stopped');
});
