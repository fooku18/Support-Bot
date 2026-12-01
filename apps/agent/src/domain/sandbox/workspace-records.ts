/**
 * The record files of a thread workspace that sandbox mode has used: a
 * missing one never reads as "none" there (review finding B2-R3-02).
 *
 * - **Created empty, up front.** Every sandbox-mode run initializes the
 *   workspace when it starts (`createSandboxBinding`), and a session again
 *   before its first acquire: while the workspace is not established, each
 *   record file is created empty and create-only (`checkouts.json`: no
 *   checkouts, `git-deps.json`: no git dependencies, `sandbox-session.json`:
 *   no session state). So they exist before any clone, plan confirmation,
 *   acquire or `provide_git_dependency`, and everything else sandbox mode
 *   writes comes after them.
 * - **Established** means that sandbox mode has done something in the
 *   workspace: a `plan.json` (a confirmation, readable or not), the mirror's
 *   state `mirror/` (the claim and each checkout's upload base), the
 *   provider's lease record `sandbox.json`, or a record in `checkouts.json`
 *   or `git-deps.json`. The empty files are no signal of their own, so an
 *   initialization interrupted half way is finished by the next one.
 * - **Missing on an established workspace** is an integrity failure: the
 *   access check of each run and the session's start refuse the workspace
 *   (`missingSandboxRecords`), and the readers of `checkouts.json` and
 *   `git-deps.json` throw instead of answering an empty list.
 *
 * Explore mode keeps its own checkouts below `explore/`, where none of these
 * signals exist, so it never counts as established.
 *
 * Not detectable here: every local file of a workspace lost while its
 * sandbox's claim survives holding a git dependency but no checkout (the
 * daemon reports checkouts, which the session compares with the records,
 * but not dependencies). The provider reaps a claim whose lease record is
 * gone at its next start.
 */
import fs from 'node:fs';
import path from 'node:path';
import type { WorkspacePaths } from '../../infrastructure/storage/workspace-paths.js';

/** The record files every established sandbox workspace has. */
export const SANDBOX_RECORD_FILES = ['checkouts.json', 'git-deps.json', 'sandbox-session.json'];

/** Whether a record file holds at least one entry; damaged counts as holding one. */
function holdsRecords(file: string, key: string): boolean {
  let raw: string;
  try {
    raw = fs.readFileSync(file, 'utf8');
  } catch (error) {
    return (error as NodeJS.ErrnoException).code !== 'ENOENT';
  }
  try {
    const entries = (JSON.parse(raw) as Record<string, unknown> | null)?.[key];
    return !Array.isArray(entries) || entries.length > 0;
  } catch {
    return true;
  }
}

/** Whether sandbox mode has done something in this workspace (see the module comment). */
export function sandboxWorkspaceEstablished(paths: WorkspacePaths): boolean {
  const at = (name: string) => path.join(paths.root, name);
  return (
    fs.existsSync(at('plan.json')) ||
    fs.existsSync(at('mirror')) ||
    fs.existsSync(at('sandbox.json')) ||
    holdsRecords(at('checkouts.json'), 'checkouts') ||
    holdsRecords(at('git-deps.json'), 'dependencies')
  );
}

/**
 * Creates a record file with `content` unless something is there already
 * (create-only: a temporary file linked to the name, so a reader never sees
 * a partial file and an existing one is never replaced).
 */
export function createRecordFile(file: string, content: string): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const temp = `${file}.creating-${process.pid}`;
  const fd = fs.openSync(temp, 'w', 0o600);
  try {
    fs.writeFileSync(fd, content);
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
  try {
    fs.linkSync(temp, file);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
  } finally {
    fs.rmSync(temp, { force: true });
  }
}

/** The record files an established workspace lacks; none for one that isn't established. */
export function missingSandboxRecords(paths: WorkspacePaths): string[] {
  if (!sandboxWorkspaceEstablished(paths)) return [];
  return SANDBOX_RECORD_FILES.filter((name) => !fs.existsSync(path.join(paths.root, name)));
}

/** The refusal for `missingSandboxRecords`; null when nothing is missing. */
export function missingRecordsRefusal(missing: string[]): string | null {
  if (missing.length === 0) return null;
  return `Refused: this thread's sandbox records (${missing.join(', ')}) are missing although its workspace was used, so what it holds can't be re-authorized and this thread's workspace can't be used. Tell the user; a new thread starts from scratch.`;
}
