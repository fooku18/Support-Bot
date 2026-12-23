/**
 * The pipeline watch record (`workspaces/<id>/watch/<slug>.json`, a file, so no
 * schema change). One file per published checkout: the commit the agent last
 * published to the task merge request, the thread a fix run is admitted in, and
 * the fix attempts so far. A confirmed publication writes it
 * (`watchPublication`); the poller (`application/bindings/ci-watch.ts`) reads,
 * updates and removes it. The file survives a restart, and workspace retention
 * keeps a workspace that has one.
 *
 * Before its push, a publication writes a pending record
 * (`watch/<slug>.pending`): who published, for which receipt, and when. The
 * confirmation turns it into the watch. Recovery checks uncertain receipts against the task MR and branch on GitLab.
 */
import fs from 'node:fs';
import path from 'node:path';
import { isMessageAuthor, type MessageAuthor } from '../../contracts/message-author.js';
import { atomicWrite } from '../../infrastructure/storage/atomic-write.js';
import type { PublicationAssignment } from './publisher.js';

/** The thread a fix run is admitted in: the requester of the publishing run. Never a token. */
export interface WatchThread {
  installationId: string;
  teamId: string;
  channelId: string;
  rootTs: string;
  /** The requester's message of the run that published (its authority is checked again). */
  messageTs: string;
  userId: string;
  authorBotId: string | null;
  /** The publishing run came from another person's Create MR press. */
  messageAuthor?: MessageAuthor;
}

/** A fix run admitted (or about to be) for one failed pipeline. */
export interface WatchFix {
  comparison?: string;
  pipelineId: number;
  retry: 0 | 1 | 2;
  eventId: string;
  /** The commit the failed pipeline ran for; a fix run's publication changes `sha`. */
  sha: string;
  startedAtMs: number;
}

export interface ComparisonAnchor {
  branch: string;
  sha: string;
}

export interface CiWatch {
  version: 1 | 2 | 3;
  target?: ComparisonAnchor;
  publicationId?: string;
  slug: string;
  host: string;
  projectId: number;
  canonicalPath: string;
  mrIid: number;
  mrUrl: string;
  taskBranch: string;
  assignment: PublicationAssignment;
  /** The commit the agent last published to the task branch. */
  sha: string;
  /** Every commit the agent published in this watch (GitLab may still show an older one). */
  published: string[];
  /**
   * When the last publication began, before its push: a merged results
   * pipeline created since runs on that push. Also the start of the expiry
   * and of the no-pipeline wait.
   */
  publishedAtMs: number;
  startedAtMs: number;
  /** Fix runs admitted in this watch. */
  attempts: number;
  fix: WatchFix | null;
  thread: WatchThread;
  /** The end, decided and saved before its report: a restart reports this one, not another. */
  ended: WatchEnded | null;
  /**
   * `CODING_MR_MENTIONS=on`: a mention run published on a ready merge
   * request, so a passed pipeline neither marks it ready nor requests its
   * review again.
   */
  keepReady?: true;
}

export interface WatchEnded {
  /** The report's key: once per watch generation and reason. */
  key: string;
  text: string;
}

/** A publication in progress (before its push), until its confirmation or failure. */
export interface PendingWatch {
  version: 1 | 2 | 3;
  target?: ComparisonAnchor;
  previousHead?: string | null;
  publicationId?: string;
  slug: string;
  /** The publishing run and the receipt's project key (`native_agents.publications`). */
  runId: string;
  project: string;
  /** The requester of the publishing run. */
  thread: WatchThread;
  /** The publishing run is this checkout's fix run. */
  fixRun: boolean;
  /** When the publication began, before its push. */
  pushedAtMs: number;
  /** A mention run published on a ready merge request (`CiWatch.keepReady`). */
  keepReady?: true;
}

/** The longest a watch waits after the agent's last publication. */
export const WATCH_MAX_AGE_MS = 24 * 60 * 60 * 1000;
/**
 * While the poller is on, workspace retention keeps a watched workspace
 * until the poller removed its record, but never past this long after the
 * record's last write (decided in #136): a stop of the agent or a
 * stuck poller longer than that loses the watch's `expired` report, and
 * workspaces never stay forever.
 */
export const WATCH_RETENTION_BACKSTOP_MS = 7 * 24 * 60 * 60 * 1000;
/** How long a published commit may go without a pipeline before the watch ends. */
export const WATCH_NO_PIPELINE_MS = 30 * 60 * 1000;
/** The commits kept in `published`. */
const MAX_PUBLISHED = 12;

