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

export interface PlanConfirmation {
  /** The Slack user the resume authorization admitted for the run. */
  confirmedBy: string;
  confirmedAtMs: number;
  requiresAcceptance?: true;
  /** The run whose question was answered. */
  runId: string;
  /** SHA-256 of the confirmed plan's text. */
  planSha256: string;
  /** A press of "Confirm plan", or a thread reply that says so. */
  via: 'button' | 'reply';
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
  fs.mkdirSync(paths.root, { recursive: true });
  const target = file(paths);
  const temporary = `${target}.${process.pid}.tmp`;
  fs.writeFileSync(temporary, `${JSON.stringify(record, null, 2)}\n`, { mode: 0o600 });
  fs.renameSync(temporary, target);
}
