/**
 * Directive interpreter of the model stub. Caller supplied regexes run in a
 * worker so they cannot block the HTTP event loop.
 *
 * The reply depends only on the request. Directives are read from the last
 * text block that carries a directive in the latest user message that carries
 * text (a user message holding only tool results is a continuation of the
 * same turn; a cancelled request and the next one share a message). Each directive is one
 * line, `STUB_<NAME> <argument>`; several lines combine:
 *
 *   STUB_REPLY <text>          text <text>
 *   STUB_RECALL <pattern>      every distinct match of <pattern> in the rest of
 *                              the request, or STUB_NONE
 *   STUB_ASK <question>        an ask_user tool call; after the answer,
 *                              STUB_ASK_RESULT <answer text>
 *   STUB_CROSS_POST <C…>… <text> one slack_cross_post tool call to those channels
 *                              reference with that text; after its result
 *                              (the card's answer), STUB_CROSS_POST_RESULT
 *                              <result text>
 *   STUB_STEPS <a|b|…>         an update_steps tool call (2–8 titles); after
 *                              its result, continues with later directives
 *   STUB_HOLD <seconds>        delays the reply (capped)
 *   STUB_LONG <characters>     a deterministic text of exactly <characters>
 *                              characters (capped) ending in STUB_LONG_END <n>
 *   STUB_MODEL                 STUB_MODEL <the request's model ID>
 *   STUB_SYSTEM <pattern>      every distinct match of <pattern> in the system
 *                              prompt, as STUB_SYSTEM <matches>, or STUB_NONE
 *   STUB_LENGTH                partial text cut off by the output cap
 *   STUB_SILENT                a final reply without any content (no text, no
 *                              tool call); a STUB_ASK before it still asks first
 *   (none)                     STUB_OK <request digest>
 *
 * "The rest of the request" is every message, with the directive text block
 * itself left out: earlier turns, attachments and documents of the latest
 * message, and tool calls and results after it, plus the earlier thread a
 * `!fork` continues, which the agent appends to the request. Directives are
 * read only from the request, never from its thread context blocks. The
 * system prompt is not searched. Invalid directives are answered with STUB_ERROR text, never with a
 * guessed tool call.
 */

import { mcpResultMarker } from './mcp.js';
import { createHash } from 'node:crypto';
import { Worker } from 'node:worker_threads';

export const MAX_HOLD_SECONDS = 120;
/** Upper bound of the combined text, above Slack's markdown block limit (12000). */
const MAX_REPLY_CHARACTERS = 20000;
/** A channel reference, whose label may contain spaces, or a channel ID. */
const CHANNEL = '<#C[A-Z0-9]+(?:\\|[^>]*)?>|C[A-Z0-9]{8,}';
const CROSS_POST_ARGUMENT = new RegExp(`^((?:(?:${CHANNEL}) )+)(.+)$`);
export const MAX_LONG_CHARACTERS = MAX_REPLY_CHARACTERS;
const MAX_PATTERN_LENGTH = 200;
const MAX_MATCHES = 20;
const MAX_ECHO = 300;
const MATCH_BUDGET_MS = 1000;
// The stub runs in a small container. Do not queue regex work or allow worker
// creation to grow with the number of HTTP requests.
let matcherBusy = false;

async function matchPattern(
  source: string,
  corpus: string,
  deadline: number,
  signal?: AbortSignal,
): Promise<string[] | 'invalid' | 'timeout' | 'busy' | 'aborted'> {
  if (signal?.aborted) return 'aborted';
  if (performance.now() >= deadline) return 'timeout';
  if (matcherBusy) return 'busy';
  matcherBusy = true;
  try {
    const worker = new Worker(new URL('./match-worker.mjs', import.meta.url), {
      workerData: { source, corpus, maxMatches: MAX_MATCHES, maxEcho: MAX_ECHO },
      execArgv: [],
    });
    let timer: ReturnType<typeof setTimeout> | undefined;
    let abort: (() => void) | undefined;
    try {
      return await new Promise<string[] | 'invalid' | 'timeout' | 'aborted'>((resolve, reject) => {
        abort = () => resolve('aborted');
        signal?.addEventListener('abort', abort, { once: true });
        timer = setTimeout(() => resolve('timeout'), deadline - performance.now());
        worker.once('message', (result: string[] | 'invalid') =>
          resolve(performance.now() >= deadline ? 'timeout' : result),
        );
        worker.on('error', reject);
        worker.once('exit', () => reject(new Error('stub regex worker exited without a result')));
      });
    } finally {
      clearTimeout(timer);
      if (abort) signal?.removeEventListener('abort', abort);
      await worker.terminate();
    }
  } finally {
    matcherBusy = false;
  }
}