/**
 * A checkout name (`checkouts.ts` keeps them to 200 characters, 218 with
 * the collision suffix): a file name with `.pending.writing`, and a fix
 * run's event ID within the 256 characters of an admission.
 */
const SLUG = /^[A-Za-z0-9_][A-Za-z0-9._-]{0,223}$/;
const SHA = /^[0-9a-f]{40}(?:[0-9a-f]{24})?$/;
const FIX_EVENT = /^ci-fix:([A-Za-z0-9_][A-Za-z0-9._-]{0,223}):(\d{1,16})(?::r[12])?$/;
const validSlug = (slug: string) => SLUG.test(slug) && !slug.includes('..');
/** A run's ID, as the agent's requests table holds it. */
const RUN_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
// eslint-disable-next-line no-control-regex -- matches control characters on purpose
const CONTROL = /[\u0000-\u001f\u007f]/;

export function fixEventId(slug: string, pipelineId: number, retry: WatchFix['retry'] = 0): string {
  return `ci-fix:${slug}:${pipelineId}${retry ? `:r${retry}` : ''}`;
}

/**
 * The checkout a fix run was admitted for, from its request's event ID
 * (durable: also after the run waited on a question or the agent restarted);
 * null for any other run.
 */
export function fixRunSlug(eventId: string): string | null {
  const match = FIX_EVENT.exec(eventId);
  return match && validSlug(match[1]!) ? match[1]! : null;
}

export function watchDir(storageDir: string, workspaceId: string): string {
  return path.join(storageDir, 'workspaces', workspaceId, 'watch');
}

function watchFile(storageDir: string, workspaceId: string, slug: string): string {
  if (!validSlug(slug)) throw new Error('invalid watch slug');
  return path.join(watchDir(storageDir, workspaceId), `${slug}.json`);
}

function pendingFile(storageDir: string, workspaceId: string, slug: string): string {
  if (!validSlug(slug)) throw new Error('invalid watch slug');
  return path.join(watchDir(storageDir, workspaceId), `${slug}.pending`);
}

const nonEmpty = (value: unknown): value is string => typeof value === 'string' && value !== '';
const count = (value: unknown): value is number =>
  Number.isSafeInteger(value) && Number(value) >= 0;

function asThread(value: unknown): WatchThread | null {
  if (value === null || typeof value !== 'object') return null;
  const t = value as Record<string, unknown>;
  if (
    !['installationId', 'teamId', 'channelId', 'rootTs', 'messageTs', 'userId'].every((key) =>
      nonEmpty(t[key]),
    ) ||
    !(t.authorBotId === null || nonEmpty(t.authorBotId)) ||
    !(t.messageAuthor === undefined || isMessageAuthor(t.messageAuthor))
  )
    return null;
  return {
    installationId: t.installationId as string,
    teamId: t.teamId as string,
    channelId: t.channelId as string,
    rootTs: t.rootTs as string,
    messageTs: t.messageTs as string,
    userId: t.userId as string,
    authorBotId: t.authorBotId as string | null,
    ...(t.messageAuthor === undefined ? {} : { messageAuthor: t.messageAuthor }),
  };
}

function asEnded(value: unknown): WatchEnded | null | undefined {
  if (value === null) return null;
  if (typeof value !== 'object') return undefined;
  const e = value as Record<string, unknown>;
  return nonEmpty(e.key) && nonEmpty(e.text) ? { key: e.key, text: e.text } : undefined;
}

function asFix(slug: string, value: unknown): WatchFix | null | undefined {
  if (value === null) return null;
  if (typeof value !== 'object') return undefined;
  const f = value as Record<string, unknown>;
  const retry = f.retry === undefined ? 0 : f.retry;
  return (retry === 0 || retry === 1 || retry === 2) &&
    count(f.pipelineId) &&
    f.eventId === fixEventId(slug, f.pipelineId, retry) &&
    typeof f.sha === 'string' &&
    SHA.test(f.sha) &&
    count(f.startedAtMs)
    ? {
        retry,
        pipelineId: f.pipelineId,
        ...(nonEmpty(f.comparison) ? { comparison: f.comparison } : {}),
        eventId: f.eventId,
        sha: f.sha,
        startedAtMs: f.startedAtMs,
      }
    : undefined;
}

