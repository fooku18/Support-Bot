import { anthropic } from '@ai-sdk/anthropic';
import { openai } from '@ai-sdk/openai';
import type { InputProcessor, OutputProcessor, ToolSearchProcessor } from '@mastra/core/processors';
import type { MessageList } from '@mastra/core/agent';
import type { MastraCompositeStore } from '@mastra/core/storage';
import { askUserTool, createTool } from '@mastra/core/tools';
import { Memory } from '@mastra/memory';
import type { ModelBinding } from '../../integrations/providers/access.js';
import { ContextBudgetProcessor, type RulesMessage } from '../runtime/context-budget.js';
import { correctionText } from '../runtime/corrections.js';
import { createAnswerModel } from '../runtime/model.js';
import { DEFAULT_LENGTH_RETRIES } from '../../application/output-budget.js';
import { lengthGuard } from '../length-guard.js';
import { stepEstimates } from '../step-estimates.js';
import { hasRemoteStudioAttachment } from '../studio-attachments.js';
import { currentTime } from '../../integrations/slack/message-client.js';
import { searchResultUrls, type WebAccess } from '../../application/web-access.js';
import { frameworkRunId } from '../run-identity.js';

/** The run and conversation a step belongs to, as the framework names them. */
export interface WebAccessIdentity {
  threadId?: string;
  resourceId?: string;
  /** The framework run: Studio keeps one policy per run. */
  runId?: string;
  /** The thread already held messages before this turn. */
  remembered: boolean;
}

export interface NativeAgentConfiguration {
  /** Exact inline input documents for either native template. */
  nativeInputs?: boolean;
  storage: MastraCompositeStore;
  model: ModelBinding;
  /** Studio binds to the framework's run identity on each invocation. */
  modelForRun?(runId: string): ModelBinding;
  instructions: string;
  tools: ConstructorParameters<typeof ToolSearchProcessor>[0]['tools'];
  unavailableTools?: string[];
  /** Current application authority, re-evaluated before EVERY provider dispatch. */
  beforeDispatch(): Promise<void>;
  /** Present only for a ready assigned search instance; rechecked at dispatch. */
  webSearch?: { authorize(): Promise<void> };
  /**
   * The web access policy of the step's run (`web-access.ts`). A Slack run
   * has one; Studio resolves one per framework run and memory thread, the
   * same for the run's processors, tools and model requests. Each turn loads
   * it first; its latch is committed before a private tool runs, and hosted
   * search leaves the steps after it.
   */
  webAccess?(identity?: WebAccessIdentity): WebAccess;
  /** Studio: the run ended; its policy is released (a later turn loads anew). */
  releaseWebAccess?(identity: WebAccessIdentity): void;
  /** Studio: every user message is a person's own, so its links count as sent by a person. */
  webLinksFromUserMessages?: boolean;
  /** Estimated prompt tokens per request; the selected model's catalog entry sets it. */
  contextTokens: number;
  repositoryRules?: RulesMessage;
  outputTokens: number;
  resolveOutputTokens?(): number;
  lengthRetries?: number;
  canRetryLength?(): boolean;
  stepEnded?(fields: Record<string, string | number>): void;
  /** Requester corrections for the next step; resolves once their links are kept. */
  corrections?(): Promise<string[]>;
  maxSteps: number;
  timeoutMs: number;
  /** False: no `ask_user` (a mention run's answer is its GitLab reply; it can't wait). */
  questions?: false;
}

const MODEL_CALL_TIMEOUT_MS = 600_000;

const askUserAtCurrentTime = createTool({
  id: askUserTool.id,
  description: askUserTool.description,
  inputSchema: askUserTool.inputSchema,
  suspendSchema: askUserTool.suspendSchema,
  resumeSchema: askUserTool.resumeSchema,
  async execute(input, context) {
    const result = (await askUserTool.execute!(input, context)) as
      { content: string; isError?: boolean } | undefined;
    if (context?.agent?.resumeData === undefined || !result || result.isError) return result;
    return { ...result, content: `${result.content}\n${currentTime(new Date())}` };
  },
});

const TOOL_LABELS: Record<string, string> = {
  gitlab: 'GitLab',
  atlassian: 'Jira and Confluence',
  datadog: 'Datadog',
  cloudflare: 'Cloudflare',
  slack: 'Slack',
};

type StepArgs = Parameters<NonNullable<InputProcessor['processInputStep']>>[0];

