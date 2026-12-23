import {
  isModelEffort,
  modelConversationIdentity,
  type ModelEffort,
  type ResolvedModel,
} from '../../contracts/model-catalog.js';
import { INPUT_RECORD_UNCONFIRMED } from '../../contracts/refusals.js';
import { randomUUID } from 'node:crypto';
import type { Pool, PoolClient } from 'pg';
import { forkOfThread } from './forks.js';
import type { IdentityRow } from '../../application/agent-options.js';
import { digest, fail } from '../../application/agent-support.js';
import type { NativeInputReceipt } from '../../domain/files/native-inputs.js';
import { fixRunSlug } from '../../domain/publication/ci-watch.js';
import { isChangeEvent } from '../../domain/sandbox/change.js';
import { isHandoffEvent, routedFrom, type PlanConfirmation } from '../../domain/sandbox/plan.js';
import {
  isUncertainPublication,
  PUBLICATION_UNCERTAIN_REFUSAL,
  PublicationRefusal,
  type PublicationGate,
} from '../../domain/publication/publication-record.js';

const ignoreHeldConnectionError = () => undefined;

/** The action of a new request refused because its channel's settings changed before it started. */
export const SETTINGS_CHANGED = 'refused:settings-changed';

/** Prefix of the action that keeps, from admission, the settings hash a run's question is answered under. */
export const ANSWER_POLICY = 'answer-policy:';

export async function recordAction(
  db: Pick<PoolClient, 'query'>,
  runId: string,
  action: string,
  actor: string,
) {
  await db.query(
    'INSERT INTO native_agents.actions(run_id,action,actor) VALUES($1,$2,$3) ON CONFLICT DO NOTHING',
    [runId, action, actor],
  );
}

/** Refuses a thread in which a run read files under the old record (`input-acquire`). */
export async function requireInputRecords(db: Pick<PoolClient, 'query'>, taskKey: string) {
  const { rowCount } = await db.query(
    `SELECT 1 FROM native_agents.requests r JOIN native_agents.actions a USING (run_id)
      WHERE r.task_key=$1 AND a.action='input-acquire' LIMIT 1`,
    [taskKey],
  );
  if (rowCount) fail(INPUT_RECORD_UNCONFIRMED);
}

export async function claimAction(
  db: Pick<PoolClient, 'query'>,
  runId: string,
  action: string,
  actor: string,
  answer?: string,
) {
  const { rowCount } = await db.query(
    'INSERT INTO native_agents.actions(run_id,action,actor,answer_hash) VALUES($1,$2,$3,$4) ON CONFLICT DO NOTHING RETURNING action',
    [runId, action, actor, answer === undefined ? null : digest(answer)],
  );
  return Boolean(rowCount);
}

export async function cancelCurrentRun(
  client: Pick<PoolClient, 'query'>,
  runId: string,
  actor: string,
  taskKey: string,
  owner: string,
) {
  // Serialize cancellation with the task's stop marker and ownership transfer.
  const current = await client.query(
    `WITH current_owner AS (
      SELECT 1 FROM native_agents.tasks WHERE task_key=$3 AND owner=$4 FOR SHARE
    ), recorded AS (
      INSERT INTO native_agents.actions(run_id,action,actor)
      SELECT $1,'cancel',$2 FROM current_owner ON CONFLICT DO NOTHING
    ) SELECT 1 FROM current_owner`,
    [runId, actor, taskKey, owner],
  );
  if (!current.rowCount) fail('stale_owner');
}

/** The confirming run and its successors are serialized by the segment lock.
 * A confirmation is written on an admitted resume. Any further resumes of
 * that run also precede its successors. Use the workspace timestamp when the
 * resume receipt is absent. */
