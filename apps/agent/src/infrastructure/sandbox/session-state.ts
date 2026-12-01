/**
 * What a thread's sandbox sessions keep beyond one session object
 * (`workspaces/<id>/sandbox-session.json`): a question's resume builds a new
 * session for the same run, and an agent restart starts from nothing.
 *
 * - Decision 89 per durable run ID: a store check the next step owes, and
 *   whether the run's one Docker reset has happened. A run that resets,
 *   asks the user and resumes never resets a second time, and a pending
 *   check survives the question.
 * - The pod UID whose Docker notice (state reset, volumes lost, a leftover
 *   aside root, the agent's own reset) a tool result has carried: a run that
 *   adopts the same pod reports it unless that delivery was recorded.
 * - A lost sandbox's notice not yet delivered, with the new claim's UID:
 *   the provider reports a loss once, and `mirror/claim.json` names the new
 *   claim right after, so an agent restart before a tool result carried it
 *   would otherwise lose it (a clean new pod reports no Docker reset).
 *
 * - The Compose override files `compose_up` wrote (`<slug>/<path>`): it
 *   replaces an existing file of that name only when it is one of these and
 *   still starts with the generated header.
 *
 * Written whole and atomically (temporary file, fsync, rename). A file that
 * exists but can't be read counts as the safe answer: the run's reset is
 * used up, and no notice was delivered. Sandbox mode creates the file empty
 * before anything else (`workspace-records.ts`), so on a workspace it has
 * used a missing file is a loss: a session's start refuses the workspace,
 * and a reader in between gets the same safe answer.
 */
import fs from 'node:fs';
import path from 'node:path';
import {
  createRecordFile,
  sandboxWorkspaceEstablished,
} from '../../domain/sandbox/workspace-records.js';
import type { WorkspacePaths } from '../storage/workspace-paths.js';

const STATE_VERSION = 1;
/** Run entries kept, the last changed: one run at a time per thread, so a few suffice. */
const MAX_RUNS = 32;
/** Override files kept, the last written: a few per checkout. */
const MAX_COMPOSE_OVERRIDES = 64;

/** Decision 89's state of one run. */
export interface RunStoreState {
  /** A failing command showed the content-store signature: the next step checks first. */
  checkPending: boolean;
  /** The run's one Docker data-root reset has started (at most once per run). */
  resetDone: boolean;
}

interface SessionState {
  version: typeof STATE_VERSION;
  runs: Record<string, RunStoreState & { atMs: number }>;
  /** The pod whose Docker notice a tool result carried; null when none or invalidated. */
  dockerNoticePodUid: string | null;
  /** The override files compose_up wrote, `<slug>/<path>`. */
  composeOverrides?: string[];
  /** The loss a tool result still owes the model, against the claim that replaced it. */
  claimLoss?: ClaimLoss | null;
}

/** A lost sandbox's notice owed to the model. */
export interface ClaimLoss {
  /** The claim that replaced the lost one (null for a provider without claims). */
  claimUid: string | null;
  /** Why the previous sandbox is gone. */
  cause: string;
}

const emptyState = (): SessionState => ({
  version: STATE_VERSION,
  runs: {},
  dockerNoticePodUid: null,
});

const stateFile = (paths: WorkspacePaths) => path.join(paths.root, 'sandbox-session.json');

/**
 * The stored state; null when the file exists but can't be read, or is
 * missing from a workspace sandbox mode has used.
 */
