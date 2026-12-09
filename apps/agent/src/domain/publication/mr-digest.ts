/**
 * Comment digests of a task merge request (`CODING_MR_DIGESTS=on`): the
 * requester opts in from the thread, and new GitLab comments come to the
 * thread in batches, one Slack message per batch, without a model call.
 *
 * The state lives in `merge_requests.digest` (null: off). Its cursor is the
 * highest note ID seen and, per note, its `updated_at` and body hash; the
 * merge request's `user_notes_count` and `updated_at` at the last read of
 * its discussions say whether to read them again.
 */
import { createHash } from 'node:crypto';

/** A digest goes once no new comment came for this long… */
export const DIGEST_QUIET_MS = 3 * 60 * 1000;
/** …or at the latest this long after the first comment it holds. */
export const DIGEST_MAX_WAIT_MS = 15 * 60 * 1000;
/** The most digests per merge request and UTC day. */
export const DIGESTS_PER_DAY = 10;
/** Digests end this long after the last digest, or the opt-in without one. */
export const DIGEST_TTL_MS = 7 * 24 * 60 * 60 * 1000;
/** Comments one digest shows; the rest are counted. */
const DIGEST_NOTES_SHOWN = 20;
/** Comments kept pending; later ones are only counted. */
const PENDING_KEPT = 50;
/** Notes and resolved discussions the cursor remembers (the highest IDs). */
const NOTES_KEPT = 2000;
const RESOLVED_KEPT = 500;
/** Characters of a comment's text in a digest. */
const BODY_CHARS = 280;
/** Characters of a diff comment's path in a digest. */
const PATH_CHARS = 200;
/** The longest digest text, within Slack's 12 000 characters of Markdown. */
export const DIGEST_CHARS = 10_000;

/** One comment a digest will show. */
export interface PendingNote {
  noteId: number;
  discussionId: string;
  kind: 'new' | 'edited' | 'reopened';
  author: string;
  body: string;
  path?: string;
  line?: number;
  /** When it came (GitLab's time, never later than when it was read), ISO. */
  at: string;
}

export interface MrDigestState {
  v: 1;
  /** The opt-in, ISO: notes created before it are not new. */
  optedInAt: string;
  /** The last digest, or the opt-in: the TTL counts from it. ISO. */
  since: string;
  /** The merge request's comment count and `updated_at` at the last discussion read. */
  seen: { notes: number | null; updatedAt: string | null } | null;
  maxNoteId: number;
  /** Per note ID: its `updated_at` and body hash. */
  notes: Record<string, [string, string]>;
  /** Discussions seen resolved: a later unresolved one was reopened. */
  resolved: string[];
  pending: PendingNote[];
  /** Comments past `PENDING_KEPT`, counted only. */
  more: number;
  /** UTC day (`YYYY-MM-DD`) and digests sent on it. */
  day: string;
  sentToday: number;
  /** Digests sent: the next one's key. */
  sequence: number;
}

/** A discussion note as GitLab answers it (the fields the digest reads). */
export interface DiscussionNote {
  id: number;
  body: string;
  system: boolean;
  /** Not for everyone who sees the merge request; GitLab sends both names with every note. */
  internal?: boolean;
  confidential?: boolean;
  author: { id: number; username: string };
  created_at?: string;
  updated_at?: string;
  resolvable?: boolean;
  resolved?: boolean;
  position?: { new_path?: string; new_line?: number; old_path?: string; old_line?: number };
}

export interface Discussion {
  id: string;
  notes: DiscussionNote[];
}

const hash = (text: string) => createHash('sha256').update(text).digest('hex').slice(0, 32);
const iso = (ms: number) => new Date(ms).toISOString();
const utcDay = (ms: number) => iso(ms).slice(0, 10);
const positive = (value: unknown): value is number =>
  typeof value === 'number' && Number.isSafeInteger(value) && value > 0;