const LAST_STEP =
  'This is the last step of this run and no more tool calls are possible. Answer now with the bottom line from what you have found.';
const HANDED_OFF =
  'The plan is confirmed and another model carries it out in a new run. No more tool calls are possible: reply in one short sentence that the work starts.';

function answerNow(systemMessages: StepArgs['systemMessages'], content = LAST_STEP) {
  return {
    toolChoice: 'none' as const,
    systemMessages: [...systemMessages, { role: 'system' as const, content }],
  };
}

const ROUTED =
  "The request goes to the channel's planning model, which starts a new run in this thread. No more tool calls are possible: reply in one short sentence that the planning model takes the request over.";

export function answerBefore(
  deadlineMs: number,
  handedOff: () => 'plan' | 'route' | null = () => null,
) {
  return ({ systemMessages }: StepArgs) => {
    const handoff = handedOff();
    return handoff !== null
      ? answerNow(systemMessages, handoff === 'route' ? ROUTED : HANDED_OFF)
      : Date.now() >= deadlineMs
        ? answerNow(systemMessages)
        : undefined;
  };
}

/** Why a segment's last step had to answer: the step limit, the deadline, or neither. */
export type ForcedAnswer = 'none' | 'step_limit' | 'deadline';

/**
 * The segment's `prepareStep`: `answerBefore`, plus a record of the last
 * step it prepared. `stepNumber` is the durable run's step (it continues
 * across a resume), the one `answer-on-last-step` checks against `maxSteps`.
 * A step forced by a hand-off (a plan or the early route) doesn't count as
 * forced by the deadline.
 */
export function answerSteps(
  deadlineMs: number,
  maxSteps: number,
  handedOff: () => 'plan' | 'route' | null = () => null,
) {
  const deadline = answerBefore(deadlineMs, handedOff);
  let last = -1;
  let deadlineForced = false;
  let handoffForced = false;
  return {
    prepareStep(args: StepArgs) {
      last = args.stepNumber;
      const forced = deadline(args);
      handoffForced = handedOff() !== null;
      deadlineForced = forced !== undefined && !handoffForced;
      return forced;
    },
    /** The steps the run has taken (its last step + 1) and what forced that step. */
    ending(): { steps: number; forced: ForcedAnswer } {
      return {
        steps: last + 1,
        forced: handoffForced
          ? 'none'
          : last >= 0 && last >= maxSteps - 1
            ? 'step_limit'
            : deadlineForced
              ? 'deadline'
              : 'none',
      };
    },
  };
}

/** Shared limits, model and memory configuration. The framework owns execution,
 * transcripts and suspension; process-local clients never enter request context. */
