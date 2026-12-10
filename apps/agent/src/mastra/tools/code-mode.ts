import { createCodeMode, type Tool } from '@mastra/core/tools';
import type { ToolsInput } from '@mastra/core/agent';
import { IsolatedVmCodeModeTransport } from '@mastra/isolated-vm';
import { transformSync } from 'esbuild';

/** Bounds of one `execute_typescript` run. The script runs on the V8 isolate's
 * own thread, so a synchronous loop does not hold the agent's event loop; a
 * host timer disposes the isolate at the timeout. */
export const CODE_MODE_LIMITS = {
  timeoutMs: 15_000,
  memoryLimitMb: 64,
  /** Read calls of one script; a direct call costs a model step instead. */
  maxReads: 50,
  /** Serialized result and logs that enter the conversation. */
  maxOutputBytes: 48_000,
  maxLogBytes: 48_000,
  maxLogLines: 256,
} as const;

/** A startup refusal whose message holds no secret and may be printed. */
export class CodeModeRuntimeError extends Error {
  override name = 'CodeModeRuntimeError';
}

/** isolated-vm crashes the process when it creates an isolate on Node 20+
 * without `--no-node-snapshot`. Call this at startup to fail with a clear error
 * instead of at the first script. */
export function assertCodeModeRuntime(
  execArgv: readonly string[] = process.execArgv,
  nodeOptions = process.env.NODE_OPTIONS ?? '',
): void {
  if (execArgv.includes('--no-node-snapshot')) return;
  if (nodeOptions.split(/\s+/).includes('--no-node-snapshot')) return;
  throw new CodeModeRuntimeError(
    'Code Mode needs Node started with --no-node-snapshot (set NODE_OPTIONS=--no-node-snapshot).',
  );
}

type TransportRun = Parameters<IsolatedVmCodeModeTransport['run']>[0];

export const CODE_MODE_READ_SHAPE =
  'Every external_* function resolves to { ok: true, data, warnings? } with the parsed JSON response, or to { ok, output } with the text of a non-JSON response or of a failed read (ok false, output says why). warnings, when present, says the data is partial (for example a full page: read the next page). A read that is refused or cannot run rejects instead; use Promise.allSettled to keep the other results of a batch.';

export function codeModeReadResult(value: unknown): unknown {
  const result = (value as { result?: unknown } | null)?.result as
    { ok?: unknown; output?: unknown; data?: unknown; warnings?: unknown } | undefined;
  if (typeof result?.ok !== 'boolean') return value;
  if (result.ok && result.data !== undefined)
    return Array.isArray(result.warnings) && result.warnings.length > 0
      ? { ok: true, data: result.data, warnings: result.warnings }
      : { ok: true, data: result.data };
  if (typeof result.output !== 'string') return value;
  if (!result.ok) return { ok: false, output: result.output };
  try {
    return { ok: true, data: JSON.parse(result.output) as unknown };
  } catch {
    return { ok: true, output: result.output };
  }
}

type CodeModeLimits = Record<keyof typeof CODE_MODE_LIMITS, number>;

type GuestOutput =
  | { overflow: true }
  | {
      overflow: false;
      logs: string[];
      value?: unknown;
      error?: { name?: string; message: string };
    };

/** Mastra 0.2.0 queues a native copy before its host collector checks the
 * quotas. Replace that console before any guest code runs, and carry bounded
 * logs back in the single result transfer instead. */
