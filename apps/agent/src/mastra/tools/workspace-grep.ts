import { Worker } from 'node:worker_threads';
import type { WorkspaceFilesystem, WorkspaceToolHooks } from '@mastra/core/workspace';

export const WORKSPACE_GREP = 'mastra_workspace_grep';
export const GREP_OUTPUT_TOKENS = 6_000;
const GREP_TIMEOUT_MS = 60_000;

// Fixed module source so this works from source and from all agent bundles.
// Only the worker runs Mastra's grep. Its read-only filesystem requests go
// back through the original provider, which still enforces checkout access.
const entry = new URL(
  'data:text/javascript,' +
    encodeURIComponent(`
import { parentPort, workerData } from 'node:worker_threads';
const { Workspace, createWorkspaceTools } = await import(workerData.mastra);
const pending = new Map();
let nextId = 0;
parentPort.on('message', ({ id, value, error }) => {
  const { resolve, reject } = pending.get(id);
  pending.delete(id);
  if (error) reject(Object.assign(new Error(error.message), error));
  else resolve(value);
});
const request = (method) => (...args) => new Promise((resolve, reject) => {
  const id = nextId++;
  pending.set(id, { resolve, reject });
  parentPort.postMessage({ type: 'request', id, method, args });
});
const filesystem = {
  provider: workerData.provider,
  readOnly: true,
  stat: request('stat'),
  readFile: request('readFile'),
  readdir: request('readdir'),
  ...(workerData.nativeGrep ? { grep: request('grep') } : {}),
};
const name = workerData.name;
const workspace = new Workspace({
  id: 'workspace-grep',
  filesystem,
  tools: { enabled: false, [name]: { enabled: true, maxOutputTokens: workerData.maxOutputTokens } },
});
const tools = await createWorkspaceTools(workspace);
const output = await tools[name].execute(workerData.input);
parentPort.postMessage({ type: 'result', output });
`),
);

type Request = {
  [K in 'stat' | 'readFile' | 'readdir' | 'grep']: {
    type: 'request';
    id: number;
    method: K;
    args: Parameters<NonNullable<WorkspaceFilesystem[K]>>;
  };
}['stat' | 'readFile' | 'readdir' | 'grep'];

function read(filesystem: WorkspaceFilesystem, request: Request) {
  switch (request.method) {
    case 'stat':
      return filesystem.stat(...request.args);
    case 'readFile':
      return filesystem.readFile(...request.args);
    case 'readdir':
      return filesystem.readdir(...request.args);
    case 'grep':
      return filesystem.grep?.(...request.args);
  }
}

export function runWorkspaceGrep(
  filesystem: WorkspaceFilesystem,
  input: unknown,
  signal?: AbortSignal,
  timeoutMs = GREP_TIMEOUT_MS,
): Promise<string> {
  return new Promise((resolve, reject) => {
    signal?.throwIfAborted();
    const worker = new Worker(entry, {
      workerData: {
        mastra: import.meta.resolve('@mastra/core/workspace'),
        provider: filesystem.provider,
        nativeGrep: typeof filesystem.grep === 'function',
        name: WORKSPACE_GREP,
        maxOutputTokens: GREP_OUTPUT_TOKENS,
        input,
      },
      execArgv: [],
      resourceLimits: { maxOldGenerationSizeMb: 128 },
    });
    let done = false;
    const finish = (settle: () => void) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      signal?.removeEventListener('abort', abort);
      void worker.terminate();
      settle();
    };
    const abort = () => finish(() => reject(signal?.reason));
    const timer = setTimeout(
      () =>
        finish(() =>
          reject(new Error('Workspace grep timed out; use a simpler pattern or smaller path')),
        ),
      timeoutMs,
    );
    signal?.addEventListener('abort', abort, { once: true });
    worker.on('message', async (message: Request | { type: 'result'; output: string }) => {
      if (done) return;
      if (message.type === 'result') {
        finish(() => resolve(message.output));
        return;
      }
      const { id } = message;
      try {
        const value = await read(filesystem, message);
        if (!done) worker.postMessage({ id, value });
      } catch (err) {
        const error = err as Partial<NodeJS.ErrnoException> | null;
        if (!done)
          worker.postMessage({
            id,
            error: { message: error?.message ?? String(err), name: error?.name, code: error?.code },
          });
      }
    });
    worker.once('error', (error) => finish(() => reject(error)));
    worker.once('exit', (code) =>
      finish(() => reject(new Error(`Workspace grep worker exited with code ${code}`))),
    );
  });
}

/** Intercept grep before Mastra can execute it in the agent process. */
export function isolateWorkspaceGrep(
  filesystem: WorkspaceFilesystem,
  hooks: WorkspaceToolHooks = {},
): WorkspaceToolHooks {
  return {
    ...hooks,
    async beforeToolCall(call) {
      const before = await hooks.beforeToolCall?.(call);
      if (before?.proceed === false || call.workspaceToolName !== WORKSPACE_GREP) return before;

      let output: string;
      try {
        const { abortSignal } = (call.context ?? {}) as { abortSignal?: AbortSignal };
        output = await runWorkspaceGrep(filesystem, call.input, abortSignal);
      } catch (error) {
        await hooks.afterToolCall?.({ ...call, error });
        throw error;
      }
      await hooks.afterToolCall?.({ ...call, output });
      return { proceed: false, output };
    },
  };
}