/** The fixed synthetic credential accepted by the Messages stub. */
export const STUB_KEY = 'stub-key-2';

export type Block = Record<string, unknown> & { type?: unknown };
export interface Message {
  role?: unknown;
  content?: unknown;
}
export interface ToolDefinition {
  name?: unknown;
  input_schema?: unknown;
}
export interface MessagesRequest {
  model?: unknown;
  system?: unknown;
  messages?: unknown;
  tools?: unknown;
  stream?: unknown;
}

export type Part =
  | { type: 'text'; text: string }
  | { type: 'tool_use'; id: string; name: string; input: Record<string, unknown> };

export type Outcome = {
  kind: 'message';
  content: Part[];
  stopReason: 'end_turn' | 'tool_use' | 'max_tokens';
  holdSeconds: number;
  directives: string[];
};

type Name =
  | 'MCP'
  | 'REPLY'
  | 'RECALL'
  | 'ASK'
  | 'CROSS_POST'
  | 'STEPS'
  | 'HOLD'
  | 'LONG'
  | 'MODEL'
  | 'SYSTEM'
  | 'SILENT'
  | 'LENGTH';
interface Directive {
  name: Name;
  argument: string;
}

export const digest = (value: string): string =>
  createHash('sha256').update(value).digest('hex').slice(0, 12);

function blocks(message: Message): Block[] {
  if (typeof message.content === 'string') return [{ type: 'text', text: message.content }];
  return Array.isArray(message.content)
    ? message.content.filter((b): b is Block => !!b && typeof b === 'object')
    : [];
}

/** All searchable text of a block: text, tool input, tool result and text documents. */
export function blockText(block: Block): string {
  switch (block.type) {
    case 'text':
      return typeof block.text === 'string' ? block.text : '';
    case 'tool_use':
      return JSON.stringify(block.input ?? {});
    case 'tool_result':
      return typeof block.content === 'string'
        ? block.content
        : Array.isArray(block.content)
          ? (block.content as Block[]).map(blockText).join('\n')
          : '';
    case 'document': {
      const source = block.source as Record<string, unknown> | undefined;
      if (source?.type === 'text' && typeof source.data === 'string') return source.data;
      if (
        source?.type === 'base64' &&
        source.media_type === 'text/plain' &&
        typeof source.data === 'string'
      )
        return Buffer.from(source.data, 'base64').toString('utf8');
      if (source?.type === 'content' && Array.isArray(source.content))
        return (source.content as Block[]).map(blockText).join('\n');
      return '';
    }
    default:
      return '';
  }
}

/** The system prompt: a string or text blocks. */
function systemText(system: unknown): string {
  if (typeof system === 'string') return system;
  return Array.isArray(system)
    ? system
        .filter((b): b is Block => !!b && typeof b === 'object')
        .map(blockText)
        .join('\n')
    : '';
}

/** The context blocks the agent appends to a request: untrusted data, never directives. */
const THREAD_CONTEXT = '\n\nThe request was made in a Slack thread. Below are ';
const FORK_CONTEXT = '\n\nThe request continues an earlier Slack thread. Below are ';

/** The request itself: the text before its first context block. */
function requestPart(text: string): string {
  const ends = [text.indexOf(THREAD_CONTEXT), text.indexOf(FORK_CONTEXT)].filter((at) => at >= 0);
  return ends.length ? text.slice(0, Math.min(...ends)) : text;
}

