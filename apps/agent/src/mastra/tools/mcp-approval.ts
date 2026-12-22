import { createTool } from '@mastra/core/tools';
import type { McpCallInput, McpRunCalls } from '../../application/bindings/mcp.js';
import { replyParts, verbatimFence } from '../../domain/delivery/slack-charts.js';
import {
  prepareMcpApproval,
  readMcpApproval,
  settleMcpApproval,
  type McpApprovalDb,
  type McpApprovalRow,
} from '../../infrastructure/storage/mcp-approvals.js';
import {
  confirmationSchemas,
  requesterConfirmation,
  type RequesterClick,
} from './requester-confirmation.js';

const LABELS = { confirm: 'Run', cancel: 'Cancel' };

/** Below Slack's 12,000 for one message: escapes and block markup need room as well. */
export const MCP_CARD_CHARS = 8_000;
/** Slack takes 50 blocks; the buttons are one, and the mark of an answered card another. */
export const CARD_BLOCKS = 48;
const ESTIMATE_FIELDS = 12;
const ESTIMATE_VALUE_CHARS = 300;

export interface McpApprovalOptions {
  runId: string;
  requester: string;
  db: McpApprovalDb;
  /** The requester's own click that resumed this run; a typed reply never is one. */
  clicked?: RequesterClick;
  log(line: string): void;
}

/** Characters that Slack shows as nothing or as a plain space, or that reorder the text. */
const HIDDEN = /[^\P{C}\n\t]|[^\P{Z} ]|\p{Default_Ignorable_Code_Point}|\u2800/gu;
const hidden = (text: string) => text.search(HIDDEN) >= 0;
/** JSON whose strings show each hidden character as an escape: the same value, all visible. */
const visibleJson = (value: unknown, indent?: number) =>
  JSON.stringify(value, null, indent).replace(HIDDEN, (character) =>
    Array.from(
      { length: character.length },
      (_, i) => '\\u' + character.charCodeAt(i).toString(16).padStart(4, '0'),
    ).join(''),
  );

function bytes(value: number): string {
  const units = ['bytes', 'kB', 'MB', 'GB', 'TB', 'PB'];
  let unit = 0;
  while (value >= 1000 && unit < units.length - 1) {
    value /= 1000;
    unit++;
  }
  return `${Number(value.toPrecision(3))} ${units[unit]}`;
}

/** The fields of the server's answer, one per line: its estimate in its own words. */
export function estimateText(confirmation: Record<string, unknown>): string {
  const lines = Object.entries(confirmation)
    .filter(([key]) => key !== 'error')
    .map(([key, value]) => {
      const name = /^[\w.-]+$/.test(key) ? key : visibleJson(key);
      const plain = typeof value === 'string' && !/[\n\t]/.test(value) && !hidden(value);
      const text = plain ? value : visibleJson(value);
      const size =
        typeof value === 'number' && value >= 1000 && /bytes$/i.test(key)
          ? ` (${bytes(value)})`
          : '';
      return `${name}: ${text}${size}`;
    });
  const shown = lines
    .filter((line) => line.length <= ESTIMATE_VALUE_CHARS)
    .slice(0, ESTIMATE_FIELDS);
  const left = lines.length - shown.length;
  return [
    ...(shown.length ? shown : ['The server gave no figure.']),
    ...(left ? [`(${left} more not shown)`] : []),
  ].join('\n');
}

/**
 * The approval card: server, tool, the server's estimate and every argument,
 * all as preformatted text that Slack shows character for character. Null if
 * that does not fit: nobody may approve a cut text.
 */
