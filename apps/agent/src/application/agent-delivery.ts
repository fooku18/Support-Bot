import { CANCEL_NOTICE, RETRY_HINT, effectsNotice } from '../domain/delivery/replies.js';
import type { NativeAgentOptions, NativeAgentSender } from './agent-options.js';
import { digest, fail, notSent, reason } from './agent-support.js';
import { CoordinatorError } from './errors.js';
import { ANSWERED_ELSEWHERE } from '../contracts/refusals.js';
import {
  claimAction,
  recordAction,
  SETTINGS_CHANGED,
  type createNativeAgentStorage,
} from '../infrastructure/storage/agent-storage.js';
import type { createNativeAgentAuthority } from './agent-authority.js';
import type { IdentityRow } from './agent-options.js';
import type { CoordinatorConfig } from './configuration/config.js';
import type { Pool } from 'pg';
import { CHANGE_OFFER } from '../domain/sandbox/change.js';
import { CONTINUATION_REFUSED, PREEMPTED } from '../domain/continuation.js';
import { workspacePaths } from '../domain/sandbox/workspace-paths.js';
import { findCheckout, readCheckouts } from '../domain/publication/checkouts.js';
import { openItemText, readPublicationItems } from '../domain/publication/requirements.js';
import { interruptedPublications } from '../domain/publication/publication-phases.js';
import { mentionRunReply } from '../domain/publication/mentions.js';
import { MENTION_NOTICES, unsentMentionNotice } from '../infrastructure/storage/gitlab-mentions.js';
import { fixRunSlug } from '../domain/publication/ci-watch.js';
import { FOLLOWUP_SILENT } from '../domain/followup.js';
import type { readNativeRun } from '../mastra/runtime/inspection.js';
import { buildAnswerFooter, STOPPED_NO_ANSWER } from '../domain/delivery/replies.js';
import {
  answerPreview,
  publicationLine,
  SLACK_MARKDOWN_CHARS,
  splitLongAnswer,
} from '../domain/delivery/long-answer.js';

const RETRY_DELAYS_MS = [30_000, 60_000, 120_000];

/**
 * A sender's definite "nothing was sent": the request never left (a GitLab
 * reply that failed before its dispatch, or that the runtime refused before
 * its POST). The answer goes back to `retained` for a later guarded send;
 * `final`: no later send will do, so the presentation ends in its fallback.
 */
export class AnswerNotSent extends Error {
  constructor(
    message: string,
    readonly final: boolean,
  ) {
    super(message);
    this.name = 'AnswerNotSent';
  }
}

type Inspection = {
  delivery: Record<string, unknown> | null;
  suspended: Awaited<ReturnType<typeof readNativeRun>>['suspended'];
  actions: { action: string }[];
  active: boolean;
  publications?: Awaited<
    ReturnType<ReturnType<typeof createNativeAgentStorage>['publicationReceipts']>
  >;
};

export function confirmedStopPublications(
  storageDir: string | undefined,
  taskKey: string,
  receipts: NonNullable<Inspection['publications']>,
): string[] {
  const paths = storageDir ? workspacePaths(storageDir, digest(taskKey)) : undefined;
  return receipts.flatMap((receipt) => {
    if (receipt.outcome !== 'confirmed') return [];
    const line = publicationLine(receipt);
    if (!line) return [];
    const evidence = receipt.evidence as { publicationId?: string } | null;
    if (!paths || !evidence?.publicationId) return [line];
    try {
      const checkout = findCheckout(readCheckouts(paths), receipt.project);
      const current = checkout && readPublicationItems(paths, checkout.slug);
      const items =
        current?.publicationId === evidence.publicationId ? openItemText(current.items) : '';
      return [items ? `${line} Open items: ${items}.` : line];
    } catch {
      // A damaged or expired workspace must not hide a confirmed database receipt.
      return [line];
    }
  });
}

