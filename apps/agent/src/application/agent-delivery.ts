import type { NativeAgentOptions, NativeAgentSender } from './agent-options.js';
import { digest, fail, reason } from './agent-support.js';
import { CoordinatorError } from './errors.js';
import type { createNativeAgentStorage } from '../infrastructure/storage/agent-storage.js';
import type { createNativeAgentAuthority } from './agent-authority.js';
import type { IdentityRow } from './agent-options.js';
import type { CoordinatorConfig } from './configuration/config.js';
import type { Pool } from 'pg';
import { fixRunSlug } from '../domain/publication/ci-watch.js';
import type { readNativeRun } from '../mastra/runtime/inspection.js';
import { buildAnswerFooter } from '../domain/delivery/replies.js';
import { answerPreview, splitLongAnswer } from '../domain/delivery/long-answer.js';

type Inspection = {
  delivery: Record<string, unknown> | null;
  suspended: Awaited<ReturnType<typeof readNativeRun>>['suspended'];
  actions: { action: string }[];
  active: boolean;
};

function buttonChoices(question: NonNullable<Inspection['suspended']>) {
  const options = question.options ?? [];
  return !question.multiSelect &&
    question.toolCallId.length <= 255 &&
    options.length > 0 &&
    options.length <= 25 &&
    options.every((o) => o.length <= 75)
    ? { toolCallId: question.toolCallId, options }
    : undefined;
}

/** Owns current recipient checks and transport receipts. Unknown effects are never retried.
 * Settings changes apply to new requests: a finished run is presented under the
 * settings it was accepted with. Authorization changes apply immediately. */
/**
 * Phase C: runs `work` under a fix run's notice lock (a session advisory
 * lock on its own connection). The presentation of the run's question and
 * the question's withdrawal at the end of its watch take it (C-R12-01). A
 * lock that can't be released goes with its connection.
 */
export async function withQuestionLock<T>(
  pool: Pool,
  runId: string,
  work: () => Promise<T>,
): Promise<T> {
  const client = await pool.connect();
  let broken = false;
  try {
    await client.query('SELECT pg_advisory_lock(hashtextextended($1,1153))', [runId]);
    try {
      return await work();
    } finally {
      await client
        .query('SELECT pg_advisory_unlock(hashtextextended($1,1153))', [runId])
        .catch(() => {
          broken = true;
        });
    }
  } catch (error) {
    broken = true;
    throw error;
  } finally {
    client.release(broken);
  }
}

/**
 * Phase C: withdraws a fix run's question `toolCallId` under its notice
 * lock: the question's notice is claimed (a later presentation posts
 * nothing) and `notice:failure` recorded in one statement, so no reader
 * sees the claim alone (C-R12-02). True when this call recorded it.
 */
export async function withdrawQuestion(
  pool: Pool,
  runId: string,
  toolCallId: string,
  actor: string,
  text: string,
) {
  return withQuestionLock(pool, runId, async () => {
    const { rows } = await pool.query<{ action: string }>(
      "INSERT INTO native_agents.actions(run_id,action,actor,answer_hash) VALUES($1,$2,$3,$4),($1,'notice:failure',$3,$4) ON CONFLICT DO NOTHING RETURNING action",
      [runId, `notice:question:${toolCallId}`, actor, digest(text)],
    );
    return rows.some((a) => a.action === 'notice:failure');
  });
}

/**
 * How long after a send of an answer ended (or, for a send of an earlier
 * process, after this one started) fix admission waits before it asks the
 * Slack app whether its delivery still runs: a request the Slack app reads
 * only after the agent's 180-second wait for `/native-delivery` ended is
 * under way there by then. The Slack app's report decides.
 */
export const UNCERTAIN_SEND_SETTLE_MS = 10 * 60_000;

