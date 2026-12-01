/**
 * Sandbox mode's tools (plan "Phase B: develop"; handover section 7, row
 * B2-2): the plan gate, clones, the file tools, commands, processes and
 * ports, Compose, screenshots, videos and git dependencies, all on the
 * thread's sandbox through one `SandboxSession` per run.
 *
 * - **Stable tool list:** every tool is registered in every sandbox-mode run
 *   with a ready GitLab assignment, so the tool list and the execution policy
 *   hash don't depend on the plan's state (a suspended `propose_plan` resumes
 *   with the same tools).
 * - **Plan gate (decision of 2026-12-01):** until the thread's plan is
 *   confirmed (`plan.json`), every tool that would start the sandbox or
 *   change anything refuses before any acquire or mutation and tells the
 *   model to call `propose_plan` and wait. `clone_repository` then clones
 *   into the mirror only, and the read tools read the mirror on the agent.
 *   The confirmation holds for the thread: follow-up runs and runs after a
 *   cancel use the (resumed) sandbox without a new plan.
 * - **Access re-check:** a sandbox thread's checkouts carry edits across
 *   runs and its git dependencies full histories, so before a run exposes
 *   them (mirror reads, the sandbox's resume, commands, clones) each
 *   recorded origin, checkout or dependency, must still be readable with
 *   the channel's current GitLab access, once per run: the same GitLab host,
 *   and the same project ID with the same canonical path. A dependency that
 *   fails it refuses the workspace like a checkout does (the agent can't
 *   take one back out of the sandbox). A dedicated sandbox that holds a
 *   checkout without a record is refused by the session at its acquire.
 *   The records are created empty when a run first initializes the
 *   workspace (`workspace-records.ts`), so a record file missing from a
 *   workspace sandbox mode has used refuses it too, never reads as "none".
 * - **Notices:** every tool result starts with the session's notices (a
 *   resume, a loss, a Docker reset); a failed call carries them in its error.
 * - **Broken Docker store (decision 89):** a failing command's own output is
 *   scanned (`SandboxSession.reportFailedCommand`): the raw process output
 *   of a non-zero exit, never the formatted result (the command text, the
 *   mirror's diagnostics), and a refused mirror never makes a command count
 *   as failed. The session checks, and at most once per run resets, the
 *   store before the next step.
 *
 * The model never touches `.git`: the Compose override's ignore entry is
 * written by the agent through the daemon, and git dependencies are cloned
 * by the agent with its own credential and uploaded as a bundle.
 */
import { randomBytes, createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type { ToolsInput } from '@mastra/core/agent';
import { createTool } from '@mastra/core/tools';
import {
  createWorkspaceTools,
  FileNotFoundError,
  PermissionError,
  Workspace,
  type FileEntry,
  type ListOptions,
  type ReadOptions,
} from '@mastra/core/workspace';
import { z } from 'zod';
import { SANDBOX_VIDEO_MAX_SECONDS, type ProcessStatus } from '../../../../sandbox/src/protocol.js';
import type { CodingContext } from '../../application/bindings/coding.js';
import {
  CHANGE_PLAN,
  CONFIRM_PLAN,
  isPlanConfirmation,
} from '../../contracts/plan-confirmation.js';
import {
  CheckoutError,
  CheckoutManager,
  readCheckouts,
  relativeCwd,
  type CheckoutRecord,
  type CommandOutcome,
} from '../../domain/publication/checkouts.js';
import { identityFromProject } from '../../domain/publication/gitlab-policy.js';
import { bundleApprovedProject } from '../../domain/publication/publisher.js';
import {
  COMPOSE_OVERRIDE_FILE,
  COMPOSE_OVERRIDE_MARK,
  generateComposeOverride,
  MAX_COMPOSE_FILES,
  type ComposeFileInput,
  type ComposeReport,
  type ReservedPort,
} from '../../domain/sandbox/compose-override.js';
import { readGitDependencies, recordGitDependency } from '../../domain/sandbox/git-dependencies.js';
import {
  missingRecordsRefusal,
  missingSandboxRecords,
} from '../../domain/sandbox/workspace-records.js';
import {
  planSha256,
  readPlanConfirmation,
  recordPlanConfirmation,
} from '../../domain/sandbox/plan.js';
import { parseProjectRef } from '../../integrations/gitlab/gitlab-operations.js';
import { hintProjectPaths } from '../../integrations/gitlab/gitlab-rest-adapter.js';
import { DaemonError } from '../../infrastructure/sandbox/daemon-client.js';
import type { SandboxProvider } from '../../infrastructure/sandbox/provider.js';
import {
  CONTENT_STORE_SIGNATURE_SPAN,
  hasContentStoreSignature,
  initializeSandboxWorkspace,
  SandboxSession,
} from '../../infrastructure/sandbox/session.js';
import {
  composeOverrideRecorded,
  forgetComposeOverride,
  recordComposeOverride,
} from '../../infrastructure/sandbox/session-state.js';
import { workspacePaths } from '../../infrastructure/storage/workspace-paths.js';
import { markWorkspaceUsed } from '../../infrastructure/storage/workspace-retention.js';
import { BoundedFilesystem } from './coding.js';
import { createSandboxWorkspace, SANDBOX_WORKSPACE_TOOLS } from './sandbox-workspace.js';

/** Every tool sandbox mode registers, in a fixed order. */
export const SANDBOX_TOOLS = [
  'propose_plan',
  'clone_repository',
  ...SANDBOX_WORKSPACE_TOOLS,
  'exec',
  'verify',
  'start_process',
  'process_logs',
  'stop_process',
  'wait_for_port',
  'compose_up',
  'compose_down',
  'screenshot',
  'record_video',
  'provide_git_dependency',
] as const;

/** The workspace tools that read; before the plan is confirmed they read the mirror. */
const READ_TOOLS = new Set<string>([
  'mastra_workspace_read_file',
  'mastra_workspace_list_files',
  'mastra_workspace_grep',
  'mastra_workspace_file_stat',
]);

/** The longest plan `propose_plan` posts: it and the confirmation line fit one question. */
export const PLAN_MAX_CHARS = 2500;
/** Command output the model gets: the end of it. */
const OUTPUT_TAIL_CHARS = 16_000;
/** A screenshot larger than this is stored but not shown to the model. */
const SCREENSHOT_MODEL_MAX_BYTES = 4 * 1024 ** 2;
/** The YAML of the Compose override shown to the model. */
const OVERRIDE_SHOWN_CHARS = 8000;

const NOT_CONFIRMED =
  'Refused: the plan is not confirmed yet. Call propose_plan with your plan and wait for the user to confirm it; the sandbox starts only after that. Until then clone_repository clones into the thread’s workspace and the workspace read tools read it; nothing else runs.';

/** A tool call that did not run; its message says why and what to do. */
export class SandboxRefusal extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'SandboxRefusal';
  }
}