function read(paths: WorkspacePaths): SessionState | null {
  let raw: string;
  try {
    raw = fs.readFileSync(stateFile(paths), 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') return null;
    return sandboxWorkspaceEstablished(paths) ? null : emptyState();
  }
  try {
    const parsed = JSON.parse(raw) as Partial<SessionState>;
    if (
      parsed.version !== STATE_VERSION ||
      parsed.runs === null ||
      typeof parsed.runs !== 'object' ||
      !(parsed.dockerNoticePodUid === null || typeof parsed.dockerNoticePodUid === 'string') ||
      !(
        parsed.composeOverrides === undefined ||
        (Array.isArray(parsed.composeOverrides) &&
          parsed.composeOverrides.every((entry) => typeof entry === 'string'))
      ) ||
      !(
        parsed.claimLoss === undefined ||
        parsed.claimLoss === null ||
        (typeof parsed.claimLoss === 'object' &&
          typeof parsed.claimLoss.cause === 'string' &&
          (parsed.claimLoss.claimUid === null || typeof parsed.claimLoss.claimUid === 'string'))
      )
    )
      return null;
    return parsed as SessionState;
  } catch {
    return null;
  }
}

/** Sandbox mode's initialization: an empty state unless one exists. */
export function createSessionState(paths: WorkspacePaths): void {
  createRecordFile(stateFile(paths), JSON.stringify(emptyState()));
}

function write(paths: WorkspacePaths, state: SessionState): void {
  const file = stateFile(paths);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const temp = `${file}.writing`;
  const fd = fs.openSync(temp, 'w', 0o600);
  try {
    fs.writeFileSync(fd, JSON.stringify(state));
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
  fs.renameSync(temp, file);
}

/** Decision 89's state of `runId`; an unreadable file means its reset is used up. */
export function readRunStoreState(paths: WorkspacePaths, runId: string): RunStoreState {
  const state = read(paths);
  if (state === null) return { checkPending: false, resetDone: true };
  const run = state.runs[runId];
  return { checkPending: run?.checkPending === true, resetDone: run?.resetDone === true };
}

/** Changes decision 89's state of `runId`, keeping the runs changed last. */
export function updateRunStoreState(
  paths: WorkspacePaths,
  runId: string,
  change: Partial<RunStoreState>,
): void {
  const stored = read(paths);
  const state = stored ?? emptyState();
  // An unreadable file lost the run's own state too: keep its reset used up.
  const current = state.runs[runId] ?? { checkPending: false, resetDone: stored === null, atMs: 0 };
  // Re-inserted last: the entries stay in the order of their last change.
  delete state.runs[runId];
  state.runs[runId] = { ...current, ...change, atMs: Date.now() };
  state.runs = Object.fromEntries(Object.entries(state.runs).slice(-MAX_RUNS));
  write(paths, state);
}

/** Whether a tool result carried the Docker notice of this pod. */
export function dockerNoticeDelivered(paths: WorkspacePaths, podUid: string): boolean {
  return read(paths)?.dockerNoticePodUid === podUid;
}

/**
 * Records (a pod UID) or invalidates (null) the Docker notice's delivery. An
 * unreadable file is left as it is: it already means "not delivered", and
 * rewriting it would forget that its runs' resets count as used up.
 */
export function recordDockerNotice(paths: WorkspacePaths, podUid: string | null): void {
  const state = read(paths);
  if (state !== null) write(paths, { ...state, dockerNoticePodUid: podUid });
}

/**
 * Records a loss the next tool result must report, before the new claim is
 * taken as the mirror's (a later loss replaces it). An unreadable file is
 * left as it is: the notice then lives in the session only, as without this.
 */
export function recordClaimLoss(paths: WorkspacePaths, loss: ClaimLoss): void {
  const state = read(paths);
  if (state !== null) write(paths, { ...state, claimLoss: loss });
}

/** The cause of a loss still owed for this claim; null when none. */
export function pendingClaimLoss(paths: WorkspacePaths, claimUid: string | null): string | null {
  const loss = read(paths)?.claimLoss;
  return loss && loss.claimUid === claimUid ? loss.cause : null;
}

/** A tool result carried the loss notice of this claim. */
export function claimLossDelivered(paths: WorkspacePaths, claimUid: string | null): void {
  const state = read(paths);
  if (state?.claimLoss && state.claimLoss.claimUid === claimUid)
    write(paths, { ...state, claimLoss: null });
}

/**
 * Records an override file compose_up is about to write. It throws when the
 * file can't be read: a write that isn't recorded would be refused next time.
 */
export function recordComposeOverride(paths: WorkspacePaths, file: string): void {
  const state = read(paths);
  if (state === null)
    throw new Error(
      "the sandbox session's state (sandbox-session.json) can't be read, so compose_up can't record its override",
    );
  const others = (state.composeOverrides ?? []).filter((entry) => entry !== file);
  write(paths, {
    ...state,
    composeOverrides: [...others, file].slice(-MAX_COMPOSE_OVERRIDES),
  });
}

/**
 * Takes back a record `recordComposeOverride` made for a write that was
 * refused (something else is at the path); an unreadable file is left.
 */
export function forgetComposeOverride(paths: WorkspacePaths, file: string): void {
  const state = read(paths);
  if (state?.composeOverrides?.includes(file))
    write(paths, {
      ...state,
      composeOverrides: state.composeOverrides.filter((entry) => entry !== file),
    });
}

/** Whether compose_up wrote this override file (`<slug>/<path>`). */
export function composeOverrideRecorded(paths: WorkspacePaths, file: string): boolean {
  return read(paths)?.composeOverrides?.includes(file) === true;
}
