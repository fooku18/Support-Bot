import { DurableStepIds } from '@mastra/core/agent/durable';
import type { MastraCompositeStore } from '@mastra/core/storage';
import type { WorkflowRunState } from '@mastra/core/workflows';
import type { Pool } from 'pg';

type NativeRunStorage = Pick<MastraCompositeStore, 'getStore'>;

/**
 * The tools that suspend a run with a question for the thread: `ask_user`,
 * `propose_plan` (sandbox mode) and the tools that wait for the requester's
 * own button click. A suspension of any other tool is no question.
 */
export const SUSPENDING_TOOLS: readonly string[] = [
  'ask_user',
  'propose_plan',
  'channel_webhooks',
  'channel_schedules',
  'slack_cross_post',
  'mcp_call',
  'confirm_review',
];

/** The suspended tools whose question names them (see `nativeSuspension`). */
const NAMED_QUESTIONS = ['propose_plan', 'slack_cross_post', 'mcp_call', 'confirm_review'] as const;
type NamedQuestion = (typeof NAMED_QUESTIONS)[number];

/** Inert persisted inspection, including from a cold process. No Agent/runtime,
 * model, tools, subscriptions, recovery or writes are constructed here.
 *
 * Mastra has no public DurableAgent.getRun(). getWorkflow().getWorkflowRunById()
 * returns processed WorkflowState rather than the raw WorkflowRun exposed by
 * this service. listSuspendedRuns() only returns suspended runs; absence cannot
 * distinguish unknown, running or terminal state. observe() subscribes to the
 * replay cache and hydrates messages/processors, and cannot recover a question
 * from a cleared cache. None replaces this service's full inspection contract.
 *
 * Keep the public storage read and raw return shape; the only snapshot decoding
 * below is the persisted status and top-level ask_user projection. See the pinned
 * public API regression tests before changing this boundary on a core upgrade.
 * https://mastra.ai/reference/agents/durable-agent
 * https://mastra.ai/docs/agents/human-in-the-loop
 */
export async function readNativeRun(storage: NativeRunStorage, runId: string) {
  const workflows = await storage.getStore('workflows');
  const native = await workflows?.getWorkflowRunById({
    runId,
    workflowName: DurableStepIds.AGENTIC_LOOP,
  });
  const snapshot: WorkflowRunState | undefined =
    typeof native?.snapshot === 'string' ? JSON.parse(native.snapshot) : native?.snapshot;
  return {
    native,
    status: snapshot?.status,
    suspended: nativeSuspension(snapshot),
    mayBeInterrupted: !snapshot || snapshot.status === 'running',
  };
}

/** Read-only operational projection; application receipts retain cancellation
 * and ambiguous delivery truth independently of framework execution snapshots. */
