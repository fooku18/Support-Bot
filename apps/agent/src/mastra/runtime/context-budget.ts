import { createHash } from 'node:crypto';
import { DEFAULT_OUTPUT_TOKENS } from '../../application/output-budget.js';
import { NATIVE_PDF_PAGE_TOKENS } from '../../domain/files/native-inputs.js';
import { isStandardSchemaWithJSON, standardSchemaToJSONSchema } from '@mastra/core/schema';
import { TripWire } from '@mastra/core/agent';
import { isCorrectionText } from './corrections.js';
import { pdfPages } from './native-inputs.js';
import { SHORT_NOT_FOUND, unavailableSearches } from './unavailable-search.js';
import type {
  ProcessInputStepArgs,
  ProcessLLMRequestArgs,
  ProcessLLMRequestResult,
  Processor,
} from '@mastra/core/processors';

type Prompt = ProcessLLMRequestArgs['prompt'];
type PromptMessage = Prompt[number];
type ToolMessage = Extract<PromptMessage, { role: 'tool' }>;
type ToolResultOutput = ToolMessage['content'][number]['output'];
type FilePart = Extract<
  Extract<PromptMessage, { role: 'user' }>['content'][number],
  { type: 'file' }
>;

/** Deliberately high: JSON tool output tokenizes densely, and over-counting is the safe side. */
const CHARS_PER_TOKEN = 3;
const MESSAGE_TOKENS = 4;
/** Flat cost of an image or other non-text file part; its base64 length says nothing about tokens. */
const MEDIA_TOKENS = 1600;

/** Replaces the turns left out of a request, so the model knows history is missing. */
export const OMITTED_HISTORY_NOTE =
  '[Context note: earlier messages of this conversation were left out here to fit the context budget. They may contain details the user already gave. If something you need is missing, say so or ask.]';
/** Opens a request whose history starts with an assistant turn. */
export const MISSING_START_NOTE =
  '[Context note: the start of this conversation is not shown. Earlier messages may contain details the user already gave.]';

export const omittedToolResult = (tokens: number) =>
  `[Tool result left out to fit the context budget (about ${tokens} tokens). Call the tool again if you need it.]`;

export const omittedStepResult = (tokens: number) =>
  `[Tool result left out: about ${tokens} tokens did not fit the context budget with the rest of this step. Read less at once, for example a line range or one file per step.]`;

export type RulesMessage = (maxChars: number) => Promise<string | null>;

export const rulesMessageChars = (limit: number) => Math.floor(limit / 4) * CHARS_PER_TOKEN;

const textTokens = (text: string) => Math.ceil(text.length / CHARS_PER_TOKEN);

const pdfPageCounts = new Map<string, number>();
const contentHash = (data: string | Uint8Array) => createHash('sha256').update(data).digest('hex');

async function countPdfPages(prompt: Prompt, signal?: AbortSignal) {
  for (const message of prompt)
    if (message.role === 'user')
      for (const part of message.content) {
        if (part.type !== 'file' || part.mediaType !== 'application/pdf') continue;
        const { data } = part;
        if (data instanceof URL) continue;
        const key = contentHash(data);
        if (pdfPageCounts.has(key)) continue;
        const bytes = typeof data === 'string' ? Buffer.from(data, 'base64') : data;
        const pages = await pdfPages(bytes, signal).catch(() => undefined);
        signal?.throwIfAborted();
        if (pages) pdfPageCounts.set(key, pages);
      }
}

function fileTokens({ data, mediaType }: FilePart) {
  if (mediaType === 'application/pdf' && !(data instanceof URL))
    return NATIVE_PDF_PAGE_TOKENS * Math.max(1, pdfPageCounts.get(contentHash(data)) ?? 1);
  if (!mediaType.startsWith('text/') || data instanceof URL) return MEDIA_TOKENS;
  const bytes = typeof data === 'string' ? Buffer.byteLength(data, 'base64') : data.byteLength;
  return Math.ceil(bytes / CHARS_PER_TOKEN);
}

function resultTokens(output: ToolResultOutput) {
  if (output.type === 'content')
    return output.value.reduce(
      (sum, entry) => sum + (entry.type === 'text' ? textTokens(entry.text) : MEDIA_TOKENS),
      0,
    );
  if (output.type === 'text' || output.type === 'error-text') return textTokens(output.value);
  return textTokens(JSON.stringify(output.value ?? null));
}

/** Estimated tokens of one provider prompt message. */
export function estimatePromptTokens(message: PromptMessage): number {
  if (message.role === 'system') return MESSAGE_TOKENS + textTokens(message.content);
  let tokens = MESSAGE_TOKENS;
  for (const part of message.content) {
    if (part.type === 'text' || part.type === 'reasoning') tokens += textTokens(part.text);
    else if (part.type === 'file') tokens += fileTokens(part);
    else if (part.type === 'tool-call')
      tokens += textTokens(
        part.toolName + (typeof part.input === 'string' ? part.input : JSON.stringify(part.input)),
      );
    else if (part.type === 'tool-result')
      tokens += textTokens(part.toolName) + resultTokens(part.output);
  }
  return tokens;
}

