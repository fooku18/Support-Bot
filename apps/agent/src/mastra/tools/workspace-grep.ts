import { createRequire } from 'node:module';
import { Worker } from 'node:worker_threads';
import type { WorkspaceFilesystem, WorkspaceToolHooks } from '@mastra/core/workspace';

export const WORKSPACE_GREP = 'mastra_workspace_grep';
export const GREP_OUTPUT_TOKENS = 6_000;
const GREP_TIMEOUT_MS = 10_000;
const MAX_GREP_WORKERS = 2;
let activeWorkers = 0;

const require = createRequire(import.meta.url);

// Keep Mastra's search semantics and output formatting, but run its entire
// matcher off the agent's event loop. The worker has no checkout filesystem of
// its own: these read calls go through the original provider in the parent.
const workerSource = `
  const { parentPort, workerData } = require('node:worker_threads');
  const { Workspace, createWorkspaceTools } = require(workerData.modulePath);
  const pending = new Map();
  let nextId = 0;
  parentPort.on('message', ({ id, value, error }) => {
    const { resolve, reject } = pending.get(id);
    pending.delete(id);
    if (error) reject(Object.assign(new Error(error.message), { code: error.code }));
    else resolve(value);
  });
  const call = (method, args) => new Promise((resolve, reject) => {
    const id = nextId++;
    pending.set(id, { resolve, reject });
    parentPort.postMessage({ kind: 'read', id, method, args });
  });
  const filesystem = Object.fromEntries(workerData.methods.map(
    (method) => [method, (...args) => call(method, args)],
  ));
  const name = workerData.toolName;
  const workspace = new Workspace({
    filesystem: { ...filesystem, provider: workerData.provider, readOnly: true },
    tools: { enabled: false, [name]: { enabled: true, maxOutputTokens: workerData.outputTokens } },
  });
  (async () => {
    const tools = await createWorkspaceTools(workspace);
    const output = await tools[name].execute(workerData.input, {});
    parentPort.postMessage({ kind: 'result', output });
  })().catch((error) => parentPort.postMessage({ kind: 'error', message: error.message }));
`;

function isolatedGrep(filesystem: WorkspaceFilesystem, input: unknown, signal?: AbortSignal) {
  signal?.throwIfAborted();
  if (activeWorkers >= MAX_GREP_WORKERS) throw new Error('Workspace search is busy; retry shortly');

  const methods = {
    stat: filesystem.stat.bind(filesystem),
    readdir: filesystem.readdir.bind(filesystem),
    // Grep only reads UTF-8; keep the provider's containment and read limits.
    readFile: (file: string) => filesystem.readFile(file, { encoding: 'utf-8' }),
    ...(filesystem.grep ? { grep: filesystem.grep.bind(filesystem) } : {}),
  };

  return new Promise<string>((resolve, reject) => {
    const worker = new Worker(workerSource, {
      eval: true,
      workerData: {
        modulePath: require.resolve('@mastra/core/workspace'),
        input,
        provider: filesystem.provider,
        methods: Object.keys(methods),
        toolName: WORKSPACE_GREP,
        outputTokens: GREP_OUTPUT_TOKENS,
      },
      resourceLimits: { maxOldGenerationSizeMb: 128 },
    });
    activeWorkers++;
    let finished = false;
    const finish = () => {
      if (finished) return false;
      finished = true;
      clearTimeout(timer);
      signal?.removeEventListener('abort', abort);
      void worker.terminate();
      return true;
    };
    const fail = (error: unknown) => {
      if (finish()) reject(error);
    };
    const abort = () => fail(signal?.reason);
    const timer = setTimeout(
      () => fail(new Error('Workspace search timed out; use a simpler pattern or a smaller path')),
      GREP_TIMEOUT_MS,
    );
    signal?.addEventListener('abort', abort, { once: true });
    worker.on('error', fail);
    worker.once('exit', () => {
      activeWorkers--;
      fail(new Error('Workspace search worker exited before returning a result'));
    });
    worker.on('message', (message) => {
      if (finished) return;
      if (message.kind === 'result') {
        if (finish()) resolve(message.output);
      } else if (message.kind === 'error') {
        fail(new Error(message.message));
      } else if (message.kind === 'read' && Object.hasOwn(methods, message.method)) {
        const read = methods[message.method as keyof typeof methods] as (
          ...args: unknown[]
        ) => Promise<unknown>;
        void Promise.resolve()
          .then(() => read(...message.args))
          .then(
            (value) => {
              if (!finished) worker.postMessage({ id: message.id, value });
            },
            (error) => {
              if (!finished)
                worker.postMessage({
                  id: message.id,
                  error: { message: String(error?.message ?? error), code: error?.code },
                });
            },
          )
          .catch(fail);
      }
    });
  });
}

/** Replace grep execution without changing the workspace tool name or schema. */
export function workspaceGrepHooks(
  filesystem: WorkspaceFilesystem,
  hooks: WorkspaceToolHooks,
): WorkspaceToolHooks {
  return {
    ...hooks,
    async beforeToolCall(call) {
      const before = await hooks.beforeToolCall?.(call);
      if (before?.proceed === false || call.workspaceToolName !== WORKSPACE_GREP) return before;

      let output: string;
      try {
        const { abortSignal } = (call.context ?? {}) as { abortSignal?: AbortSignal };
        output = await isolatedGrep(filesystem, call.input, abortSignal);
      } catch (error) {
        await hooks.afterToolCall?.({ ...call, error });
        throw error;
      }
      // Mastra skips its after hook when the before hook supplies the result.
      await hooks.afterToolCall?.({ ...call, output });
      return { proceed: false, output };
    },
  };
}
