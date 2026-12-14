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

/** The conversation a step belongs to, as the framework's memory names it. */
export interface WebAccessIdentity {
  threadId?: string;
  resourceId?: string;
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
   * The web access policy of the step's conversation (`web-access.ts`). A
   * Slack run has one; Studio resolves it per memory thread. Its latch is
   * committed before a private tool runs, and hosted search leaves the
   * steps after it.
   */
  webAccess?(identity?: WebAccessIdentity): WebAccess;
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
  corrections?(): string[];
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
    const result = await askUserTool.execute!(input, context);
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
  const model = observeSearchResults(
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
      // Mastra 1.86's durable processor bridge omits its runId argument.
      // Its execution claim is server-owned, refreshed on resume and never
      // serialized into the durable request context.
      const claims = requestContext?.get('mastra__durableExecutions');
      const claimIds = claims && typeof claims === 'object' ? Object.keys(claims) : [];
      const id = runId ?? (claimIds.length === 1 ? claimIds[0] : undefined);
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
      for (const text of corrections!())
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
    async processInputStep({ messageList, tools, activeTools }) {
      const access = webAccess!(stepIdentity(messageList));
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
    async processOutputStep({ toolCalls, messageList }) {
      if (toolCalls?.length) {
        const access = webAccess!(stepIdentity(messageList));
        for (const call of toolCalls) await access.beforeTool(call.toolName);
      }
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
      remembered: true,
    });
    return {
      model: observeSearchResults(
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

function stepIdentity(messageList: MessageList): WebAccessIdentity {
  return {
    ...memoryIdentity(messageList),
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

/**
 * Notes the URLs of hosted web search results as the provider streams them,
 * before the model can restate them: only those count as this run's search
 * results for `web_fetch`.
 */
function observeSearchResults<M extends ReturnType<typeof createAnswerModel>>(
  model: M,
  access: WebAccess | undefined,
): M {
  if (!access) return model;
  type Call = Parameters<M['doStream']>[0];
  const note = (part: { type: string; toolName?: string; result?: unknown }) => {
    if (part.type === 'tool-result' && part.toolName === 'web_search')
      access.noteSearchResults(searchResultUrls(part.result));
  };
  return {
    specificationVersion: model.specificationVersion,
    provider: model.provider,
    modelId: model.modelId,
    supportedUrls: model.supportedUrls,
    async doStream(request: Call) {
      const result = await model.doStream(request);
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
      const result = await model.doGenerate(request);
      for (const part of result.content) note(part as Parameters<typeof note>[0]);
      return result;
    },
  } as unknown as M;
}