interface Group {
  messages: PromptMessage[];
  tokens: number;
  role: PromptMessage['role'];
  dropped: boolean;
}

/** A tool call and its results stay together: providers reject one without the other. */
function groupPrompt(prompt: Prompt): Group[] {
  const groups: Group[] = [];
  for (let index = 0; index < prompt.length; index++) {
    const messages = [prompt[index]!];
    const calls = new Set<string>();
    if (messages[0]!.role === 'assistant')
      for (const part of messages[0]!.content)
        if (part.type === 'tool-call') calls.add(part.toolCallId);
    while (calls.size && prompt[index + 1]?.role === 'tool') {
      const next = prompt[index + 1] as ToolMessage;
      if (!next.content.some((part) => calls.has(part.toolCallId))) break;
      messages.push(next);
      index++;
    }
    groups.push({
      messages,
      role: messages[0]!.role,
      tokens: messages.reduce((sum, message) => sum + estimatePromptTokens(message), 0),
      dropped: false,
    });
  }
  return groups;
}

/**
 * What stands for a tool result that was left out. The error of an unavailable
 * `web_search` call stays an error: with a receipt in its place, the request
 * would lose the call as if it were a hosted search.
 */
function shrunkOutput(
  part: ToolMessage['content'][number],
  unavailable: Set<string>,
  receipt: (tokens: number) => string,
): ToolResultOutput {
  return unavailable.has(part.toolCallId)
    ? { type: 'error-text', value: SHORT_NOT_FOUND }
    : { type: 'text', value: receipt(resultTokens(part.output)) };
}

function shrinkToolResults(messages: PromptMessage[], unavailable: Set<string>): PromptMessage[] {
  return messages.map((message) =>
    message.role === 'tool'
      ? {
          ...message,
          content: message.content.map((part) => ({
            ...part,
            output: shrunkOutput(part, unavailable, omittedToolResult),
          })),
        }
      : message,
  );
}

function shrinkLatest(
  group: Group,
  total: number,
  limit: number,
  unavailable: Set<string>,
): number {
  const parts = group.messages
    .flatMap((message, at) =>
      message.role === 'tool'
        ? message.content.map((part, index) => ({ at, index, tokens: resultTokens(part.output) }))
        : [],
    )
    .sort((a, b) => b.tokens - a.tokens);
  const messages = [...group.messages];
  const before = total;
  for (const { at, index } of parts) {
    if (total <= limit) break;
    const message = messages[at] as ToolMessage;
    const content = [...message.content];
    content[index] = {
      ...content[index]!,
      output: shrunkOutput(content[index]!, unavailable, omittedStepResult),
    };
    const shrunk = { ...message, content };
    const saved = estimatePromptTokens(message) - estimatePromptTokens(shrunk);
    if (saved <= 0) continue;
    messages[at] = shrunk;
    total -= saved;
  }
  Object.assign(group, { messages, tokens: group.tokens - (before - total) });
  return total;
}

const note = (text: string): PromptMessage => ({ role: 'user', content: [{ type: 'text', text }] });

const isCorrection = (group: Group) =>
  group.messages.every(
    (message) =>
      message.role === 'user' &&
      message.content.every((part) => part.type === 'text' && isCorrectionText(part.text)),
  );

/**
 * Fits a provider prompt into `limit` estimated tokens without losing what the
 * user asked. The opening request of the history window, the current request,
 * the requester's corrections after it and the latest turn are kept. Old tool
 * results shrink to a short receipt first, oldest first; only then are whole older turns left out, and then the
 * latest step's results, largest first. A note marks each left-out range, and
 * a history that opens on an assistant turn gets one in front, so the model
 * never reads a gap as an empty user message.
 */