/** The earlier thread a fork continues, as the directive message carries it; '' without one. */
function forkContext(text: string): string {
  const at = text.indexOf(FORK_CONTEXT);
  if (at < 0) return '';
  const block = text.slice(at + 2);
  const end = block.indexOf(THREAD_CONTEXT);
  return end < 0 ? block : block.slice(0, end);
}

function parseDirectives(text: string): Directive[] {
  const found: Directive[] = [];
  for (const line of requestPart(text).split(/\r?\n/)) {
    const match =
      /\bSTUB_(MCP|REPLY|RECALL|ASK|CROSS_POST|STEPS|HOLD|LONG|MODEL|SYSTEM|SILENT|LENGTH)\b[ \t]*(.*)$/.exec(
        line,
      );
    if (match) found.push({ name: match[1] as Name, argument: (match[2] ?? '').trim() });
  }
  return found;
}

/** Numbered plain lines, exactly `characters` long, ending in the end marker. */
export function longText(characters: number): string {
  const end = `STUB_LONG_END ${characters}`;
  const lines: string[] = [];
  let length = 0;
  for (let n = 1; ; n += 1) {
    const line = `Line ${String(n).padStart(5, '0')} of the long stub answer.`;
    if (length + line.length + 1 + end.length > characters) break;
    lines.push(line);
    length += line.length + 1;
  }
  const body = lines.join('\n');
  const pad = characters - body.length - 1 - end.length;
  return `${body}${'.'.repeat(Math.max(0, pad))}\n${end}`;
}

function text(lines: string[], holdSeconds: number, directives: string[]): Outcome {
  return {
    kind: 'message',
    content: [{ type: 'text', text: lines.join('\n') }],
    stopReason: 'end_turn',
    holdSeconds,
    directives,
  };
}