export function createNativeAgentDelivery(
  options: NativeAgentOptions,
  receipts: ReturnType<typeof createNativeAgentStorage>,
  authority: ReturnType<typeof createNativeAgentAuthority>,
  callbacks: {
    track<T>(work: Promise<T>): Promise<T>;
    result(runId: string, actor: string, owner: string): Promise<unknown>;
    inspect(runId: string, actor: string, owner: string): Promise<Inspection>;
    /**
     * Phase C: whether the run could go on in `cfg` (a fix run needs its
     * watch and the watch's GitLab assignment); a question it couldn't
     * answer is withdrawn like one after a settings change (C-R10-02).
     */
    answerable?(r: IdentityRow, cfg: CoordinatorConfig): Promise<boolean>;
  },
) {
  const { row, admit, runModel } = receipts;
  const { authorize, recipient, policyCurrent } = authority;
  const { track, result, inspect, answerable = async () => true } = callbacks;
  /** When this process started: a send of an earlier process began before it. */
  const startedAtMs = Date.now();
  /** This process's answer sends per run: in flight, and when the last send
   * that left the answer `uncertain` ended. An entry lasts only while a send
   * runs or for `UNCERTAIN_SEND_SETTLE_MS` after such an end. */
  const sends = new Map<string, { inFlight: number; endedAtMs?: number }>();
  const prune = (now: number) => {
    for (const [id, entry] of sends)
      if (!entry.inFlight && now - (entry.endedAtMs ?? 0) >= UNCERTAIN_SEND_SETTLE_MS)
        sends.delete(id);
  };
  /** Current recipient authority for an answer in `outcome` (`retained` before
   * admission, `uncertain` after it, nothing sent yet either way). A refusal is
   * final: the answer is withheld, never retained forever, and the run ID and
   * code are logged. Any other error (transport, timeout) is no decision: the
   * answer stays retained for a later presentation. */
  async function currentRecipient(r: IdentityRow, outcome: 'retained' | 'uncertain') {
    try {
      return { cfg: await recipient(r) };
    } catch (error) {
      if (error instanceof CoordinatorError) {
        const withheld = await options.pool.query(
          "UPDATE native_agents.deliveries SET outcome='withheld' WHERE run_id=$1 AND outcome=$2 RETURNING run_id",
          [r.run_id, outcome],
        );
        if (withheld.rowCount) {
          options.log.warn(`native delivery withheld run_id=${r.run_id} reason=${error.code}`);
          return { withheld: error.code };
        }
      } else if (outcome === 'uncertain')
        await options.pool.query(
          "UPDATE native_agents.deliveries SET outcome='retained' WHERE run_id=$1 AND outcome='uncertain'",
          [r.run_id],
        );
      options.log.warn(`native delivery refused run_id=${r.run_id} reason=${reason(error)}`);
      throw error;
    }
  }
  return {
    /** One-shot presentation. Questions/failures are transport notices, not a
     * second execution snapshot. Receipt BEFORE sending means unknown never replays. */
    present(
      runId: string,
      actor: string,
      owner: string,
      send: NativeAgentSender,
    ): Promise<unknown> {
      return track(
        (async () => {
          const r = await row(runId, actor, owner);
          let cancelledBefore = (
            await options.pool.query(
              "SELECT 1 FROM native_agents.actions WHERE run_id=$1 AND action='cancel'",
              [runId],
            )
          ).rowCount;
          // Joins this process's execution. A refusal here is not fatal: the
          // inspection below decides, but the refusal stays visible.
          if (!cancelledBefore)
            await result(runId, actor, owner).catch((error) =>
              options.log.warn(
                `native presentation result refused run_id=${runId} reason=${reason(error)}`,
              ),
            );
          cancelledBefore = (
            await options.pool.query(
              "SELECT 1 FROM native_agents.actions WHERE run_id=$1 AND action='cancel'",
              [runId],
            )
          ).rowCount;
          // An answer goes to delivery, which decides on current authority
          // itself, also when inspection would refuse the recipient.
          if (
            !cancelledBefore &&
            (
              await options.pool.query('SELECT 1 FROM native_agents.deliveries WHERE run_id=$1', [
                runId,
              ])
            ).rowCount
          )
            return this.deliver(runId, actor, owner, send);
          const inspected = cancelledBefore
            ? {
                delivery: null,
                suspended: undefined,
                actions: [{ action: 'cancel' }],
                active: false,
              }
            : await inspect(runId, actor, owner);
          if (inspected.delivery) return this.deliver(runId, actor, owner, send);
          // A run still executing here has no outcome yet. A notice would claim
          // one and make its later answer undeliverable.
          if (inspected.active) fail('native_run_still_active');
          const cancelled = inspected.actions.some((a) => a.action === 'cancel');
          const cfg = await authorize(r, 'task.read');
          // A question needs an answer, and an answer runs only under the
          // run's accepted settings. After a settings change it could never be
          // answered, so the run ends with the failure notice instead.
          // A question already withdrawn (the end of a fix run's watch) is
          // never posted after it (C-R11-02).
          const withdrawn = inspected.actions.some((a) => a.action === 'notice:failure');
          const asked = cancelled || withdrawn ? undefined : inspected.suspended;
          const current = asked ? await policyCurrent(r, cfg) : true;
          const question = asked && current && (await answerable(r, cfg)) ? asked : undefined;
          const choices = question && buttonChoices(question);
          const text = cancelled
            ? 'Stopped. Unconfirmed work will not restart or deliver.'
            : question
              ? answerPreview(
                  [
                    question.question,
                    ...(choices ? [] : (question.options ?? []).map((o) => `• ${o}`)),
                  ].join('\n'),
                )
              : 'No confirmed answer. Execution stopped or was refused; no automatic replay. Submit a fresh authorized request.';
          const action = cancelled
            ? 'notice:cancel'
            : question
              ? `notice:question:${question.toolCallId}`
              : 'notice:failure';
          const post = async () => {
            const admitted = await options.pool.query(
              'INSERT INTO native_agents.actions(run_id,action,actor,answer_hash) VALUES($1,$2,$3,$4) ON CONFLICT DO NOTHING RETURNING action',
              [runId, action, actor, digest(text)],
            );
            if (!admitted.rowCount) return { duplicate: true, notice: action };
            if (action === 'notice:failure')
              options.log.warn(
                asked
                  ? `native failure notice run_id=${runId}; question withdrawn reason=${current ? 'ci_fix_assignment_revoked' : 'execution_policy_changed_start_fresh'}`
                  : `native failure notice run_id=${runId}; no retained answer`,
              );
            await authorize(r, 'task.read');
            try {
              const sent = await send({
                operationId: noticeOperationId(runId, action),
                taskKey: r.task_key,
                channel: r.accepted.channelId,
                rootTs: r.accepted.rootTs,
                requesterUserId: r.accepted.userId,
                text,
                choices,
              });
              await authorize(r, 'task.read');
              if (sent.ts) await admit(r, `ack:${action}`);
              else options.log.warn(`native notice unconfirmed run_id=${runId} notice=${action}`);
              return { notice: action, outcome: sent.ts ? 'delivered' : 'uncertain' };
            } catch (error) {
              options.log.warn(
                `native notice unconfirmed run_id=${runId} notice=${action} reason=${reason(error)}`,
              );
              return { notice: action, outcome: 'uncertain' };
            }
          };
          // A fix run's question is posted (from its notice to the send) only
          // under the run's notice lock, which its withdrawal takes too: the
          // question goes before the withdrawal, or not at all (C-R12-01).
          if (!question || fixRunSlug(r.accepted.eventId) === null) return post();
          return withQuestionLock(options.pool, runId, async () =>
            (
              await options.pool.query(
                "SELECT 1 FROM native_agents.actions WHERE run_id=$1 AND action='notice:failure'",
                [runId],
              )
            ).rowCount
              ? { duplicate: true, notice: 'notice:failure' }
              : post(),
          );
        })(),
      );
    },
    async deliveryAuthority(runId: string, actor: string, owner: string, operationId: string) {
      const r = await row(runId, actor, owner);
      await recipient(r);
      const admitted = await options.pool.query(
        "SELECT 1 FROM native_agents.deliveries WHERE run_id=$1 AND operation_id=$2 AND outcome='uncertain'",
        [runId, operationId],
      );
      if (!admitted.rowCount) fail('delivery_not_admitted');
      return { ok: true };
    },
    /** Transport owns Slack; this boundary owns current recipient authority and
     * the one-shot delivery identity. Unknown sends stay uncertain, never retry. */
    deliver(
      runId: string,
      actor: string,
      owner: string,
      send: NativeAgentSender,
    ): Promise<Record<string, unknown>> {
      // Registered before the answer can turn `uncertain`, until its send ended.
      const sending = sends.get(runId) ?? { inFlight: 0 };
      sending.inFlight += 1;
      sends.set(runId, sending);
      // Set once this call turned the answer `uncertain` (only one does), and
      // cleared when its send confirmed or withheld it. A presentation of an
      // answer already sent, or already uncertain, leaves the record alone.
      let left = false;
      return track(
        (async () => {
          const r = await row(runId, actor, owner);
          const before = await currentRecipient(r, 'retained');
          if ('withheld' in before) return { outcome: 'withheld', reason: before.withheld };
          // Every executed run records its model before its first segment, so
          // only a run without an answer lacks one.
          const used = await runModel(r);
          if (
            !used &&
            (
              await options.pool.query(
                "SELECT 1 FROM native_agents.deliveries WHERE run_id=$1 AND outcome='retained'",
                [runId],
              )
            ).rowCount
          )
            fail('run_model_unrecorded');
          const d = (
            await options.pool.query(
              `UPDATE native_agents.deliveries SET outcome='uncertain'
        WHERE run_id=$1 AND outcome='retained' RETURNING *`,
              [runId],
            )
          ).rows[0];
          if (!d) return { duplicate: true, ...(await inspect(runId, actor, owner)).delivery };
          left = true;
          // Recheck after admission. Revocation denies sending and cannot confirm a
          // stale owner even when an external ACK arrives after revocation/cancel.
          const admitted = await currentRecipient(r, 'uncertain');
          if ('withheld' in admitted) {
            left = false;
            return { outcome: 'withheld', operationId: d.operation_id, reason: admitted.withheld };
          }
          // Logged once: only one delivery passes admission. An unknown current
          // definition is no reason to log a change.
          if (!(await policyCurrent(r, admitted.cfg).catch(() => true)))
            options.log.info(`native delivery policy_changed_delivered run_id=${runId}`);
          try {
            // Above Slack's limit the message carries a preview, and the full
            // answer goes to the thread as a file in the same one-shot delivery.
            const long = splitLongAnswer(d.text);
            if (long && long.file.sha256 !== d.sha256) fail('answer_file_identity_mismatch');
            const sent = await send({
              operationId: d.operation_id,
              taskKey: r.task_key,
              channel: r.accepted.channelId,
              rootTs: r.accepted.rootTs,
              text: long ? long.preview : d.text,
              footer: buildAnswerFooter(
                admitted.cfg.modelPolicy.models.find(({ key }) => key === used!.key)?.label ??
                  used!.key,
                used!.effort,
              ),
              feedbackRunId: runId,
              requesterUserId: r.accepted.userId,
              ...(long ? { answerFile: long.file, authority: { runId, actor, owner } } : {}),
            });
            await recipient(r);
            if (long) {
              // The file outcome is a receipt for inspection; a failed or unknown
              // upload is never retried. The message says so to the user.
              const a = sent.answerFile;
              const attached =
                a?.attached === true &&
                /^F[A-Z0-9]+$/.test(a.fileId) &&
                a.sha256 === d.sha256 &&
                a.bytes === long.file.bytes;
              await options.pool.query(
                'INSERT INTO native_agents.actions(run_id,action,actor,answer_hash) VALUES($1,$2,$3,$4) ON CONFLICT DO NOTHING',
                [
                  runId,
                  `answer-file:${attached ? a.fileId : 'unattached'}`,
                  r.accepted.userId,
                  d.sha256,
                ],
              );
            }
            if (!sent.ts) fail('delivery_receipt_missing');
            const confirmed = await options.pool.query(
              `UPDATE native_agents.deliveries SET outcome='delivered',slack_ts=$2 WHERE run_id=$1 AND outcome='uncertain' AND EXISTS(SELECT 1 FROM native_agents.tasks WHERE task_key=$3 AND owner=$4) AND NOT EXISTS(SELECT 1 FROM native_agents.actions WHERE run_id=$1 AND action='cancel') RETURNING run_id`,
              [runId, sent.ts, r.task_key, r.owner],
            );
            if (!confirmed.rowCount) fail('delivery_confirmation_refused');
            left = false;
            return {
              outcome: 'delivered',
              operationId: d.operation_id,
              sha256: d.sha256,
              bytes: d.bytes,
            };
          } catch (error) {
            // Unknown sends stay uncertain and are never retried; say why.
            options.log.warn(
              `native delivery uncertain run_id=${runId} operation_id=${d.operation_id} reason=${reason(error)}`,
            );
            return { outcome: 'uncertain', operationId: d.operation_id };
          }
        })().finally(() => {
          sending.inFlight -= 1;
          if (left) sending.endedAtMs = Date.now();
          prune(Date.now());
        }),
      );
    },
    /**
     * Phase C: whether the run's `uncertain` answer (its delivery
     * `operationId`) can no longer reach Slack. An uncertain answer is never
     * sent again (no replay), so only a send already under way can still
     * post it: one of this agent process, or one the Slack app still runs
     * for an earlier request. Settled once no send of the run runs here,
     * `UNCERTAIN_SEND_SETTLE_MS` have passed since this process's last send
     * of it ended (or since this process started, for an earlier process's
     * send), and the Slack app reports no delivery of the operation under
     * way (`sendInFlight`). Without that report, or when it fails, the
     * answer is not settled. Fix admission waits for it (C-R8-02 side
     * effect).
     */
    async answerSettled(runId: string, operationId: string, now = Date.now()) {
      prune(now);
      const sending = sends.get(runId);
      if (sending?.inFlight) return false;
      if (now - (sending?.endedAtMs ?? startedAtMs) < UNCERTAIN_SEND_SETTLE_MS) return false;
      if (!options.sendInFlight) return false;
      return (await options.sendInFlight(operationId).catch(() => true)) === false;
    },
  };
}

/** A notice's one-shot delivery identity (UUID-shaped). */
export function noticeOperationId(runId: string, action: string) {
  const h = digest(`${runId}:${action}`);
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20, 32)}`;
}
