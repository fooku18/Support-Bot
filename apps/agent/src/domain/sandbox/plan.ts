/**
 * The thread's plan confirmation (`workspaces/<id>/plan.json`, decision of
 * 2026-12-01): who confirmed which plan, when, in which run and how. The
 * confirmation is per thread: it holds across follow-up runs and after a
 * cancel, so the sandbox tools of later runs work without a new plan; a
 * newer confirmed plan replaces it. Only `propose_plan`'s resume writes it.
 */
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type { WorkspacePaths } from '../../infrastructure/storage/workspace-paths.js';
import type { PlanContract, SymbolSearch } from './plan-contract.js';

export interface PlanConfirmation {
  /** The Slack user the resume authorization admitted for the run. */
  confirmedBy: string;
  confirmedAtMs: number;
  requiresAcceptance?: true;
  /** The run whose question was answered. */
  runId: string;
  /** SHA-256 of the confirmed plan's canonical JSON. */
  planSha256: string;
  /** A press of "Confirm plan", or a thread reply that says so. */
  via: 'button' | 'reply';
  plan?: PlanContract;
  searches?: SymbolSearch[];
  unchecked?: string[];
  inherited?: string[];
}

const file = (paths: WorkspacePaths) => path.join(paths.root, 'plan.json');

const HANDOFF_EVENT = 'plan-handoff:';

export function handoffEventId(planningRunId: string): string {
  return `${HANDOFF_EVENT}${planningRunId}`;
}

export function isHandoffEvent(eventId: string): boolean {
  return eventId.startsWith(HANDOFF_EVENT);
}

/**
 * The early route (plan "Sandbox end-to-end verification", feasibility of
 * handing off before planning): the support model hands a request to the
 * coding model before any plan; the coding run plans, takes feedback and is
 * confirmed itself.
 */
const ROUTE_EVENT = 'coding-route:';

export function routeEventId(routingRunId: string): string {
  return `${ROUTE_EVENT}${routingRunId}`;
}

/** The routing run of a routed coding run's event ID; null for any other event. */
export function routedFrom(eventId: string): string | null {
  return eventId.startsWith(ROUTE_EVENT) ? eventId.slice(ROUTE_EVENT.length) : null;
}

/** A run admitted on the coding model by a handoff: after a confirmed plan or before planning. */
export function isCodingEvent(eventId: string): boolean {
  return isHandoffEvent(eventId) || routedFrom(eventId) !== null;
}

export function handoffPlanningRun(eventId: string): string | null {
  return isHandoffEvent(eventId) ? eventId.slice(HANDOFF_EVENT.length) : null;
}

export function planSha256(plan: string): string {
  return createHash('sha256').update(plan).digest('hex');
}

/**
 * The thread's confirmation, or null. A record that can't be read or isn't
 * one counts as none: the sandbox stays shut until a plan is confirmed again.
 */
export function readPlanConfirmation(paths: WorkspacePaths): PlanConfirmation | null {
  try {
    const value = JSON.parse(fs.readFileSync(file(paths), 'utf8')) as Partial<PlanConfirmation>;
    if (
      typeof value.confirmedBy === 'string' &&
      typeof value.confirmedAtMs === 'number' &&
      typeof value.runId === 'string' &&
      typeof value.planSha256 === 'string' &&
      (value.via === 'button' || value.via === 'reply')
    )
      return value as PlanConfirmation;
  } catch {
    // Absent or damaged: not confirmed.
  }
  return null;
}

export function recordPlanConfirmation(paths: WorkspacePaths, record: PlanConfirmation): void {
  writeRecord(paths, file(paths), record);
}

function writeRecord(paths: WorkspacePaths, target: string, record: unknown): void {
  fs.mkdirSync(paths.root, { recursive: true });
  const temporary = `${target}.${process.pid}.tmp`;
  fs.writeFileSync(temporary, `${JSON.stringify(record, null, 2)}\n`, { mode: 0o600 });
  fs.renameSync(temporary, target);
}

export interface PlanRun {
  runId: string;
  request: string | null;
  refusals: Record<string, number>;
  checked?: { planSha256: string; searches: SymbolSearch[]; gaps: string[] };
}

const REQUEST_CHARS = 20_000;
const runFile = (paths: WorkspacePaths) => path.join(paths.root, 'plan-run.json');

export function startPlanRun(paths: WorkspacePaths, runId: string, request: string): void {
  writeRecord(paths, runFile(paths), {
    runId,
    request:
      request.length > REQUEST_CHARS
        ? `${request.slice(0, REQUEST_CHARS)}\n[… ${request.length - REQUEST_CHARS} more characters]`
        : request,
    refusals: {},
  } satisfies PlanRun);
}

function readJson(target: string): unknown {
  try {
    return JSON.parse(fs.readFileSync(target, 'utf8')) as unknown;
  } catch {
    return null;
  }
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value);

export function readPlanRun(paths: WorkspacePaths, runId: string): PlanRun {
  const value = readJson(runFile(paths)) as Partial<PlanRun> | null;
  return value?.runId === runId &&
    (typeof value.request === 'string' || value.request === null) &&
    isRecord(value.refusals)
    ? (value as PlanRun)
    : { runId, request: null, refusals: {} };
}

export function recordPlanCheck(
  paths: WorkspacePaths,
  runId: string,
  checked: NonNullable<PlanRun['checked']>,
): void {
  writeRecord(paths, runFile(paths), { ...readPlanRun(paths, runId), checked });
}

export function takePlanRefusal(
  paths: WorkspacePaths,
  runId: string,
  key: string,
  limit: number,
): number | null {
  const run = readPlanRun(paths, runId);
  const count = run.refusals[key] ?? 0;
  if (count >= limit) return null;
  run.refusals[key] = count + 1;
  writeRecord(paths, runFile(paths), run);
  return count + 1;
}

const deviationsFile = (paths: WorkspacePaths) => path.join(paths.root, 'plan-deviations.json');

export function readDeviationReasons(paths: WorkspacePaths, plan: string): Record<string, string> {
  const value = readJson(deviationsFile(paths));
  if (!isRecord(value) || value.planSha256 !== plan || !isRecord(value.reasons)) return {};
  return Object.fromEntries(
    Object.entries(value.reasons).filter(
      (entry): entry is [string, string] => typeof entry[1] === 'string',
    ),
  );
}

export function recordDeviationReasons(
  paths: WorkspacePaths,
  plan: string,
  reasons: Record<string, string>,
): void {
  writeRecord(paths, deviationsFile(paths), { planSha256: plan, reasons });
}
