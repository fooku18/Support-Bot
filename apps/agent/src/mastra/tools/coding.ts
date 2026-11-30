/**
 * Explore tools: clone GitLab projects into the thread's workspace and read
 * them. Adapted from 79f4c4a (mastra/tools/coding.ts): the same Workspace on
 * a contained local filesystem over the checkouts, with only the read tools
 * enabled. There is no command sandbox, verification, export or publication;
 * those return with the sandbox.
 */
import { createHash } from 'node:crypto';
import fs from 'node:fs/promises';
import type { LLMStepResult } from '@mastra/core/agent';
import { createTool } from '@mastra/core/tools';
import { LocalFilesystem, Workspace } from '@mastra/core/workspace';
import path from 'node:path';
import type { ToolsInput } from '@mastra/core/agent';
import { z } from 'zod';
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

/** The checkouts' file system, refusing to load a file above `MAX_READ_BYTES`. */
class BoundedFilesystem extends LocalFilesystem {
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
 * Checkouts belong to the GitLab instance and credential version that cloned
 * them. When the run's pinned binding differs (another instance, a rotated or
 * narrowed credential, or an older workspace without the record), the
 * checkouts are removed before the read tools see them, so a run never reads
 * a clone its own credential might not be allowed to make.
 */
async function claimCheckouts(
  paths: WorkspacePaths,
  binding: { host: string; instanceId: string; credentialVersion: number },
): Promise<void> {
  await withCheckoutsLock(paths, async () => {
    const file = path.join(paths.root, 'binding.json');
    const wanted = JSON.stringify(binding);
    let current: string | null = null;
    try {
      current = await fs.readFile(file, 'utf8');
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    }
    if (current === wanted) return;
    await fs.rm(path.join(paths.root, 'checkouts.json'), { force: true });
    await fs.rm(paths.checkouts, { recursive: true, force: true });
    await fs.rm(paths.tmp, { recursive: true, force: true });
    await fs.mkdir(paths.checkouts, { recursive: true });
    await fs.writeFile(`${file}.writing`, wanted, { mode: 0o600 });
    await fs.rename(`${file}.writing`, file);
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
  const paths = workspacePaths(context.storageDir, context.workspaceId);
  await fs.mkdir(paths.checkouts, { recursive: true });
  markWorkspaceUsed(paths);
  await claimCheckouts(paths, {
    host: context.gitlabHost,
    instanceId: context.binding.instanceId,
    credentialVersion: context.binding.credentialVersion,
  });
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
  await checkouts.prune();
  const workspace = new Workspace({
    id: `coding-${context.workspaceId}`,
    filesystem: new BoundedFilesystem({
      basePath: paths.checkouts,
      contained: true,
      allowedPaths: [],
    }),
    // Only the read facilities: no writes, commands, LSP, exports or browser.
    tools: {
      enabled: false,
      ...Object.fromEntries(EXPLORE_WORKSPACE_TOOLS.map((name) => [name, { enabled: true }])),
      mastra_workspace_read_file: { enabled: true, mediaTypes: false },
      hooks: {
        beforeToolCall: () => context.authorize(),
        afterToolCall: () => context.authorize(),
      },
    },
  });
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
          ref: z.string().optional(),
        }),
        execute: (args) => guarded(() => checkouts.clone(args.project, args.ref)),
      }),
    },
  };
}

/** Tools whose successful calls a coding run records (`coding:<tool>:<hashed call ID>`). */
const RECORDED = new Set<string>(['clone_repository', ...EXPLORE_WORKSPACE_TOOLS]);

/**
 * Successful explore tool calls of a segment, for the run's evidence: the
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