export async function planCancelled(
  db: Pick<PoolClient, 'query'>,
  taskKey: string,
  record: PlanConfirmation,
): Promise<boolean> {
  const result = await db.query(
    `SELECT 1 FROM native_agents.actions c JOIN native_agents.requests r USING (run_id)
      WHERE r.task_key=$1 AND c.action='cancel'
        AND (c.run_id=$2 OR c.created_at >= COALESCE(
          (SELECT max(created_at) FROM native_agents.actions WHERE run_id=$2 AND action LIKE 'resume:%'),
          to_timestamp($3::double precision / 1000))) LIMIT 1`,
    [taskKey, record.runId, record.confirmedAtMs],
  );
  return Boolean(result.rowCount);
}

export async function hasUncertainPublication(client: Pick<PoolClient, 'query'>, taskKey: string) {
  const result = await client.query(
    "SELECT 1 FROM native_agents.publications WHERE task_key=$1 AND outcome='uncertain'",
    [taskKey],
  );
  return Boolean(result.rowCount);
}

/** Whether the thread ever published, whatever the outcome. */
export async function hasPublication(client: Pick<PoolClient, 'query'>, taskKey: string) {
  const result = await client.query(
    'SELECT 1 FROM native_agents.publications WHERE task_key=$1 LIMIT 1',
    [taskKey],
  );
  return Boolean(result.rowCount);
}

export async function retryableFix(
  client: Pick<PoolClient, 'query'>,
  runId: string,
  taskKey: string,
) {
  // A failed receipt can follow a successful branch push and a refused MR update.
  const refusal = await client.query(
    `SELECT 1 FROM native_agents.actions WHERE run_id=$1 AND action=$2 AND NOT EXISTS
             (SELECT 1 FROM native_agents.publications WHERE run_id=$1)
             AND NOT EXISTS (SELECT 1 FROM native_agents.publications WHERE task_key=$3 AND outcome='uncertain')
             AND NOT EXISTS (SELECT 1 FROM native_agents.actions WHERE run_id=$1 AND action='cancel')`,
    [runId, 'fix-config-refusal', taskKey],
  );
  return Boolean(refusal.rowCount);
}

/** Application receipts and segment leases only. Framework execution stays in Mastra.
 * The caller retains the advisory-lock connection across admission and execution. */
