import fs from 'node:fs';
import path from 'node:path';
import { z } from 'zod';
import { atomicWrite } from '../../infrastructure/storage/atomic-write.js';
import { PublisherError } from './publisher.js';

const mrSchema = z.object({
  iid: z.number().int().positive(),
  url: z.url({ protocol: /^https$/ }),
});
const commitSchema = z.string().regex(/^[a-f0-9]{40}(?:[a-f0-9]{24})?$/);
const effectSchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('push'), commit: commitSchema }),
  z.object({ kind: z.literal('upload'), name: z.string().min(1) }),
  z.object({ kind: z.literal('create') }),
  z.object({ kind: z.literal('update'), mr: mrSchema }),
  z.object({ kind: z.enum(['draft', 'restore']), mr: mrSchema }),
]);
const attemptSchema = z.object({
  version: z.literal(1),
  workspaceId: z.string().min(1),
  runId: z.string().min(1),
  publicationId: z.string().min(1),
  project: z.string().min(1),
  branch: z.string().min(1),
  startedAt: z.number().int().nonnegative(),
  steps: z.array(
    z.object({
      effect: effectSchema,
      outcome: z.enum(['sent', 'refused', 'confirmed']),
      mr: mrSchema.optional(),
    }),
  ),
  existingMr: mrSchema.optional(),
  existingHead: commitSchema.optional(),
  completed: z.boolean().optional(),
});
type Mr = z.infer<typeof mrSchema>;
type Effect = z.infer<typeof effectSchema>;
type Attempt = z.infer<typeof attemptSchema>;

function directory(root: string, runId: string) {
  if (!/^[\w-]+$/.test(runId)) throw new Error('invalid publication run ID');
  return path.join(root, 'publication', 'runs', runId);
}

export class PublicationPhases {
  private readonly file: string;
  private readonly data: Attempt;

  constructor(
    root: string,
    runId: string,
    readonly publicationId: string,
    project: string,
    branch: string,
  ) {
    if (!/^[\w-]+$/.test(publicationId)) throw new Error('invalid publication ID');
    this.file = path.join(directory(root, runId), publicationId + '.json');
    this.data = {
      version: 1,
      workspaceId: path.basename(root),
      runId,
      publicationId,
      project,
      branch,
      startedAt: Date.now(),
      steps: [],
    };
    this.save();
  }

  private save(uncertain = false) {
    try {
      atomicWrite(this.file, JSON.stringify(this.data));
    } catch {
      throw new PublisherError('Could not record publication progress.', true, null, uncertain);
    }
  }

  sent(effect: Effect) {
    this.data.steps.push({ effect, outcome: 'sent' });
    this.save();
  }

  settle(outcome: 'confirmed' | 'refused', mr?: Mr) {
    const step = this.data.steps.at(-1);
    if (!step || step.outcome !== 'sent') throw new Error('no pending publication effect');
    step.outcome = outcome;
    if (mr) step.mr = mr;
    this.save(outcome === 'confirmed');
  }

  foundMr(mr: Mr) {
    this.data.existingMr = mr;
    this.save();
  }

  alreadyPresent(commit: string) {
    this.data.existingHead = commit;
    this.save();
  }

  complete() {
    this.data.completed = true;
    this.save(true);
  }
}

function describe(attempt: Attempt): string {
  const push = attempt.steps.find((step) => step.effect.kind === 'push');
  const pushedCommit =
    push?.effect.kind === 'push' && push.outcome === 'confirmed' ? push.effect.commit : undefined;
  const mr = attempt.steps.findLast(
    (step) => step.effect.kind === 'create' || step.effect.kind === 'update',
  );
  const draft = attempt.steps.find((step) => step.effect.kind === 'draft');
  const branch = `\`${attempt.branch}\``;
  if (
    (!attempt.existingHead &&
      !pushedCommit &&
      attempt.steps.some(({ effect }) => ['create', 'update', 'upload'].includes(effect.kind))) ||
    (mr?.outcome === 'confirmed' && !mr.mr) ||
    (attempt.completed && mr?.outcome !== 'confirmed')
  )
    throw new Error('inconsistent publication evidence');
  const lines: string[] = [];
  if (attempt.completed && mr?.mr && mr.outcome === 'confirmed') {
    lines.push(`Published !${mr.mr.iid} (${mr.mr.url}), but the answer was not delivered.`);
  } else if (push?.effect.kind === 'push' && push.outcome === 'sent') {
    lines.push(
      `The push to ${branch} (commit \`${push.effect.commit.slice(0, 12)}\`) is unconfirmed. Check GitLab.`,
    );
  } else if (attempt.existingHead || pushedCommit) {
    lines.push(
      attempt.existingHead
        ? `No push was sent to ${branch} for commit \`${attempt.existingHead.slice(0, 12)}\`.`
        : `The branch ${branch} was pushed (commit \`${pushedCommit?.slice(0, 12)}\`).`,
    );
    if (!mr) {
      if (!attempt.existingMr && !draft)
        lines.push('No merge request was created or updated by this attempt.');
    } else if (mr.outcome === 'confirmed' && mr.mr)
      lines.push(
        `The merge request is !${mr.mr.iid} (${mr.mr.url}). The final branch check is unconfirmed.`,
      );
    else {
      const action =
        mr.effect.kind === 'update'
          ? `update of !${mr.effect.mr.iid} (${mr.effect.mr.url})`
          : 'creation';
      lines.push(
        mr.outcome === 'refused'
          ? `Merge request ${action} was refused.`
          : `Merge request ${action} was sent but not confirmed. Check GitLab.`,
      );
    }
  } else {
    lines.push(
      push?.outcome === 'refused'
        ? `The push to ${branch} was refused. Nothing new was pushed.`
        : draft
          ? `No push was sent to ${branch}.`
          : 'Stopped before pushing. Nothing was published by this attempt.',
    );
  }
  if (attempt.existingMr && !mr && !draft)
    lines.push(
      `The existing merge request is !${attempt.existingMr.iid} (${attempt.existingMr.url}). No update was sent by this attempt.`,
    );
  let drafted: Mr | undefined;
  for (const step of attempt.steps) {
    if (step.effect.kind === 'draft' && step.outcome === 'confirmed') drafted = step.effect.mr;
    if (
      step.effect.kind === 'restore' &&
      (drafted?.iid !== step.effect.mr.iid || drafted.url !== step.effect.mr.url)
    )
      throw new Error('ready restoration without a confirmed draft transition');
    if (!attempt.completed && (step.effect.kind === 'draft' || step.effect.kind === 'restore')) {
      const target = `!${step.effect.mr.iid} (${step.effect.mr.url})`;
      if (step.outcome === 'confirmed')
        lines.push(
          `${target} was ${step.effect.kind === 'draft' ? 'set to draft' : 'restored to ready'}.`,
        );
      else {
        const action = step.effect.kind === 'draft' ? 'draft transition' : 'ready restoration';
        lines.push(
          `The ${action} for ${target} ${step.outcome === 'sent' ? 'is unconfirmed. Check GitLab.' : 'was refused.'}`,
        );
      }
    }
    if (step.effect.kind === 'upload' && step.outcome !== 'confirmed')
      lines.push(
        `The upload of \`${step.effect.name}\` ${step.outcome === 'sent' ? 'is unconfirmed. Check GitLab.' : 'was refused.'}`,
      );
  }
  return `${attempt.project} — ${lines.join('\n')}`;
}