export async function nativeAgentOperations({
  pool,
  storage,
  active,
  state,
}: {
  pool: Pick<Pool, 'query'>;
  storage: NativeRunStorage;
  active: ReadonlyMap<string, unknown>;
  state(): {
    admitted: number;
    receiptsMayHaveChanged: boolean;
    accepting: boolean;
    blocking: { runs: number; channelRuns: number; admissions: number; deliveries: number };
    fence: { owner: string; secondsLeft: number } | null;
  };
}) {
  const current = (
    await pool.query<{ run_id: string; task_key: string }>(
      'SELECT r.* FROM native_agents.tasks t JOIN native_agents.requests r ON r.task_key=t.task_key AND r.owner=t.owner',
    )
  ).rows;
  const waits: Array<{ taskKey: string; runId: string }> = [];
  let interrupted = 0;
  for (const r of current) {
    const { status, mayBeInterrupted } = await readNativeRun(storage, r.run_id);
    const canceled = (
      await pool.query("SELECT 1 FROM native_agents.actions WHERE run_id=$1 AND action='cancel'", [
        r.run_id,
      ])
    ).rowCount;
    if (!canceled && status === 'suspended') waits.push({ taskKey: r.task_key, runId: r.run_id });
    const completed = (
      await pool.query('SELECT 1 FROM native_agents.deliveries WHERE run_id=$1', [r.run_id])
    ).rowCount;
    if (!canceled && !completed && !active.has(r.run_id) && mayBeInterrupted) interrupted++;
  }
  const ambiguous = Number(
    (await pool.query("SELECT count(*) FROM native_agents.deliveries WHERE outcome='uncertain'"))
      .rows[0].count,
  );
  const undelivered = Number(
    (await pool.query("SELECT count(*) FROM native_agents.deliveries WHERE outcome='retained'"))
      .rows[0].count,
  );
  const unknownNotices = Number(
    (
      await pool.query(
        "SELECT count(*) FROM native_agents.actions a WHERE a.action LIKE 'notice:%' AND NOT EXISTS (SELECT 1 FROM native_agents.actions ack WHERE ack.run_id=a.run_id AND ack.action='ack:'||a.action)",
      )
    ).rows[0].count,
  );
  const { admitted, accepting, blocking, fence, receiptsMayHaveChanged } = state();
  return {
    undelivered,
    unknownNotices,
    runtime: 'native-answer',
    accepting,
    blocking,
    fence,
    admitted,
    active: [...active.keys()],
    waits,
    interrupted,
    ambiguous,
    idle:
      !receiptsMayHaveChanged &&
      admitted === 0 &&
      active.size === 0 &&
      ambiguous === 0 &&
      undelivered === 0 &&
      unknownNotices === 0,
  };
}

/** Compatibility decoder for Mastra's persisted top-level suspension.
 * listSuspendedRuns() offers a public tool-call projection but no by-ID raw
 * snapshot projection. Preserve this service's single-record read and existing
 * question contract without constructing an execution agent just to inspect it.
 * Do not walk arbitrary nested steps or infer a question from an old tool call.
 * Framework storage remains the only question state. */
function nativeSuspension(snapshot: WorkflowRunState | undefined) {
  const step = snapshot?.context?.[DurableStepIds.AGENTIC_EXECUTION];
  const payload = step?.suspendPayload;
  if (
    snapshot?.status === 'suspended' &&
    step?.status === 'suspended' &&
    payload?.type === 'suspension' &&
    SUSPENDING_TOOLS.includes(payload.toolName) &&
    typeof payload.toolCallId === 'string' &&
    typeof payload.toolCallSuspended?.question === 'string'
  ) {
    const options: string[] = Array.isArray(payload.toolCallSuspended.options)
      ? payload.toolCallSuspended.options
          .map((o: unknown) => (o as { label?: unknown } | null)?.label)
          .filter((label: unknown): label is string => typeof label === 'string' && !!label.trim())
      : [];
    return {
      toolCallId: payload.toolCallId,
      question: payload.toolCallSuspended.question,
      ...(options.length ? { options } : {}),
      ...(payload.toolCallSuspended.selectionMode === 'multi_select' ? { multiSelect: true } : {}),
      // Only a plan question (the adapter's explicit-mention confirmation
      // answers nothing else) and the approval cards of a cross-post, an MCP
      // call and a review (delivered whole, never as a preview) name their tool, so an
      // `ask_user` projection is unchanged.
      ...((NAMED_QUESTIONS as readonly string[]).includes(payload.toolName)
        ? { tool: payload.toolName as NamedQuestion }
        : {}),
      ...(payload.toolName === 'slack_cross_post' && crossPostButtons(payload.toolCallSuspended)),
    };
  }
}

/** What the buttons of a cross-post card for several channels carry. */
function crossPostButtons(suspended: { channels?: { digest?: unknown; change?: unknown } }) {
  const { digest, change } = suspended.channels ?? {};
  return typeof digest === 'string' ? { channels: { digest, change: change === true } } : {};
}