export function createNativeAgentStorage(pool: Pool) {
  let taskLeases = 0;
  async function taskLock(taskKey: string, globalLimit: number) {
    // Reserve synchronously, before awaiting a connection or changing owner or
    // request rows. A refused event stays retryable; no queue is created.
    const limit = Math.min(globalLimit, (pool.options.max ?? 10) - 3);
    if (taskLeases >= limit) fail('native_capacity');
    taskLeases++;
    let client: PoolClient | undefined;
    try {
      client = await pool.connect();
      client.on('error', ignoreHeldConnectionError);
      const held = (
        await client.query('SELECT pg_try_advisory_lock(hashtextextended($1,1152)) AS held', [
          taskKey,
        ])
      ).rows[0]?.held;
      if (!held) fail('task_busy');
      return client;
    } catch (error) {
      client?.off('error', ignoreHeldConnectionError);
      client?.release();
      taskLeases--;
      throw error;
    }
  }
  async function unlock(client: PoolClient, taskKey: string) {
    try {
      await client.query('SELECT pg_advisory_unlock(hashtextextended($1,1152))', [taskKey]);
    } finally {
      client.off('error', ignoreHeldConnectionError);
      client.release();
      taskLeases--;
    }
  }
  async function row(runId: string, actor: string, owner: string) {
    if (!/^[a-f0-9-]{36}$/.test(runId)) fail('invalid_run');
    const r = (
      await pool.query<IdentityRow>('SELECT * FROM native_agents.requests WHERE run_id=$1', [runId])
    ).rows[0];
    if (!r || r.accepted.userId !== actor || r.owner !== owner) fail('stale_or_wrong_owner');
    return r;
  }
  async function stopped(r: IdentityRow) {
    const found = await pool.query(
      "SELECT 1 FROM native_agents.actions WHERE run_id=$1 AND action='cancel'",
      [r.run_id],
    );
    if (found.rowCount) fail('cancelled_no_replay');
  }
  /** The hash recorded with {@link ANSWER_POLICY}; undefined for a run admitted without one. */
  async function answerPolicy(r: IdentityRow) {
    const { rows } = await pool.query<{ action: string }>(
      'SELECT action FROM native_agents.actions WHERE run_id=$1 AND action LIKE $2',
      [r.run_id, `${ANSWER_POLICY}%`],
    );
    return rows[0]?.action.slice(ANSWER_POLICY.length);
  }
  async function admit(r: IdentityRow, action: string, answer?: string) {
    if (!(await claimAction(pool, r.run_id, action, r.accepted.userId, answer)))
      fail('already_admitted_do_not_replay');
  }
  /** Records the model key and effort a run executes with, once, before its first segment
   * is admitted. A resume keeps the first record: it runs only under the
   * accepted execution policy, which covers the model. A `!restart` hides the
   * thread's earlier conversations: the first run after it starts a new one
   * (`restarted` until a reply in it was delivered). */
  async function recordModel(
    r: IdentityRow,
    model: ResolvedModel,
    skillsDigest: string | null = null,
  ) {
    await recordAction(
      pool,
      r.run_id,
      `model:${model.key}${model.effort ? `:${model.effort}` : ''}`,
      r.accepted.userId,
    );
    // A GitLab mention or CI repair run keeps its own memory: it neither joins
    // nor starts the thread's conversation, so it never takes a restart or a
    // model change from the thread's next Slack request.
    if (r.accepted.mention || fixRunSlug(r.accepted.eventId) !== null)
      return {
        epoch: `isolated-${r.run_id}`,
        changed: false,
        skillsChanged: false,
        restarted: false,
      };
    const modelHash = digest(JSON.stringify(modelConversationIdentity(model)));
    // No colons in identityPart so `split_part(action, ':', 3)` stays `${epoch}` for `inputReceipts`.
    const identityPart = skillsDigest ? `${modelHash}+${skillsDigest}` : modelHash;
    const prefix = `model-conversation:${identityPart}:`;
    async function epochResult(action: string) {
      const [epoch, marker] = action.slice(prefix.length).split(':');
      if (!epoch) fail('execution_policy_changed_start_fresh');
      if (marker !== 'changed' && marker !== 'skills' && marker !== 'restarted')
        return { epoch, changed: false, skillsChanged: false, restarted: false };
      // Keep the notice pending across suspension and failed first attempts,
      // until a completed reply in the epoch has retained it.
      const { rowCount } = await pool.query(
        `SELECT 1 FROM native_agents.requests r
         JOIN native_agents.actions a ON a.run_id=r.run_id AND a.action=$2
         JOIN native_agents.deliveries d ON d.run_id=r.run_id
         WHERE r.task_key=$1 LIMIT 1`,
        [r.task_key, action],
      );
      return {
        epoch,
        changed: marker === 'changed' && !rowCount,
        skillsChanged: marker === 'skills' && !rowCount,
        restarted: marker === 'restarted' && !rowCount,
      };
    }
    const existing = await pool.query<{ action: string }>(
      "SELECT action FROM native_agents.actions WHERE run_id=$1 AND action LIKE 'model-conversation:%'",
      [r.run_id],
    );
    const action = existing.rows[0]?.action;
    if (action) {
      if (!action.startsWith(prefix)) fail('execution_policy_changed_start_fresh');
      return epochResult(action);
    }
    const previous = await pool.query<{ action: string }>(
      `SELECT a.action FROM native_agents.requests r
       JOIN native_agents.actions a ON a.run_id=r.run_id
       LEFT JOIN native_agents.thread_state s ON s.task_key=r.task_key
       WHERE r.task_key=$1 AND r.run_id<>$2 AND
             NOT (r.accepted ? 'mention') AND r.event_id NOT LIKE 'ci-fix:%' AND
             (s.restarted_at IS NULL OR a.created_at > s.restarted_at) AND
             (a.action LIKE 'model-conversation:%' OR (a.action LIKE 'model:%' AND
               NOT EXISTS (SELECT 1 FROM native_agents.actions m WHERE m.run_id=r.run_id AND m.action LIKE 'model-conversation:%')))
       ORDER BY a.created_at DESC LIMIT 1`,
      [r.task_key, r.run_id],
    );
    const last = previous.rows[0]?.action;
    const sameConversation = last?.startsWith(prefix) ?? false;
    const sameModel =
      Boolean(last) &&
      (last!.startsWith(`model-conversation:${modelHash}:`) ||
        last!.startsWith(`model-conversation:${modelHash}+`));
    // The route's answer, the plan confirmation or the pressed Create MR button
    // already said what starts.
    const expected =
      routedFrom(r.accepted.eventId) !== null ||
      isHandoffEvent(r.accepted.eventId) ||
      isChangeEvent(r.accepted.eventId);
    const restarted =
      !last &&
      Boolean(
        (
          await pool.query(
            'SELECT 1 FROM native_agents.thread_state WHERE task_key=$1 AND restarted_at IS NOT NULL',
            [r.task_key],
          )
        ).rowCount,
      );
    const marker =
      expected || sameConversation
        ? ''
        : last
          ? sameModel
            ? ':skills'
            : ':changed'
          : restarted
            ? ':restarted'
            : '';
    const nextAction = sameConversation ? last! : prefix + r.run_id + marker;
    await pool.query('INSERT INTO native_agents.actions(run_id,action,actor) VALUES($1,$2,$3)', [
      r.run_id,
      nextAction,
      r.accepted.userId,
    ]);
    return epochResult(nextAction);
  }
  async function recordLoadedSkill(
    r: IdentityRow,
    epoch: string,
    skillId: string,
    skillDigest: string,
  ) {
    await recordAction(
      pool,
      r.run_id,
      `skill-loaded:${epoch}:${skillId}:${skillDigest}`,
      r.accepted.userId,
    );
  }
  async function listLoadedSkills(taskKey: string, epoch: string): Promise<Map<string, string>> {
    const prefix = `skill-loaded:${epoch}:`;
    const { rows } = await pool.query<{ action: string }>(
      `SELECT a.action FROM native_agents.requests r
       JOIN native_agents.actions a ON a.run_id=r.run_id
       WHERE r.task_key=$1 AND a.action LIKE $2`,
      [taskKey, `${prefix}%`],
    );
    const loaded = new Map<string, string>();
    for (const row of rows) {
      const rest = row.action.slice(prefix.length);
      const sep = rest.indexOf(':');
      if (sep <= 0) continue;
      loaded.set(rest.slice(0, sep), rest.slice(sep + 1));
    }
    return loaded;
  }
  /**
   * The web access state of a Slack run's conversation (`web-access.ts`), from
   * `native_agents.actions` of the thread's Slack requests:
   * `web-taint:<epoch>` (the latch), `web-clean:<epoch>` (the conversation
   * started under this policy) and `web-url:<key>` (a link a person sent;
   * the key is a hash, never the URL).
   *
   * The latch holds for the whole Slack thread, across model changes and
   * `!restart`: a new conversation reads the thread from its first message
   * (its epoch has no `thread-seen` receipt), the app's earlier answers
   * included, so what a latched conversation read can be quoted there. A
   * GitLab mention or CI repair run (`isolated`) counts as private from its
   * start: its prompt carries GitLab content. A conversation counts as clean
   * only with its `web-clean` marker, or when this run starts it, every
   * earlier conversation of the thread has one and, in a `!fork` thread, the
   * source thread is clean by the same rule: a new conversation of a fork
   * reads the source thread, the app's answers included, also those from
   * before a `!restart` there. Anything else, such as a conversation from
   * before the policy, counts as private and is marked so, which a fork of
   * this thread inherits in turn.
   */
  async function webAccessState(r: IdentityRow, epoch: string, start: boolean) {
    if (r.accepted.mention || fixRunSlug(r.accepted.eventId) !== null)
      return { latched: true, humanUrls: [] as string[] };
    const thread = await threadWebMarkers(r.task_key);
    const { tainted, clean } = thread;
    let latched = tainted || !clean.has(epoch);
    if (!tainted && !clean.has(epoch) && start && epoch === r.run_id) {
      latched =
        thread.earlier.some((other) => other !== epoch && !clean.has(other)) ||
        !(await forkSourceClean(r.task_key));
      if (!latched) await recordWebAccess(r, [`web-clean:${epoch}`]);
    }
    if (latched && !tainted) await recordWebAccess(r, [`web-taint:${epoch}`]);
    return { latched, humanUrls: thread.humanUrls };
  }
  /**
   * A thread's web access markers; `earlier` names its conversations. A
   * `!restart` scopes none of them: the next conversation reads the thread
   * from its first message.
   */
  async function threadWebMarkers(taskKey: string) {
    const { rows } = await pool.query<{ action: string; run_id: string }>(
      `SELECT a.action, a.run_id
       FROM native_agents.requests r
       JOIN native_agents.actions a ON a.run_id=r.run_id
       WHERE r.task_key=$1 AND NOT (r.accepted ? 'mention') AND r.event_id NOT LIKE 'ci-fix:%' AND
             (a.action LIKE 'web-%' OR a.action LIKE 'model-conversation:%' OR a.action LIKE 'model:%')`,
      [taskKey],
    );
    const humanUrls = rows.flatMap((row) =>
      row.action.startsWith('web-url:') ? [row.action.slice('web-url:'.length)] : [],
    );
    const clean = new Set(
      rows.flatMap((row) =>
        row.action.startsWith('web-clean:') ? [row.action.slice('web-clean:'.length)] : [],
      ),
    );
    const tainted = rows.some((row) => row.action.startsWith('web-taint:'));
    // Earlier conversations. A run with only a legacy `model:` row (no
    // `model-conversation:` one) names none.
    const conversing = new Set(
      rows.flatMap((row) => (row.action.startsWith('model-conversation:') ? [row.run_id] : [])),
    );
    const earlier = rows.flatMap((row) =>
      row.action.startsWith('model-conversation:')
        ? [row.action.split(':')[2] ?? '']
        : row.action.startsWith('model:') && !conversing.has(row.run_id)
          ? ['']
          : [],
    );
    return { humanUrls, clean, tainted, earlier };
  }
  /**
   * Whether a `!fork` thread's source is clean: not latched, and each of its
   * conversations, also those before a `!restart`, has a `web-clean`
   * marker. True for a thread that is no fork.
   */
  async function forkSourceClean(taskKey: string) {
    const fork = await forkOfThread(pool, taskKey);
    if (!fork) return true;
    const source = await threadWebMarkers(fork.source_task_key);
    return !source.tainted && source.earlier.every((other) => source.clean.has(other));
  }
  /** Inserts web access markers of the run; a repeated marker is kept once. */
  async function recordWebAccess(r: IdentityRow, actions: string[]) {
    if (!actions.length) return;
    await pool.query(
      `INSERT INTO native_agents.actions(run_id,action,actor)
       SELECT $1, action, $3 FROM unnest($2::text[]) AS action ON CONFLICT DO NOTHING`,
      [r.run_id, actions, r.accepted.userId],
    );
  }
  /** Whether `!mute` silences the thread's unprompted replies. */
  async function threadMuted(db: Pick<PoolClient, 'query'>, taskKey: string) {
    const { rowCount } = await db.query(
      'SELECT 1 FROM native_agents.thread_state WHERE task_key=$1 AND muted_at IS NOT NULL',
      [taskKey],
    );
    return Boolean(rowCount);
  }
  /** The newest earlier request whose finished segment gave this model
   * conversation the thread up to it; null when the conversation has none. */
  async function threadSeenThrough(
    r: IdentityRow,
    conversation: { epoch: string },
    before: string,
  ) {
    const { rows } = await pool.query<{ ts: string | null }>(
      `SELECT max(r.accepted->>'messageTs') AS ts FROM native_agents.requests r
       JOIN native_agents.actions a ON a.run_id=r.run_id AND a.action=$2
       WHERE r.task_key=$1 AND r.run_id<>$3 AND r.accepted->>'messageTs' < $4`,
      [r.task_key, `thread-seen:${conversation.epoch}`, r.run_id, before],
    );
    return rows[0]?.ts ?? null;
  }
  // The receipt advances only to the verified Slack message. A button or
  // scheduled read can reach later without skipping replies or their files
  // on the next ordinary turn.
  async function recordThreadSeen(r: IdentityRow, conversation: { epoch: string }) {
    await recordAction(pool, r.run_id, `thread-seen:${conversation.epoch}`, r.accepted.userId);
  }
  /** The fork's source thread reached this model conversation (`forks.ts`). */
  async function recordForkContext(r: IdentityRow, conversation: { epoch: string }) {
    await recordAction(pool, r.run_id, `fork-context:${conversation.epoch}`, r.accepted.userId);
  }
  /** The model key and effort a run executed with; the answer footer names
   * them. A run refused before execution has none. */
  async function runModel(
    r: IdentityRow,
  ): Promise<{ key: string; effort?: ModelEffort } | undefined> {
    const found = await pool.query<{ action: string }>(
      "SELECT action FROM native_agents.actions WHERE run_id=$1 AND action LIKE 'model:%' ORDER BY created_at LIMIT 1",
      [r.run_id],
    );
    const action = found.rows[0]?.action;
    if (!action) return undefined;
    const [, key, effort] = action.split(':');
    return { key: key!, ...(isModelEffort(effort) ? { effort } : {}) };
  }
  /**
   * The input receipts of `r`'s task, or with `ownRun` only `r`'s own (a
   * mention run sees no earlier run's Slack file).
   */
  /** The task's input receipts; with `epoch`, only those of runs in that model
   * conversation (the files it has seen). */
  async function inputReceipts(
    r: IdentityRow,
    ownRun = false,
    epoch?: string,
  ): Promise<NativeInputReceipt[]> {
    // Older acquisition could expose thread files without recording them.
    // An empty receipt array cannot distinguish that from an unreadable file.
    if (!ownRun) await requireInputRecords(pool, r.task_key);
    const rows = await pool.query<{ input_receipts: NativeInputReceipt[] }>(
      `SELECT r.input_receipts
       FROM native_agents.requests r
       WHERE ${ownRun ? 'r.run_id' : 'r.task_key'}=$1
         AND r.input_receipts <> '[]'::jsonb
         ${
           epoch === undefined
             ? ''
             : `AND EXISTS (SELECT 1 FROM native_agents.actions c WHERE c.run_id=r.run_id
                  AND c.action LIKE 'model-conversation:%' AND split_part(c.action, ':', 3)=$2)`
         }`,
      epoch === undefined
        ? [ownRun ? r.run_id : r.task_key]
        : [ownRun ? r.run_id : r.task_key, epoch],
    );
    const bySource = new Map<string, NativeInputReceipt>();
    for (const receipt of rows.rows.flatMap((row) => row.input_receipts)) {
      const key = `${receipt.file.id}:${receipt.file.sourceTs}`;
      const prior = bySource.get(key);
      if (
        prior &&
        (prior.sha256 !== receipt.sha256 || prior.file.revision !== receipt.file.revision)
      )
        fail('input_provenance_changed_start_fresh_thread');
      bySource.set(key, receipt);
    }
    return [...bySource.values()];
  }
  async function sequence(r: IdentityRow) {
    const result = await pool.query(
      'SELECT count(*)::int AS n FROM native_agents.requests WHERE task_key=$1',
      [r.task_key],
    );
    return result.rows[0].n as number;
  }
  /** This run's publication receipts and every uncertain one of its task. */
  async function publicationReceipts(r: IdentityRow) {
    return (
      await pool.query(
        "SELECT run_id,project,outcome,evidence FROM native_agents.publications WHERE task_key=$1 AND (run_id=$2 OR outcome='uncertain') ORDER BY run_id,project",
        [r.task_key, r.run_id],
      )
    ).rows as Array<{ run_id: string; project: string; outcome: string; evidence: unknown }>;
  }
  /**
   * The run's `PublicationGate` (restored from 79f4c4a's `publication:`
   * wrapper in agent-service.ts). Adaptations: a second publication of the
   * same project in one run takes the receipt back to `uncertain` (the
   * primary key is the run and project), and a failure that changed
   * nothing on GitLab for sure resolves the receipt as `failed` instead of
   * leaving it uncertain forever.
   */
  function publicationGate(
    r: IdentityRow,
    guard: () => Promise<void>,
    deploy: { clear(): Promise<void>; entered(): void },
  ): PublicationGate {
    return async (project, send) => {
      await guard();
      await deploy.clear();
      if (await hasUncertainPublication(pool, r.task_key))
        throw new PublicationRefusal(PUBLICATION_UNCERTAIN_REFUSAL);
      let admitted = false;
      let evidence;
      try {
        evidence = await send(async (publicationId) => {
          await guard();
          await deploy.clear();
          deploy.entered();
          const inserted = await pool.query(
            `INSERT INTO native_agents.publications(task_key,run_id,project,outcome,evidence) VALUES($1,$2,$3,'uncertain',$4)
            ON CONFLICT (run_id,project) DO UPDATE SET outcome='uncertain',evidence=EXCLUDED.evidence
            WHERE native_agents.publications.outcome<>'uncertain' RETURNING run_id`,
            [r.task_key, r.run_id, project, JSON.stringify({ publicationId })],
          );
          if (!inserted.rowCount) fail('publication_already_admitted');
          admitted = true;
        });
      } catch (error) {
        // Uncertain: the receipt stays as it is, never replayed. Otherwise nothing changed for sure.
        if (admitted && !isUncertainPublication(error))
          await pool.query(
            "UPDATE native_agents.publications SET outcome='failed',evidence=$3 WHERE run_id=$1 AND project=$2 AND outcome='uncertain'",
            [
              r.run_id,
              project,
              JSON.stringify({
                error: error instanceof Error ? error.message.slice(0, 500) : 'failed',
              }),
            ],
          );
        throw error;
      }
      // GitLab took it: a refusal from here on leaves its receipt unconfirmed.
      await guard().catch((error: unknown) => {
        throw Object.assign(error as object, { uncertain: true });
      });
      const confirmed = await pool
        .query(
          "UPDATE native_agents.publications SET outcome='confirmed',evidence=$3 WHERE run_id=$1 AND project=$2 AND outcome='uncertain' AND EXISTS(SELECT 1 FROM native_agents.tasks WHERE task_key=$4 AND owner=$5) AND NOT EXISTS(SELECT 1 FROM native_agents.actions WHERE run_id=$1 AND action='cancel') RETURNING run_id",
          [r.run_id, project, JSON.stringify(evidence), r.task_key, r.owner],
        )
        // The database may have committed it before the answer was lost.
        .catch((error: unknown) => {
          throw Object.assign(error as object, { uncertain: true });
        });
      if (!confirmed.rowCount)
        throw Object.assign(
          new PublicationRefusal(
            'publication_confirmation_uncertain: GitLab took the publication, but its receipt could not be confirmed (the run was cancelled or lost its task)',
          ),
          { uncertain: true },
        );
      return evidence;
    };
  }
  async function retain(r: IdentityRow, text: string, db: Pick<PoolClient, 'query'> = pool) {
    await db.query(
      `INSERT INTO native_agents.deliveries VALUES($1,$2,$3,$4,$5,'retained',NULL)
      ON CONFLICT DO NOTHING`,
      [r.run_id, randomUUID(), text, digest(text), Buffer.byteLength(text)],
    );
  }
  return {
    taskLock,
    unlock,
    row,
    stopped,
    answerPolicy,
    admit,
    recordModel,
    recordLoadedSkill,
    listLoadedSkills,
    webAccessState,
    recordWebAccess,
    threadMuted,
    threadSeenThrough,
    recordThreadSeen,
    recordForkContext,
    runModel,
    inputReceipts,
    sequence,
    publicationReceipts,
    publicationGate,
    retain,
  };
}