/** A mention run's reply when it stopped without an answer. */
const MENTION_INTERRUPTED =
  'This run stopped before it could answer, and it does not restart. Check the merge request, then ask again in a new comment if the change is still needed.';
/** A mention run's reply when it was stopped (from Slack) before it answered. */
const MENTION_CANCELLED =
  'This run was stopped before it answered, and it does not restart. Check the merge request, then ask again in a new comment if the change is still needed.';
/**
 * A mention run's cancellation reply has its own claim: a Slack stop claims
 * `notice:cancel` for its Slack message, which must not take the GitLab reply.
 */
const MENTION_CANCEL_NOTICE = 'notice:mention-cancel';

/** How a run's failure notice opens. */
const INTERRUPTED = 'Something went wrong and I couldn’t finish this.';
const SETTINGS_CHANGED_BEFORE_START = 'The settings of this channel changed before I could start.';
const SETTINGS_CHANGED_QUESTION =
  'My setup changed since I asked (an update or this channel’s settings), so this question can’t be answered any more.';

function interruptionNotice(
  storageDir: string | undefined,
  run: IdentityRow,
  receipts: Inspection['publications'],
  opening: string,
  actions: Inspection['actions'],
  retry = false,
) {
  // A mention run's notice is its GitLab reply: it names each publication of
  // the run, with a confirmed one's commit link.
  if (run.accepted.mention)
    return mentionRunReply(
      MENTION_INTERRUPTED,
      (receipts ?? []).filter((receipt) => receipt.run_id === run.run_id),
    );
  const root = storageDir ? workspacePaths(storageDir, digest(run.task_key)).root : undefined;
  const projects = interruptedPublications(root, run.run_id, receipts ?? []);
  let notice = [opening, effectsNotice(actions)].filter(Boolean).join(' ');
  if (receipts?.some((receipt) => receipt.outcome === 'uncertain'))
    notice +=
      ' I can’t tell whether a merge request from this thread was published, so check GitLab before asking again. An admin has to clear this before I can publish in this thread again.';
  if (retry) notice += ` ${RETRY_HINT}`;
  const full = [notice, ...projects].join('\n\n');
  if (full.length <= SLACK_MARKDOWN_CHARS) return full;
  return answerPreview(
    [
      notice,
      'Only the most recent publication details that fit are shown.',
      ...projects.reverse(),
    ].join('\n\n'),
    SLACK_MARKDOWN_CHARS,
  );
}

/** The cards that show exactly what the requester approves with a button. */
const APPROVAL_CARDS: readonly unknown[] = [
  'propose_plan',
  'slack_cross_post',
  'mcp_call',
  'confirm_review',
];

/**
 * A question's notice. An approval card is posted whole, never as a cut
 * preview: the tools keep theirs below Slack's limit (a cross-post message has
 * at most 2,000 characters and 20 channels, a plan 2,500 and its reply 800, an MCP call's and a
 * review's card 8,000).
 */
function questionText(
  question: NonNullable<Inspection['suspended']>,
  choices: ReturnType<typeof buttonChoices>,
) {
  const text = [
    question.question,
    ...(choices ? [] : (question.options ?? []).map((o) => `• ${o}`)),
  ].join('\n');
  return APPROVAL_CARDS.includes(question.tool) && text.length <= SLACK_MARKDOWN_CHARS
    ? text
    : answerPreview(text);
}

/**
 * Opens the plan of a run that a teammate's Create MR press started: only that
 * person, not the one who asked, can answer it. Added to the finished notice,
 * so the plan is never cut for it.
 */
function planPresser(
  accepted: IdentityRow['accepted'],
  question: NonNullable<Inspection['suspended']>,
) {
  return accepted.messageAuthor && question.tool === 'propose_plan'
    ? `<@${accepted.userId}> pressed Create MR and can confirm or change this plan.\n\n`
    : '';
}

