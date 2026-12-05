import { TripWire } from '@mastra/core/agent';
import type {
  ProcessLLMRequestArgs,
  ProcessLLMRequestResult,
  Processor,
} from '@mastra/core/processors';
import {
  issuedRuleBlocks,
  ruleBlocksEvicted,
  type IssuedRuleBlock,
} from '../../domain/publication/repository-rules.js';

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

export const omittedRuleFile = (file: string) =>
  `[Repository rule file ${file} left out to fit the context budget; read it with read_file if you need it.]`;

const textTokens = (text: string) => Math.ceil(text.length / CHARS_PER_TOKEN);

function fileTokens({ data, mediaType }: FilePart) {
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

function resultText(output: ToolResultOutput): string {
  if (output.type === 'content')
    return output.value.map((entry) => (entry.type === 'text' ? entry.text : '')).join('\n');
  if (output.type === 'text' || output.type === 'error-text') return output.value;
  return typeof output.value === 'string' ? output.value : '';
}

function ruleBlocks(messages: PromptMessage[]): IssuedRuleBlock[] {
  return messages.flatMap((message) =>
    message.role === 'tool'
      ? message.content.flatMap((part) => issuedRuleBlocks(resultText(part.output)))
      : [],
  );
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

type ResultPart = ToolMessage['content'][number];

function shrinkPart(
  part: ResultPart,
  receipt: (tokens: number) => string,
  keep: (path: string) => boolean,
): ResultPart {
  const rules = issuedRuleBlocks(resultText(part.output))
    .filter((rule) => keep(rule.path))
    .map((rule) => rule.block);
  return {
    ...part,
    output: {
      type: 'text' as const,
      value: [receipt(resultTokens(part.output)), ...rules].join('\n'),
    },
  };
}

function shrinkToolResults(messages: PromptMessage[], later: Set<string>): PromptMessage[] {
  const kept = new Set<string>();
  const keep = (path: string) => {
    if (later.has(path) || kept.has(path)) return false;
    kept.add(path);
    return true;
  };
  return messages.map((message) =>
    message.role === 'tool'
      ? {
          ...message,
          content: message.content.map((part) => shrinkPart(part, omittedToolResult, keep)),
        }
      : message,
  );
}

function shrinkLatest(group: Group, total: number, limit: number): number {
  const parts = group.messages
    .flatMap((message, at) =>
      message.role === 'tool'
        ? message.content.map((part, index) => ({ at, index, tokens: resultTokens(part.output) }))
        : [],
    )
    .sort((a, b) => b.tokens - a.tokens);
  const messages = [...group.messages];
  for (const { at, index } of parts) {
    if (total <= limit) break;
    const message = messages[at] as ToolMessage;
    const before = estimatePromptTokens(message);
    const content = [...message.content];
    content[index] = shrinkPart(content[index]!, omittedStepResult, () => true);
    messages[at] = { ...message, content };
    total -= before - estimatePromptTokens(messages[at]);
  }
  const tokens = messages.reduce((sum, message) => sum + estimatePromptTokens(message), 0);
  Object.assign(group, { messages, tokens });
  return total;
}

function dropRules(turns: Group[], total: number, limit: number): number {
  const rules = turns
    .flatMap((group, order) =>
      group.dropped
        ? []
        : group.messages.flatMap((message, at) =>
            message.role === 'tool'
              ? message.content.flatMap((part, index) =>
                  issuedRuleBlocks(resultText(part.output)).map((rule) => ({
                    group,
                    order,
                    at,
                    index,
                    rule,
                  })),
                )
              : [],
          ),
    )
    .sort((a, b) => a.order - b.order || b.rule.block.length - a.rule.block.length);
  for (const { group, at, index, rule } of rules) {
    if (total <= limit) break;
    const message = group.messages[at] as ToolMessage;
    const part = message.content[index]!;
    const value = resultText(part.output).replace(rule.block, () => omittedRuleFile(rule.path));
    const content = [...message.content];
    content[index] = { ...part, output: { type: 'text' as const, value } };
    const messages = [...group.messages];
    messages[at] = { ...message, content };
    const tokens = messages.reduce((sum, each) => sum + estimatePromptTokens(each), 0);
    total -= group.tokens - tokens;
    Object.assign(group, { messages, tokens });
  }
  return total;
}

const note = (text: string): PromptMessage => ({ role: 'user', content: [{ type: 'text', text }] });

/**
 * Fits a provider prompt into `limit` estimated tokens without losing what the
 * user asked. The opening request of the history window, the current request
 * and the latest turn are kept. Old tool results shrink to a short receipt
 * first, oldest first, keeping the repository rule files no later result
 * repeats; only then are whole older turns left out, then the latest step's
 * results, largest first, and then rule files, oldest first. A note marks
 * each left-out range, rule files evicted from the prompt are reported, and a
 * history that opens on an assistant turn gets one in front, so the model
 * never reads a gap as an empty user message.
 */
export function fitContext(prompt: Prompt, limit: number): Prompt {
  const groups = groupPrompt(prompt);
  const turns = groups.filter((group) => group.role !== 'system');
  if (!turns.length) return prompt;
  let total = groups.reduce((sum, group) => sum + group.tokens, 0);
  const opening = turns[0]!.role === 'user' ? turns[0] : undefined;
  const current = turns.findLast((group) => group.role === 'user');
  const latest = turns.at(-1)!;
  const pinned = new Set([opening, current, latest]);
  if (total <= limit && opening) return prompt;

  const issued = new Set(ruleBlocks(prompt).map((rule) => rule.mac));
  const later = turns.map(() => new Set<string>());
  for (let index = turns.length - 2; index >= 0; index--)
    later[index] = new Set([
      ...later[index + 1]!,
      ...ruleBlocks(turns[index + 1]!.messages).map((rule) => rule.path),
    ]);
  for (const [index, group] of turns.entries()) {
    if (total <= limit) break;
    if (group === latest || !group.messages.some((message) => message.role === 'tool')) continue;
    const messages = shrinkToolResults(group.messages, later[index]!);
    const tokens = messages.reduce((sum, message) => sum + estimatePromptTokens(message), 0);
    if (tokens >= group.tokens) continue;
    total -= group.tokens - tokens;
    Object.assign(group, { messages, tokens });
  }
  for (const group of turns) {
    if (total <= limit) break;
    if (pinned.has(group)) continue;
    group.dropped = true;
    total -= group.tokens;
  }
  if (total > limit && latest !== current) total = shrinkLatest(latest, total, limit);
  if (total > limit) total = dropRules(turns, total, limit);
  if (total > limit && opening && opening !== current) {
    opening.dropped = true;
    total -= opening.tokens;
  }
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
  if (issued.size > 0) {
    const present = new Set(ruleBlocks(fitted).map((rule) => rule.mac));
    ruleBlocksEvicted([...issued].filter((mac) => !present.has(mac)));
  }
  return fitted;
}

/** Prompt-stage input budget; stored messages and memory keep everything. */
export class ContextBudgetProcessor implements Processor<'context-budget'> {
  readonly id = 'context-budget';
  readonly name = 'Context budget';
  constructor(private readonly limit: number) {
    if (!Number.isSafeInteger(limit) || limit < 1) throw new Error('invalid context budget');
  }
  processLLMRequest({ prompt }: ProcessLLMRequestArgs): ProcessLLMRequestResult {
    const fitted = fitContext(prompt, this.limit);
    return fitted === prompt ? {} : { prompt: fitted };
  }
}