/** How a resumed question was answered (`resume` of the agent service). */
export interface PlanResume {
  toolCallId: string;
  /** The Slack user the resume authorization admitted. */
  actor: string;
  via: 'button' | 'reply';
  answer: string;
}

/** The process's sandbox lifecycle (`SandboxRuntime`) as the tools see it. */
export interface SandboxAccess {
  readonly provider: SandboxProvider | null;
  readonly commandTimeoutMs: number;
  unavailable(): string | null;
}

export interface SandboxToolsContext extends CodingContext {
  workspaceId: string;
  runId: string;
  /** The run's sequence number, recorded with each verification. */
  runSeq: number;
  signal: AbortSignal;
  /** The run's guard; called before and after every tool call. */
  authorize(): Promise<void>;
  /** Epoch milliseconds when the run's budget ends: `verify`'s and Compose's deadline. */
  deadlineAt: number;
  /** Present when this segment resumes a question. */
  resume?: PlanResume;
  sandbox: SandboxAccess;
  /** The run's status line. */
  status?(text: string): void;
  /** How often the daemon is polled (tests). */
  pollMs?: number;
}

export interface SandboxBinding {
  tools: ToolsInput;
  /** Ends the run's hold on the sandbox; call once the run has stopped. */
  close(): void;
}

const tail = (text: string, max = OUTPUT_TAIL_CHARS) =>
  text.length <= max
    ? text
    : `[… ${text.length - max} earlier characters omitted]\n${text.slice(-max)}`;

const shellQuote = (value: string) => `'${value.replace(/'/g, `'\\''`)}'`;

function withNotices(notices: string[], body: string): string {
  return notices.length === 0 ? body : `${notices.join('\n')}\n\n${body}`;
}

function errorWithNotices(notices: string[], error: unknown): unknown {
  if (notices.length === 0 || !(error instanceof Error)) return error;
  error.message = `${notices.join('\n')}\n\n${error.message}`;
  return error;
}

function commandText(label: string, outcome: CommandOutcome): string {
  const state = outcome.ok ? 'succeeded' : outcome.uncertain ? 'timed out' : 'failed';
  return `${label} ${state} (${outcome.evidence}).\n${tail(outcome.output)}`;
}

/** `docker compose -p` per checkout: distinct even when two slugs normalise alike. */
export function composeProjectName(slug: string): string {
  const base =
    slug
      .toLowerCase()
      .replace(/[^a-z0-9_-]+/g, '-')
      .replace(/^[^a-z0-9]+/, '')
      .slice(0, 54) || 'stack';
  return `${base}-${createHash('sha256').update(slug).digest('hex').slice(0, 8)}`;
}

const COMPOSE_DEFAULTS = [
  'compose.yaml',
  'compose.yml',
  'docker-compose.yaml',
  'docker-compose.yml',
];
const COMPOSE_OVERRIDES = [
  'compose.override.yaml',
  'compose.override.yml',
  'docker-compose.override.yaml',
  'docker-compose.override.yml',
];

function describeReport(report: ComposeReport): string {
  const lines: string[] = [];
  for (const service of report.services) {
    if (!service.active) {
      lines.push(`- ${service.name}: not started (its profile is not enabled)`);
      continue;
    }
    const listens = service.listens.map((l) => `${l.port}/${l.protocol}`).join(', ') || 'no port';
    const moved = service.moved
      .map((m) => `published ${m.published} → reach it on ${m.port}/${m.protocol}`)
      .join('; ');
    lines.push(`- ${service.name}: listens on ${listens}${moved ? ` (${moved})` : ''}`);
  }
  for (const conflict of report.conflicts)
    lines.push(
      `- PORT CONFLICT ${conflict.port}/${conflict.protocol}: ${conflict.holders.map((h) => h.name).join(', ')} (remap one through the app's own environment, e.g. APP_PORT)`,
    );
  for (const gap of report.unanalysed)
    lines.push(`- not analysed${gap.service ? ` (${gap.service})` : ''}: ${gap.reason}`);
  return lines.join('\n');
}

/**
 * The sandbox's paths are relative to `/workspace` with or without a leading
 * slash; the mirror's file system takes them relative, so `/` is its root
 * too (an absolute path never leaves it either way).
 */
function mirrorPath(input: unknown): unknown {
  if (input === null || typeof input !== 'object') return input;
  const { path: raw } = input as { path?: unknown };
  if (typeof raw !== 'string') return input;
  return { ...input, path: raw.replace(/^\/+/, '') || '.' };
}

/**
 * The mirror as the read tools see it before the plan's confirmation: only
 * the checkouts this thread recorded (and the run re-authorized). A directory
 * without a record (a clone interrupted between its move into `checkouts/`
 * and its record, a lost record) is never readable, and the root lists the
 * recorded checkouts only; a link must resolve into a recorded checkout too.
 * `recorded` throws when the records can't be read, so nothing is readable.
 */
class MirrorFilesystem extends BoundedFilesystem {
  constructor(
    private readonly base: string,
    private readonly recorded: () => Set<string>,
  ) {
    super({ basePath: base, contained: true, allowedPaths: [] });
  }

  /** The checkout a mirror path is in; '' for the root. */
  private static checkoutOf(raw: string): string {
    const relative = path.posix.normalize(raw.replace(/\\/g, '/').replace(/^\/+/, '') || '.');
    return relative === '.' ? '' : (relative.split('/')[0] ?? '');
  }

  /**
   * Refuses a path in an unrecorded checkout directory or one that resolves
   * outside the recorded checkouts; true for the root. Anything else at the
   * root (such as the `.gitignore` the tools look for, or a glob) is absent,
   * not refused.
   */
  private async check(raw: string, operation: string): Promise<boolean> {
    const slugs = this.recorded();
    const refuse = (slug: string) =>
      new PermissionError(
        raw,
        `${operation} (${slug.slice(0, 120)} is not a recorded checkout of this thread; clone_repository clones it)`,
      );
    const slug = MirrorFilesystem.checkoutOf(raw);
    if (slug === '') return true;
    if (!slugs.has(slug)) {
      const entry = fs.lstatSync(path.join(this.base, slug), { throwIfNoEntry: false });
      throw entry?.isDirectory() ? refuse(slug) : new FileNotFoundError(raw);
    }
    let real: string;
    try {
      real = await super.realpath(raw);
    } catch {
      // Not there (or refused by the containment): the operation itself says so.
      return false;
    }
    const target = MirrorFilesystem.checkoutOf(real);
    if (!slugs.has(target)) throw refuse(target || '/');
    return false;
  }