function programWithBoundedConsole(program: string, maxLogBytes: number, maxLogLines: number) {
  const { code } = transformSync(`(async () => {\n${program}\n})`, {
    loader: 'ts',
    target: 'es2022',
  });
  // Embed the compiled code as data so it cannot escape into the bootstrap.
  return `
    const stringify = JSON.stringify;
    const toString = String;
    const charCodeAt = Function.call.bind(String.prototype.charCodeAt);
    const logs = Object.setPrototypeOf([], null);
    let remaining = ${maxLogBytes};
    let overflow = false;
    const log = (...args) => {
      if (overflow) return;
      if (remaining === 0 || logs.length >= ${maxLogLines}) { overflow = true; return; }
      let line = '';
      for (let i = 0; i < args.length; i++) {
        if (i > 0) {
          if (remaining === 0) { overflow = true; return; }
          remaining--;
          line += ' ';
        }
        const arg = args[i];
        let part = arg;
        if (typeof arg !== 'string') {
          try { part = stringify(arg) ?? ''; } catch { part = toString(arg); }
        }
        // Formatting can call guest code (for example, a toJSON method).
        if (overflow || logs.length >= ${maxLogLines} || part.length > remaining) {
          overflow = true;
          return;
        }
        for (let j = 0; j < part.length; j++) {
          const unit = charCodeAt(part, j);
          if (unit < 0x80) remaining--;
          else if (unit < 0x800) remaining -= 2;
          else {
            const next = charCodeAt(part, j + 1);
            if (unit >= 0xd800 && unit <= 0xdbff && next >= 0xdc00 && next <= 0xdfff) {
              remaining -= 4;
              j++;
            } else remaining -= 3;
          }
          if (remaining < 0) { overflow = true; return; }
        }
        line += part;
      }
      // Match Mastra's collector: an empty message still costs one byte.
      if (line.length === 0) {
        if (remaining === 0) { overflow = true; return; }
        remaining--;
      }
      logs[logs.length] = line;
    };
    Object.defineProperty(globalThis, 'console', {
      value: Object.freeze({ log, info: log, warn: log, error: log }),
      writable: false, configurable: false,
    });
    try {
      const value = await (0, eval)(${JSON.stringify(code)})();
      if (overflow) return { __proto__: null, overflow: true };
      return { __proto__: null, value, logs, overflow: false };
    } catch (error) {
      if (overflow) return { __proto__: null, overflow: true };
      return { __proto__: null, logs, overflow: false, error: {
        __proto__: null, message: (error && error.message) || toString(error),
        name: error && error.name,
      } };
    }
  `;
}

/** Bounds what one script may read and return. */
class BoundedTransport extends IsolatedVmCodeModeTransport {
  constructor(private readonly limits: CodeModeLimits) {
    super({ memoryLimitMb: limits.memoryLimitMb });
  }

  override async run(options: TransportRun) {
    let reads = 0;
    const { maxReads, maxLogBytes, maxLogLines } = this.limits;
    let program: string;
    try {
      program = programWithBoundedConsole(options.program, maxLogBytes, maxLogLines);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      return this.boundOutput({
        success: false,
        logs: [],
        error: { name: 'SyntaxError', message },
      });
    }
    const result = await super.run({
      ...options,
      program,
      dispatch: async (tool, args) => {
        reads += 1;
        if (reads > maxReads) throw new Error(`a script may make at most ${maxReads} read calls`);
        const reply = await options.dispatch(tool, args);
        if (tool === 'mcp_describe_tools') return { ok: true, data: reply };
        return codeModeReadResult(reply);
      },
    });
    if (!result.success) return this.boundOutput(result);
    const output = result.result as GuestOutput;
    if (output.overflow) return this.outputLimitError();
    const { value, logs, error } = output;
    return this.boundOutput(
      error ? { success: false, error, logs } : { success: true, result: value, logs },
    );
  }

  private boundOutput(result: Awaited<ReturnType<IsolatedVmCodeModeTransport['run']>>) {
    if (Buffer.byteLength(JSON.stringify(result) ?? '') <= this.limits.maxOutputBytes)
      return result;
    return this.outputLimitError();
  }

  private outputLimitError() {
    return {
      success: false,
      error: {
        name: 'OutputLimitError',
        message:
          'the script exceeded its result or console output limit; return only the data needed',
      },
    };
  }
}

/** Mastra Code Mode over the given read tools, run in an in-process V8 isolate
 * (isolated-vm). The script gets no filesystem, network, process, timer or
 * module access; its only capabilities are the `external_*` functions of
 * `reads`. Each read authorizes itself per call. `authorize` checks the
 * current authorization once before a script starts. */
export function createNativeCodeMode(
  reads: ToolsInput,
  authorize: () => Promise<void>,
  limits: CodeModeLimits = CODE_MODE_LIMITS,
) {
  assertCodeModeRuntime();
  const code = createCodeMode(
    {
      tools: reads,
      timeout: limits.timeoutMs,
      maxLogBytes: limits.maxLogBytes,
      maxLogLines: limits.maxLogLines,
    },
    new BoundedTransport(limits),
  );
  const tool = code.tool as Tool;
  const execute = tool.execute!;
  tool.execute = async (args, context) => {
    await authorize();
    return execute(args, context);
  };
  // Load the generated signatures with the tool instead of the system prompt.
  tool.description += `\n\n${code.instructions}\n\n${CODE_MODE_READ_SHAPE}`;
  return tool;
}

/** The Code Mode tool, keyed for the agent's discovery catalog. */
export function nativeCodeModeTools(reads: ToolsInput, authorize: () => Promise<void>) {
  const tool = createNativeCodeMode(reads, authorize);
  return { [tool.id]: tool };
}