export function nativeAgentConfiguration(options: NativeAgentConfiguration) {
  for (const n of [
    options.contextTokens,
    options.outputTokens,
    options.maxSteps,
    options.timeoutMs,
  ])
    if (!Number.isSafeInteger(n) || n < 1) throw new Error('invalid answer limits');
  const retries = options.lengthRetries ?? DEFAULT_LENGTH_RETRIES;
  const modelOptions = {
    beforeDispatch: options.beforeDispatch,
    authorizeSearch: options.webSearch?.authorize,
    nativeDocuments: !!options.nativeInputs,
    timeoutMs: MODEL_CALL_TIMEOUT_MS,
  };
  const forRun = options.modelForRun;
  const webAccess = options.webAccess;
  const withWebAccess = (access: WebAccess | undefined) =>
    access ? { ...modelOptions, searchAllowed: () => access.searchAllowed() } : modelOptions;
  const runAccess = forRun ? undefined : webAccess?.();
  const model = webLookupModel(
    createAnswerModel(options.model, withWebAccess(runAccess)),
    runAccess,
  );
  const attributionProcessor: InputProcessor = {
    id: 'studio-model-attribution',
    processInputStep({ runId, providerOptions, abort, requestContext, messageList }) {
      // The prompt preview converts retained messages without downloading assets.
      // Check it before Mastra prepares the model prompt, including on resume.
      if (
        hasRemoteStudioAttachment(
          messageList.get.all.aiV5.prompt().filter((message) => message.role === 'user'),
        )
      )
        abort('Remote Studio attachments are not supported');
      // Mastra's execution claim is server-owned, refreshed on resume and never
      // serialized into the durable request context.
      const id = frameworkRunId(requestContext, runId);
      if (!id) abort('Studio inference has no framework run identity');
      const { threadId, resourceId } = memoryIdentity(messageList);
      return {
        providerOptions: {
          ...providerOptions,
          supportAgent: {
            runId: id,
            ...(threadId ? { threadId } : {}),
            ...(resourceId ? { resourceId } : {}),
          },
        },
      };
    },
  };
  const lastStepProcessor: InputProcessor = {
    id: 'answer-on-last-step',
    processInputStep({ stepNumber, systemMessages }) {
      if (stepNumber < options.maxSteps - 1) return;
      return answerNow(systemMessages);
    },
  };
  const corrections = options.corrections;
  const correctionsProcessor: InputProcessor = {
    id: 'requester-corrections',
    async processInputStep({ sendSignal }) {
      if (!sendSignal) return;
      for (const text of await corrections!())
        await sendSignal({ type: 'user', contents: correctionText(text) });
    },
  };
  const unavailable = (options.unavailableTools ?? []).map((tool) => TOOL_LABELS[tool] ?? tool);
  const unavailableProcessor: InputProcessor = {
    id: 'unavailable-tools',
    processInputStep({ systemMessages }) {
      return {
        systemMessages: [
          ...systemMessages,
          {
            role: 'system',
            content: `These assigned tools are unavailable in this run: ${unavailable.join(', ')}. If the request needs one of them, say that it is temporarily unavailable and answer what you can without it.`,
          },
        ],
      };
    },
  };
  const webLookupProcessor: InputProcessor = {
    id: 'web-lookup-policy',
    async processInputStep({ messageList, tools, activeTools, runId, requestContext }) {
      const access = webAccess!(stepIdentity(messageList, frameworkRunId(requestContext, runId)));
      // Every turn loads (and in Studio first records) the conversation's
      // state, also one without links or hosted search.
      await access.load();
      if (options.webLinksFromUserMessages) await access.noteHuman(userTexts(messageList));
      if (!tools || !Object.hasOwn(tools, 'web_search') || (await access.searchAllowed())) return;
      return {
        activeTools: (activeTools ?? Object.keys(tools)).filter((name) => name !== 'web_search'),
      };
    },
  };
  // Runs after the model chose its tool calls and before any of them
  // executes: a private call commits the latch first, for every call of the step.
  const webLatchProcessor: OutputProcessor = {
    id: 'web-lookup-latch',
    async processOutputStep({ toolCalls, messageList, requestContext }) {
      if (toolCalls?.length) {
        const access = webAccess!(stepIdentity(messageList, frameworkRunId(requestContext)));
        for (const call of toolCalls) await access.beforeTool(call.toolName);
      }
      return messageList;
    },
    processOutputResult({ messageList, requestContext }) {
      options.releaseWebAccess?.(stepIdentity(messageList, frameworkRunId(requestContext)));
      return messageList;
    },
  };
  function runBinding(request: Parameters<typeof model.doStream>[0]) {
    const { supportAgent, ...providerOptions } = request.providerOptions ?? {};
    if (!forRun || typeof supportAgent?.runId !== 'string')
      throw new Error('Studio inference has no framework run identity');
    const access = webAccess?.({
      ...(typeof supportAgent.threadId === 'string' ? { threadId: supportAgent.threadId } : {}),
      ...(typeof supportAgent.resourceId === 'string'
        ? { resourceId: supportAgent.resourceId }
        : {}),
      runId: supportAgent.runId,
      remembered: true,
    });
    return {
      model: webLookupModel(
        createAnswerModel(forRun(supportAgent.runId), withWebAccess(access)),
        access,
      ),
      request: { ...request, providerOptions },
    };
  }
  const boundModel = forRun
    ? {
        specificationVersion: model.specificationVersion,
        provider: model.provider,
        modelId: model.modelId,
        supportedUrls: model.supportedUrls,
        doStream(request: Parameters<typeof model.doStream>[0]) {
          const bound = runBinding(request);
          return bound.model.doStream(bound.request);
        },
        doGenerate(request: Parameters<typeof model.doGenerate>[0]) {
          const bound = runBinding(request);
          return bound.model.doGenerate(bound.request);
        },
      }
    : model;
  return {
    instructions: options.instructions,
    model: boundModel,
    ...(options.model.selection.route === 'openai' ? { toolSchemaCompat: false } : {}),
    memory: new Memory({
      storage: options.storage,
      options: {
        lastMessages: 40,
        semanticRecall: false,
        workingMemory: { enabled: false },
        observationalMemory: false,
        generateTitle: false,
      },
    }),
    tools: {
      ...(options.questions === false ? {} : { ask_user: askUserAtCurrentTime }),
      ...(options.webSearch && options.model.selection.webSearch
        ? {
            web_search:
              options.model.selection.route === 'openai'
                ? openai.tools.webSearch({ externalWebAccess: true })
                : anthropic.tools.webSearch_20250305({ maxUses: 1 }),
          }
        : {}),
    },
    inputProcessors: [
      ...(forRun ? [attributionProcessor] : []),
      ...(unavailable.length > 0 ? [unavailableProcessor] : []),
      ...(corrections ? [correctionsProcessor] : []),
      ...(webAccess ? [webLookupProcessor] : []),
      lastStepProcessor,
      new ContextBudgetProcessor(
        options.contextTokens,
        options.repositoryRules,
        options.resolveOutputTokens,
      ),
    ],
    outputProcessors: [
      ...(options.model.rates || options.model.accounting
        ? [stepEstimates(options.model, forRun)]
        : []),
      ...(webAccess ? [webLatchProcessor] : []),
      lengthGuard(options, retries),
    ],
    errorProcessors: [],
    defaultOptions: {
      maxSteps: options.maxSteps,
      maxProcessorRetries: retries,
      modelSettings: {
        maxOutputTokens: options.outputTokens,
        maxRetries: 0,
        timeout: { totalMs: Math.max(options.timeoutMs, MODEL_CALL_TIMEOUT_MS) },
      },
      ...(options.model.selection.route === 'anthropic'
        ? { providerOptions: { anthropic: { cacheControl: { type: 'ephemeral' as const } } } }
        : {}),
      toolCallConcurrency: 1,
      disableBackgroundTasks: true,
      autoResumeSuspendedTools: false,
      closeOnSuspend: true,
    },
    maxRetries: 0,
    maxProcessorRetries: retries,
    errorProcessorDefaults: false as const,
  };
}