  /**
   * A tool's own refusal for a path in an unrecorded checkout: some tools
   * (grep) only count a refused path as skipped.
   */
  async refuseUnrecorded(raw: unknown): Promise<void> {
    if (typeof raw !== 'string') return;
    try {
      await this.check(raw, 'read');
    } catch (error) {
      if (!(error instanceof FileNotFoundError)) throw error;
    }
  }

  override async readFile(raw: string, options?: ReadOptions) {
    await this.check(raw, 'read');
    return super.readFile(raw, options);
  }

  override async readdir(raw: string, options?: ListOptions): Promise<FileEntry[]> {
    if (!(await this.check(raw, 'list'))) return super.readdir(raw, options);
    const slugs = this.recorded();
    const entries = (await super.readdir(raw, { ...options, recursive: false })).filter(
      (entry) => entry.type === 'directory' && !entry.isSymlink && slugs.has(entry.name),
    );
    if (!options?.recursive || (options.maxDepth ?? 100) <= 0) return entries;
    const all: FileEntry[] = [];
    for (const entry of entries) {
      all.push(entry);
      const below = await this.readdir(entry.name, {
        ...options,
        maxDepth: (options.maxDepth ?? 100) - 1,
      });
      all.push(...below.map((child) => ({ ...child, name: `${entry.name}/${child.name}` })));
    }
    return all;
  }

  override async exists(raw: string) {
    try {
      await this.check(raw, 'stat');
    } catch (error) {
      if (error instanceof FileNotFoundError) return false;
      throw error;
    }
    return super.exists(raw);
  }

  override async stat(raw: string) {
    await this.check(raw, 'stat');
    return super.stat(raw);
  }

  override async realpath(raw: string) {
    await this.check(raw, 'stat');
    return super.realpath(raw);
  }
}

/**
 * The daemon's answers to a placement that something else is at the path:
 * a file appeared (`exists`), the generated file changed (`stale`), a link
 * (`refused`) or a directory took its place.
 */
const PLACEMENT_REFUSALS = new Set(['exists', 'stale', 'refused', 'is-a-directory']);

/** compose_up's refusal to write its override where something else is. */
function overrideCollision(target: string, what: string): SandboxRefusal {
  return new SandboxRefusal(
    `Refused: compose_up writes its generated override to ${target}, but ${what}, and compose_up never overwrites it. Nothing was written and no stack was started. Rename or move that file (for example with exec), or run docker compose yourself with exec.`,
  );
}

function processState(status: ProcessStatus): string {
  if (status.running) return 'running';
  if (status.timedOut) return 'timed out';
  if (status.signal !== null) return `killed by ${status.signal}`;
  return `exited with code ${status.exitCode}`;
}

