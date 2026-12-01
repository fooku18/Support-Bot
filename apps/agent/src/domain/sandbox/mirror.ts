/**
 * The mirror of one sandbox checkout (plan "Architecture", "Agent storage"):
 * the agent's own copy of the files git doesn't ignore in the sandbox's
 * working copy, `workspaces/<id>/checkouts/<slug>` (a clone with its `.git`,
 * which the mirror never touches). It is authoritative: a resume uploads it,
 * and publication commits it.
 *
 * The daemon answers a checkout's changes relative to its last upload, not
 * to the last sync, so a file the sandbox put back (`git checkout -- f`)
 * drops out of the change set. The mirror therefore keeps the base: every
 * path a batch touched since the last upload, with what it held at that
 * upload (the content of a regular file in `base/<sha256>`). A batch's
 * target is the base with the change set on top.
 *
 * A batch is applied as one unit with a rollback journal in
 * `workspaces/<id>/mirror/<slug>/`:
 *
 *   state.json     the last accepted digest, the touched paths with their
 *                  base, the id of the last committed batch
 *   base/<sha256>  base content of touched regular files
 *   batch/         the batch in flight: new/<n> staged content, old/<n> the
 *                  entries it replaced, journal.json its operations
 *
 * Everything is validated and staged before the first mirror path changes;
 * the journal is written next; then the replaced entries move aside and the
 * new ones into place. The mirror's digest (the candidate manifest, which
 * also resolves every link) must then equal the daemon's digest of the
 * checkout; only then is `state.json` replaced (the commit point). Any
 * failure, and a crash at any step (`recover`, on the next use), rolls the
 * mirror back to the last accepted state. Every path is untrusted input:
 * normalized, never `.git`, resolved through `resolveWithin`, written only
 * below real directories, and every link must resolve inside the checkout.
 */
import { createHash, randomBytes } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import {
  ensureRealParents,
  fsTreeLookup,
  linkOutsideMessage,
  resolveTreeLink,
  validateRelativePath,
  validateWorkChanges,
  type RegularMode,
  type TreeLookup,
  type TreeNode,
  type WorkChanges,
} from '../../../../tree-transfer/src/transfer.js';
import { SANDBOX_CHANGE_BOUNDS, SANDBOX_TREE_POLICY } from '../../../../sandbox/src/protocol.js';
import { checkoutDigest } from '../publication/checkouts.js';
import { resolveWithin } from '../publication/guard.js';

const STATE_VERSION = 1;

/** What a path held at the last upload; null: nothing. */
type BaseEntry =
  { kind: 'file'; mode: RegularMode; sha256: string } | { kind: 'symlink'; target: string } | null;

interface MirrorState {
  version: typeof STATE_VERSION;
  /** The digest of the last accepted mirror; null: no upload base (the next start uploads). */
  digest: string | null;
  /** Paths batches touched since the last upload, with their base (sorted). */
  touched: Array<[string, BaseEntry]>;
  /** The last committed batch. */
  batch: string | null;
}

/** What a batch puts at a path; null: nothing. */
type Target =
  | null
  | { kind: 'symlink'; target: string }
  | { kind: 'file'; mode: RegularMode; sha256: string; content: () => Buffer };

/** What the mirror holds at a path now, as git would see it (never through a link). */
type Current =
  | null
  | { kind: 'dir' }
  | { kind: 'symlink'; target: string }
  | { kind: 'file'; mode: RegularMode; sha256: string; content: Buffer };

interface JournalOp {
  path: string;
  before: 'file' | 'symlink' | 'dir' | 'absent';
}

interface Journal {
  id: string;
  ops: JournalOp[];
}

export type MirrorRefusalKind = 'incomplete' | 'invalid' | 'mismatch' | 'base';

/** A change set the mirror did not apply; the mirror is the last accepted one. */
export class MirrorRefusal extends Error {
  constructor(
    readonly kind: MirrorRefusalKind,
    message: string,
  ) {
    super(message);
    this.name = 'MirrorRefusal';
  }
}

const DIR: TreeNode = { type: 'dir' };
const FILE: TreeNode = { type: 'file' };

const sha256 = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex');
const depth = (entryPath: string) => entryPath.split('/').length;
const shown = (value: string) => value.slice(0, 200);