function validAnchor(value: unknown): value is ComparisonAnchor {
  const target = value as Partial<ComparisonAnchor> | null;
  return (
    !!target &&
    nonEmpty(target.branch) &&
    !CONTROL.test(target.branch) &&
    typeof target.sha === 'string' &&
    SHA.test(target.sha)
  );
}

/** A parsed watch, or null when the file isn't one (the poller ends it). */
export function parseWatch(slug: string, raw: string): CiWatch | null {
  let value: Record<string, unknown>;
  try {
    value = JSON.parse(raw) as Record<string, unknown>;
  } catch {
    return null;
  }
  if (value === null || typeof value !== 'object') return null;
  const assignment = value.assignment as Record<string, unknown> | null | undefined;
  const thread = asThread(value.thread);
  const fix = asFix(slug, value.fix);
  const ended = asEnded(value.ended);
  if (
    !(
      value.version === 1 ||
      ((value.version === 2 || (value.version === 3 && validAnchor(value.target))) &&
        typeof value.publicationId === 'string' &&
        RUN_ID.test(value.publicationId))
    ) ||
    value.slug !== slug ||
    !nonEmpty(value.host) ||
    !count(value.projectId) ||
    !nonEmpty(value.canonicalPath) ||
    !count(value.mrIid) ||
    !nonEmpty(value.mrUrl) ||
    !nonEmpty(value.taskBranch) ||
    assignment === null ||
    typeof assignment !== 'object' ||
    !['teamId', 'channelId', 'instanceId'].every((key) => nonEmpty(assignment[key])) ||
    typeof value.sha !== 'string' ||
    !SHA.test(value.sha) ||
    !Array.isArray(value.published) ||
    !value.published.every((sha) => typeof sha === 'string' && SHA.test(sha)) ||
    !count(value.publishedAtMs) ||
    !count(value.startedAtMs) ||
    !count(value.attempts) ||
    thread === null ||
    fix === undefined ||
    ended === undefined
  )
    return null;
  return {
    version: value.version,
    ...(value.version === 3 ? { target: value.target as ComparisonAnchor } : {}),
    ...(value.version !== 1 ? { publicationId: value.publicationId as string } : {}),
    slug,
    host: value.host as string,
    projectId: value.projectId as number,
    canonicalPath: value.canonicalPath as string,
    mrIid: value.mrIid as number,
    mrUrl: value.mrUrl as string,
    taskBranch: value.taskBranch as string,
    assignment: {
      teamId: assignment.teamId as string,
      channelId: assignment.channelId as string,
      instanceId: assignment.instanceId as string,
    },
    sha: value.sha,
    published: value.published as string[],
    publishedAtMs: value.publishedAtMs as number,
    startedAtMs: value.startedAtMs as number,
    attempts: value.attempts as number,
    fix,
    thread,
    ended,
    ...(value.keepReady === true ? { keepReady: true as const } : {}),
  };
}

/**
 * The workspace's watches by slug; `watch` is null for a file whose bytes
 * aren't one. A read error other than absence throws.
 */
export function listWatches(
  storageDir: string,
  workspaceId: string,
): Array<{ slug: string; watch: CiWatch | null }> {
  let names: string[];
  try {
    names = fs.readdirSync(watchDir(storageDir, workspaceId));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [];
    throw error;
  }
  return names
    .filter((name) => name.endsWith('.json'))
    .map((name) => name.slice(0, -'.json'.length))
    .filter(validSlug)
    .sort()
    .flatMap((slug) => {
      const raw = readRecord(watchFile(storageDir, workspaceId, slug));
      return raw === null ? [] : [{ slug, watch: parseWatch(slug, raw) }];
    });
}

/**
 * The checkouts of the workspace with a watch or pending record, sorted.
 * A directory that can't be listed (other than absent) throws.
 */
export function watchSlugs(storageDir: string, workspaceId: string): string[] {
  let names: string[];
  try {
    names = fs.readdirSync(watchDir(storageDir, workspaceId));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [];
    throw error;
  }
  const slugs = names.flatMap((name) =>
    name.endsWith('.json')
      ? [name.slice(0, -'.json'.length)]
      : name.endsWith('.pending')
        ? [name.slice(0, -'.pending'.length)]
        : [],
  );
  return [...new Set(slugs)].filter(validSlug).sort();
}

/**
 * One checkout's watch: undefined when there is none, null when its bytes
 * aren't one. A read error other than absence throws.
 */
export function readWatch(
  storageDir: string,
  workspaceId: string,
  slug: string,
): CiWatch | null | undefined {
  const raw = readRecord(watchFile(storageDir, workspaceId, slug));
  return raw === null ? undefined : parseWatch(slug, raw);
}