/** A new state at the opt-in. */
export function optedIn(now: number): MrDigestState {
  return {
    v: 1,
    optedInAt: iso(now),
    since: iso(now),
    seen: null,
    maxNoteId: 0,
    notes: {},
    resolved: [],
    pending: [],
    more: 0,
    day: utcDay(now),
    sentToday: 0,
    sequence: 0,
  };
}

/** A stored state, or null when the value is none (off) or not one this image reads. */
export function digestState(value: unknown): MrDigestState | null {
  const state = value as Partial<MrDigestState> | null;
  if (
    state === null ||
    typeof state !== 'object' ||
    state.v !== 1 ||
    typeof state.optedInAt !== 'string' ||
    typeof state.since !== 'string' ||
    !Number.isSafeInteger(state.maxNoteId) ||
    typeof state.notes !== 'object' ||
    state.notes === null ||
    !Array.isArray(state.resolved) ||
    !Array.isArray(state.pending) ||
    !Number.isSafeInteger(state.sequence)
  )
    return null;
  return state as MrDigestState;
}

/** Whether the merge request's comments changed since the last discussion read. */
export function commentsChanged(
  state: MrDigestState,
  mr: { notes: number | null; updatedAt: string | null },
): boolean {
  return (
    state.seen === null || state.seen.notes !== mr.notes || state.seen.updatedAt !== mr.updatedAt
  );
}

const resolvedNow = (discussion: Discussion) => {
  const resolvable = discussion.notes.filter((note) => note.resolvable === true);
  return resolvable.length > 0 && resolvable.every((note) => note.resolved === true);
};

/** A GitLab time, never later than `now`; `now` when it is none. */
function when(value: string | undefined, now: number): string {
  const ms = value === undefined ? NaN : Date.parse(value);
  return iso(Number.isFinite(ms) ? Math.min(ms, now) : now);
}

/** A diff comment's path and line, both of the same side: a removed line has only the old one. */
function place({ position }: DiscussionNote): Pick<PendingNote, 'path' | 'line'> {
  const [path, line] = positive(position?.new_line)
    ? [position.new_path, position.new_line]
    : positive(position?.old_line)
      ? [position.old_path, position.old_line]
      : [position?.new_path || position?.old_path];
  return path ? { path, ...(line ? { line } : {}) } : {};
}

/**
 * The state after a read of the merge request's discussions. Skipped: system
 * notes, internal ones, the token user's own (`ownUserId`), the ones a mention
 * handles (`mention`), and notes of a discussion already resolved when they
 * are first seen. A pending comment takes its current text and place, and goes
 * when it was deleted or is one to skip now; with `partial` (a discussion was left
 * out of the read) the ones of a discussion not read stay as they are. An
 * edit counts only when its body changed; a discussion resolved before and
 * unresolved now was reopened and counts as new, with its last comment that
 * is not skipped. Notes created before the opt-in are never new.
 */