/** The memory thread and resource of a step; Mastra keeps them on its message list. */
function memoryIdentity(messageList: MessageList): { threadId?: string; resourceId?: string } {
  const info =
    (messageList as unknown as { memoryInfo?: { threadId?: unknown; resourceId?: unknown } | null })
      .memoryInfo ?? messageList.serialize().memoryInfo;
  return {
    ...(typeof info?.threadId === 'string' && info.threadId ? { threadId: info.threadId } : {}),
    ...(typeof info?.resourceId === 'string' && info.resourceId
      ? { resourceId: info.resourceId }
      : {}),
  };
}

function stepIdentity(messageList: MessageList, runId?: string): WebAccessIdentity {
  return {
    ...memoryIdentity(messageList),
    ...(runId ? { runId } : {}),
    remembered: messageList.get.remembered.db().length > 0,
  };
}

/** The text of every user message the step's prompt holds, remembered ones included. */
function userTexts(messageList: MessageList): string[] {
  return messageList.get.all
    .db()
    .filter((message) => message.role === 'user')
    .flatMap((message) => {
      const content = message.content as { content?: unknown; parts?: unknown };
      const parts = Array.isArray(content.parts) ? content.parts : [];
      return [
        ...(typeof content.content === 'string' ? [content.content] : []),
        ...parts.flatMap((part: unknown) =>
          part &&
          typeof part === 'object' &&
          (part as { type?: unknown }).type === 'text' &&
          typeof (part as { text?: unknown }).text === 'string'
            ? [(part as { text: string }).text]
            : [],
        ),
      ];
    });
}

/** Whether a model request offers hosted web search, on any route. */
function offersSearch(tools: ReadonlyArray<{ type: string; id?: string }> | undefined) {
  return !!tools?.some(
    (tool) => tool.type !== 'function' && /(^|\.)web_search/.test(tool.id ?? ''),
  );
}

/** What the model reads for a `web_search` call that was not available. */
const SEARCH_UNAVAILABLE =
  'Web search is not available in this conversation. Do not retry it. Say so briefly and answer the rest.';

type SearchPart = {
  type: 'tool-call' | 'tool-result';
  toolCallId: string;
  output?: { type?: unknown; value?: unknown };
};

function searchPart(part: unknown): part is SearchPart {
  const { type, toolName } = (part ?? {}) as { type?: unknown; toolName?: unknown };
  return (type === 'tool-call' || type === 'tool-result') && toolName === 'web_search';
}