/**
 * One checkout's pending record: undefined when there is none, null when
 * its bytes aren't one. A read error other than absence throws.
 */
export function readPending(
  storageDir: string,
  workspaceId: string,
  slug: string,
): PendingWatch | null | undefined {
  const raw = readRecord(pendingFile(storageDir, workspaceId, slug));
  return raw === null ? undefined : parsePending(slug, raw);
}

/**
 * A record file's bytes, or null when it is gone. Any other read error throws:
 * only bytes that were read and fail validation make a record damaged, so an
 * I/O error never removes a watch.
 */
function readRecord(file: string): string | null {
  try {
    return fs.readFileSync(file, 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw error;
  }
}

/** A parsed pending record, or null when the file isn't one. */
function parsePending(slug: string, raw: string): PendingWatch | null {
  let value: Record<string, unknown>;
  try {
    value = JSON.parse(raw) as Record<string, unknown>;
  } catch {
    return null;
  }
  if (value === null || typeof value !== 'object') return null;
  const thread = asThread(value.thread);
  if (
    !(
      value.version === 1 ||
      ((value.version === 2 || (value.version === 3 && validAnchor(value.target))) &&
        typeof value.publicationId === 'string' &&
        RUN_ID.test(value.publicationId))
    ) ||
    value.slug !== slug ||
    // A run ID is a UUID: another one can't name a publication, and the
    // record goes as damaged before anything reads or logs it.
    typeof value.runId !== 'string' ||
    !RUN_ID.test(value.runId) ||
    !nonEmpty(value.project) ||
    // Nor does a project path with a control character: Postgres rejects a
    // NUL in the receipt's query on every pass.
    CONTROL.test(value.project) ||
    thread === null ||
    typeof value.fixRun !== 'boolean' ||
    !count(value.pushedAtMs)
  )
    return null;
  return {
    version: value.version,
    ...(value.version === 3 ? { target: value.target as ComparisonAnchor } : {}),
    ...(value.version !== 1 ? { publicationId: value.publicationId as string } : {}),
    ...(value.version !== 1 &&
    (value.previousHead === null ||
      (typeof value.previousHead === 'string' && SHA.test(value.previousHead)))
      ? { previousHead: value.previousHead }
      : {}),
    slug,
    runId: value.runId,
    project: value.project,
    thread,
    fixRun: value.fixRun,
    pushedAtMs: value.pushedAtMs,
    ...(value.keepReady === true ? { keepReady: true as const } : {}),
  };
}

/**
 * The workspace's pending records by slug; `pending` is null for a file
 * whose bytes aren't one. A read error other than absence throws.
 */
export function listPending(
  storageDir: string,
  workspaceId: string,
): Array<{ slug: string; pending: PendingWatch | null }> {
  let names: string[];
  try {
    names = fs.readdirSync(watchDir(storageDir, workspaceId));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [];
    throw error;
  }
  return names
    .filter((name) => name.endsWith('.pending'))
    .map((name) => name.slice(0, -'.pending'.length))
    .filter(validSlug)
    .sort()
    .flatMap((slug) => {
      const raw = readRecord(pendingFile(storageDir, workspaceId, slug));
      return raw === null ? [] : [{ slug, pending: parsePending(slug, raw) }];
    });
}

/** Writes a pending record atomically, over an older one of the checkout. */
export function writePending(storageDir: string, workspaceId: string, pending: PendingWatch): void {
  atomicWrite(pendingFile(storageDir, workspaceId, pending.slug), JSON.stringify(pending));
}

/** Removes the checkout's pending record of `runId` (any, without one). */
export function removePending(
  storageDir: string,
  workspaceId: string,
  slug: string,
  runId?: string,
): void {
  if (runId !== undefined) {
    // Only this checkout's record is read.
    const found = readPending(storageDir, workspaceId, slug);
    if (found && found.runId !== runId) return;
  }
  fs.rmSync(pendingFile(storageDir, workspaceId, slug), { force: true });
}

/**
 * Whether the workspace directory holds a watch or pending record written
 * within `maxAgeMs` (by default the last 24 hours): an older one has expired
 * (a watch ends 24 hours after its last publication, which wrote it), also
 * when the poller is off after a rollback to `CODING_PUBLISH=off`. With
 * the poller on, retention passes `WATCH_RETENTION_BACKSTOP_MS`: the poller
 * removes a record once it reported the watch's end or gave up. Any
 * read error other than
 * absence is `unreadable`. Workspace retention and the sweepers' closes keep
 * a workspace in either case.
 */
export function liveWatch(
  workspaceDir: string,
  nowMs: number,
  maxAgeMs = WATCH_MAX_AGE_MS,
): 'live' | 'none' | 'unreadable' {
  const dir = path.join(workspaceDir, 'watch');
  let names: string[];
  try {
    names = fs.readdirSync(dir);
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'ENOENT' ? 'none' : 'unreadable';
  }
  let unreadable = false;
  for (const name of names) {
    // Only a record the poller reads (a valid checkout's `.json` or
    // `.pending`) is kept longer than 24 hours: the poller never removes
    // another name. Any other file (an interrupted write's, say)
    // keeps the workspace for 24 hours.
    const record = name.endsWith('.json') || name.endsWith('.pending');
    const polled =
      record && validSlug(name.slice(0, name.lastIndexOf('.'))) && maxAgeMs > WATCH_MAX_AGE_MS;
    try {
      // The entry's own age: a symbolic link's target doesn't age it.
      const age = nowMs - fs.lstatSync(path.join(dir, name)).mtimeMs;
      // The backstop takes a record only once it is more than its bound old;
      // the 24-hour expiry as before.
      if (polled ? age <= maxAgeMs : age < WATCH_MAX_AGE_MS) return 'live';
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') unreadable = true;
    }
  }
  return unreadable ? 'unreadable' : 'none';
}

/** `liveWatch` as a yes or no: an unreadable record counts as watched. */
export const hasLiveWatch = (workspaceDir: string, nowMs: number): boolean =>
  liveWatch(workspaceDir, nowMs) !== 'none';

/** The workspaces (IDs) that hold at least one watch or pending record. */
export function watchedWorkspaces(storageDir: string): string[] {
  let ids: string[];
  try {
    ids = fs.readdirSync(path.join(storageDir, 'workspaces'));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [];
    throw error;
  }
  return ids
    .filter((id) => /^[a-f0-9]{32,64}$/.test(id))
    .filter((id) => {
      try {
        if (readStops(storageDir, id).outstanding.length) return true;
        return fs
          .readdirSync(watchDir(storageDir, id))
          .some((name) => name.endsWith('.json') || name.endsWith('.pending'));
      } catch (error) {
        // A directory that can't be listed stays in the pass, which logs why
        // its watches wait; only absence leaves it out.
        return (error as NodeJS.ErrnoException).code !== 'ENOENT';
      }
    })
    .sort();
}

/** Writes the watch atomically. */
export function writeWatch(storageDir: string, workspaceId: string, watch: CiWatch): void {
  atomicWrite(watchFile(storageDir, workspaceId, watch.slug), JSON.stringify(watch));
}

export function removeWatch(storageDir: string, workspaceId: string, slug: string): void {
  fs.rmSync(watchFile(storageDir, workspaceId, slug), { force: true });
}

export interface WatchStop {
  sequence: number;
  atMs: number;
  runId: string;
  thread: WatchThread;
  watches: Record<string, string>;
  pending: Record<string, string>;
  close: string[];
  /** The stop cancelled `runId` and its report is that run's notice. */
  cancelled?: boolean;
}

interface Stops {
  sequence: number;
  outstanding: WatchStop[];
}

function stopFile(storageDir: string, workspaceId: string) {
  return path.join(storageDir, 'workspaces', workspaceId, 'stop.json');
}

export function readStops(storageDir: string, workspaceId: string): Stops {
  const raw = readRecord(stopFile(storageDir, workspaceId));
  return raw === null ? { sequence: 0, outstanding: [] } : JSON.parse(raw);
}

export function recordStop(
  storageDir: string,
  workspaceId: string,
  runId: string,
  thread: WatchThread,
  close: string[],
  cancelled = false,
) {
  const state = readStops(storageDir, workspaceId);
  if (state.outstanding.some((stop) => stop.thread.messageTs === thread.messageTs)) return;
  const watches = Object.fromEntries(
    listWatches(storageDir, workspaceId).flatMap(({ slug, watch }) =>
      watch ? [[slug, generation(watch)]] : [],
    ),
  );
  const pending = Object.fromEntries(
    listPending(storageDir, workspaceId).flatMap(({ slug, pending }) =>
      pending ? [[slug, pending.runId]] : [],
    ),
  );
  state.outstanding.push({
    sequence: ++state.sequence,
    atMs: Date.now(),
    runId,
    thread,
    watches,
    pending,
    close,
    cancelled,
  });
  atomicWrite(stopFile(storageDir, workspaceId), JSON.stringify(state));
}

export function finishStop(storageDir: string, workspaceId: string, sequence: number) {
  const state = readStops(storageDir, workspaceId);
  state.outstanding = state.outstanding.filter((stop) => stop.sequence !== sequence);
  atomicWrite(stopFile(storageDir, workspaceId), JSON.stringify(state));
}

export function stopsWatch(stop: WatchStop, watch: CiWatch) {
  return stop.watches[watch.slug] === generation(watch);
}

export function stopsPublication(stop: WatchStop, pending: PendingWatch) {
  return stop.runId === pending.runId || stop.pending[pending.slug] === pending.runId;
}

/** What changes with every publication and every fix: the record's generation. */
function generation(watch: CiWatch): string {
  return [
    watch.publicationId ?? '',
    watch.sha,
    watch.publishedAtMs,
    watch.attempts,
    watch.fix?.eventId ?? '',
    watch.ended?.key ?? '',
  ].join('|');
}

/** Whether two records are the same generation of a watch. */
export function sameGeneration(a: CiWatch, b: CiWatch): boolean {
  return a.slug === b.slug && generation(a) === generation(b);
}

/**
 * Replaces the watch `expected` with `next` (null removes it) only while
 * the file still holds `expected`: a publication since the caller read it
 * (a newer generation) stays. Synchronous, so nothing of this process
 * interleaves between the check and the write. Returns whether it replaced.
 */
export function replaceWatch(
  storageDir: string,
  workspaceId: string,
  expected: CiWatch,
  next: CiWatch | null,
): boolean {
  let raw: string;
  try {
    raw = fs.readFileSync(watchFile(storageDir, workspaceId, expected.slug), 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false;
    throw error;
  }
  const current = parseWatch(expected.slug, raw);
  if (current === null || !sameGeneration(current, expected)) return false;
  if (next === null) removeWatch(storageDir, workspaceId, expected.slug);
  else writeWatch(storageDir, workspaceId, next);
  return true;
}

/**
 * The watch after a confirmed publication of `slug`. A fix run's
 * publication (`fixRun`) continues the watch: the attempts and the fix
 * stay, so the poller sees the fix published. Any other run's publication
 * starts a new watch (attempts 0), also over an existing one: a person
 * asked for this change. A continued watch keeps `keepReady`.
 */
export function watchPublication(
  previous: CiWatch | null,
  publication: {
    target?: ComparisonAnchor;
    publicationId?: string;
    slug: string;
    host: string;
    projectId: number;
    canonicalPath: string;
    mrIid: number;
    mrUrl: string;
    taskBranch: string;
    assignment: PublicationAssignment;
    sha: string;
    thread: WatchThread;
    fixRun: boolean;
    /** When the publication began, before its push. */
    pushedAtMs: number;
    keepReady?: true;
    now: number;
  },
): CiWatch {
  const { slug, host, projectId, canonicalPath, mrIid, mrUrl, taskBranch, assignment, sha } =
    publication;
  if (!SHA.test(sha)) throw new Error('a watch needs the published commit');
  const same =
    previous !== null &&
    previous.projectId === projectId &&
    previous.mrIid === mrIid &&
    previous.host === host;
  const continued = same && publication.fixRun;
  return {
    version: publication.target ? 3 : publication.publicationId ? 2 : 1,
    ...(publication.target ? { target: publication.target } : {}),
    ...(publication.publicationId ? { publicationId: publication.publicationId } : {}),
    slug,
    host,
    projectId,
    canonicalPath,
    mrIid,
    mrUrl,
    taskBranch,
    assignment,
    sha,
    published: [...(same ? previous.published : []), sha]
      .filter((value, index, all) => all.lastIndexOf(value) === index)
      .slice(-MAX_PUBLISHED),
    publishedAtMs: publication.pushedAtMs,
    startedAtMs: continued ? previous.startedAtMs : publication.now,
    attempts: continued ? previous.attempts : 0,
    fix: continued ? previous.fix : null,
    // A fix run is admitted for the requester who asked for the change.
    thread: continued ? previous.thread : publication.thread,
    ended: null,
    // A fix run's publication continues a mention's watch: still ready.
    ...(publication.keepReady || (continued && previous.keepReady)
      ? { keepReady: true as const }
      : {}),
  };
}