export function mcpApprovalCard(
  label: string,
  row: Pick<McpApprovalRow, 'pin' | 'tool' | 'arguments' | 'estimate'>,
): string | null {
  const args = Object.entries(JSON.parse(row.arguments) as Record<string, unknown>);
  // A text such as a query is shown as it is, anything that it could hide as JSON.
  const plain = (key: string, value: unknown): value is string =>
    /^[\w.-]+$/.test(key) && typeof value === 'string' && !!value.trim() && !hidden(value);
  const texts = args.filter(([key, value]) => plain(key, value)) as [string, string][];
  const rest = args.filter(([key, value]) => !plain(key, value));
  const card = [
    '**Run this call? The server says that it is expensive, and has not run it yet.**',
    verbatimFence(`Server: ${label} (${row.pin.slug})\nTool: ${row.tool}`),
    "The server's answer. Its figures are an estimate, not the final cost:",
    verbatimFence(row.estimate),
    ...texts.flatMap(([key, value]) => [`Argument \`${key}\`, as text:`, verbatimFence(value)]),
    ...(rest.length || !args.length
      ? [
          texts.length ? 'All other arguments, as JSON:' : 'Arguments, as JSON:',
          verbatimFence(visibleJson(Object.fromEntries(rest), 2)),
        ]
      : []),
    `Press *${LABELS.confirm}* to run exactly this call once, or *${LABELS.cancel}*.`,
  ].join('\n');
  return card.length <= MCP_CARD_CHARS && replyParts(card).length <= CARD_BLOCKS ? card : null;
}

const UNKNOWN =
  'The outcome of the approved call is unknown: it was sent, but its answer did not arrive, so the server may have run it. It is never repeated on its own. Tell the requester so, and call the tool again only if they ask for it.';
const NOT_RUN: Record<string, string> = {
  declined: 'the requester did not press Run.',
  server_unassigned: 'the MCP server is no longer available in this channel.',
  server_changed:
    "the server's connection, permissions or tools changed after the card was shown. The requester can ask again.",
  server_unavailable: 'the MCP server is not available right now. The requester can ask again.',
  revoked: 'this run is no longer allowed to continue.',
  confirmation_required: 'the server asked for a confirmation again.',
  limit_channel: "this channel's daily limit for the tool was reached.",
  limit_workspace: "the workspace's daily limit for the tool was reached.",
  limits: 'its daily limits could not be checked.',
};
const notRun = (failure: string, detail = NOT_RUN[failure]) =>
  `The call was not run: ${detail ?? 'the tool service refused it.'}`;

/** The server's own refusals that prove that it did not run the call. */
const NOT_ACCEPTED = new Set<unknown>([
  'invalid_auth',
  'token_unavailable',
  'forbidden_scope',
  'rate_limit',
]);

function settled(row: McpApprovalRow): string {
  switch (row.outcome) {
    case 'completed':
      return 'The approved call already ran once. It is not repeated.';
    case 'failed':
      return notRun(row.failure ?? '');
    default:
      return UNKNOWN;
  }
}

/**
 * `mcp_call` for the requester's own run. A call runs as always, unless the
 * server answers that an expensive one needs a confirmation: then the
 * requester sees the exact call on a card, and only their own Run click on it
 * sends the stored call once more, confirmed. Each step writes one log line
 * without arguments or results.
 */
