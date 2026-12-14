/**
 * Shared parts of the coding tools (`sandbox.ts`, `sandbox-workspace.ts`):
 * the Workspace read tools and their limits, a bounded file system over the
 * checkouts, a read-only Workspace, and the receipts of a coding run's
 * successful tool calls. Adapted from 79f4c4a (mastra/tools/coding.ts).
 */
import { createHash } from 'node:crypto';
import type { LLMStepResult } from '@mastra/core/agent';
import { LocalFilesystem, Workspace, type WorkspaceToolHookContext } from '@mastra/core/workspace';
import { SANDBOX_GREP_MAX_CONTEXT_LINES } from '../../../../sandbox/src/protocol.js';

/** The read tools of the Mastra Workspace. */
export const READ_WORKSPACE_TOOLS = [
  'mastra_workspace_read_file',
  'mastra_workspace_list_files',
  'mastra_workspace_grep',
  'mastra_workspace_file_stat',
] as const;

/** Largest file the read tools load (`read_file` and `grep` read whole files). */
export const MAX_READ_BYTES = 2 * 1024 * 1024;

const READ_TOOL_LIMITS = {
  mastra_workspace_read_file: { mediaTypes: false, maxOutputTokens: 12_000 },
  mastra_workspace_grep: { maxOutputTokens: 6_000 },
  mastra_workspace_list_files: { maxOutputTokens: 3_000 },
} as const;

export function readToolConfig(enabled: (name: string) => boolean) {
  return Object.fromEntries(
    Object.entries(READ_TOOL_LIMITS).map(([name, limits]) => [
      name,
      { enabled: enabled(name), ...limits },
    ]),
  );
}

/** Bound Mastra's synchronous grep formatter before either search path can run. */
export function beforeWorkspaceToolCall(authorize?: () => Promise<void>) {
  return async ({ workspaceToolName, input }: WorkspaceToolHookContext) => {
    await authorize?.();
    if (workspaceToolName !== 'mastra_workspace_grep') return;
    const lines = (input as { contextLines?: unknown } | null | undefined)?.contextLines;
    // Mastra floors this value before calculating the context window.
    if (typeof lines === 'number' && Math.floor(lines) > SANDBOX_GREP_MAX_CONTEXT_LINES) {
      return {
        proceed: false as const,
        output: `Error: grep supports at most ${SANDBOX_GREP_MAX_CONTEXT_LINES} context lines on each side of a match.`,
      };
    }
  };
}

/** A workspace with only the read tools: no writes, commands, LSP, exports or browser. */
export function readOnlyWorkspace(
  id: string,
  filesystem: LocalFilesystem,
  authorize?: () => Promise<void>,
): Workspace {
  return new Workspace({
    id,
    filesystem,
    tools: {
      enabled: false,
      ...Object.fromEntries(READ_WORKSPACE_TOOLS.map((name) => [name, { enabled: true }])),
      ...readToolConfig(() => true),
      hooks: { beforeToolCall: beforeWorkspaceToolCall(authorize), afterToolCall: authorize },
    },
  });
}

/** The checkouts' file system, refusing to load a file above `MAX_READ_BYTES`. */
export class BoundedFilesystem extends LocalFilesystem {
  override async readFile(...args: Parameters<LocalFilesystem['readFile']>) {
    const { size } = await this.stat(args[0]);
    if (size > MAX_READ_BYTES)
      throw new Error(
        `${args[0]} has ${size} bytes, above the ${MAX_READ_BYTES} byte read limit; search it with grep in a smaller file or answer without it`,
      );
    return super.readFile(...args);
  }
}

/** Tools whose successful calls a coding run records (`coding:<tool>:<hashed call ID>`). */
const RECORDED = new Set<string>([
  'clone_repository',
  ...READ_WORKSPACE_TOOLS,
  // What a live check asks about (commands, writes, the stack, media).
  'exec',
  'verify',
  'ci_job',
  'start_process',
  'stop_process',
  'wait_for_port',
  'compose_up',
  'compose_down',
  'screenshot',
  'record_video',
  'provide_git_dependency',
  // CODING_PUBLISH=on: a confirmed publication (an unconfirmed one fails the call).
  'publish',
  'close_merge_request',
  'reopen_merge_request',
  'mastra_workspace_write_file',
  'mastra_workspace_edit_file',
  'mastra_workspace_mkdir',
  'mastra_workspace_delete',
]);

/**
 * Successful coding tool calls of a segment, for the run's evidence: the
 * tool name and a hash of the call ID, never paths, arguments or contents.
 */
export function codingReceipts(steps: LLMStepResult[]): Array<{ tool: string; id: string }> {
  return steps.flatMap((step) =>
    step.toolCalls.flatMap(({ payload: call }) => {
      if (!RECORDED.has(call.toolName)) return [];
      const result = step.toolResults.find(
        ({ payload: p }) => p.toolName === call.toolName && p.toolCallId === call.toolCallId,
      )?.payload;
      if (!result || result.isError) return [];
      return [
        {
          tool: call.toolName,
          id: createHash('sha256').update(call.toolCallId).digest('hex'),
        },
      ];
    }),
  );
}