export function observe(
  state: MrDigestState,
  discussions: Discussion[],
  context: {
    now: number;
    ownUserId: number;
    mention(note: DiscussionNote): boolean;
    mr: { notes: number | null; updatedAt: string | null };
    partial: boolean;
  },
): MrDigestState {
  const { now } = context;
  const skipped = (note: DiscussionNote) =>
    note.system ||
    note.internal === true ||
    note.confidential === true ||
    note.author.id === context.ownUserId ||
    context.mention(note);
  const readIds = new Set(discussions.map((discussion) => discussion.id));
  const readNotes = new Map(
    discussions.flatMap((discussion) => discussion.notes.map((note) => [note.id, note] as const)),
  );
  const notes = { ...state.notes };
  const resolved = new Set(state.resolved);
  const pending = state.pending.flatMap((held) => {
    const note = readNotes.get(held.noteId);
    if (note)
      return skipped(note)
        ? []
        : [{ ...held, body: note.body, path: undefined, line: undefined, ...place(note) }];
    return context.partial && !readIds.has(held.discussionId) ? [held] : [];
  });
  let more = state.more;
  let maxNoteId = state.maxNoteId;
  const optedInMs = Date.parse(state.optedInAt);
  const add = (entry: PendingNote) => {
    const at = pending.findIndex(
      (held) => held.noteId === entry.noteId && held.discussionId === entry.discussionId,
    );
    const held = pending[at];
    // Its time stays: changes to a waiting comment never put off its digest.
    if (held)
      pending[at] = { ...entry, kind: held.kind === 'new' ? 'new' : entry.kind, at: held.at };
    else if (pending.length < PENDING_KEPT) pending.push(entry);
    else more++;
  };
  for (const discussion of discussions) {
    const isResolved = resolvedNow(discussion);
    const human = discussion.notes.filter((note) => !note.system);
    for (const note of human) {
      const known = notes[String(note.id)];
      const bodyHash = hash(note.body);
      const updated = note.updated_at ?? note.created_at ?? '';
      if (known === undefined) {
        if (note.id <= state.maxNoteId) continue;
        notes[String(note.id)] = [updated, bodyHash];
        maxNoteId = Math.max(maxNoteId, note.id);
        const created = Date.parse(note.created_at ?? '');
        // Also after the first read: it may have left out a discussion.
        const old = created <= optedInMs;
        if (old || isResolved || skipped(note)) continue;
        add({
          noteId: note.id,
          discussionId: discussion.id,
          kind: 'new',
          author: note.author.username,
          body: note.body,
          ...place(note),
          at: when(note.created_at, now),
        });
        continue;
      }
      notes[String(note.id)] = [updated, bodyHash];
      if (known[1] === bodyHash || isResolved || skipped(note)) continue;
      add({
        noteId: note.id,
        discussionId: discussion.id,
        kind: 'edited',
        author: note.author.username,
        body: note.body,
        ...place(note),
        at: when(note.updated_at, now),
      });
    }
    if (isResolved) resolved.add(discussion.id);
    else if (resolved.delete(discussion.id)) {
      const last = human.filter((note) => !skipped(note)).at(-1);
      if (last)
        add({
          noteId: last.id,
          discussionId: discussion.id,
          kind: 'reopened',
          author: last.author.username,
          body: last.body,
          ...place(last),
          at: iso(now),
        });
    }
  }
  const kept = Object.keys(notes)
    .map(Number)
    .sort((a, b) => b - a)
    .slice(0, NOTES_KEPT);
  return {
    ...state,
    seen: { ...context.mr },
    maxNoteId,
    notes: Object.fromEntries(kept.map((id) => [String(id), notes[String(id)]!])),
    resolved: [...resolved].slice(-RESOLVED_KEPT),
    pending,
    more,
  };
}

/** Why a digest ends now, or null. */
export function digestEnd(
  state: MrDigestState,
  mr: { status: string },
  now: number,
): 'merged' | 'closed' | 'expired' | null {
  if (mr.status === 'merged' || mr.status === 'closed') return mr.status;
  return now - Date.parse(state.since) >= DIGEST_TTL_MS ? 'expired' : null;
}

/**
 * Whether a digest goes now: comments are pending, none came for
 * `DIGEST_QUIET_MS` or the first came `DIGEST_MAX_WAIT_MS` ago, and the day
 * has room for one more.
 */
export function digestDue(state: MrDigestState, now: number): boolean {
  if (state.pending.length === 0) return false;
  if (state.day === utcDay(now) && state.sentToday >= DIGESTS_PER_DAY) return false;
  const times = state.pending.map((entry) => Date.parse(entry.at));
  return (
    now - Math.max(...times) >= DIGEST_QUIET_MS || now - Math.min(...times) >= DIGEST_MAX_WAIT_MS
  );
}

/** The state after a digest of `sent` went: those leave the pending ones. */
export function digestSent(state: MrDigestState, sent: PendingNote[], now: number): MrDigestState {
  const gone = new Set(sent.map((entry) => `${entry.discussionId}:${entry.noteId}`));
  const today = utcDay(now);
  return {
    ...state,
    since: iso(now),
    pending: state.pending.filter((entry) => !gone.has(`${entry.discussionId}:${entry.noteId}`)),
    more: 0,
    day: today,
    sentToday: (state.day === today ? state.sentToday : 0) + 1,
    sequence: state.sequence + 1,
  };
}