/**
 * The IDs of the `web_search` calls that never ran: Mastra found no such tool
 * in the step and wrote this error itself. No provider writes it: a hosted
 * search fails with an object that holds an error code. Mastra also marks the
 * call `providerExecuted`, so that flag tells nothing. A call or a result
 * without its counterpart does not count.
 */
function unavailableSearches(prompt: ReadonlyArray<{ content: unknown }>): Set<string> {
  const parts = prompt
    .flatMap(({ content }): unknown[] => (Array.isArray(content) ? content : []))
    .filter(searchPart);
  const calls = new Set(parts.filter((p) => p.type === 'tool-call').map((p) => p.toolCallId));
  return new Set(
    parts
      .filter(
        ({ type, toolCallId, output }) =>
          type === 'tool-result' &&
          calls.has(toolCallId) &&
          (output?.type === 'error-text' || output?.type === 'error-json') &&
          typeof output.value === 'string' &&
          output.value.startsWith('Tool "web_search" not found.'),
      )
      .map((p) => p.toolCallId),
  );
}

/**
 * A request's prompt with the `web_search` history its tools allow, keeping
 * the answers' text. Anthropic and Vertex Claude refuse hosted search blocks
 * in a request that no longer offers the tool, as after the web access latch.
 *
 * - Hosted searches stay only while the request offers search.
 * - A call that never ran becomes an ordinary call with an error result, so
 *   the model learns of it and the prompt does not end on the assistant's
 *   message, which Claude refuses. Once search is offered (again), the pair
 *   goes: it would pass as a hosted search, and its error no longer holds.
 */
function withSearchHistory<P extends ReadonlyArray<{ role: string; content: unknown }>>(
  prompt: P,
  offered: boolean,
): P {
  const unavailable = unavailableSearches(prompt);
  if (offered && !unavailable.size) return prompt;
  return prompt.flatMap((message) => {
    if (message.role !== 'assistant' && message.role !== 'tool') return [message];
    if (!Array.isArray(message.content) || !message.content.some(searchPart)) return [message];
    const content: unknown[] = [];
    // Results inside an assistant message move to a tool message after it.
    const results: unknown[] = [];
    for (const part of message.content as unknown[]) {
      if (!searchPart(part)) content.push(part);
      else if (!unavailable.has(part.toolCallId)) {
        if (offered) content.push(part);
      } else if (!offered) {
        if (part.type === 'tool-call') content.push({ ...part, providerExecuted: undefined });
        else
          (message.role === 'tool' ? content : results).push({
            ...part,
            output: { type: 'error-text', value: SEARCH_UNAVAILABLE },
          });
      }
    }
    return [
      ...(content.length ? [{ ...message, content }] : []),
      ...(results.length ? [{ role: 'tool', content: results }] : []),
    ];
  }) as unknown as P;
}

/**
 * The answer model as the web access policy needs it. A request that does
 * not offer hosted search carries no earlier hosted search. With a
 * policy, it notes the URLs of hosted search results as the provider
 * streams them, before the model can restate them: only those count as this
 * run's search results for `web_fetch`.
 */
function webLookupModel<M extends ReturnType<typeof createAnswerModel>>(
  model: M,
  access: WebAccess | undefined,
): M {
  type Call = Parameters<M['doStream']>[0];
  const note = (part: { type: string; toolName?: string; result?: unknown }) => {
    if (access && part.type === 'tool-result' && part.toolName === 'web_search')
      access.noteSearchResults(searchResultUrls(part.result));
  };
  const prepared = (request: Call): Call => ({
    ...request,
    prompt: withSearchHistory(request.prompt, offersSearch(request.tools)),
  });
  return {
    specificationVersion: model.specificationVersion,
    provider: model.provider,
    modelId: model.modelId,
    supportedUrls: model.supportedUrls,
    async doStream(request: Call) {
      const result = await model.doStream(prepared(request));
      if (!access) return result;
      type Part = typeof result.stream extends ReadableStream<infer T> ? T : never;
      return {
        ...result,
        stream: result.stream.pipeThrough(
          new TransformStream<Part, Part>({
            transform(part, controller) {
              note(part as Parameters<typeof note>[0]);
              controller.enqueue(part);
            },
          }),
        ),
      };
    },
    async doGenerate(request: Call) {
      const result = await model.doGenerate(prepared(request));
      for (const part of result.content) note(part as Parameters<typeof note>[0]);
      return result;
    },
  } as unknown as M;
}