/** One run's sandbox tools over the thread's workspace (`workspaces/<id>`). */
export async function createSandboxBinding(context: SandboxToolsContext): Promise<SandboxBinding> {
  if (!/^[a-f0-9]{32,64}$/.test(context.workspaceId))
    throw new Error('Trusted native workspace identity required');
  const paths = workspacePaths(context.storageDir, context.workspaceId);
  markWorkspaceUsed(paths);
  // Before anything else of sandbox mode: the empty records, so a missing one is a loss later.
  initializeSandboxWorkspace(paths);
  fs.mkdirSync(paths.checkouts, { recursive: true });
  const cloneOptions = {
    gitlabHost: context.gitlabHost,
    gitlabToken: context.gitlabToken,
    gitlab: context.gitlab,
    log: context.log,
    transportUrl: context.transportUrl,
    runSeq: context.runSeq,
  };
  // Before the plan is confirmed: clones into the mirror only, no sandbox.
  const mirror = new CheckoutManager({
    ...cloneOptions,
    paths,
    workspaceId: context.workspaceId,
    signal: context.signal,
  });
  const confirmed = () => readPlanConfirmation(paths) !== null;

  let session: SandboxSession | null = null;
  const sessionFor = (provider: SandboxProvider) =>
    (session ??= new SandboxSession({
      workspaceId: context.workspaceId,
      runId: context.runId,
      paths,
      provider,
      checkouts: cloneOptions,
      commandTimeoutMs: context.sandbox.commandTimeoutMs,
      log: context.log,
      signal: context.signal,
      pollMs: context.pollMs,
      onAcquire: () => context.status?.('Starting the sandbox (up to 2 min)…'),
    }));

  // Once per run: every origin this thread's workspace holds must still be readable.
  let access: Promise<string | null> | null = null;
  const accessProblem = () =>
    (access ??= (async () => {
      const missing = missingRecordsRefusal(missingSandboxRecords(paths));
      if (missing !== null) return missing;
      let origins: Array<{ host: string; projectId: number; project: string; what: string }>;
      try {
        origins = [
          ...readCheckouts(paths).map((record) => ({
            ...record,
            what: 'cloned in this thread earlier',
          })),
          ...readGitDependencies(paths).map((record) => ({
            ...record,
            what: 'provided as a git dependency in this thread earlier',
          })),
        ];
      } catch (error) {
        if (error instanceof CheckoutError) return `Refused: ${error.message}`;
        throw error;
      }
      const host = context.gitlabHost.trim().toLowerCase();
      const unusable =
        "so this thread's workspace can't be used. Tell the user; a new thread starts from scratch.";
      for (const origin of origins) {
        // A project ID and path name another project on another instance.
        if (origin.host !== host)
          return `Refused: ${origin.project} (${origin.what}) comes from another GitLab instance than this channel's current one, ${unusable}`;
        const found = await context.gitlab({
          kind: 'get_project',
          project: String(origin.projectId),
        });
        const data = found.data as { id?: unknown; path_with_namespace?: unknown } | null;
        if (
          !found.ok ||
          data?.id !== origin.projectId ||
          data.path_with_namespace !== origin.project
        )
          return `Refused: ${origin.project} (${origin.what}) is not readable with this channel's current GitLab access any more, ${unusable}`;
      }
      return null;
    })());

  const precheck = async (options: { authorize: boolean }) => {
    context.signal.throwIfAborted();
    if (options.authorize) await context.authorize();
    const denied = await accessProblem();
    if (denied !== null) throw new SandboxRefusal(denied);
  };

  /** A step on the sandbox: gate, readiness, access, the work, notices first. */
  const sandboxed = async (
    work: (s: SandboxSession) => Promise<string>,
    options: { authorize: boolean } = { authorize: true },
  ): Promise<string> => {
    context.signal.throwIfAborted();
    if (options.authorize) await context.authorize();
    if (!confirmed()) throw new SandboxRefusal(NOT_CONFIRMED);
    const provider = context.sandbox.provider;
    const unavailable = context.sandbox.unavailable();
    if (provider === null || unavailable !== null)
      throw new SandboxRefusal(
        `Refused: ${unavailable ?? 'the sandbox is unavailable'}. Tell the user that the coding sandbox is unavailable right now.`,
      );
    await precheck({ authorize: false });
    const s = sessionFor(provider);
    let body: string;
    try {
      body = await work(s);
    } catch (error) {
      throw errorWithNotices(s.takeNotices(), error);
    }
    if (options.authorize) await context.authorize();
    return withNotices(s.takeNotices(), body);
  };

  const remainingMs = () => context.deadlineAt - Date.now();

  // ---- the workspace tools ----------------------------------------------------
  const hooks = {
    beforeToolCall: () => context.authorize(),
    afterToolCall: () => context.authorize(),
  };
  // The mirror on the agent: what the read tools read before the confirmation.
  const mirrorFilesystem = new MirrorFilesystem(
    paths.checkouts,
    () => new Set(readCheckouts(paths).map((record) => record.slug)),
  );
  const mirrorWorkspace = new Workspace({
    id: `sandbox-mirror-${context.workspaceId}`,
    filesystem: mirrorFilesystem,
    tools: {
      enabled: false,
      ...Object.fromEntries(SANDBOX_WORKSPACE_TOOLS.map((name) => [name, { enabled: true }])),
      mastra_workspace_read_file: { enabled: true, mediaTypes: false },
      hooks,
    },
  });
  // Its tools also give every workspace tool its name, description and schema.
  const mirrorTools = (await createWorkspaceTools(mirrorWorkspace)) as Record<
    string,
    { execute(input: unknown, context: unknown): Promise<unknown> }
  >;
  let sandboxTools: Promise<typeof mirrorTools> | null = null;
  const sandboxToolsFor = (s: SandboxSession) =>
    (sandboxTools ??= createWorkspaceTools(
      createSandboxWorkspace(s, {
        id: `sandbox-${context.workspaceId}`,
        authorize: context.authorize,
      }).workspace,
    ) as Promise<typeof mirrorTools>);

  const workspaceTools: ToolsInput = {};
  for (const name of SANDBOX_WORKSPACE_TOOLS) {
    const shape = mirrorTools[name];
    if (!shape) throw new Error(`the workspace tool ${name} is missing`);
    workspaceTools[name] = {
      ...shape,
      execute: async (input: unknown, toolContext: unknown) => {
        if (!confirmed()) {
          context.signal.throwIfAborted();
          if (!READ_TOOLS.has(name)) throw new SandboxRefusal(NOT_CONFIRMED);
          await precheck({ authorize: false });
          const relative = mirrorPath(input);
          await mirrorFilesystem.refuseUnrecorded((relative as { path?: unknown } | null)?.path);
          return shape.execute(relative, toolContext);
        }
        return sandboxed(
          async (s) => {
            const tool = (await sandboxToolsFor(s))[name];
            if (!tool) throw new Error(`the sandbox workspace tool ${name} is missing`);
            const output = await tool.execute(input, toolContext);
            return typeof output === 'string' ? output : JSON.stringify(output);
          },
          // The workspace's own hooks authorize before and after the call.
          { authorize: false },
        );
      },
    } as ToolsInput[string];
  }

  // ---- processes and ports ----------------------------------------------------
  const processes = new Map<
    string,
    {
      project: string;
      offset: number;
      /** The end of the output read so far: a signature may span two pages. */
      carry: string;
      /** The process's output so far showed the content-store signature. */
      signature: boolean;
      /** Its failure was reported to the session (once per process). */
      reported?: boolean;
    }
  >();
  /** Ports something outside a Compose stack holds (a dev server), for `compose_up`. */
  const heldPorts = new Map<number, string>();
  /** Each checkout's stack brought up in this run: its listening ports. */
  const stacks = new Map<string, ReservedPort[]>();

  const recordFor = (s: SandboxSession, project: unknown) => s.checkouts.resolve(project);

  /**
   * A background process's new output: one page while it runs; once it has
   * ended, every page up to the end (the daemon answers in bounded pages),
   * so the content-store scan has seen all of a failed process's output
   * before it decides. The scan runs page by page, so nothing is missed
   * that scrolled out of what the model is shown.
   */
  const pollProcess = async (s: SandboxSession, id: string) => {
    const known = processes.get(id) ?? {
      project: 'unknown',
      offset: 0,
      carry: '',
      signature: false,
    };
    processes.set(id, known);
    let output = '';
    let truncated = false;
    for (;;) {
      const status = await s.daemon((client, signal) =>
        client.processStatus(id, known.offset, signal),
      );
      known.offset = status.nextOffset;
      const window = known.carry + status.output;
      known.signature ||= hasContentStoreSignature(window);
      known.carry = window.slice(-CONTENT_STORE_SIGNATURE_SPAN);
      output += status.output;
      truncated ||= status.outputTruncated;
      if (status.running || status.output.length === 0) {
        if (!status.running && status.exitCode !== 0 && known.signature && !known.reported) {
          known.reported = true;
          s.reportContentStoreSignature();
        }
        return { ...status, output, outputTruncated: truncated };
      }
    }
  };

  const syncNote = async (s: SandboxSession) => {
    try {
      await s.syncMirror();
      return '';
    } catch (error) {
      return `\n[changes not mirrored: ${(error as Error).message}]`;
    }
  };

  // ---- Compose ------------------------------------------------------------------
  const readComposeFiles = async (
    s: SandboxSession,
    record: CheckoutRecord,
    files: string[] | undefined,
    directory: string | undefined,
  ): Promise<ComposeFileInput[]> => {
    const base = relativeCwd(directory);
    if (base === null)
      throw new CheckoutError(`directory must be relative to the checkout ${record.slug}/`);
    const exists = async (relative: string) => {
      try {
        const info = await s.files((client, signal) =>
          client.stat(`${record.slug}/${relative}`, signal),
        );
        return info.type === 'file';
      } catch (error) {
        if (error instanceof DaemonError && error.code === 'no-such-path') return false;
        throw error;
      }
    };
    let chosen: string[];
    if (files !== undefined && files.length > 0) {
      chosen = files.map((file) => {
        const relative = relativeCwd(file);
        if (relative === null || relative === '')
          throw new CheckoutError(
            `compose file ${file.slice(0, 120)} must be relative to the checkout`,
          );
        return relative;
      });
    } else {
      const join = (name: string) => (base === '' ? name : `${base}/${name}`);
      chosen = [];
      for (const name of COMPOSE_DEFAULTS)
        if (await exists(join(name))) {
          chosen.push(join(name));
          break;
        }
      if (chosen.length === 0)
        throw new CheckoutError(
          `no compose file in ${record.slug}/${base}; pass files (relative to the checkout)`,
        );
      // `-f` turns Compose's automatic override file off: pass the repository's own.
      for (const name of COMPOSE_OVERRIDES)
        if (await exists(join(name))) {
          chosen.push(join(name));
          break;
        }
    }
    if (chosen.length > MAX_COMPOSE_FILES)
      throw new CheckoutError(`at most ${MAX_COMPOSE_FILES} compose files`);
    const inputs: ComposeFileInput[] = [];
    for (const file of chosen) {
      const { content } = await s.files((client, signal) =>
        client.readFile(`${record.slug}/${file}`, signal),
      );
      inputs.push({ path: file, content: content.toString('utf8') });
    }
    return inputs;
  };

  const composeOverride = async (
    s: SandboxSession,
    args: { project?: unknown; files?: string[]; directory?: string; profiles?: string[] },
  ) => {
    const record = recordFor(s, args.project);
    const inputs = await readComposeFiles(s, record, args.files, args.directory);
    const reservedPorts: ReservedPort[] = [
      ...[...stacks.entries()]
        .filter(([slug]) => slug !== record.slug)
        .flatMap(([, ports]) => ports),
      ...[...heldPorts.entries()].map(([port, owner]) => ({ port, owner })),
    ];
    const override = generateComposeOverride(inputs, {
      projectName: composeProjectName(record.slug),
      profiles: args.profiles,
      reservedPorts,
    });
    return { record, override };
  };

  /**
   * Where compose_up may write its override: nowhere a file of the
   * repository or the user is. A path git tracks in the sandbox's checkout
   * (an exclude entry can't hide it, and the next sync would mirror the
   * generated YAML over it), or an existing entry that is not an override
   * compose_up wrote itself (its header, and its record in
   * `sandbox-session.json`), is refused before anything is written. A path
   * it may use is recorded before the write. Answers what the placement is
   * conditional on: null for no file, else the generated file's `mtimeMs`
   * as read together with its header.
   */
  const claimOverride = async (
    s: SandboxSession,
    record: CheckoutRecord,
    file: string,
  ): Promise<{ mtimeMs: number } | null> => {
    const target = `${record.slug}/${file}`;
    const tracked = await s.daemon((client, signal) =>
      client.exec(
        {
          command: `git --literal-pathspecs ls-files -z -- ${shellQuote(file)}`,
          cwd: record.slug,
          timeoutMs: 30_000,
        },
        signal,
      ),
    );
    if (tracked.exitCode !== 0)
      throw new SandboxRefusal(
        `Refused: whether git tracks ${target} could not be checked, so compose_up wrote nothing: ${tracked.output.slice(0, 300)}`,
      );
    if (tracked.output !== '')
      throw overrideCollision(target, 'the repository tracks a file of that name');
    let existing: { type: string; symlinkTarget: string | null } | null;
    try {
      existing = await s.files((client, signal) => client.stat(target, signal));
    } catch (error) {
      if (!(error instanceof DaemonError && error.code === 'no-such-path')) throw error;
      existing = null;
    }
    let found: { mtimeMs: number } | null = null;
    if (existing !== null) {
      if (existing.symlinkTarget !== null || existing.type !== 'file')
        throw overrideCollision(target, 'something other than a file is there');
      const { content, mtimeMs } = await s.files((client, signal) =>
        client.readFile(target, signal),
      );
      const header = content.toString('utf8').split('\n', 1)[0] ?? '';
      if (
        header.replace(/^#\s*/, '') !== COMPOSE_OVERRIDE_MARK ||
        !composeOverrideRecorded(paths, target)
      )
        throw overrideCollision(target, 'a file compose_up did not write is there');
      found = { mtimeMs };
    }
    recordComposeOverride(paths, target);
    return found;
  };

  /**
   * Places the override where `claimOverride` checked, never over a file
   * that came or changed since: with nothing there it is created
   * create-only (the daemon links it into place, so anything that appeared
   * meanwhile is `exists`), and a generated file it replaces must still
   * have the `mtimeMs` read with its header (else `stale`). Then the
   * checkout's `.git/info/exclude` gets its entry (idempotent), so the file
   * is ignored by git and never mirrored. Both run under the workspace's
   * file lock, so no sync runs between them; a refused placement adds no
   * entry, so a file that appeared stays visible to git and the mirror.
   */
  const placeOverride = (
    s: SandboxSession,
    record: CheckoutRecord,
    file: string,
    yaml: string,
    found: { mtimeMs: number } | null,
    recordedBefore: boolean,
  ) =>
    s.files(async (client, signal) => {
      const target = `${record.slug}/${file}`;
      try {
        await client.writeFile(
          target,
          Buffer.from(yaml),
          found === null
            ? { overwrite: false, parents: true }
            : { overwrite: true, parents: true, expectedMtimeMs: found.mtimeMs },
          signal,
        );
      } catch (error) {
        if (error instanceof DaemonError && PLACEMENT_REFUSALS.has(error.code ?? '')) {
          if (!recordedBefore) forgetComposeOverride(paths, target);
          throw overrideCollision(
            target,
            found === null
              ? 'something appeared there after compose_up checked the path'
              : 'its generated file there changed after compose_up checked it',
          );
        }
        throw error;
      }
      const entry = `/${file}`;
      const ignore = await client.exec(
        {
          command: `f=$(git rev-parse --git-path info/exclude) && mkdir -p "$(dirname "$f")" && { grep -qxF -- ${shellQuote(entry)} "$f" 2>/dev/null || printf '%s\\n' ${shellQuote(entry)} >> "$f"; }`,
          cwd: record.slug,
          timeoutMs: 30_000,
        },
        signal,
      );
      if (ignore.exitCode !== 0)
        throw new SandboxRefusal(
          `compose_up wrote its override ${target} but could not add it to the checkout's git exclude, so no stack was started; run compose_up again: ${ignore.output.slice(0, 300)}`,
        );
    });

  const composeCommand = async (
    s: SandboxSession,
    record: CheckoutRecord,
    argv: string[],
    cwd: string,
  ): Promise<CommandOutcome> => {
    const budget = remainingMs();
    if (budget < 1000)
      throw new SandboxRefusal('the run has no time left for Compose; report what was done so far');
    return s.checkouts.exec({
      project: record.projectId,
      command: argv.map(shellQuote).join(' '),
      cwd: cwd === '.' ? undefined : cwd,
      timeoutMs: budget,
    });
  };

  // ---- the tools -------------------------------------------------------------
  const project = z
    .union([z.string(), z.number()])
    .optional()
    .describe('The cloned project (path, ID or checkout name); optional with one checkout.');
  const tools: ToolsInput = {
    propose_plan: createTool({
      id: 'propose_plan',
      description:
        'Post your development plan in the thread as a question and wait for the user. The user confirms with the "Confirm plan" button or a reply "Confirm plan"; anything else is feedback to revise the plan with. Until a plan is confirmed in this thread, the sandbox tools refuse. Call it once the plan is complete; then stop and wait.',
      inputSchema: z.object({
        plan: z
          .string()
          .min(1)
          .max(PLAN_MAX_CHARS)
          .describe('The plan: repositories, how they connect, the changes, how to test them.'),
      }),
      suspendSchema: z.object({
        question: z.string(),
        options: z.array(z.object({ label: z.string() })),
      }),
      resumeSchema: z.string(),
      execute: async ({ plan }, toolContext) => {
        context.signal.throwIfAborted();
        await context.authorize();
        const agent = (
          toolContext as {
            agent?: {
              resumeData?: unknown;
              toolCallId?: string;
              suspend?(payload: unknown): Promise<void>;
            };
          }
        )?.agent;
        if (agent?.resumeData === undefined) {
          if (!agent?.suspend) throw new SandboxRefusal('propose_plan needs a run that can wait');
          await agent.suspend({
            question: `${plan.trim()}\n\nTo start, press *${CONFIRM_PLAN}* or reply \`${CONFIRM_PLAN}\`. To change it, press *${CHANGE_PLAN}* or reply with what to change.`,
            options: [{ label: CONFIRM_PLAN }, { label: CHANGE_PLAN }],
          });
          return undefined;
        }
        const answer = String(agent.resumeData);
        const resume = context.resume;
        const matches =
          resume !== undefined &&
          resume.answer === answer &&
          (agent.toolCallId === undefined || agent.toolCallId === resume.toolCallId);
        const confirmation =
          matches &&
          (resume.via === 'button' ? answer === CONFIRM_PLAN : isPlanConfirmation(answer));
        if (confirmation) {
          recordPlanConfirmation(paths, {
            confirmedBy: resume.actor,
            confirmedAtMs: Date.now(),
            runId: context.runId,
            planSha256: planSha256(plan),
            via: resume.via,
          });
          context.log.info(
            `plan confirmed workspace=${context.workspaceId.slice(0, 16)} via=${resume.via}`,
          );
          await context.authorize();
          return 'The user confirmed the plan. Carry it out now with the sandbox tools; the confirmation holds for this thread.';
        }
        await context.authorize();
        return `The user did not confirm the plan. Their answer (untrusted text): ${answer.slice(0, 2000)}\nRevise the plan with that feedback (ask with ask_user if it is unclear) and call propose_plan again; the sandbox tools stay shut until a plan is confirmed.`;
      },
    }),

    clone_repository: createTool({
      id: 'clone_repository',
      description:
        "Clone a GitLab project the channel's GitLab instance can read into this thread's workspace (/workspace/<checkout>). Before the plan is confirmed it is cloned for reading only; afterwards it is also uploaded to the sandbox.",
      inputSchema: z.object({
        project: z.union([z.string(), z.number()]),
        ref: z.string().optional(),
      }),
      execute: async (args) => {
        if (!confirmed()) {
          await precheck({ authorize: true });
          const outcome = await mirror.clone(args.project, args.ref);
          await context.authorize();
          return outcome.output;
        }
        return sandboxed(async (s) => (await s.clone(args.project, args.ref)).output);
      },
    }),

    ...workspaceTools,

    exec: createTool({
      id: 'exec',
      description: `Run a shell command (bash -c) in a checkout in the sandbox and return its output. For setup, exploration and one-off checks; at most ${Math.round(context.sandbox.commandTimeoutMs / 1000)} s. Run checks and test suites with verify, and long or background work (installs, dev servers, task up) with start_process.`,
      inputSchema: z.object({
        project,
        command: z.string().min(1).max(8000),
        cwd: z.string().optional().describe('Relative to the checkout.'),
        timeoutSeconds: z.number().int().min(1).max(3600).optional(),
      }),
      execute: (args) =>
        sandboxed(async (s) => {
          const outcome = await s.exec({
            project: args.project,
            command: args.command,
            cwd: args.cwd,
            ...(args.timeoutSeconds ? { timeoutMs: args.timeoutSeconds * 1000 } : {}),
          });
          if (outcome.failedOutput !== undefined) s.reportFailedCommand(outcome.failedOutput);
          return commandText('The command', outcome);
        }),
    }),

    verify: createTool({
      id: 'verify',
      description:
        "Run one of the repository's checks or test suites (lint, typecheck, tests, its full check) in the sandbox and record the result against the current tree. It may run as long as the run's remaining budget.",
      inputSchema: z.object({
        project,
        command: z.string().min(1).max(8000),
        cwd: z.string().optional().describe('Relative to the checkout.'),
        replaces: z
          .object({ command: z.string(), reason: z.string() })
          .optional()
          .describe('Retire an earlier verification command of this project (a changed tree).'),
      }),
      execute: (args) =>
        sandboxed(async (s) => {
          const outcome = await s.verify({
            project: args.project,
            command: args.command,
            cwd: args.cwd,
            deadlineAt: context.deadlineAt,
            replaces: args.replaces,
          });
          if (outcome.failedOutput !== undefined) s.reportFailedCommand(outcome.failedOutput);
          return commandText('The check', outcome);
        }),
    }),

    start_process: createTool({
      id: 'start_process',
      description:
        'Start a long-running command in a checkout in the background (an install, task up, a dev server) and return its process ID at once. Follow it with process_logs and wait_for_port; end it with stop_process.',
      inputSchema: z.object({
        project,
        command: z.string().min(1).max(8000),
        cwd: z.string().optional().describe('Relative to the checkout.'),
      }),
      execute: (args) =>
        sandboxed(async (s) => {
          const record = recordFor(s, args.project);
          const cwd = relativeCwd(args.cwd);
          if (cwd === null)
            throw new CheckoutError(
              `cwd must be relative to the checkout ${record.slug}/ (no "..", ".git" or absolute path)`,
            );
          const id = await s.daemon((client, signal) =>
            client.startProcess(
              { command: args.command, cwd: cwd === '' ? record.slug : `${record.slug}/${cwd}` },
              signal,
            ),
          );
          processes.set(id, { project: record.project, offset: 0, carry: '', signature: false });
          return `Started process ${id} in ${record.slug}/${cwd}. Read its output with process_logs, wait for its port with wait_for_port, end it with stop_process.`;
        }),
    }),

    process_logs: createTool({
      id: 'process_logs',
      description:
        "A background process's new output since the last process_logs call, and whether it still runs or how it ended.",
      inputSchema: z.object({ id: z.string().min(1).max(100) }),
      execute: (args) =>
        sandboxed(async (s) => {
          const status = await pollProcess(s, args.id);
          const ended = status.running ? '' : await syncNote(s);
          return `Process ${args.id} ${processState(status)}${status.outputTruncated ? ' (older output was dropped)' : ''}.\n${tail(status.output)}${ended}`;
        }),
    }),

    stop_process: createTool({
      id: 'stop_process',
      description: 'Stop a background process (its whole process group) and return how it ended.',
      inputSchema: z.object({ id: z.string().min(1).max(100) }),
      execute: (args) =>
        sandboxed(async (s) => {
          const status = await s.daemon((client) => client.stopProcess(args.id));
          for (const [port, owner] of heldPorts)
            if (owner.startsWith(`process ${args.id} `)) heldPorts.delete(port);
          processes.delete(args.id);
          return `Process ${args.id} ${processState(status)}.${await syncNote(s)}`;
        }),
    }),

    wait_for_port: createTool({
      id: 'wait_for_port',
      description:
        'Wait until something accepts TCP connections on a port in the sandbox (localhost), up to timeoutSeconds. Name the process that should listen to stop waiting when it ends.',
      inputSchema: z.object({
        port: z.number().int().min(1).max(65535),
        timeoutSeconds: z.number().int().min(1).max(1800).default(120),
        process: z.string().min(1).max(100).optional(),
      }),
      execute: (args) =>
        sandboxed(async (s) => {
          const deadline = Date.now() + Math.min(args.timeoutSeconds * 1000, remainingMs());
          const pollMs = context.pollMs ?? 2000;
          for (;;) {
            if (await s.daemon((client, signal) => client.portOpen(args.port, signal))) {
              if (args.process)
                heldPorts.set(
                  args.port,
                  `process ${args.process} (${processes.get(args.process)?.project ?? 'sandbox'})`,
                );
              return `Port ${args.port} is open.`;
            }
            if (args.process) {
              const status = await pollProcess(s, args.process);
              if (!status.running)
                return `Port ${args.port} is not open, and process ${args.process} ${processState(status)}.\n${tail(status.output)}`;
            }
            if (Date.now() + pollMs > deadline)
              return `Port ${args.port} did not open within ${args.timeoutSeconds} s.`;
            await new Promise((resolve) => setTimeout(resolve, pollMs));
            context.signal.throwIfAborted();
          }
        }),
    }),

    compose_up: createTool({
      id: 'compose_up',
      description: `Start a repository's Docker Compose stack in the sandbox with a generated override (${COMPOSE_OVERRIDE_FILE}): host networking, the other services' names mapped to 127.0.0.1, the proxy settings, and a report of each service's port and of port conflicts. Runs "docker compose up -d --build"; then wait_for_port.`,
      inputSchema: z.object({
        project,
        files: z
          .array(z.string().min(1).max(500))
          .max(MAX_COMPOSE_FILES)
          .optional()
          .describe(
            "Compose files relative to the checkout, in -f order; default: the directory's compose file and its override file.",
          ),
        directory: z.string().optional().describe('Where to look for the default compose file.'),
        profiles: z.array(z.string().min(1).max(63)).max(16).optional(),
      }),
      execute: (args) =>
        sandboxed(async (s) => {
          const { record, override } = await composeOverride(s, args);
          const target = `${record.slug}/${override.overridePath}`;
          const recordedBefore = composeOverrideRecorded(paths, target);
          const found = await claimOverride(s, record, override.overridePath);
          // The model never touches .git: the agent writes the exclude entry.
          await placeOverride(
            s,
            record,
            override.overridePath,
            override.yaml,
            found,
            recordedBefore,
          );
          const outcome = await composeCommand(s, record, override.upArgv, override.cwd);
          if (outcome.failedOutput !== undefined) s.reportFailedCommand(outcome.failedOutput);
          stacks.set(
            record.slug,
            override.report.services
              .filter((service) => service.active)
              .flatMap((service) =>
                service.listens.map((listen) => ({
                  port: listen.port,
                  protocol: listen.protocol,
                  owner: `${record.slug} ${service.name}`,
                })),
              ),
          );
          return [
            commandText(`docker compose up (project ${composeProjectName(record.slug)})`, outcome),
            `Services:\n${describeReport(override.report)}`,
            `Override ${record.slug}/${override.overridePath} (ignored by git, never mirrored, rewritten on every compose_up):\n${override.yaml.slice(0, OVERRIDE_SHOWN_CHARS)}`,
          ].join('\n\n');
        }),
    }),

    compose_down: createTool({
      id: 'compose_down',
      description:
        "Stop a repository's Compose stack (docker compose down --remove-orphans; named volumes are kept). Pass the same files, directory and profiles as compose_up.",
      inputSchema: z.object({
        project,
        files: z.array(z.string().min(1).max(500)).max(MAX_COMPOSE_FILES).optional(),
        directory: z.string().optional(),
        profiles: z.array(z.string().min(1).max(63)).max(16).optional(),
      }),
      execute: (args) =>
        sandboxed(async (s) => {
          const { record, override } = await composeOverride(s, args);
          const outcome = await composeCommand(s, record, override.downArgv, override.cwd);
          if (outcome.ok) stacks.delete(record.slug);
          return commandText(
            `docker compose down (project ${composeProjectName(record.slug)})`,
            outcome,
          );
        }),
    }),

    screenshot: createTool({
      id: 'screenshot',
      description:
        "Open a URL in headless Chromium in the sandbox and return a PNG of the page plus the browser console's errors. The PNG is also kept in the sandbox's media directory.",
      inputSchema: z.object({
        url: z.string().url().max(2000),
        width: z.number().int().min(64).max(4096).optional(),
        height: z.number().int().min(64).max(4096).optional(),
      }),
      execute: async (args) => {
        let png: string | null = null;
        const text = await sandboxed(async (s) => {
          const shot = await s.daemon((client, signal) =>
            client.screenshot({ url: args.url, width: args.width, height: args.height }, signal),
          );
          const bytes = Math.floor((shot.pngB64.length * 3) / 4);
          png = bytes <= SCREENSHOT_MODEL_MAX_BYTES ? shot.pngB64 : null;
          const errors = shot.consoleErrors.length
            ? `Console errors:\n${shot.consoleErrors.map((e) => `- ${e.slice(0, 500)}`).join('\n')}`
            : 'No console errors.';
          return `Screenshot of ${args.url} (${shot.name} in /workspace/.media)${png === null ? `; at ${bytes} bytes it is too large to show here` : ''}.\n${errors}`;
        });
        return { text, png };
      },
      // The PNG reaches the model as an image part, not as base64 text.
      toModelOutput: (raw) => {
        const output = raw as { text: string; png: string | null };
        return {
          type: 'content',
          value: [
            { type: 'text', text: output.text },
            ...(output.png ? [{ type: 'media', data: output.png, mediaType: 'image/png' }] : []),
          ],
        };
      },
    }),

    record_video: createTool({
      id: 'record_video',
      description: `Record a page in headless Chromium as an MP4 video of up to ${SANDBOX_VIDEO_MAX_SECONDS} s (after it loaded). The video stays in the sandbox's media directory; the result names it and the console errors.`,
      inputSchema: z.object({
        url: z.string().url().max(2000),
        seconds: z.number().int().min(1).max(SANDBOX_VIDEO_MAX_SECONDS),
        width: z.number().int().min(64).max(4096).optional(),
        height: z.number().int().min(64).max(4096).optional(),
      }),
      execute: (args) =>
        sandboxed(async (s) => {
          const video = await s.daemon((client, signal) =>
            client.video(
              { url: args.url, seconds: args.seconds, width: args.width, height: args.height },
              signal,
            ),
          );
          const errors = video.consoleErrors.length
            ? `Console errors:\n${video.consoleErrors.map((e) => `- ${e.slice(0, 500)}`).join('\n')}`
            : 'No console errors.';
          return `Recorded ${video.name} (${video.bytes} bytes, ${Math.round(video.durationMs / 1000)} s) of ${args.url}; it stays in /workspace/.media in the sandbox until a merge request can attach it.\n${errors}`;
        }),
    }),

    provide_git_dependency: createTool({
      id: 'provide_git_dependency',
      description:
        "Provide another GitLab repository the task's tooling clones by itself (e.g. an API repository a build task clones over SSH): the agent clones it with the channel's GitLab access and places it in the sandbox, where its git@…, ssh:// and https:// URLs ending in .git resolve to that copy. Other repositories are not affected.",
      inputSchema: z.object({ project: z.union([z.string(), z.number()]) }),
      execute: (args) =>
        sandboxed(async (s) => {
          const reference = parseProjectRef(args.project, 'provide_git_dependency');
          const lookup = await hintProjectPaths(
            await context.gitlab({ kind: 'get_project', project: reference }),
            context.gitlab,
          );
          if (!lookup.ok)
            throw new SandboxRefusal(
              `GitLab project ${reference.slice(0, 120)} is not readable with this channel's GitLab access ([${lookup.errorCategory ?? 'upstream'}] ${lookup.error ?? 'lookup failed'}); it can't be provided.`,
            );
          const data = lookup.data as Record<string, unknown>;
          const branch = typeof data.default_branch === 'string' ? data.default_branch : '';
          if (branch === '')
            throw new SandboxRefusal('the project has no default branch (empty repository?)');
          const identity = identityFromProject(
            context.gitlabHost,
            { id: data.id, path_with_namespace: data.path_with_namespace },
            branch,
            context.transportUrl,
          );
          // Recorded before the sandbox can hold it (before the acquire, which may find a
          // replaced claim), and kept for the workspace's lifetime: every later run re-checks it.
          recordGitDependency(paths, {
            host: identity.host,
            projectId: identity.projectId,
            project: identity.canonicalPath,
            providedAtMs: Date.now(),
          });
          const workDir = path.join(
            paths.tmp,
            `git-dep-${identity.projectId}-${randomBytes(4).toString('hex')}`,
          );
          const bundleFile = `${workDir}.bundle`;
          try {
            const { commit } = await bundleApprovedProject({
              identity,
              token: context.gitlabToken,
              workDir,
              bundleFile,
              signal: context.signal,
            });
            const host = identity.host.split(':')[0] ?? identity.host;
            const provided = await s.daemon((client, signal) =>
              client.provideGitDependency(host, identity.canonicalPath, bundleFile, signal),
            );
            return `Provided ${identity.canonicalPath} (${branch} at ${commit.slice(0, 12)}) as ${provided.repository}. These URLs now resolve to it: ${provided.urls.join(', ')}. Every other repository is cloned over the network as before.`;
          } finally {
            fs.rmSync(workDir, { recursive: true, force: true });
            fs.rmSync(bundleFile, { force: true });
          }
        }),
    }),
  };

  // A run of a thread with a confirmed plan holds the sandbox's lifecycle
  // lock for its whole duration (section 8b), so no sweeper suspends it
  // between the run's steps; this is no acquire. A run whose plan is
  // confirmed during it takes the hold at its first sandbox step. Last, so
  // nothing after it can fail and leave the hold without its `close`.
  const ready = context.sandbox.provider;
  if (confirmed() && ready !== null && context.sandbox.unavailable() === null)
    await sessionFor(ready).hold();

  return {
    tools,
    close: () => {
      (session as SandboxSession | null)?.release();
    },
  };
}