/** Slack's control characters as text: `&`, `<` and `>` escaped. */
export function literal(value: string): string {
  return value.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;');
}

/**
 * Text from a comment as literal text of a thread notice, which Slack renders
 * as Markdown: also no `[label](url)`, so no link hides its address.
 */
const plain = (value: string) => literal(value.replace(/[\\`*_~[\]]/g, '\\$&'));

/** At most `chars` characters of `value`, on one line. */
function oneLine(value: string, chars: number): string {
  const line = value.replace(/\s+/g, ' ').trim();
  return line.length <= chars ? line : `${line.slice(0, chars - 1)}…`;
}

const LABEL = { new: '', edited: ' (edited)', reopened: ' (reopened)' } as const;

/**
 * The digest of `pending` (and `more` counted ones), grouped by discussion:
 * as many whole comments as fit, the rest counted.
 */
export function digestText(
  mr: { mrIid: number; mrUrl: string },
  pending: PendingNote[],
  more = 0,
): string {
  for (let shown = Math.min(pending.length, DIGEST_NOTES_SHOWN); ; shown--) {
    const text = digestOf(mr, pending.slice(0, shown), pending.length - shown + more);
    if (text.length <= DIGEST_CHARS || shown === 0) return text;
  }
}

function digestOf(mr: { mrIid: number; mrUrl: string }, shown: PendingNote[], rest: number) {
  const groups = new Map<string, PendingNote[]>();
  for (const entry of shown)
    groups.set(entry.discussionId, [...(groups.get(entry.discussionId) ?? []), entry]);
  const url = literal(mr.mrUrl);
  const lines = [`New comments on task merge request !${mr.mrIid} (${url}):`];
  for (const entries of groups.values()) {
    const first = entries[0]!;
    const where = first.path
      ? `\`${literal(oneLine(first.path.replaceAll('`', ''), PATH_CHARS))}${first.line ? `:${first.line}` : ''}\``
      : 'Comment';
    lines.push('', `${where}: ${url}#note_${first.noteId}`);
    for (const entry of entries)
      lines.push(
        `- @${plain(entry.author)}${LABEL[entry.kind]}: ${plain(oneLine(entry.body, BODY_CHARS))}`,
      );
  }
  if (rest > 0)
    lines.push('', `…and ${rest} more ${rest === 1 ? 'comment' : 'comments'} on GitLab.`);
  return lines.join('\n');
}

const ENDED = {
  merged: 'it was merged',
  closed: 'it was closed',
  expired: 'no digest for 7 days',
  unassigned: 'this channel no longer has its GitLab assignment',
} as const;

/** The one note when digests end by themselves. */
export function digestEndedText(
  mr: { mrIid: number; mrUrl: string },
  reason: keyof typeof ENDED,
): string {
  return `Comment digests of task merge request !${mr.mrIid} (${literal(mr.mrUrl)}) stopped: ${ENDED[reason]}.`;
}

/** The fixed answers to the opt-in phrases. */
export const DIGEST_REPLIES = {
  watching: (mrIid: number) =>
    `Comment digests are on for task merge request !${mrIid}: new GitLab comments come to this thread in batches. Mention me with \`stop watching !${mrIid}\` to end them.`,
  stopped: 'Your comment digests in this thread are off.',
  stoppedOne: (mrIid: number) => `Comment digests are off for task merge request !${mrIid}.`,
  noMergeRequest: (mrIid: number) => `This thread has no open task merge request !${mrIid}.`,
  ambiguous: (mrIid: number, mrUrls: string[]) =>
    `This thread has more than one open task merge request !${mrIid}: ${mrUrls.map(literal).join(', ')}. I can't tell which one you mean, so comment digests were not changed.`,
  noneOn: 'No task merge request in this thread has comment digests on.',
  notRequester: 'Only the person who asked for this task can turn comment digests on or off.',
} as const;