/** The question's buttons, bound to its run. An approval card that would be cut gets none. */
function buttonChoices(runId: string, question: NonNullable<Inspection['suspended']>) {
  if (APPROVAL_CARDS.includes(question.tool) && question.question.length > SLACK_MARKDOWN_CHARS)
    return undefined;
  const options = question.options ?? [];
  return !question.multiSelect &&
    question.toolCallId.length <= 255 &&
    options.length > 0 &&
    options.length <= 25 &&
    options.every((o) => o.length <= 75)
    ? {
        runId,
        toolCallId: question.toolCallId,
        options,
        ...(question.channels ? { channels: question.channels } : {}),
      }
    : undefined;
}

/** Owns current recipient checks and transport receipts. Unknown effects are never retried.
 * Settings changes apply to new requests: a finished run is presented under the
 * settings it was accepted with. Authorization changes apply immediately. */
/**
 * Runs `work` under a pipeline fix run's notice lock (a session advisory
 * lock on its own connection). The presentation of the run's question and
 * the question's withdrawal at the end of its watch take it. A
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
 * Withdraws a pipeline fix run's question `toolCallId` under its notice
 * lock: the question's notice is claimed (a later presentation posts
 * nothing) and `notice:failure` recorded in one statement, so no reader
 * sees the claim alone. True when this call recorded it.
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

export function createNativeAgentDelivery(
  options: NativeAgentOptions,
  receipts: ReturnType<typeof createNativeAgentStorage>,
  authority: ReturnType<typeof createNativeAgentAuthority>,
  callbacks: {
    track<T>(work: Promise<T>): Promise<T>;
    result(runId: string, actor: string, owner: string): Promise<unknown>;
    inspect(runId: string, actor: string, owner: string): Promise<Inspection>;
    /**
     * Whether the run could go on in `cfg` (a pipeline fix run needs its
     * watch and the watch's GitLab assignment); a question it couldn't
     * answer is withdrawn like one after a settings change.
     */
    answerable?(r: IdentityRow, cfg: CoordinatorConfig): Promise<boolean>;
    /**
     * The sender of `r`'s answer and notices: a mention run's go to GitLab
     * whatever presents them (`CODING_MR_MENTIONS=on`), any other run's to `send`.
     */
    senderFor?(r: IdentityRow, send: NativeAgentSender): NativeAgentSender;
    /** Whether `r`'s thread can still start the change its answer offers. */
    changeOfferable?(r: IdentityRow, cfg: CoordinatorConfig): Promise<boolean>;
    retryAllowed?(): boolean;
    admitFailureNotice?(
      r: IdentityRow,
      actor: string,
      notice: (retry: boolean) => string,
    ): Promise<{ admitted: boolean; text: string; retry: boolean }>;
  },
) {
  const { row, admit, runModel } = receipts;
  const { authorize, recipient, policyCurrent, answerPolicyCurrent } = authority;
  const {
    track,
    result,
    inspect,
    answerable = async () => true,
    senderFor = (_r: IdentityRow, send: NativeAgentSender) => send,
    changeOfferable = async () => false,
    retryAllowed = () => true,
    admitFailureNotice,
  } = callbacks;
  /** Whether `r`'s notice `action` is a mention run's GitLab reply to send again. */
  const mentionNoticeUnsent = (r: IdentityRow, action: string) =>
    !!r.accepted.mention &&
    (MENTION_NOTICES as readonly string[]).includes(action) &&
    unsentMentionNotice(options.pool, r.run_id, action);
  /** Current recipient authority for an answer in `outcome` (`retained` before
   * admission, `uncertain` after it, nothing sent yet either way). A refusal is
   * final: the answer is withheld, never retained forever, and the run ID and
   * code are logged. Any other error (transport, timeout) is no decision: the
   * answer stays retained, and a Slack run's is presented again later. */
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
      } else {
        if (outcome === 'uncertain')
          await options.pool.query(
            "UPDATE native_agents.deliveries SET outcome='retained' WHERE run_id=$1 AND outcome='uncertain'",
            [r.run_id],
          );
        if (!r.accepted.mention) retryLater(r);
      }
      options.log.warn(`native delivery refused run_id=${r.run_id} reason=${reason(error)}`);
      throw error;
    }
  }
  /**
   * Marks a refusal of `runId`'s presentation before it claimed or sent
   * anything as `unsent`, so its caller may tell the requester. Not after a
   * notice whose send was never confirmed, nor after an answer that is no
   * longer `retained` (a cancelled run may have one): either may have arrived.
   */
  async function markUnsent(runId: string, error: unknown) {
    if (
      !(error instanceof CoordinatorError) ||
      error.status !== 409 ||
      ANSWERED_ELSEWHERE.has(error.code)
    )
      return;
    const maybeSent = await options.pool
      .query(
        `SELECT 1 FROM native_agents.actions n WHERE n.run_id=$1
           AND (n.action LIKE 'notice:question:%' OR n.action IN ('notice:failure','notice:cancel'))
           AND NOT EXISTS (SELECT 1 FROM native_agents.actions k
                            WHERE k.run_id=n.run_id AND k.action='ack:' || n.action)
         UNION ALL
         SELECT 1 FROM native_agents.deliveries WHERE run_id=$1 AND outcome <> 'retained'
         LIMIT 1`,
        [runId],
      )
      .catch(() => null);
    if (maybeSent?.rowCount === 0) error.unsent = true;
  }
  const retries = new Map<string, { attempt: number; timer?: NodeJS.Timeout }>();
  function retryLater({ run_id: runId, owner, accepted }: IdentityRow) {
    const send = options.send;
    if (!send) return;
    const entry = retries.get(runId) ?? { attempt: 0 };
    retries.set(runId, entry);
    if (entry.timer) return;
    const delay = RETRY_DELAYS_MS[entry.attempt++];
    if (delay === undefined) {
      options.log.warn(`native delivery retries exhausted run_id=${runId}`);
      return;
    }
    entry.timer = setTimeout(() => {
      entry.timer = undefined;
      void track(
        (async () => {
          if (!retryAllowed()) return;
          const retained = await options.pool.query(
            "SELECT 1 FROM native_agents.deliveries WHERE run_id=$1 AND outcome='retained'",
            [runId],
          );
          if (retained.rowCount) await delivery.deliver(runId, accepted.userId, owner, send);
        })(),
      )
        .catch((error: unknown) =>
          options.log.warn(`native delivery retry failed run_id=${runId} reason=${reason(error)}`),
        )
        .finally(() => {
          if (!entry.timer && retries.get(runId) === entry) retries.delete(runId);
        });
    }, delay);
    entry.timer.unref();
  }
  /**
   * This process's answer sends, per run: those that took the `retained`
   * answer and are under way, the claims of it still in flight, and who
   * watches a run for them. A send marks its delivery `uncertain` when it
   * takes it, before it calls Slack, so fix admission tells a send under
   * way from one that ended unconfirmed by these. A claim that finds the
   * answer taken already (a `status` mention's presentation) sends nothing
   * and counts for nothing.
   */
  const sending = new Map<string, number>();
  const claims = new Map<string, Set<Promise<boolean>>>();
  const observers = new Map<string, Set<{ sent: boolean; claims: Promise<boolean>[] }>>();
  const delivery = {
    sending: () => sending.size,
    /**
     * Watches `runId` for a send until `end()`, which says whether one was
     * under way at the start or took the answer since: a claim in flight
     * meanwhile is awaited (one under way at the end is one of these).
     */
    observeSends(runId: string) {
      const seen = { sent: sending.has(runId), claims: [...(claims.get(runId) ?? [])] };
      const watching = observers.get(runId) ?? new Set();
      watching.add(seen);
      observers.set(runId, watching);
      return {
        async end() {
          watching.delete(seen);
          if (!watching.size && observers.get(runId) === watching) observers.delete(runId);
          return seen.sent || (await Promise.all(seen.claims)).some(Boolean);
        },
      };
    },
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
          send = senderFor(r, send);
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
          const refusedUnsent = async (error: unknown): Promise<never> => {
            await markUnsent(runId, error);
            throw error;
          };
          const inspected: Inspection = cancelledBefore
            ? {
                delivery: null,
                suspended: undefined,
                actions: [
                  { action: 'cancel' },
                  ...(
                    await options.pool.query<{ action: string }>(
                      'SELECT action FROM native_agents.actions WHERE run_id=$1',
                      [runId],
                    )
                  ).rows,
                ],
                active: false,
              }
            : await inspect(runId, actor, owner).catch(refusedUnsent);
          if (inspected.delivery) return this.deliver(runId, actor, owner, send);
          // A run still executing here has no outcome yet. A notice would claim
          // one and make its later answer undeliverable.
          if (inspected.active) fail('native_run_still_active');
          const cancelled = inspected.actions.some((a) => a.action === 'cancel');
          const cut = inspected.actions.some((a) => a.action === PREEMPTED);
          if (!cancelled && inspected.actions.some((a) => a.action === FOLLOWUP_SILENT))
            return { silent: true };
          if (
            cut &&
            !cancelled &&
            !inspected.actions.some((a) => a.action === CONTINUATION_REFUSED)
          )
            return { preempted: true };
          const cfg = await authorize(r, 'task.read').catch(refusedUnsent);
          // A question needs an answer, and an answer runs only while the
          // run's answer policy holds. Once that changed it could never be
          // answered, so the run ends with the failure notice instead.
          // A question already withdrawn (the end of a fix run's watch) is
          // never posted after it.
          const withdrawn = inspected.actions.some((a) => a.action === 'notice:failure');
          const asked = cancelled || withdrawn || cut ? undefined : inspected.suspended;
          const current = asked ? await answerPolicyCurrent(r, cfg) : true;
          const question = asked && current && (await answerable(r, cfg)) ? asked : undefined;
          const choices = question && buttonChoices(runId, question);
          const opening = !current
            ? SETTINGS_CHANGED_QUESTION
            : inspected.actions.some((a) => a.action === SETTINGS_CHANGED)
              ? SETTINGS_CHANGED_BEFORE_START
              : INTERRUPTED;
          // A stopped mention run replies once on GitLab, naming each
          // publication of the run with a confirmed one's commit link.
          const mention = cancelled && !!r.accepted.mention;
          const text = mention
            ? mentionRunReply(
                MENTION_CANCELLED,
                (inspected.publications ?? (await receipts.publicationReceipts(r))).filter(
                  (receipt) => receipt.run_id === r.run_id,
                ),
              )
            : cancelled
              ? [CANCEL_NOTICE, effectsNotice(inspected.actions)].filter(Boolean).join(' ')
              : question
                ? `${planPresser(r.accepted, question)}${questionText(question, choices)}`
                : interruptionNotice(
                    options.coding?.storageDir,
                    r,
                    inspected.publications,
                    opening,
                    inspected.actions,
                  );
          const action = mention
            ? MENTION_CANCEL_NOTICE
            : cancelled
              ? 'notice:cancel'
              : question
                ? `notice:question:${question.toolCallId}`
                : 'notice:failure';
          const post = async () => {
            const notice =
              action === 'notice:failure' && !r.accepted.mention && admitFailureNotice
                ? await admitFailureNotice(r, actor, (retry) =>
                    interruptionNotice(
                      options.coding?.storageDir,
                      r,
                      inspected.publications,
                      opening,
                      inspected.actions,
                      retry,
                    ),
                  )
                : {
                    admitted: await claimAction(options.pool, runId, action, actor, text),
                    text,
                    retry: false,
                  };
            // A mention run's notice is its GitLab reply: one that never
            // reached GitLab gave its reply claim back, so it is sent again
            // (the claim keeps it to one send at a time).
            if (!notice.admitted && !(await mentionNoticeUnsent(r, action)))
              return { duplicate: true, notice: action };
            if (action === 'notice:failure')
              options.log.warn(
                asked
                  ? `native failure notice run_id=${runId}; question withdrawn reason=${current ? 'ci_fix_assignment_revoked' : 'execution_policy_changed_start_fresh'}`
                  : `native failure notice run_id=${runId}; no retained answer`,
              );
            const unsent = async () => {
              if (notice.retry)
                await recordAction(options.pool, runId, 'outstanding-consumed', actor);
            };
            await authorize(r, 'task.read').catch(async (error: unknown) => {
              await unsent();
              throw error;
            });
            try {
              const sent = await send({
                operationId: noticeOperationId(runId, action),
                runId,
                taskKey: r.task_key,
                channel: r.accepted.channelId,
                rootTs: r.accepted.rootTs,
                requesterUserId: r.accepted.userId,
                text: notice.text,
                choices,
                ...(notice.retry ? { resumeStopRunId: runId } : {}),
              }).catch(async (error: unknown) => {
                if (error instanceof AnswerNotSent || notSent(error)) await unsent();
                throw error;
              });
              await authorize(r, 'task.read');
              if (sent.ts) await admit(r, `ack:${action}`);
              else options.log.warn(`native notice unconfirmed run_id=${runId} notice=${action}`);
              return { notice: action, outcome: sent.ts ? 'delivered' : 'uncertain' };
            } catch (error) {
              // Definitely not sent: a later presentation sends it again.
              if (error instanceof AnswerNotSent) {
                options.log.warn(
                  `native notice not sent run_id=${runId} notice=${action} final=${error.final} reason=${reason(error)}`,
                );
                return {
                  notice: action,
                  outcome: 'unsent',
                  final: error.final,
                  reason: error.message,
                };
              }
              options.log.warn(
                `native notice unconfirmed run_id=${runId} notice=${action} reason=${reason(error)}`,
              );
              return { notice: action, outcome: 'uncertain' };
            }
          };
          // A fix run's question is posted (from its notice to the send) only
          // under the run's notice lock, which its withdrawal takes too: the
          // question goes before the withdrawal, or not at all.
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
      // Counted once it took the answer, until the delivery's last write.
      let took = false;
      return track(
        (async () => {
          const r = await row(runId, actor, owner);
          send = senderFor(r, send);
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
          const claim = options.pool.query(
            `UPDATE native_agents.deliveries SET outcome='uncertain'
        WHERE run_id=$1 AND outcome='retained' RETURNING *`,
            [runId],
          );
          const won = claim.then(
            (result) => result.rows.length > 0,
            () => false,
          );
          const inFlight = claims.get(runId) ?? new Set();
          inFlight.add(won);
          claims.set(runId, inFlight);
          for (const seen of observers.get(runId) ?? []) seen.claims.push(won);
          let d;
          try {
            d = (await claim).rows[0];
          } finally {
            // In the same step: a claim that won is under way before it
            // leaves the claims in flight.
            took = d !== undefined;
            if (took) sending.set(runId, (sending.get(runId) ?? 0) + 1);
            inFlight.delete(won);
            if (!inFlight.size && claims.get(runId) === inFlight) claims.delete(runId);
          }
          if (!d) return { duplicate: true, ...(await inspect(runId, actor, owner)).delivery };
          // Recheck after admission. Revocation denies sending and cannot confirm a
          // stale owner even when an external ACK arrives after revocation/cancel.
          const admitted = await currentRecipient(r, 'uncertain');
          if ('withheld' in admitted)
            return { outcome: 'withheld', operationId: d.operation_id, reason: admitted.withheld };
          // Logged once: only one delivery passes admission. An unknown current
          // definition is no reason to log a change.
          if (!(await policyCurrent(r, admitted.cfg).catch(() => true)))
            options.log.info(`native delivery policy_changed_delivered run_id=${runId}`);
          try {
            // Read after the claim won: a notice in place of the model's answer
            // (recorded before it was retained) gets the stopped footer. A
            // mention run's sender takes the text only, so it reads none: a
            // failed read would leave its answer uncertain before its reply
            // claim, which no later pass sends.
            const markers: { action: string }[] = r.accepted.mention
              ? []
              : (
                  await options.pool.query(
                    "SELECT action FROM native_agents.actions WHERE run_id=$1 AND action IN ($2,$3,'coding-route','outstanding:length','outstanding:no_answer')",
                    [runId, STOPPED_NO_ANSWER, CHANGE_OFFER],
                  )
                ).rows;
            const marked = (action: string) => markers.some((row) => row.action === action);
            const stopped = marked(STOPPED_NO_ANSWER);
            // A stop's notice or a route's handover is not the answer the offer
            // was made for. A failed check costs the button, never the answer.
            const offersChange =
              marked(CHANGE_OFFER) &&
              !stopped &&
              !marked('coding-route') &&
              (await changeOfferable(r, admitted.cfg).catch(() => false));
            // Above Slack's limit the message carries a preview, and the full
            // answer goes to the thread as a file in the same one-shot delivery.
            const long = splitLongAnswer(d.text);
            if (long && long.file.sha256 !== d.sha256) fail('answer_file_identity_mismatch');
            const sent = await send({
              operationId: d.operation_id,
              runId,
              taskKey: r.task_key,
              channel: r.accepted.channelId,
              rootTs: r.accepted.rootTs,
              text: long ? long.preview : d.text,
              footer: buildAnswerFooter(
                admitted.cfg.modelPolicy.models.find(({ key }) => key === used!.key)?.label ??
                  used!.key,
                used!.effort,
                { stopped },
              ),
              feedbackRunId: runId,
              ...(markers.some((row) => row.action.startsWith('outstanding:'))
                ? { resumeStopRunId: runId }
                : {}),
              ...(offersChange ? { createChangeRunId: runId } : {}),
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
            return {
              outcome: 'delivered',
              operationId: d.operation_id,
              sha256: d.sha256,
              bytes: d.bytes,
            };
          } catch (error) {
            // Definitely not sent: the answer is retained again.
            if (error instanceof AnswerNotSent) {
              const released = await options.pool
                .query(
                  "UPDATE native_agents.deliveries SET outcome='retained' WHERE run_id=$1 AND outcome='uncertain' RETURNING run_id",
                  [runId],
                )
                .then(
                  (result) => !!result.rowCount,
                  () => false,
                );
              if (released) {
                options.log.warn(
                  `native delivery not sent run_id=${runId} operation_id=${d.operation_id} final=${error.final} reason=${reason(error)}`,
                );
                return {
                  outcome: 'unsent',
                  operationId: d.operation_id,
                  final: error.final,
                  reason: error.message,
                };
              }
            }
            // Unknown sends stay uncertain and are never retried; say why.
            options.log.warn(
              `native delivery uncertain run_id=${runId} operation_id=${d.operation_id} reason=${reason(error)}`,
            );
            return { outcome: 'uncertain', operationId: d.operation_id };
          }
        })().finally(() => {
          if (!took) return;
          const left = (sending.get(runId) ?? 1) - 1;
          if (left > 0) sending.set(runId, left);
          else sending.delete(runId);
        }),
      );
    },
  };
  return delivery;
}

/** A notice's one-shot delivery identity (UUID-shaped). */
export function noticeOperationId(runId: string, action: string) {
  const h = digest(`${runId}:${action}`);
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20, 32)}`;
}