function lstatIfPresent(target: string): fs.Stats | null {
  try {
    return fs.lstatSync(target);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw err;
  }
}

/** Writes a file and flushes it before it counts. */
function writeDurable(file: string, content: Buffer | string, mode = 0o644): void {
  const fd = fs.openSync(file, 'w', mode);
  try {
    fs.writeFileSync(fd, content);
    fs.fchmodSync(fd, mode);
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
}

/** Replaces `file` atomically (a flushed temporary file renamed over it). */
function replaceDurable(file: string, content: string): void {
  const temp = `${file}.${randomBytes(4).toString('hex')}.writing`;
  writeDurable(temp, content, 0o600);
  fs.renameSync(temp, file);
}

export class CheckoutMirror {
  constructor(
    private readonly options: {
      slug: string;
      /** The mirror checkout, `workspaces/<id>/checkouts/<slug>`. */
      dir: string;
      /** Its state, `workspaces/<id>/mirror/<slug>`. */
      stateDir: string;
      /** Called before each change to the mirror (tests simulate a crash there). */
      onStep?: (step: number) => void;
    },
  ) {}

  private get batchDir() {
    return path.join(this.options.stateDir, 'batch');
  }

  private get baseDir() {
    return path.join(this.options.stateDir, 'base');
  }

  private get stateFile() {
    return path.join(this.options.stateDir, 'state.json');
  }

  /** The stored state; a missing or unreadable one has no upload base. */
  private load(): MirrorState {
    try {
      const parsed = JSON.parse(fs.readFileSync(this.stateFile, 'utf8')) as MirrorState;
      if (parsed.version === STATE_VERSION && Array.isArray(parsed.touched)) return parsed;
    } catch {
      // Treated as no base: the next start uploads the mirror again.
    }
    return { version: STATE_VERSION, digest: null, touched: [], batch: null };
  }

  private save(state: MirrorState): void {
    fs.mkdirSync(this.options.stateDir, { recursive: true });
    replaceDurable(this.stateFile, JSON.stringify(state));
  }

  /** The digest of the last accepted mirror; null without an upload base. */
  acceptedDigest(): string | null {
    this.recover();
    return this.load().digest;
  }

  /** The tree digest of the mirror as it is on disk. */
  async digest(): Promise<string> {
    this.recover();
    return checkoutDigest(this.options.dir, SANDBOX_TREE_POLICY);
  }

  /**
   * Before an upload of the mirror: no base until `rebaseline`, so an
   * interrupted upload is uploaded again by the next start.
   */
  invalidate(): void {
    this.recover();
    this.save({ version: STATE_VERSION, digest: null, touched: [], batch: null });
    fs.rmSync(this.baseDir, { recursive: true, force: true });
  }

  /** After an upload of the mirror: it is the sandbox's new base. */
  rebaseline(digest: string): void {
    this.recover();
    this.save({ version: STATE_VERSION, digest, touched: [], batch: null });
    fs.rmSync(this.baseDir, { recursive: true, force: true });
  }

  /**
   * Finishes an interrupted batch: one whose state was committed only loses
   * its leftovers; any other is rolled back from its journal, so the mirror
   * is the last accepted one.
   */
  recover(): void {
    if (lstatIfPresent(this.batchDir) === null) return;
    let journal: Journal | null;
    try {
      journal = JSON.parse(
        fs.readFileSync(path.join(this.batchDir, 'journal.json'), 'utf8'),
      ) as Journal;
    } catch {
      journal = null; // Not written: the mirror was not changed yet.
    }
    if (journal !== null && this.load().batch !== journal.id) this.rollBack(journal);
    fs.rmSync(this.batchDir, { recursive: true, force: true });
  }

  private rollBack(journal: Journal): void {
    const backup = (index: number) => path.join(this.batchDir, 'old', String(index));
    const indexed = journal.ops.map((op, index) => ({ op, index }));
    const deepest = [...indexed].sort((a, b) => depth(b.op.path) - depth(a.op.path));
    // What the batch put in place goes first, deepest first …
    for (const { op, index } of deepest) {
      if (op.before === 'absent' || lstatIfPresent(backup(index)) !== null) this.removeAt(op.path);
    }
    // … then the replaced entries come back, parents first.
    for (const { op, index } of deepest.reverse()) {
      if (lstatIfPresent(backup(index)) === null) continue;
      ensureRealParents(this.options.dir, op.path);
      fs.renameSync(backup(index), path.join(this.options.dir, op.path));
    }
  }

  /** Whether every parent of `entryPath` below the checkout is a real directory. */
  private realParents(entryPath: string): boolean {
    let current = this.options.dir;
    for (const part of entryPath.split('/').slice(0, -1)) {
      current = path.join(current, part);
      if (lstatIfPresent(current)?.isDirectory() !== true) return false;
    }
    return true;
  }

  /** Removes the entry at `entryPath` (a directory with its content), never through a link. */
  private removeAt(entryPath: string): void {
    if (!this.realParents(entryPath)) return;
    const target = path.join(this.options.dir, entryPath);
    const stat = lstatIfPresent(target);
    if (stat === null) return;
    if (stat.isDirectory()) fs.rmSync(target, { recursive: true, force: true });
    else fs.unlinkSync(target);
  }

  private current(entryPath: string): Current {
    if (!this.realParents(entryPath)) return null;
    const target = path.join(this.options.dir, entryPath);
    const stat = lstatIfPresent(target);
    if (stat === null) return null;
    if (stat.isDirectory()) return { kind: 'dir' };
    if (stat.isSymbolicLink()) return { kind: 'symlink', target: fs.readlinkSync(target, 'utf8') };
    const fd = fs.openSync(target, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
    try {
      const content = fs.readFileSync(fd);
      const mode = (fs.fstatSync(fd).mode & 0o111) !== 0 ? '100755' : '100644';
      return { kind: 'file', mode, sha256: sha256(content), content };
    } finally {
      fs.closeSync(fd);
    }
  }

  private baseTarget(entryPath: string, base: BaseEntry): Target {
    if (base === null) return null;
    if (base.kind === 'symlink') return { kind: 'symlink', target: base.target };
    const blob = path.join(this.baseDir, base.sha256);
    return {
      kind: 'file',
      mode: base.mode,
      sha256: base.sha256,
      content: () => {
        let content: Buffer;
        try {
          content = fs.readFileSync(blob);
        } catch {
          content = Buffer.alloc(0);
        }
        if (sha256(content) !== base.sha256)
          throw new MirrorRefusal(
            'base',
            `the mirror lost its copy of ${shown(entryPath)} as last uploaded to the sandbox; the sandbox's working copy will be replaced by the mirror at its next start`,
          );
        return content;
      },
    };
  }

  /**
   * Refuses a path a change set names unless it is normalized, outside
   * `.git` and inside the checkout through the mirror's links.
   */
  private checkPath(entryPath: string): void {
    try {
      if (validateRelativePath(entryPath) !== entryPath) throw new Error('not normalized');
      resolveWithin(this.options.dir, entryPath);
    } catch (err) {
      throw this.invalid(`${(err as Error).message} (${shown(entryPath)})`);
    }
  }

  private invalid(reason: string): MirrorRefusal {
    return new MirrorRefusal(
      'invalid',
      `The sandbox's changes to ${this.options.slug} were not mirrored: ${reason}. Nothing was applied; the mirror keeps its last accepted state. Undo that change in the sandbox (for example remove a link that points outside the checkout) and run the step again.`,
    );
  }

  /**
   * Refuses a target tree in which a written path sits below a file or a
   * link, or a link of the batch leaves the checkout or enters `.git`.
   */
  private checkTargets(targets: Map<string, Target>): void {
    const onDisk = fsTreeLookup(fs.realpathSync(this.options.dir));
    const implied = new Set<string>();
    for (const [entryPath, target] of targets) {
      if (target === null) continue;
      const parts = entryPath.split('/');
      for (let i = 1; i < parts.length; i += 1) implied.add(parts.slice(0, i).join('/'));
    }
    for (const dir of implied) {
      const target = targets.get(dir);
      if (target !== undefined && target !== null)
        throw this.invalid(`${shown(dir)} would be both a file and a directory`);
      if (target === undefined) {
        const node = onDisk(dir.split('/'));
        if (node !== null && node.type !== 'dir')
          throw this.invalid(`${shown(dir)} is a ${node.type} in the mirror, not a directory`);
      }
    }
    const lookup: TreeLookup = (components) => {
      for (let i = 1; i <= components.length; i += 1) {
        const key = components.slice(0, i).join('/');
        if (!targets.has(key)) continue;
        if (i < components.length) return null;
        const target = targets.get(key) ?? null;
        if (target === null) return null;
        return target.kind === 'symlink' ? { type: 'symlink', target: target.target } : FILE;
      }
      if (components.length === 0 || implied.has(components.join('/'))) return DIR;
      return onDisk(components);
    };
    for (const [entryPath, target] of targets) {
      if (target?.kind === 'symlink' && !resolveTreeLink(lookup, entryPath).ok)
        throw this.invalid(linkOutsideMessage(entryPath));
    }
  }

  /**
   * Applies one change set of the daemon (`GET /v1/checkouts/<slug>/changes`)
   * and accepts it only when the mirror's digest then equals
   * `daemonDigest`; answers the new digest and how many paths changed.
   * Throws `MirrorRefusal` with the mirror as it was before.
   */
  async apply(raw: unknown, daemonDigest: string): Promise<{ digest: string; changed: number }> {
    this.recover();
    const { slug } = this.options;
    const state = this.load();
    if (state.digest === null)
      throw new MirrorRefusal(
        'base',
        `the mirror of ${slug} has no upload base; the sandbox's working copy will be replaced by the mirror at its next start`,
      );
    let changes: WorkChanges;
    try {
      changes = validateWorkChanges(raw, SANDBOX_CHANGE_BOUNDS);
    } catch (err) {
      throw this.invalid((err as Error).message);
    }
    if (!changes.complete) {
      const omitted =
        changes.omitted.length > 0 ? ` (${changes.omitted.slice(0, 10).join(', ')})` : '';
      throw new MirrorRefusal(
        'incomplete',
        `The sandbox's changes to ${slug} were not mirrored: ${changes.reason ?? 'the change set is incomplete'}${omitted}. Nothing was applied; the mirror keeps its last accepted state, and publication uses the mirror. Make the change set smaller or readable (add build output to .gitignore, remove large generated files) and run the step again; changes the mirror never accepted are replaced by the mirror when the sandbox starts again.`,
      );
    }
    const touched = new Map(state.touched);
    const targets = new Map<string, Target>();
    for (const [entryPath, base] of touched)
      targets.set(entryPath, this.baseTarget(entryPath, base));
    for (const entryPath of changes.deleted) targets.set(entryPath, null);
    for (const entry of changes.files) {
      if (entry.kind === 'symlink') {
        targets.set(entry.path, { kind: 'symlink', target: entry.target });
        continue;
      }
      const content = Buffer.from(entry.contentB64, 'base64');
      targets.set(entry.path, {
        kind: 'file',
        mode: entry.mode,
        sha256: sha256(content),
        content: () => content,
      });
    }
    for (const entryPath of targets.keys()) this.checkPath(entryPath);
    this.checkTargets(targets);

    // The plan: the paths whose mirror entry differs from the target, and
    // the base of every path this batch touches first.
    const ops: Array<JournalOp & { target: Target }> = [];
    const firstTouched = new Map<string, { base: BaseEntry; content: Buffer | null }>();
    for (const [entryPath, target] of targets) {
      const current = this.current(entryPath);
      if (!touched.has(entryPath)) {
        firstTouched.set(
          entryPath,
          current?.kind === 'file'
            ? {
                base: { kind: 'file', mode: current.mode, sha256: current.sha256 },
                content: current.content,
              }
            : current?.kind === 'symlink'
              ? { base: { kind: 'symlink', target: current.target }, content: null }
              : { base: null, content: null },
        );
      }
      const same =
        target === null
          ? current === null || current.kind === 'dir'
          : target.kind === 'symlink'
            ? current?.kind === 'symlink' && current.target === target.target
            : current?.kind === 'file' &&
              current.mode === target.mode &&
              current.sha256 === target.sha256;
      if (same) continue;
      ops.push({
        path: entryPath,
        before: current === null ? 'absent' : current.kind,
        target,
      });
    }

    for (const [entryPath, touch] of firstTouched) touched.set(entryPath, touch.base);
    const accepted: MirrorState = {
      version: STATE_VERSION,
      digest: daemonDigest,
      touched: [...touched].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)),
      batch: null,
    };
    if (ops.length === 0) {
      const digest = await this.verifiedDigest(daemonDigest);
      this.saveBases(firstTouched);
      this.save(accepted);
      return { digest, changed: 0 };
    }

    // Stage: new content and the bases, before anything in the mirror changes.
    const journal: Journal = {
      id: randomBytes(8).toString('hex'),
      ops: ops.map(({ path: entryPath, before }) => ({ path: entryPath, before })),
    };
    let step = 0;
    const onStep = () => this.options.onStep?.(++step);
    try {
      fs.mkdirSync(path.join(this.batchDir, 'new'), { recursive: true });
      fs.mkdirSync(path.join(this.batchDir, 'old'), { recursive: true });
      this.saveBases(firstTouched);
      ops.forEach((op, index) => {
        if (op.target?.kind === 'file')
          writeDurable(
            path.join(this.batchDir, 'new', String(index)),
            op.target.content(),
            op.target.mode === '100755' ? 0o755 : 0o644,
          );
      });
      // From here on the mirror changes: the journal says how to undo it.
      writeDurable(path.join(this.batchDir, 'journal.json'), JSON.stringify(journal));
      const indexed = ops.map((op, index) => ({ op, index }));
      // The replaced entries move aside, deepest first …
      for (const { op, index } of [...indexed].sort(
        (a, b) => depth(b.op.path) - depth(a.op.path),
      )) {
        if (op.before === 'absent') continue;
        onStep();
        fs.renameSync(
          path.join(this.options.dir, op.path),
          path.join(this.batchDir, 'old', String(index)),
        );
      }
      // … then files go into place, parents first, and links last: nothing
      // is ever written below or through a link.
      const placed = indexed
        .filter(({ op }) => op.target !== null)
        .sort(
          (a, b) =>
            Number(a.op.target?.kind === 'symlink') - Number(b.op.target?.kind === 'symlink') ||
            depth(a.op.path) - depth(b.op.path),
        );
      for (const { op, index } of placed) {
        onStep();
        ensureRealParents(this.options.dir, op.path);
        const destination = path.join(this.options.dir, op.path);
        if (op.target?.kind === 'symlink') fs.symlinkSync(op.target.target, destination);
        else fs.renameSync(path.join(this.batchDir, 'new', String(index)), destination);
      }
      onStep();
      const digest = await this.verifiedDigest(daemonDigest);
      // The commit point: from here on `recover` keeps this batch.
      this.save({ ...accepted, batch: journal.id });
      try {
        fs.rmSync(this.batchDir, { recursive: true, force: true });
      } catch {
        // Leftovers of a committed batch: the next `recover` removes them.
      }
      return { digest, changed: ops.length };
    } catch (err) {
      this.recover();
      if (err instanceof MirrorRefusal) throw err;
      throw this.invalid((err as Error).message);
    }
  }

  /** The mirror's digest, which must equal the daemon's. */
  private async verifiedDigest(daemonDigest: string): Promise<string> {
    let digest: string;
    try {
      digest = await checkoutDigest(this.options.dir, SANDBOX_TREE_POLICY);
    } catch (err) {
      throw this.invalid((err as Error).message);
    }
    if (digest !== daemonDigest)
      throw new MirrorRefusal(
        'mismatch',
        `The mirror of ${this.options.slug} did not match the sandbox after applying its changes (files changed while they were read, for example by a running process that writes files git tracks). Nothing was applied; the mirror keeps its last accepted state. Stop processes that write tracked files and run the step again.`,
      );
    return digest;
  }

  /** Keeps the base content of regular files touched for the first time. */
  private saveBases(touches: Map<string, { base: BaseEntry; content: Buffer | null }>): void {
    for (const { base, content } of touches.values()) {
      if (base?.kind !== 'file' || content === null) continue;
      const blob = path.join(this.baseDir, base.sha256);
      if (lstatIfPresent(blob) !== null) continue;
      fs.mkdirSync(this.baseDir, { recursive: true });
      const temp = `${blob}.${randomBytes(4).toString('hex')}.writing`;
      writeDurable(temp, content, 0o600);
      fs.renameSync(temp, blob);
    }
  }
}