export function fitContext(prompt: Prompt, limit: number): Prompt {
  const groups = groupPrompt(prompt);
  const turns = groups.filter((group) => group.role !== 'system');
  if (!turns.length) return prompt;
  const opening = turns[0]!.role === 'user' ? turns[0] : undefined;
  const missing = estimatePromptTokens(note(MISSING_START_NOTE));
  let total =
    groups.reduce((sum, group) => sum + group.tokens, 0) +
    (turns[0]!.role === 'assistant' ? missing : 0);
  const current = turns.findLast((group) => group.role === 'user' && !isCorrection(group));
  const latest = turns.findLast((group) => !isCorrection(group)) ?? turns.at(-1)!;
  const corrections = turns.slice(turns.indexOf(current!) + 1).filter(isCorrection);
  const pinned = new Set([opening, current, latest, ...corrections]);
  if (total <= limit && opening) return prompt;
  const unavailable = unavailableSearches(prompt);
  const omitted = estimatePromptTokens(note(OMITTED_HISTORY_NOTE));
  const drop = (group: Group) => {
    const at = groups.indexOf(group);
    const before = groups[at - 1]?.dropped === true;
    const after = groups[at + 1]?.dropped === true;
    if (!before && !after) total += omitted;
    if (before && after) total -= omitted;
    if (group === turns[0] && group.role === 'assistant') total -= missing;
    group.dropped = true;
    total -= group.tokens;
  };

  for (const group of turns) {
    if (total <= limit) break;
    if (group === latest || !group.messages.some((message) => message.role === 'tool')) continue;
    const messages = shrinkToolResults(group.messages, unavailable);
    const tokens = messages.reduce((sum, message) => sum + estimatePromptTokens(message), 0);
    if (tokens >= group.tokens) continue;
    total -= group.tokens - tokens;
    Object.assign(group, { messages, tokens });
  }
  for (const group of turns) {
    if (total <= limit) break;
    if (pinned.has(group)) continue;
    drop(group);
  }
  if (total > limit && latest !== current) total = shrinkLatest(latest, total, limit, unavailable);
  if (total > limit && opening && opening !== current) drop(opening);
  if (total > limit)
    throw new TripWire(
      'The current request does not fit the context budget',
      { retry: false, metadata: { limit } },
      'context-budget',
    );

  const fitted: PromptMessage[] = [];
  let open = true;
  for (const group of groups) {
    if (group.dropped) {
      if (open) fitted.push(note(OMITTED_HISTORY_NOTE));
      open = false;
      continue;
    }
    open = true;
    fitted.push(...group.messages);
  }
  const first = fitted.findIndex((message) => message.role !== 'system');
  if (fitted[first]?.role === 'assistant') fitted.splice(first, 0, note(MISSING_START_NOTE));
  return fitted;
}

/** Prompt-stage input budget; stored messages and memory keep everything. */
export class ContextBudgetProcessor implements Processor<'context-budget'> {
  readonly id = 'context-budget';
  readonly name = 'Context budget';
  constructor(
    private readonly limit: number,
    private readonly rules?: RulesMessage,
    private readonly outputCap?: () => number,
  ) {
    if (!Number.isSafeInteger(limit) || limit < 1) throw new Error('invalid context budget');
  }
  async processInputStep({ tools, activeTools, modelSettings, state }: ProcessInputStepArgs) {
    const cap = this.outputCap?.() ?? modelSettings?.maxOutputTokens ?? DEFAULT_OUTPUT_TOKENS;
    const declarations = [];
    for (const [name, tool] of Object.entries(tools ?? {})) {
      if ((activeTools && !activeTools.includes(name)) || !tool || typeof tool !== 'object')
        continue;
      const schema =
        'parameters' in tool
          ? tool.parameters
          : 'inputSchema' in tool
            ? tool.inputSchema
            : undefined;
      const inputSchema = isStandardSchemaWithJSON(schema)
        ? standardSchemaToJSONSchema(schema, { io: 'input' })
        : schema && typeof schema === 'object' && 'jsonSchema' in schema
          ? await schema.jsonSchema
          : schema;
      declarations.push({
        name,
        description: 'description' in tool ? tool.description : undefined,
        inputSchema,
      });
    }
    const schemas = declarations.length ? textTokens(JSON.stringify(declarations)) : 0;
    state.promptLimit = this.limit - Math.max(0, cap - DEFAULT_OUTPUT_TOKENS) - schemas;
    if (this.outputCap) return { modelSettings: { ...modelSettings, maxOutputTokens: cap } };
  }
  async processLLMRequest({ prompt, state, abortSignal }: ProcessLLMRequestArgs) {
    const limit = typeof state?.promptLimit === 'number' ? state.promptLimit : this.limit;
    if (limit <= 0)
      throw new TripWire(
        'Output and tool schemas exceed the context budget',
        { retry: false },
        this.id,
      );
    await countPdfPages(prompt, abortSignal);
    return this.fit(prompt, this.rules ? await this.rules(rulesMessageChars(limit)) : null, limit);
  }

  private fit(prompt: Prompt, text: string | null, limit: number): ProcessLLMRequestResult {
    if (text === null) {
      const fitted = fitContext(prompt, limit);
      return fitted === prompt ? {} : { prompt: fitted };
    }
    const rules = note(text);
    const fitted = [...fitContext(prompt, limit - estimatePromptTokens(rules))];
    const at = fitted.findIndex((message) => message.role !== 'system');
    fitted.splice(at < 0 ? fitted.length : at, 0, rules);
    return { prompt: fitted };
  }
}