export function approvableMcpCall(calls: McpRunCalls, options: McpApprovalOptions) {
  const log = (
    outcome: string,
    toolCallId: string,
    row: Pick<McpApprovalRow, 'pin' | 'tool'>,
    reason?: string,
  ) =>
    options.log(
      `mcp_approval outcome=${outcome} run_id=${options.runId} tool_call_id=${toolCallId} server=${row.pin.slug} tool=${row.tool} requester=${options.requester}${reason ? ` reason=${reason}` : ''}`,
    );

  async function ask(input: McpCallInput, toolCallId: string, context: unknown) {
    const { pin, label, args, confirmation, answer } = await calls.call(input);
    if (!confirmation) return answer();
    const call = {
      requester: options.requester,
      pin,
      tool: input.tool,
      arguments: JSON.stringify(args),
      estimate: estimateText(confirmation),
    };
    if (toolCallId.length > 255 || !mcpApprovalCard(label, call)) {
      log('refused', toolCallId, call, 'too_long');
      return {
        error: `The call was not run. The server wants this expensive call approved by the requester, but it does not fit on the approval card, which takes about ${MCP_CARD_CHARS.toLocaleString('en-US')} characters. Write a shorter query and call the tool again.`,
      };
    }
    const row = await prepareMcpApproval(options.db, { runId: options.runId, toolCallId }, call);
    if (row.outcome !== 'prepared') return { error: settled(row) };
    const card = mcpApprovalCard(label, row);
    if (!card) throw new Error('MCP approval card does not fit');
    log('prepared', toolCallId, row);
    await requesterConfirmation(context, card, LABELS, options.clicked);
    return undefined;
  }

  async function resume(toolCallId: string, context: unknown) {
    const key = { runId: options.runId, toolCallId };
    const confirmation = await requesterConfirmation(context, '', LABELS, options.clicked);
    const row = await readMcpApproval(options.db, key);
    if (!row) return { error: 'No call waits for this approval: nothing was run.' };
    if (row.outcome !== 'prepared') return { error: settled(row) };
    const refuse = async (from: 'prepared' | 'claimed', reason: string, detail?: string) => {
      await settleMcpApproval(options.db, key, from, { failed: reason });
      log(reason === 'declined' ? 'declined' : 'failed', toolCallId, row, reason);
      return { error: notRun(reason, detail) };
    };
    if (confirmation.state !== 'confirmed') {
      const { error } = await refuse('prepared', 'declined');
      const answer = confirmation.state === 'declined' ? confirmation.answer.slice(0, 500) : '';
      return {
        error: `${error} Only their own click on the button runs it. The answer (untrusted text): ${answer}`,
      };
    }
    let changed: string | null;
    try {
      changed = await calls.recheck(row.pin);
    } catch (error) {
      // The run ends here. Its record says so, and the card can't run the call later.
      await refuse('prepared', 'revoked');
      throw error;
    }
    if (changed) return refuse('prepared', changed);
    if (!(await settleMcpApproval(options.db, key, 'prepared', 'claimed'))) {
      const current = await readMcpApproval(options.db, key);
      return { error: current ? settled(current) : UNKNOWN };
    }
    // From here on the call may have reached the server, whatever goes wrong.
    const sent = await calls
      .confirm(row.pin, row.tool, JSON.parse(row.arguments) as Record<string, unknown>)
      .catch(() => null);
    if (sent?.status === 'not_run') {
      const refused = sent.refused ?? 'refused';
      if (refused === 'binding' || refused === 'confirmation')
        return refuse('claimed', 'server_changed');
      return refuse('claimed', refused, refused.startsWith('limit_') ? sent.output : undefined);
    }
    if (sent?.confirmation) return refuse('claimed', 'confirmation_required');
    if (sent && NOT_ACCEPTED.has(sent.errorCategory))
      return refuse('claimed', String(sent.errorCategory), sent.output);
    const outcome =
      sent && (sent.status === 'completed' || sent.errorCategory === 'tool_error')
        ? 'completed'
        : 'uncertain';
    await settleMcpApproval(options.db, key, 'claimed', outcome).catch(() => {
      // The claim stays, so the call is never sent again. The answer is still good.
      log('unsettled', toolCallId, row);
    });
    log(outcome, toolCallId, row);
    if (!sent || outcome === 'uncertain') return { error: UNKNOWN };
    if (!(await calls.mayRead(row.pin)))
      return {
        error:
          'The approved call ran once, but the server was changed or removed from this channel meanwhile, so its result is withheld.',
      };
    return { result: { ok: sent.status === 'completed', output: sent.output } };
  }

  return createTool({
    id: 'mcp_call',
    description: `${calls.description} If the server wants an expensive call confirmed, the requester sees the exact call with the server's estimate and decides with a button. You cannot confirm it, and neither can a typed reply.`,
    inputSchema: calls.inputSchema,
    ...confirmationSchemas,
    execute: async (input, context) => {
      const agent = (
        context as { agent?: { toolCallId?: string; resumeData?: unknown } } | undefined
      )?.agent;
      if (!agent?.toolCallId) throw new Error('MCP server unavailable for this run');
      return agent.resumeData === undefined
        ? ask(input, agent.toolCallId, context)
        : resume(agent.toolCallId, context);
    },
  });
}
