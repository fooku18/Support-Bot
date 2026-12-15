import { randomUUID } from 'node:crypto';
import type { PoolClient } from 'pg';
import { classifyChannelCommand } from '../contracts/channel-commands.js';
import { buildTaskKey } from '../contracts/protocol.js';
import { unescapeEntities } from '../contracts/slack-message-content.js';
import { SLACK_TS_PATTERN } from '../contracts/task-key.js';
import { isRequesterId } from '../domain/authorization/trusted-bot-sender.js';
import {
  DEFINITE_FORK_FAILURES,
  DESTINATION_IN_USE,
  forkEventId,
  forkId,
  forkSourceEventId,
  freezeForkRoot,
  readFork,
  settledFork,
  type ForkRow,
} from '../infrastructure/storage/forks.js';
import type { createNativeAgentAuthority } from './agent-authority.js';
import type { IdentityRow, NativeAgentInput, NativeAgentOptions } from './agent-options.js';
import { MAX_REQUEST_CHARS, digest, fail } from './agent-support.js';
import { CoordinatorError } from './errors.js';

/** `!fork`'s operations on its `forks` row (`POST /agents/fork`). */
export type ForkOperation = 'record' | 'root' | 'admit' | 'link' | 'fail';
/** A `!fork` whose prompt starts with a channel: forking elsewhere is not supported. */
const FORK_LEADING_CHANNEL = /^\s*<#([CG][A-Z0-9]+)(?:\|[^>\n]*)?>(?:\s|$)/;