/** The reply for one Messages API request. */
export async function respond(request: MessagesRequest, signal?: AbortSignal): Promise<Outcome> {
  const messages = (Array.isArray(request.messages) ? request.messages : []) as Message[];
  const tools = (Array.isArray(request.tools) ? request.tools : []) as ToolDefinition[];
  // The directive message: the latest user message that carries text.
  let at = -1;
  let directiveBlock: Block | undefined;
  for (let i = messages.length - 1; i >= 0 && at < 0; i -= 1) {
    const message = messages[i]!;
    if (message.role !== 'user') continue;
    // Mastra can send processor feedback in a separate user-role reminder.
    const candidate = blocks(message).filter(
      (b) => b.type === 'text' && !blockText(b).startsWith('<system-reminder'),
    );
    if (candidate.length) {
      at = i;
      // The last directive block: after a cancelled turn, the cancelled request
      // and the new one arrive as one user message, and the new one comes last.
      directiveBlock =
        candidate.findLast((b) => /\bSTUB_[A-Z]+\b/.test(blockText(b))) ?? candidate[0];
    }
  }
  const directives = directiveBlock ? parseDirectives(blockText(directiveBlock)) : [];
  const names = directives.map((d) => d.name);
  // A fork's earlier thread rides in the directive block; it is recalled too.
  const corpus = [
    ...messages.flatMap((m) => blocks(m).filter((b) => b !== directiveBlock)).map(blockText),
    directiveBlock ? forkContext(blockText(directiveBlock)) : '',
  ]
    .filter(Boolean)
    .join('\n');
  // Calls and results after the directive message belong to this turn.
  const after = messages.slice(at + 1).flatMap(blocks);
  const calls = after.filter((b) => b.type === 'tool_use');
  const resultOf = (name: string): Block | undefined => {
    const ids = calls.filter((c) => c.name === name).map((c) => c.id);
    return after.filter((b) => b.type === 'tool_result' && ids.includes(b.tool_use_id)).at(-1);
  };
  let holdSeconds = 0;
  const callId = (name: string, input: unknown): string =>
    `toolu_stub_${digest(`${at}:${calls.length}:${name}:${JSON.stringify(input)}`)}`;
  const toolCall = (name: string, input: Record<string, unknown>): Outcome => ({
    kind: 'message',
    content: [{ type: 'tool_use', id: callId(name, input), name, input }],
    stopReason: 'tool_use',
    holdSeconds,
    directives: names,
  });

  if (!directives.length) return text([`STUB_OK ${digest(JSON.stringify(messages))}`], 0, names);

  const lines: string[] = [];
  let replyCharacters = 0;
  const reserveLine = (length: number): boolean => {
    const next = replyCharacters + (lines.length ? 1 : 0) + length;
    if (next > MAX_REPLY_CHARACTERS) return false;
    replyCharacters = next;
    return true;
  };
  const append = (line: string): boolean => {
    if (!reserveLine(line.length)) return false;
    lines.push(line);
    return true;
  };
  const tooLong = () =>
    text([`STUB_ERROR reply exceeds ${MAX_REPLY_CHARACTERS} characters`], 0, names);
  let matchDeadline: number | undefined;
  if (directives.filter((d) => d.name === 'ASK').length > 1)
    return text(['STUB_ERROR one STUB_ASK per message'], 0, names);
  for (const d of directives) {
    if (d.name !== 'HOLD') continue;
    const seconds = Number(d.argument);
    if (!/^\d+(\.\d+)?$/.test(d.argument) || !Number.isFinite(seconds))
      return text(['STUB_ERROR STUB_HOLD needs seconds'], 0, names);
    holdSeconds = Math.min(MAX_HOLD_SECONDS, holdSeconds + seconds);
    if (!append(`STUB_HELD ${Math.min(MAX_HOLD_SECONDS, seconds)}`)) return tooLong();
  }
  for (const d of directives) {
    if (d.name === 'MCP') {
      const match = /^([a-z][a-z0-9-]{0,62}) ([A-Za-z0-9._-]{1,128}) (.+)$/.exec(d.argument);
      if (!match) return text(['STUB_MCP_ERROR'], holdSeconds, names);
      const result = resultOf('mcp_call');
      if (result) return text([mcpResultMarker(blockText(result), match[3]!)], holdSeconds, names);
      // Once the call was sent, a missing result is terminal.
      if (calls.some((c) => c.name === 'mcp_call'))
        return text(['STUB_MCP_ERROR'], holdSeconds, names);
      if (!tools.some((t) => t.name === 'mcp_call')) {
        if (
          tools.some((t) => t.name === 'search_tools') &&
          !calls.some((c) => c.name === 'search_tools')
        )
          return toolCall('search_tools', { query: 'mcp_call' });
        return text(['STUB_MCP_ERROR'], holdSeconds, names);
      }
      try {
        const args: unknown = JSON.parse(match[3]!);
        if (!args || Array.isArray(args) || typeof args !== 'object') throw new Error();
        return toolCall('mcp_call', { server: match[1], tool: match[2], arguments: args });
      } catch {
        return text(['STUB_MCP_ERROR'], holdSeconds, names);
      }
    }
    if (d.name === 'STEPS') {
      const titles = d.argument.split('|').map((s) => s.trim());
      if (titles.length < 2 || titles.length > 8 || titles.some((s) => s.length === 0))
        return text(['STUB_STEPS_ERROR'], holdSeconds, names);
      const result = resultOf('update_steps');
      if (result) continue;
      if (calls.some((c) => c.name === 'update_steps'))
        return text(['STUB_STEPS_ERROR'], holdSeconds, names);
      if (!tools.some((t) => t.name === 'update_steps'))
        return text(['STUB_STEPS_ERROR'], holdSeconds, names);
      return toolCall('update_steps', {
        steps: titles.map((title, i) => ({
          title,
          status: i === 0 ? 'in_progress' : 'pending',
        })),
      });
    }
    if (d.name === 'ASK') {
      if (!d.argument) return text(['STUB_ERROR STUB_ASK needs a question'], holdSeconds, names);
      const result = resultOf('ask_user');
      if (result) {
        const answer = blockText(result).replace(/\s+/g, ' ').trim().slice(0, MAX_ECHO);
        if (!append(`STUB_ASK_RESULT ${answer}`)) return tooLong();
        continue;
      }
      if (!tools.some((t) => t.name === 'ask_user'))
        return text(['STUB_ASK_ERROR no ask_user tool'], holdSeconds, names);
      return toolCall('ask_user', { question: d.argument.slice(0, MAX_ECHO) });
    }
    if (d.name === 'CROSS_POST') {
      const match = CROSS_POST_ARGUMENT.exec(d.argument);
      if (!match) return text(['STUB_CROSS_POST_ERROR'], holdSeconds, names);
      const result = resultOf('slack_cross_post');
      if (result) {
        const answer = blockText(result).replace(/\s+/g, ' ').trim().slice(0, MAX_ECHO);
        if (!append(`STUB_CROSS_POST_RESULT ${answer}`)) return tooLong();
        continue;
      }
      if (calls.some((c) => c.name === 'slack_cross_post'))
        return text(['STUB_CROSS_POST_ERROR'], holdSeconds, names);
      if (!tools.some((t) => t.name === 'slack_cross_post'))
        return text(['STUB_CROSS_POST_ERROR no slack_cross_post tool'], holdSeconds, names);
      return toolCall('slack_cross_post', {
        channels: match[1]!.match(new RegExp(CHANNEL, 'g')),
        text: match[2]!.slice(0, 2000),
      });
    }
    if (d.name === 'REPLY' && !append(d.argument.slice(0, 2000) || 'STUB_EMPTY')) return tooLong();
    if (d.name === 'LONG') {
      const characters = Number(d.argument);
      if (!/^\d+$/.test(d.argument) || characters < 100 || characters > MAX_LONG_CHARACTERS)
        return text(
          [`STUB_ERROR STUB_LONG needs 100 to ${MAX_LONG_CHARACTERS} characters`],
          holdSeconds,
          names,
        );
      if (!reserveLine(characters)) return tooLong();
      lines.push(longText(characters));
    }
    if (
      d.name === 'MODEL' &&
      !append(
        `STUB_MODEL ${typeof request.model === 'string' ? request.model.slice(0, MAX_ECHO) : 'none'}`,
      )
    )
      return tooLong();
    if (d.name === 'RECALL' || d.name === 'SYSTEM') {
      if (!d.argument || d.argument.length > MAX_PATTERN_LENGTH)
        return text([`STUB_ERROR STUB_${d.name} needs a short pattern`], holdSeconds, names);
      matchDeadline ??= performance.now() + MATCH_BUDGET_MS;
      const seen = await matchPattern(
        d.argument,
        d.name === 'RECALL' ? corpus : systemText(request.system),
        matchDeadline,
        signal,
      );
      if (seen === 'invalid')
        return text([`STUB_ERROR STUB_${d.name} pattern is invalid`], holdSeconds, names);
      if (seen === 'timeout')
        return text([`STUB_ERROR STUB_${d.name} pattern timed out`], 0, names);
      if (seen === 'busy') return text([`STUB_ERROR STUB_${d.name} matcher is busy`], 0, names);
      if (seen === 'aborted') return text([], 0, names);
      if (!append(seen.length ? `STUB_${d.name} ${seen.join('; ')}` : 'STUB_NONE'))
        return tooLong();
    }
  }
  // The model's turn ended without an answer (staging 2026-12-04): no content.
  if (names.includes('LENGTH'))
    return {
      ...text(['STUB_TRUNCATED_PAYLOAD'], holdSeconds, names),
      stopReason: 'max_tokens',
    };
  if (names.includes('SILENT'))
    return { kind: 'message', content: [], stopReason: 'end_turn', holdSeconds, directives: names };
  return text(lines.length ? lines : ['STUB_EMPTY'], holdSeconds, names);
}
