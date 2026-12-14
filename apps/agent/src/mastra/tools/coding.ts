/**
 * Explore tools: clone GitLab projects into the thread's workspace and read
 * them. Adapted from 79f4c4a (mastra/tools/coding.ts): the same Workspace on
 * a contained local filesystem over the checkouts, with only the read tools
 * enabled. There is no command sandbox, verification, export or publication;
 * the sandbox tools (`sandbox.ts`) reuse its bounded file system, and the
 * receipts below cover both modes.
 */
import { createHash } from 'node:crypto';
import fs from 'node:fs/promises';
import type { LLMStepResult } from '@mastra/core/agent';
import { createTool } from '@mastra/core/tools';
import { LocalFilesystem, Workspace, type WorkspaceToolHookContext } from '@mastra/core/workspace';
import path from 'node:path';
import type { ToolsInput } from '@mastra/core/agent';
import { z } from 'zod';
import { SANDBOX_GREP_MAX_CONTEXT_LINES } from '../../../../sandbox/src/protocol.js';
import { CheckoutManager, withCheckoutsLock } from '../../domain/publication/checkouts.js';
import {
  workspacePaths,
  type WorkspacePaths,
} from '../../infrastructure/storage/workspace-paths.js';
import { markWorkspaceUsed } from '../../infrastructure/storage/workspace-retention.js';
import type { CodingContext } from '../../application/bindings/coding.js';

/** Read tools of the Mastra Workspace that explore offers. */
export const EXPLORE_WORKSPACE_TOOLS = [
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
      ...Object.fromEntries(EXPLORE_WORKSPACE_TOOLS.map((name) => [name, { enabled: true }])),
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

/**
 * Explore's own part of the thread workspace (`workspaces/<id>/explore/`):
 * its checkouts, records and staging. A sandbox's mirror (`checkouts/` at the
 * thread root) is never touched by explore and never visible to it.
 */
export function explorePaths(thread: WorkspacePaths): WorkspacePaths {
  const root = path.join(thread.root, 'explore');
  return { root, checkouts: path.join(root, 'checkouts'), tmp: path.join(root, 'tmp') };
}

/**
 * Explore clones last for one run: every run starts with no checkouts, so a
 * run never reads a clone made with another GitLab instance, an earlier
 * credential or access the user has since lost, and an interrupted clone or
 * a damaged record can't expose anything. Explore never edits a clone, so
 * cloning again in a later run loses nothing. Only explore's subtree is reset.
 */
async function resetCheckouts(paths: WorkspacePaths): Promise<void> {
  await withCheckoutsLock(paths, async () => {
    await fs.rm(paths.root, { recursive: true, force: true });
    await fs.mkdir(paths.checkouts, { recursive: true });
  });
}

export interface ExploreBinding {
  workspace: Workspace;
  tools: ToolsInput;
}

/** One run's explore tools over the thread's workspace (`workspaces/<id>/checkouts`). */
export async function createExploreBinding(
  context: CodingContext & {
    workspaceId: string;
    signal: AbortSignal;
    /** The run's guard; called before and after every tool call. */
    authorize(): Promise<void>;
  },
): Promise<ExploreBinding> {
  if (!/^[a-f0-9]{32,64}$/.test(context.workspaceId))
    throw new Error('Trusted native workspace identity required');
  const thread = workspacePaths(context.storageDir, context.workspaceId);
  markWorkspaceUsed(thread);
  const paths = explorePaths(thread);
  await resetCheckouts(paths);
  const checkouts = new CheckoutManager({
    paths,
    workspaceId: context.workspaceId,
    gitlabHost: context.gitlabHost,
    gitlabToken: context.gitlabToken,
    gitlab: context.gitlab,
    log: context.log,
    signal: context.signal,
    transportUrl: context.transportUrl,
  });
  const workspace = readOnlyWorkspace(
    `coding-${context.workspaceId}`,
    new BoundedFilesystem({ basePath: paths.checkouts, contained: true, allowedPaths: [] }),
    () => context.authorize(),
  );
  const guarded = async <T>(work: () => Promise<T>) => {
    await context.authorize();
    const result = await work();
    await context.authorize();
    return result;
  };
  return {
    workspace,
    tools: {
      clone_repository: createTool({
        id: 'clone_repository',
        description:
          "Clone a GitLab project the channel's GitLab instance can read into this thread's workspace, to read its files with the workspace read tools.",
        inputSchema: z.object({
          project: z.union([z.string(), z.number()]),
          ref: z
            .string()
            .optional()
            .describe('A branch or tag to read. Omit it for the default branch.'),
        }),
        execute: (args) => guarded(() => checkouts.clone(args.project, args.ref)),
      }),
    },
  };
}

/** Tools whose successful calls a coding run records (`coding:<tool>:<hashed call ID>`). */
const RECORDED = new Set<string>([
  'clone_repository',
  ...EXPLORE_WORKSPACE_TOOLS,
  // Sandbox mode: what a live check asks about (commands, writes, the stack, media).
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