export function createNativeAgentFork<Handle extends { runId: string }>(
  options: NativeAgentOptions,
  { authorize, inputIdentity }: ReturnType<typeof createNativeAgentAuthority>,
  {
    threadOwner,
    start,
  }: {
    threadOwner(taskKey: string): Promise<unknown>;
    start(
      accepted: NativeAgentInput,
      fork: { teamId: string; sourceEventId: string },
    ): Promise<Handle>;
  },
) {
  /**
   * The full prompt of a fork's first request (`source` is that request, or
   * a run that retried it), for Retry, Resume and re-answer. Only while the
   * `!fork` message still stands, unedited; otherwise a null prompt, which
   * the caller refuses (`retry_source_unavailable`) after its own checks.
   * Undefined for any other request.
   */
  async function forkPrompt(source: IdentityRow) {
    const rootTs = source.accepted.retryMessageTs ?? source.accepted.messageTs;
    const fork = (
      await options.pool.query<ForkRow>(
        'SELECT * FROM native_agents.forks WHERE task_key=$1 AND root_ts=$2',
        [source.task_key, rootTs],
      )
    ).rows[0];
    if (!fork) return undefined;
    const text = await options
      .requestText?.({
        installationId: source.accepted.installationId,
        teamId: source.accepted.teamId,
        channelId: source.accepted.channelId,
        rootTs: fork.source_root_ts,
        messageTs: fork.source_message_ts,
        userId: fork.requester,
        authorBotId: fork.author_bot_id,
      })
      .catch(() => null);
    return {
      prompt: typeof text === 'string' ? unescapeEntities(fork.prompt) : null,
      literal: true as const,
    };
  }

  /**
   * `!fork`: the `!fork` message's identity, its source thread and the row
   * keys the agent derives from it (never the adapter's envelope event ID).
   */
  function forkSource(identity: NativeAgentInput) {
    const actor = inputIdentity(identity);
    let sourceTaskKey: string;
    try {
      sourceTaskKey = buildTaskKey(actor);
    } catch {
      fail('invalid_input');
    }
    if (
      !isRequesterId(actor.userId, actor.authorBotId) ||
      !/^[CG][A-Z0-9]+$/.test(actor.channelId) ||
      !SLACK_TS_PATTERN.test(actor.messageTs)
    )
      fail('invalid_input');
    const sourceEventId = forkSourceEventId(actor.channelId, actor.messageTs);
    const row: IdentityRow = {
      run_id: randomUUID(),
      task_key: sourceTaskKey,
      owner: randomUUID(),
      accepted: { ...actor, eventId: sourceEventId, text: '', canonicalText: '' },
      execution_policy_hash: '',
    };
    return {
      actor,
      sourceEventId,
      row,
      destination: (rootTs: string) => buildTaskKey({ ...actor, rootTs }),
      /** A stored row of another channel, thread, requester or bot is no row of this message. */
      matches: (fork: ForkRow) =>
        fork.source_task_key === sourceTaskKey &&
        fork.requester === actor.userId &&
        (fork.author_bot_id ?? null) === (actor.authorBotId ?? null),
    };
  }
  type ForkSource = ReturnType<typeof forkSource>;
  const forkState = (fork: ForkRow) => ({
    forkId: fork.fork_id,
    rootTs: fork.root_ts,
    runId: fork.run_id,
    sourceReplyTs: fork.source_reply_ts,
    failed: fork.failed,
    cleared: fork.cleared_at !== null,
  });
  /** One transaction on the locked row. Never holds a lock while it calls `start()`. */
  async function forkRow<T>(f: ForkSource, work: (tx: PoolClient, fork: ForkRow) => Promise<T>) {
    const tx = await options.pool.connect();
    try {
      await tx.query('BEGIN');
      const fork = await readFork(tx, f.actor.teamId, f.sourceEventId, true);
      if (!fork || !f.matches(fork)) fail('invalid_input');
      const value = await work(tx, fork);
      await tx.query('COMMIT');
      return value;
    } catch (error) {
      await tx.query('ROLLBACK').catch(() => {});
      throw error;
    } finally {
      tx.release();
    }
  }
  /**
   * A transition that may settle the fork: committed facts first, under the
   * row lock only (a stored failure, the fork's own request, any other
   * request in the new thread). Only while none holds, the new thread's task
   * lock (never waited for: a running request holds it, `task_busy`), then
   * the row lock, and the facts again; `apply` runs only then. A root found
   * by the history search is frozen first.
   */
  async function forkTransition(
    f: ForkSource,
    found?: string,
    apply?: (tx: PoolClient, fork: ForkRow) => Promise<void>,
  ) {
    const committed = await forkRow(f, async (tx, fork) => {
      if (found !== undefined && !fork.failed)
        await freezeForkRoot(tx, fork, found, f.destination(found));
      else if (found !== undefined && fork.root_ts === null && fork.failed !== DESTINATION_IN_USE) {
        // A root posted while the fork failed without one (also by another
        // delivery meanwhile): frozen on the failed row for its deletion,
        // under this row lock. A committed request there keeps it, without
        // waiting for its run; otherwise its task lock (tried, never
        // waited for) and the request check again.
        const key = f.destination(found);
        const used = async () =>
          Boolean(
            (
              await tx.query('SELECT 1 FROM native_agents.requests WHERE task_key=$1 LIMIT 1', [
                key,
              ])
            ).rowCount,
          );
        if (await used()) return { fork, facts: { inUse: true as const } };
        const held = (
          await tx.query<{ held: boolean }>(
            'SELECT pg_try_advisory_xact_lock(hashtextextended($1,1152)) AS held',
            [key],
          )
        ).rows[0]?.held;
        if (!held) fail('task_busy');
        if (await used()) return { fork, facts: { inUse: true as const } };
        await freezeForkRoot(tx, fork, found, key);
      }
      return { fork, facts: await settledFork(tx, fork) };
    });
    if (committed.facts) return committed;
    let key = committed.fork.task_key;
    for (let attempt = 0; attempt < 2; attempt++) {
      const tx = await options.pool.connect();
      try {
        await tx.query('BEGIN');
        if (key !== null) {
          const held = (
            await tx.query<{ held: boolean }>(
              'SELECT pg_try_advisory_xact_lock(hashtextextended($1,1152)) AS held',
              [key],
            )
          ).rows[0]?.held;
          if (!held) fail('task_busy');
        }
        const fork = await readFork(tx, f.actor.teamId, f.sourceEventId, true);
        if (!fork || !f.matches(fork)) fail('invalid_input');
        if (fork.task_key !== key) {
          // Frozen meanwhile: lock the new thread it names instead, once.
          await tx.query('ROLLBACK');
          key = fork.task_key;
          continue;
        }
        const facts = await settledFork(tx, fork);
        if (!facts) await apply?.(tx, fork);
        await tx.query('COMMIT');
        return { fork, facts };
      } catch (error) {
        await tx.query('ROLLBACK').catch(() => {});
        throw error;
      } finally {
        tx.release();
      }
    }
    return fail('task_busy');
  }
  /**
   * A root a transition may freeze is confirmed first, outside the row's
   * transaction: the adapter reads it in Slack. Only while the fork has none
   * (a frozen root never changes), and for `root` only while it has not
   * failed (a failed fork freezes a root only when marked).
   */
  async function verifyForkRoot(f: ForkSource, rootTs: string, failed: boolean) {
    const stored = await readFork(options.pool, f.actor.teamId, f.sourceEventId);
    if (!stored || !f.matches(stored) || stored.root_ts !== null) return;
    if (stored.failed && (!failed || stored.failed === DESTINATION_IN_USE)) return;
    const a = f.actor;
    await options.forkRoot?.(
      {
        installationId: a.installationId,
        teamId: a.teamId,
        channelId: a.channelId,
        rootTs: a.rootTs,
        messageTs: a.messageTs,
        userId: stored.requester,
        authorBotId: stored.author_bot_id,
      },
      rootTs,
      stored.fork_id,
    );
  }
  const forkSettled = (
    fork: ForkRow,
    facts: NonNullable<Awaited<ReturnType<typeof settledFork>>>,
  ) =>
    'admitted' in facts
      ? { ...facts.admitted, duplicate: true as const }
      : { settled: fork.failed, rootTs: fork.root_ts, cleared: fork.cleared_at !== null };
  /** The state of an existing row, and for one still open, whether its sender may still start. */
  async function forkExisting(f: ForkSource, fork: ForkRow) {
    if (!f.matches(fork)) fail('invalid_input');
    let authorization: 'allowed' | 'origin_revoked' | 'authorization_revoked' | 'unavailable';
    if (fork.run_id || fork.failed) return { ...forkState(fork), existing: true };
    try {
      await authorize(f.row, 'task.start', undefined, true);
      authorization = 'allowed';
    } catch (error) {
      authorization =
        error instanceof CoordinatorError &&
        (error.code === 'origin_revoked' || error.code === 'authorization_revoked')
          ? error.code
          : 'unavailable';
    }
    return { ...forkState(fork), existing: true, authorization };
  }
  /**
   * `POST /agents/fork`. `record` checks a new `!fork` and stores it
   * (hints: HTTP 200, refusals: 409, neither stores a row); `root` freezes
   * the new thread's root; `admit` starts the fork's request there; `link`
   * records the link-back; `fail` marks a definite refusal (`mark`) and
   * that its root was deleted (`cleared`).
   */
  async function fork(
    op: ForkOperation,
    identity: NativeAgentInput,
    body: Record<string, unknown>,
  ) {
    const f = forkSource(identity);
    const ts = (value: unknown) => {
      if (
        typeof value !== 'string' ||
        !SLACK_TS_PATTERN.test(value) ||
        Number(value) <= Number(f.actor.messageTs)
      )
        fail('invalid_input');
      return value;
    };
    switch (op) {
      case 'record': {
        const stored = await readFork(options.pool, f.actor.teamId, f.sourceEventId);
        if (stored) return forkExisting(f, stored);
        if (typeof body.text !== 'string' || typeof body.hasFiles !== 'boolean')
          fail('invalid_input');
        await authorize(f.row, 'task.start', undefined, true);
        if (f.actor.rootTs === f.actor.messageTs) return { hint: 'top_level' as const };
        if (!(await threadOwner(f.row.task_key))) return { hint: 'no_task' as const };
        // A command that is no `!fork`, or a prompt past the request limit:
        // a final refusal of this message, unlike a malformed body.
        const command = classifyChannelCommand(body.text, f.actor.installationId);
        if (command?.kind !== 'fork') fail('fork_command_invalid');
        if (body.hasFiles) return { hint: 'files' as const };
        if (!command.prompt) return { hint: 'no_prompt' as const };
        // Only another channel's mention as the first word: this channel's is a prompt.
        const leading = FORK_LEADING_CHANNEL.exec(command.prompt)?.[1];
        if (leading && leading !== f.actor.channelId) return { hint: 'other_channel' as const };
        if (command.prompt.length > MAX_REQUEST_CHARS) fail('fork_command_invalid');
        // Before anything is posted: a used-up budget is the sender's private refusal.
        await options.budget?.({ teamId: f.actor.teamId, channelId: f.actor.channelId });
        const inserted = (
          await options.pool.query<ForkRow>(
            `INSERT INTO native_agents.forks(team_id,source_event_id,fork_id,source_task_key,requester,
               author_bot_id,source_root_ts,source_message_ts,prompt)
             VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9) ON CONFLICT DO NOTHING RETURNING *`,
            [
              f.actor.teamId,
              f.sourceEventId,
              forkId(f.actor.teamId, f.sourceEventId),
              f.row.task_key,
              f.actor.userId,
              f.actor.authorBotId ?? null,
              f.actor.rootTs,
              f.actor.messageTs,
              command.prompt,
            ],
          )
        ).rows[0];
        if (!inserted) {
          const raced = await readFork(options.pool, f.actor.teamId, f.sourceEventId);
          if (!raced) fail('invalid_input');
          return forkExisting(f, raced);
        }
        options.log.info(
          `native fork recorded fork_id=${inserted.fork_id} task=${digest(f.row.task_key)} actor=${f.actor.userId}`,
        );
        return { ...forkState(inserted), existing: false };
      }
      case 'root': {
        const rootTs = ts(body.destinationRootTs);
        await verifyForkRoot(f, rootTs, false);
        return forkRow(f, async (tx, fork) => {
          if (fork.failed)
            return { rootTs: fork.root_ts, failed: fork.failed, cleared: fork.cleared_at !== null };
          await freezeForkRoot(tx, fork, rootTs, f.destination(rootTs));
          return { rootTs: fork.root_ts };
        });
      }
      case 'admit': {
        for (const optional of [body.actionToken, body.timeZone])
          if (optional !== undefined && typeof optional !== 'string') fail('invalid_input');
        const { fork, facts } = await forkTransition(f);
        if (facts) return forkSettled(fork, facts);
        if (!fork.root_ts) fail('invalid_input');
        const handle = await start(
          {
            installationId: f.actor.installationId,
            teamId: f.actor.teamId,
            channelId: f.actor.channelId,
            rootTs: fork.root_ts,
            eventId: forkEventId(f.sourceEventId),
            messageTs: fork.root_ts,
            userId: fork.requester,
            authorBotId: fork.author_bot_id,
            text: fork.prompt,
            canonicalText: unescapeEntities(fork.prompt),
            ...(typeof body.timeZone === 'string' ? { timeZone: body.timeZone } : {}),
            ...(typeof body.actionToken === 'string' ? { actionToken: body.actionToken } : {}),
          },
          { teamId: f.actor.teamId, sourceEventId: f.sourceEventId },
        );
        options.log.info(
          `native fork ${'duplicate' in handle && handle.duplicate ? 'duplicate' : 'admitted'} fork_id=${fork.fork_id} run_id=${handle.runId}`,
        );
        return handle;
      }
      case 'link': {
        const replyTs = ts(body.sourceReplyTs);
        return forkRow(f, async (tx, fork) => {
          if (!fork.run_id) fail('invalid_input');
          if (fork.source_reply_ts === null) {
            await tx.query(
              `UPDATE native_agents.forks SET source_reply_ts=$3
                WHERE team_id=$1 AND source_event_id=$2 AND source_reply_ts IS NULL`,
              [fork.team_id, fork.source_event_id, replyTs],
            );
            fork.source_reply_ts = replyTs;
          }
          return { sourceReplyTs: fork.source_reply_ts };
        });
      }
      case 'fail': {
        if (body.phase === 'cleared') {
          if (typeof body.code !== 'string' || !DEFINITE_FORK_FAILURES.has(body.code))
            fail('invalid_input');
          return forkRow(f, async (tx, fork) => {
            if (!fork.failed || !DEFINITE_FORK_FAILURES.has(fork.failed)) fail('invalid_input');
            if (fork.cleared_at === null)
              await tx.query(
                `UPDATE native_agents.forks SET cleared_at=now()
                  WHERE team_id=$1 AND source_event_id=$2 AND cleared_at IS NULL`,
                [fork.team_id, fork.source_event_id],
              );
            return { cleared: true };
          });
        }
        const code = body.code;
        if (body.phase !== 'mark' || typeof code !== 'string' || !DEFINITE_FORK_FAILURES.has(code))
          fail('invalid_input');
        const found = body.destinationRootTs === undefined ? undefined : ts(body.destinationRootTs);
        if (found !== undefined) await verifyForkRoot(f, found, true);
        const { fork, facts } = await forkTransition(f, found, async (tx, locked) => {
          await tx.query(
            `UPDATE native_agents.forks SET failed=$3
              WHERE team_id=$1 AND source_event_id=$2 AND failed IS NULL AND run_id IS NULL`,
            [locked.team_id, locked.source_event_id, code],
          );
          locked.failed = code;
        });
        if (facts && 'admitted' in facts) return { outcome: 'admitted' as const };
        // In use: the root stays, also when a definite failure was stored without it.
        if (fork.failed === DESTINATION_IN_USE || (facts && 'inUse' in facts))
          return { outcome: 'destination_in_use' as const };
        options.log.info(`native fork failed fork_id=${fork.fork_id} reason=${fork.failed}`);
        return {
          outcome: 'marked' as const,
          code: fork.failed,
          rootTs: fork.root_ts,
          cleared: fork.cleared_at !== null,
        };
      }
    }
  }

  return { fork, forkPrompt };
}