export function interruptedPublications(
  root: string | undefined,
  runId: string,
  receipts: { run_id: string; project: string; outcome: string; evidence: unknown }[],
): string[] {
  const attempts = new Map<
    string,
    { project: string; startedAt: number; prePush: boolean; text: string }
  >();
  let incomplete = false;
  if (root) {
    try {
      const dir = directory(root, runId);
      for (const name of fs
        .readdirSync(dir)
        .filter((entry) => entry.endsWith('.json'))
        .sort()) {
        try {
          const attempt = attemptSchema.parse(
            JSON.parse(fs.readFileSync(path.join(dir, name), 'utf8')),
          );
          if (
            attempt.version !== 1 ||
            attempt.workspaceId !== path.basename(root) ||
            attempt.runId !== runId ||
            attempt.publicationId + '.json' !== name
          )
            throw new Error('publication identity mismatch');
          attempts.set(attempt.publicationId, {
            project: attempt.project,
            startedAt: attempt.startedAt,
            prePush: !attempt.steps.length && !attempt.existingHead,
            text: describe(attempt),
          });
        } catch {
          incomplete = true;
        }
      }
    } catch (error) {
      incomplete = (error as NodeJS.ErrnoException).code !== 'ENOENT';
    }
  }
  for (const receipt of receipts) {
    if (receipt.run_id !== runId) continue;
    const evidence = receipt.evidence as {
      publicationId?: string;
      mrIid?: number;
      mrUrl?: string;
    } | null;
    const id = evidence?.publicationId ?? '';
    const attempt = attempts.get(id);
    if (!attempt || attempt.project !== receipt.project) {
      if (attempt || receipt.outcome !== 'failed') incomplete = true;
      attempts.delete(id);
      continue;
    }
    if (receipt.outcome === 'confirmed' && evidence?.mrIid && evidence.mrUrl)
      attempt.text = `${receipt.project} — Published !${evidence.mrIid} (${evidence.mrUrl}), but the answer was not delivered.`;
  }
  const ordered = [...attempts.values()].sort((a, b) => a.startedAt - b.startedAt);
  const latest = new Map(ordered.map((attempt) => [attempt.project, attempt.startedAt]));
  const reports = ordered
    .filter((attempt) => !attempt.prePush || latest.get(attempt.project) === attempt.startedAt)
    .map((attempt) => attempt.text);
  if (incomplete) reports.push('Some publication evidence could not be read. Check GitLab.');
  return reports;
}

/**
 * Whether a publication's attempt created its merge request: its last merge
 * request write is a creation GitLab did not refuse (confirmed, or sent and
 * unanswered). False after an update, without a write, and without a
 * readable journal; an I/O error other than absence throws.
 */
export function createdMergeRequest(root: string, runId: string, publicationId: string): boolean {
  if (!/^[\w-]+$/.test(publicationId)) return false;
  let raw: string;
  try {
    raw = fs.readFileSync(path.join(directory(root, runId), publicationId + '.json'), 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false;
    throw error;
  }
  let attempt: Attempt;
  try {
    attempt = attemptSchema.parse(JSON.parse(raw));
  } catch {
    return false;
  }
  if (
    attempt.runId !== runId ||
    attempt.publicationId !== publicationId ||
    attempt.workspaceId !== path.basename(root)
  )
    return false;
  const write = attempt.steps.findLast(
    (step) => step.effect.kind === 'create' || step.effect.kind === 'update',
  );
  return write?.effect.kind === 'create' && write.outcome !== 'refused';
}
