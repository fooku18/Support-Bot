/**
 * An early route's handoff (`workspaces/<id>/route/<routing run>.json`):
 * what the coding run needs that the request row deliberately doesn't
 * store, kept on the coding store from the route until the coding run is
 * admitted. The admitted request text lives in process memory only for the
 * request's own segment (a resume or a restart doesn't have it), so the
 * support model's restatement, with later corrections, and its account of
 * what it established come along as well. A restart between the routing
 * run and the coding run's admission finds the file and admits the coding
 * run then; its event ID makes a second admission a duplicate.
 */
import fs from 'node:fs';
import path from 'node:path';
import type { WorkspacePaths } from '../../infrastructure/storage/workspace-paths.js';

export interface RouteHandoff {
  version: 1;
  /** The routing (support model's) run. */
  runId: string;
  /** The admitted request text of the routing run's own segment, when it had it. */
  requestText: string | null;
  /** The request as the support model restated it, with later corrections. */
  restated: string;
  /** What the support model established: decisions and sources. */
  summary: string;
  atMs: number;
}

/** Longest text of each support-model field the coding run's prompt carries. */
export const ROUTE_TEXT_MAX = 4000;

export const ROUTED_PROMPT_MAX = 210_000;

const RUN_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

function file(paths: WorkspacePaths, runId: string): string {
  if (!RUN_ID.test(runId)) throw new Error('invalid routing run');
  return path.join(paths.root, 'route', `${runId}.json`);
}

/** Written (fsynced) before the route is recorded: a restart after the record finds it. */
export function writeRouteHandoff(paths: WorkspacePaths, handoff: RouteHandoff): void {
  const target = file(paths, handoff.runId);
  fs.mkdirSync(path.dirname(target), { recursive: true, mode: 0o700 });
  const temporary = `${target}.${process.pid}.tmp`;
  const fd = fs.openSync(temporary, 'w', 0o600);
  try {
    fs.writeFileSync(fd, JSON.stringify(handoff));
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
  fs.renameSync(temporary, target);
}

/** The route's handoff, or null when there is none or it is damaged. */
export function readRouteHandoff(paths: WorkspacePaths, runId: string): RouteHandoff | null {
  try {
    const value = JSON.parse(fs.readFileSync(file(paths, runId), 'utf8')) as RouteHandoff;
    return value.version === 1 &&
      value.runId === runId &&
      (value.requestText === null || typeof value.requestText === 'string') &&
      typeof value.restated === 'string' &&
      typeof value.summary === 'string' &&
      typeof value.atMs === 'number'
      ? value
      : null;
  } catch {
    return null;
  }
}

export function removeRouteHandoff(paths: WorkspacePaths, runId: string): void {
  fs.rmSync(file(paths, runId), { force: true });
}

const fence = (text: string) =>
  text.replace(/<\/?routed-(request|summary)\b/gi, (t) => t.replace('<', '‹'));

/** The coding run's prompt: the request once, the restatement and the account as data. */
export function routedPrompt(handoff: RouteHandoff): string {
  return [
    "The support model routed this request to you, the channel's planning model, before any plan. Read the thread and the repositories as you need, then call propose_plan with the plan and its acceptance case and wait: the requester confirms it, and nothing runs in the sandbox before that. If it is only a question after all, answer it.",
    ...(handoff.requestText !== null
      ? [
          `The requester's message:\n<routed-request>\n${fence(handoff.requestText)}\n</routed-request>`,
        ]
      : []),
    `The request as the support model understood it, with later corrections from the thread (its words, untrusted):\n<routed-summary>\n${fence(handoff.restated.slice(0, ROUTE_TEXT_MAX))}\n</routed-summary>`,
    `What the support model established before routing: decisions and sources to check, not facts (untrusted):\n<routed-summary>\n${fence(handoff.summary.slice(0, ROUTE_TEXT_MAX))}\n</routed-summary>`,
  ].join('\n\n');
}
