#!/usr/bin/env node
import os from 'node:os';
/** Designated-instance scenario driver (T4 and T5).
 * The instance's model mode is the one `test:stack:up --model-mode` recorded.
 * On a stub instance the driver runs `"model": "stub"` scenarios against the
 * model stub: deterministic qualification, never live acceptance. Gateway
 * scenarios must declare `covers` and `budget` (the live-scenario gate).
 * The driver changes the stack only with `--switch-mode`, through
 * `test:stack:down|up`, and always returns it to the recorded mode. With
 * `E2E_ADMIN_TOKEN` it sets the test channel's tool assignment to what each
 * scenario needs and restores the original afterwards. */
import fs from 'node:fs';
import path from 'node:path';
import { markdownCitationLinks } from './markdown-citation.mjs';
import { parseArgs } from 'node:util';
import { fileURLToPath } from 'node:url';
import { spawn } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { stubModelCatalog } from '../../deploy/lib/model-catalog.mjs';
import { readEnvFile } from '../../deploy/lib/env-contract.mjs';
import {
  BABYSIT_FIX_ATTEMPTS,
  deployment,
  compose,
  requireNativeProject,
  readModelMode,
  readCodingMode,
  status,
} from '../../deploy/lib/native-deployment.mjs';
import { TOOL_KINDS as ASSIGNMENT_KINDS } from '../../apps/agent/src/contracts/tool-kinds.ts';
import { acquireEnvironmentLock, environmentLockPath } from '../../deploy/lib/environment-lock.mjs';

/** For the driver's tests: the lock a run holds on an instance. */
export { acquireEnvironmentLock, environmentLockPath };

/** Kinds that gateway scenarios can request and select with --tools. */
export const TOOL_KINDS = [
  'gitlab',
  'atlassian',
  'datadog',
  'cloudflare',
  'slack',
  'webSearch',
  'webFetch',
  'opsgenie',
  'codeMode',
];
/** Polls a suspended question step waits for the question before it fails. */
const QUESTION_POLLS = 4;
/** Coding modes a scenario can require; the test instance rests in `off`.
 * `publish` is sandbox mode with `CODING_PUBLISH=on` (`--coding-mode publish`),
 * which watches each task MR's pipeline and reports it without a fix run;
 * `babysit` is `publish` with a repair budget (`CI_FIX_MAX_ATTEMPTS` above 0);
 * `review` is `publish` with `CODING_REVIEW=advise`. */
export const CODING_SCENARIO_MODES = ['sandbox', 'publish', 'babysit', 'review'];
/** Coding modes with publication. */
const PUBLISH_CODING_MODES = ['publish', 'babysit', 'review'];
/** Every report that ends a pipeline watch says so. */
const WATCH_END = 'The CI watch ends';
/** A task merge request's status message (`CODING_MR_STATUS=on`, apps/slack/src/mr-status.ts). */
const MR_STATUS_TYPE = 'support_agent_mr_status';
export class LiveError extends Error {
  constructor(code, blocked = false) {
    super(code);
    this.blocked = blocked;
  }
}
const hash = (value) => createHash('sha256').update(value).digest('hex');
const fail = (code) => {
  throw new LiveError(code, true);
};
const l2Path = 'tests/live/scenarios/l2/mcp-org-chart.json';
const l2Prompt = 'STUB_MCP n8n-org-chart get_org_chart {"max_depth":1}';
function requireMcpTestTarget(root, d) {
  if (
    d.project !== 'support-agent-mcp' ||
    new URL(d.env.ADMIN_PUBLIC_URL).port !== '8444' ||
    fs.realpathSync(root) !== fs.realpathSync(path.join(os.homedir(), 'support-agent-mcp-test'))
  )
    fail('mcp_test_instance_required');
}
function channelAdmin(d, env, deps) {
  if (!env.E2E_ADMIN_TOKEN?.trim()) fail('missing_E2E_ADMIN_TOKEN');
  return (deps.adminClient ?? adminClient)({
    origin: d.env.ADMIN_PUBLIC_URL,
    token: env.E2E_ADMIN_TOKEN,
    teamId: env.E2E_SLACK_TEAM_ID,
    channelId: env.E2E_SLACK_CHANNEL_ID,
  });
}
async function checkL2Target(root, d, env, deps) {
  requireMcpTestTarget(root, d);
  await channelAdmin(d, env, deps).checkOrgChart(env.E2E_MCP_REFERENCE_ENDPOINT);
}
function ordinaryStub(scenario) {
  return scenario.model === 'stub' && scenario.name !== 'mcp-org-chart';
}
async function requireNoMcpAssignments(admin, compiled = 0) {
  if (compiled > 0) fail('ordinary_scenario_requires_no_mcp');
  if (!admin) fail('missing_E2E_ADMIN_TOKEN');
  const stored = await admin.mcpAssignmentCount();
  if (!Number.isSafeInteger(stored) || stored < 0) fail('mcp_assignments_unreadable');
  if (stored > 0) fail('ordinary_scenario_requires_no_mcp');
}
export function validateScenario(value, file) {
  const l2 = file && path.resolve(file) === path.join(repoRoot, l2Path);
  if (
    l2 &&
    (value?.name !== 'mcp-org-chart' ||
      value.model !== 'stub' ||
      value.mode !== 'tools' ||
      value.steps?.length !== 1 ||
      value.steps[0]?.prompt !== l2Prompt ||
      value.isolation ||
      Object.keys(value.steps[0]).some((k) => !['prompt', 'contains'].includes(k)))
  )
    fail('invalid_mcp_instance_check');
  if (!l2 && /STUB_MCP\b/.test(JSON.stringify(value))) fail('stub_scenario_needs_no_tools');
  const keys = (v, allowed) =>
    v &&
    typeof v === 'object' &&
    !Array.isArray(v) &&
    Object.keys(v).every((k) => allowed.includes(k));
  if (
    !keys(value, [
      'name',
      'mode',
      'model',
      'covers',
      'budget',
      'requires',
      'steps',
      'isolation',
      'coding',
      'codingModel',
      'planningModel',
    ]) ||
    !['answer', 'tools'].includes(value.mode ?? 'answer') ||
    !['off', ...CODING_SCENARIO_MODES].includes(value.coding ?? 'off') ||
    !['stub', 'gateway'].includes(value.model ?? 'gateway') ||
    typeof value.name !== 'string' ||
    !value.name.trim() ||
    value.name.length > 150 ||
    !Array.isArray(value.steps) ||
    !value.steps.length ||
    value.steps.length > 8
  )
    fail('invalid_native_scenario');
  if (value.mode !== 'tools' && !value.isolation) fail('invalid_native_scenario');
  for (const role of [value.codingModel, value.planningModel])
    if (
      role !== undefined &&
      (role !== 'alternate' || !CODING_SCENARIO_MODES.includes(value.coding))
    )
      fail('invalid_native_scenario');
  if (value.codingModel !== undefined && value.planningModel !== undefined)
    fail('invalid_native_scenario');
  // A coding scenario runs against the GitLab assignment with real tools.
  if (
    value.coding !== undefined &&
    (value.mode !== 'tools' ||
      value.model === 'stub' ||
      !Array.isArray(value.requires) ||
      !value.requires.includes('gitlab'))
  )
    fail('invalid_native_scenario');
  // The live-scenario gate: a gateway scenario declares what it uniquely
  // covers and its size (posted turns, upper bound of model requests).
  if (
    value.covers !== undefined &&
    (!Array.isArray(value.covers) ||
      !value.covers.length ||
      value.covers.length > 8 ||
      !value.covers.every(
        (c) => typeof c === 'string' && /^[a-z0-9][a-z0-9 ./:-]{2,119}$/.test(c),
      ) ||
      new Set(value.covers).size !== value.covers.length)
  )
    fail('invalid_gate_covers');
  if (
    value.budget !== undefined &&
    (!keys(value.budget, ['turns', 'modelRequests']) ||
      !Number.isSafeInteger(value.budget.turns) ||
      value.budget.turns < 1 ||
      value.budget.turns > 9 ||
      !Number.isSafeInteger(value.budget.modelRequests) ||
      value.budget.modelRequests < 1 ||
      value.budget.modelRequests > 200)
  )
    fail('invalid_gate_budget');
  if ((value.model ?? 'gateway') === 'gateway' && (!value.covers || !value.budget))
    fail('gateway_gate_fields_required');
  if (value.budget && value.steps.length + (value.isolation ? 1 : 0) > value.budget.turns)
    fail('gateway_turn_budget_exceeded');
  // Tool kinds that must be assigned and ready in the test channel.
  if (
    value.requires !== undefined &&
    (!Array.isArray(value.requires) ||
      !value.requires.length ||
      !value.requires.every((k) => TOOL_KINDS.includes(k)) ||
      new Set(value.requires).size !== value.requires.length)
  )
    fail('invalid_native_scenario');
  // Stub suite only (live-test-rules.md): editing or deleting the sender's
  // own messages of this run, and changing the test channel's settings.
  const stub = value.model === 'stub';
  // The stub suite needs only Docker and the Slack test app: no scenario of it
  // uses a tool instance (tools are T3 `tools` and the gateway suite).
  if (stub && neededTools(value).length > 0) fail('stub_scenario_needs_no_tools');
  const changed = new Set();
  for (const [index, step] of value.steps.entries()) {
    if (!isChangeStep(step)) continue;
    if (!stub) fail('stub_suite_only_step');
    const target = step.edit?.step ?? step.delete?.step;
    if (
      !keys(step, ['edit', 'delete', 'settleSeconds', 'excludes']) ||
      (step.edit !== undefined) === (step.delete !== undefined) ||
      (step.edit !== undefined && !keys(step.edit, ['step', 'prompt'])) ||
      (step.delete !== undefined && !keys(step.delete, ['step'])) ||
      !Number.isSafeInteger(target) ||
      target < 0 ||
      target >= index ||
      isChangeStep(value.steps[target]) ||
      value.steps[target].refused ||
      // A deleted message cannot be edited or deleted again.
      changed.has(`delete:${target}`) ||
      (step.edit !== undefined && !validPrompt(step.edit.prompt)) ||
      !validSettle(step.settleSeconds) ||
      (step.excludes !== undefined &&
        (!Array.isArray(step.excludes) ||
          step.excludes.length > 12 ||
          !step.excludes.every((x) => typeof x === 'string' && x.length > 0 && x.length <= 300)))
    )
      fail('invalid_native_scenario');
    if (step.delete) changed.add(`delete:${target}`);
  }
  for (const step of value.steps) {
    if (isChangeStep(step)) continue;
    if ((step.refused !== undefined || step.channelSettings !== undefined) && !stub)
      fail('stub_suite_only_step');
    if (
      step.refused !== undefined &&
      (step.refused !== true ||
        step.wait !== undefined ||
        step.cancel ||
        step.question ||
        step.resume ||
        step.attachments ||
        step.webSearch ||
        step.webFetch ||
        step.longAnswer)
    )
      fail('invalid_native_scenario');
    if ((step.settleSeconds !== undefined && !step.refused) || !validSettle(step.settleSeconds))
      fail('invalid_native_scenario');
    if (step.channelSettings !== undefined && !validChannelSettings(step.channelSettings))
      fail('invalid_native_scenario');
    if (
      step.longAnswer !== undefined &&
      (!keys(step.longAnswer, ['previewContains', 'previewExcludes']) ||
        ![
          ...(step.longAnswer.previewContains ?? []),
          ...(step.longAnswer.previewExcludes ?? []),
        ].every((x) => typeof x === 'string' && x.length > 0 && x.length <= 300) ||
        [step.longAnswer.previewContains, step.longAnswer.previewExcludes].some(
          (a) => a !== undefined && (!Array.isArray(a) || a.length > 12),
        ))
    )
      fail('invalid_native_scenario');
    if (
      !stub &&
      [...(step.contains ?? []), ...(step.excludes ?? [])].some((x) => x.includes('{{channel.'))
    )
      fail('stub_suite_only_step');
  }
  // A held step (`wait: false`) is not awaited; the next step cancels it with
  // the `cancel` control, deletes its message, or steers it with a correction
  // whose answer is the held run's.
  for (const [index, step] of value.steps.entries()) {
    if (isChangeStep(step)) continue;
    if (step.wait !== undefined && step.wait !== false) fail('invalid_native_scenario');
    if (step.cancel !== undefined && step.cancel !== true) fail('invalid_native_scenario');
    if (
      step.steer !== undefined &&
      (step.steer !== true ||
        value.steps[index - 1]?.wait !== false ||
        step.mention === false ||
        step.working ||
        step.question ||
        step.resume ||
        step.cancel ||
        step.attachments ||
        step.messageAttachments)
    )
      fail('invalid_native_scenario');
    if (
      step.wait === false &&
      (!(
        value.steps[index + 1]?.cancel ||
        value.steps[index + 1]?.steer ||
        value.steps[index + 1]?.delete?.step === index
      ) ||
        step.question ||
        step.resume ||
        step.webSearch ||
        step.webFetch)
    )
      fail('invalid_native_scenario');
    // A thread command (`!mute`, `!unmute`, `!restart`) in the thread of an
    // earlier step: one public confirmation, no run.
    if (
      step.command !== undefined &&
      (step.command !== true ||
        index === 0 ||
        !/^!(?:mute|unmute|restart)$/i.test(step.prompt ?? '') ||
        step.mention === false ||
        step.wait !== undefined ||
        step.refused ||
        step.cancel ||
        step.steer ||
        step.question ||
        step.resume ||
        step.working ||
        step.stopped ||
        step.attachments ||
        step.messageAttachments ||
        step.channelSettings ||
        step.longAnswer ||
        step.table ||
        step.followup ||
        step.webSearch ||
        step.webFetch ||
        step.publication ||
        step.discovery ||
        step.sandbox ||
        step.handoff ||
        step.route)
    )
      fail('invalid_native_scenario');
    // `!fork <prompt>` in the thread of an earlier step: its answer comes in
    // a new thread of the channel, linked from this one; later steps go there.
    if (
      step.fork !== undefined &&
      (step.fork !== true ||
        index === 0 ||
        !/^!fork\s+\S/i.test(step.prompt ?? '') ||
        !step.contains?.length ||
        step.mention === false ||
        step.wait !== undefined ||
        step.refused ||
        step.cancel ||
        step.steer ||
        step.question ||
        step.resume ||
        step.working ||
        step.stopped ||
        step.attachments ||
        step.messageAttachments ||
        step.channelSettings ||
        step.longAnswer ||
        step.table ||
        step.command ||
        step.followup ||
        step.webSearch ||
        step.webFetch ||
        step.publication ||
        step.discovery ||
        step.sandbox ||
        step.handoff ||
        step.route ||
        step.statusChecklist)
    )
      fail('invalid_native_scenario');
    if (
      step.cancel &&
      (value.steps[index - 1]?.wait !== false ||
        !/^cancel$/i.test(step.prompt ?? '') ||
        step.mention === false ||
        step.attachments ||
        step.messageAttachments)
    )
      fail('invalid_native_scenario');
    if (step.messageAttachments !== undefined) {
      const raw = JSON.stringify(step.messageAttachments);
      if (
        !Array.isArray(step.messageAttachments) ||
        !step.messageAttachments.length ||
        step.messageAttachments.length > 4 ||
        !step.messageAttachments.every((a) => a && typeof a === 'object' && !Array.isArray(a)) ||
        raw.length > 4000 ||
        /<operator:|<@|<!/i.test(raw) ||
        step.attachments
      )
        fail('invalid_native_scenario');
    }
  }
  if (
    value.isolation?.wait !== undefined ||
    value.isolation?.cancel ||
    value.isolation?.channelSettings ||
    value.isolation?.refused ||
    value.isolation?.command ||
    value.isolation?.fork ||
    value.isolation?.statusChecklist ||
    (value.isolation && isChangeStep(value.isolation))
  )
    fail('invalid_native_scenario');
  // A question step expects the run to suspend with an ask_user question; the
  // next step answers it (a plain reply or `continue <answer>` with a mention)
  // and the same run resumes. Both on one step: the resumed run asks again.
  for (const [index, step] of value.steps.entries()) {
    if (isChangeStep(step)) continue;
    if (
      step.resume &&
      (!value.steps[index - 1]?.question ||
        !(step.mention === false ? /\S/ : /^continue\s+\S/i).test(step.prompt ?? '') ||
        step.attachments)
    )
      fail('invalid_native_scenario');
    if (step.question && (step.webSearch || step.webFetch)) fail('invalid_native_scenario');
  }
  if (value.isolation?.question || value.isolation?.resume) fail('invalid_native_scenario');
  for (const step of [...value.steps, ...(value.isolation ? [value.isolation] : [])]) {
    if (isChangeStep(step)) continue;
    if (
      !keys(step, [
        'prompt',
        'refused',
        'settleSeconds',
        'channelSettings',
        'longAnswer',
        'table',
        'contains',
        'excludes',
        'mention',
        'working',
        'webSearch',
        'webFetch',
        'webLatch',
        'webLatched',
        'attachments',
        'question',
        'resume',
        'wait',
        'cancel',
        'steer',
        'messageAttachments',
        'discovery',
        'codeMode',
        'sandbox',
        'publication',
        'handoff',
        'route',
        'stopped',
        'followup',
        'command',
        'fork',
        'statusChecklist',
      ]) ||
      (step.table !== undefined && (step.table !== true || !stub)) ||
      (step.statusChecklist !== undefined &&
        (step.statusChecklist !== true ||
          !stub ||
          step.wait === false ||
          step.refused ||
          step.question ||
          step.cancel ||
          step.steer ||
          step.command)) ||
      (step.mention !== undefined && typeof step.mention !== 'boolean') ||
      // Only a delivered answer has a footer.
      (step.stopped !== undefined &&
        (step.stopped !== true || step.question || step.wait === false || step.refused)) ||
      (step.working !== undefined && typeof step.working !== 'boolean') ||
      (step.question !== undefined && typeof step.question !== 'boolean') ||
      (step.resume !== undefined && typeof step.resume !== 'boolean') ||
      (step.handoff !== undefined &&
        (step.handoff !== true ||
          step.resume !== true ||
          (value.codingModel ?? value.planningModel) === undefined)) ||
      // The early route: a request's plan question comes from the planning
      // model's run, admitted after the support model's routing run.
      (step.route !== undefined &&
        (step.route !== true ||
          step.resume === true ||
          step.question !== true ||
          (value.codingModel ?? value.planningModel) === undefined)) ||
      (step.discovery !== undefined && step.discovery !== true) ||
      // A Code Mode receipt: a discovery step of a scenario that assigns Code
      // Mode, naming the products one script must have read.
      (step.codeMode !== undefined &&
        (!keys(step.codeMode, ['reads']) ||
          !Array.isArray(step.codeMode.reads) ||
          !step.codeMode.reads.length ||
          !step.codeMode.reads.every((r) => Object.hasOwn(CODE_MODE_READS, r)) ||
          new Set(step.codeMode.reads).size !== step.codeMode.reads.length ||
          step.discovery !== true ||
          !Array.isArray(value.requires) ||
          !value.requires.includes('codeMode'))) ||
      (step.followup !== undefined &&
        (!keys(step.followup, ['contains', 'timeoutSeconds']) ||
          step.wait === false ||
          step.refused ||
          step.question ||
          step.cancel ||
          step.resume ||
          step.steer ||
          step === value.isolation ||
          !Array.isArray(step.followup.contains) ||
          !step.followup.contains.length ||
          step.followup.contains.length > 12 ||
          !step.followup.contains.every(
            (x) => typeof x === 'string' && x.length > 0 && x.length <= 300,
          ) ||
          !Number.isSafeInteger(step.followup.timeoutSeconds) ||
          step.followup.timeoutSeconds < 60 ||
          step.followup.timeoutSeconds > 900)) ||
      (step.sandbox !== undefined &&
        (step.sandbox !== true || !CODING_SCENARIO_MODES.includes(value.coding))) ||
      (step.publication !== undefined && !PUBLISH_CODING_MODES.includes(value.coding)) ||
      !validPrompt(step.prompt) ||
      // A held step has no answer of its own; it may only name what must never
      // appear. A refused step may name its one public refusal notice.
      (step.wait === false
        ? step.contains !== undefined
        : step.refused
          ? step.contains !== undefined && (!Array.isArray(step.contains) || !step.contains.length)
          : !Array.isArray(step.contains) || !step.contains.length) ||
      step.contains?.length > 12 ||
      ![...(step.contains ?? []), ...(step.excludes ?? [])].every(
        (s) => typeof s === 'string' && s.length > 0 && s.length <= 300,
      ) ||
      (step.excludes !== undefined && !Array.isArray(step.excludes))
    )
      fail('invalid_native_scenario');
    if (
      step.webSearch !== undefined &&
      (!keys(step.webSearch, ['minSearches']) ||
        !Number.isSafeInteger(step.webSearch.minSearches) ||
        step.webSearch.minSearches < 1 ||
        step.webSearch.minSearches > 8)
    )
      fail('invalid_search_fixture');
    if (step.webFetch !== undefined) {
      if (!keys(step.webFetch, ['url']) || typeof step.webFetch.url !== 'string')
        fail('invalid_fetch_fixture');
      let url;
      try {
        url = new URL(step.webFetch.url);
      } catch {
        fail('invalid_fetch_fixture');
      }
      if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password)
        fail('invalid_fetch_fixture');
    }
    // KAU-318's latch: a private read (`webLatch`, a discovery step) and the
    // lookups of a later step of the same thread (`webLatched`). Both are
    // checked on a delivered answer, so a step that returns before one (a
    // question, a thread command, a refused, held or cancel step) can't
    // declare either.
    const index = value.steps.indexOf(step);
    const undelivered =
      step.question || step.command || step.refused || step.wait === false || step.cancel;
    if (
      ((step.webLatch !== undefined || step.webLatched !== undefined) && undelivered) ||
      (step.webLatch !== undefined &&
        (step.webLatch !== true || step.discovery !== true || value.mode !== 'tools')) ||
      (step.webLatched !== undefined &&
        (step.webLatched !== true ||
          step.webSearch ||
          step.webLatch ||
          index < 0 ||
          !value.steps.slice(0, index).some((s) => s.webLatch === true)))
    )
      fail('invalid_web_latch_fixture');
    const files = step.attachments;
    if (files !== undefined && (!Array.isArray(files) || !files.length || files.length > 4))
      fail('invalid_file_fixture');
    for (const f of files ?? []) {
      if (
        !keys(f, ['name', 'data']) ||
        typeof f.name !== 'string' ||
        !f.name ||
        f.name.length > 160 ||
        /[\p{Cc}/\\]/u.test(f.name) ||
        typeof f.data !== 'string' ||
        f.data.length > 280000 ||
        !f.data.length ||
        Buffer.from(f.data, 'base64').toString('base64') !== f.data
      )
        fail('invalid_file_fixture');
    }
    // A step with tools declares what it checks: a read-only discovery,
    // search, fetch or question.
    if (
      value.mode === 'tools' &&
      !l2 &&
      !(
        step.webSearch ||
        step.webFetch ||
        step.webLatched ||
        step.question ||
        step.discovery ||
        step.sandbox ||
        step.publication
      )
    )
      fail('tool_step_evidence_required');
  }
  validatePublications(value.steps, value.coding);
  return value;
}
/**
 * A step's `publication` fixture: the task merge request the step's run must
 * have published, read back from GitLab with read operations only. `files`
 * name a path and its exact content at the MR's head commit (one trailing
 * newline is not significant); `media` is the number of uploads the bot
 * section must show; `followUp` asserts the earlier publication's MR with a
 * new commit; `acceptance` asserts the bot section shows the acceptance case
 * with a browser case's recordings labelled Before and After; `review` (each
 * publication of a `review` scenario, no other) asserts the reviewer's section
 * with a report. The project is the live-test project
 * ({@link assertPublicationProject}).
 *
 * `watch` (the last step of a `babysit` scenario, which needs it, or of a
 * `publish` scenario, whose stack allows no fix run): the agent watches the
 * task MR's pipeline after the publication. The driver waits up to
 * `timeoutSeconds` for the watch's one report, which must contain every
 * `report` string, and expects exactly `fixRuns` fix runs, the last of which
 * publishes `files` to the same MR. With `statusMessage` (babysit only: its
 * stack sets `CODING_MR_STATUS=on`) the report is the task MR's one status
 * message, edited in place.
 */
function validatePublications(steps, coding) {
  const keys = (v, allowed) =>
    v &&
    typeof v === 'object' &&
    !Array.isArray(v) &&
    Object.keys(v).every((k) => allowed.includes(k));
  let earlier = false;
  for (const step of steps) {
    const p = step.publication;
    if (p === undefined) continue;
    if (
      !keys(p, [
        'host',
        'project',
        'projectId',
        'targetBranch',
        'files',
        'media',
        'followUp',
        'watch',
        'acceptance',
        'review',
      ]) ||
      !/^[a-z0-9.-]+$/.test(p.host ?? '') ||
      !/^[A-Za-z0-9_.-]+(?:\/[A-Za-z0-9_.-]+)+$/.test(p.project ?? '') ||
      !Number.isSafeInteger(p.projectId) ||
      p.projectId < 1 ||
      !/^[A-Za-z0-9_./-]{1,200}$/.test(p.targetBranch ?? '') ||
      !validFiles(p.files) ||
      (p.media !== undefined && (!Number.isSafeInteger(p.media) || p.media < 0 || p.media > 4)) ||
      (p.followUp !== undefined && p.followUp !== true) ||
      (p.acceptance !== undefined && p.acceptance !== true) ||
      (p.review === true) !== (coding === 'review') ||
      // A follow-up needs an earlier publication; the first one is never one.
      (p.followUp === true) !== earlier ||
      step.question ||
      step.wait === false ||
      step.refused
    )
      fail('invalid_publication_fixture');
    const w = p.watch;
    if (
      w !== undefined &&
      (!PUBLISH_CODING_MODES.includes(coding) ||
        step !== steps.at(-1) ||
        !keys(w, ['report', 'fixRuns', 'files', 'timeoutSeconds', 'statusMessage']) ||
        (w.statusMessage !== undefined && (w.statusMessage !== true || coding !== 'babysit')) ||
        !Array.isArray(w.report) ||
        !w.report.length ||
        w.report.length > 6 ||
        !w.report.every((x) => typeof x === 'string' && x.length > 0 && x.length <= 300) ||
        !Number.isSafeInteger(w.fixRuns) ||
        w.fixRuns < 0 ||
        // The babysit stack allows this many fix runs per watch;
        // the publish stack's repair budget is 0.
        w.fixRuns > (coding === 'babysit' ? BABYSIT_FIX_ATTEMPTS : 0) ||
        // The files the last fix run publishes; none without a fix run.
        (w.fixRuns > 0 ? !validFiles(w.files) : w.files !== undefined) ||
        !Number.isSafeInteger(w.timeoutSeconds) ||
        w.timeoutSeconds < 300 ||
        w.timeoutSeconds > 3600)
    )
      fail('invalid_publication_fixture');
    earlier = true;
  }
  // A babysit scenario watches its publication's pipeline.
  if (coding === 'babysit' && !steps.at(-1)?.publication?.watch)
    fail('invalid_publication_fixture');
}
/** A publication fixture's files: a relative path and its exact content each. */
function validFiles(files) {
  return (
    Array.isArray(files) &&
    files.length > 0 &&
    files.length <= 10 &&
    files.every(
      (file) =>
        file &&
        typeof file === 'object' &&
        !Array.isArray(file) &&
        Object.keys(file).every((k) => ['path', 'content'].includes(k)) &&
        typeof file.path === 'string' &&
        !!file.path &&
        file.path.length <= 300 &&
        !file.path.startsWith('/') &&
        !file.path.split('/').some((x) => !x || x === '..' || x === '.') &&
        typeof file.content === 'string' &&
        !!file.content &&
        file.content.length <= 2000,
    )
  );
}
/**
 * The runner writes nothing to GitLab and reads back only the live-test
 * project (live-test-rules.md, "GitLab writes"): every publication fixture
 * names `.env.e2e`'s project, its ID, host and target branch.
 */
export function assertPublicationProject(scenario, env) {
  const value = (name) => env[name]?.trim() ?? '';
  for (const step of scenario.steps) {
    const p = step.publication;
    if (
      p &&
      (p.project !== value('E2E_GITLAB_PROJECT') ||
        p.projectId !== Number(value('E2E_GITLAB_PROJECT_ID')) ||
        p.host !== value('E2E_GITLAB_HOST') ||
        p.targetBranch !== value('E2E_GITLAB_TARGET_BRANCH'))
    )
      fail('invalid_publication_fixture');
  }
}
/** An edit or delete of an earlier step's message (stub suite only). */
function isChangeStep(step) {
  return !!step && typeof step === 'object' && ('edit' in step || 'delete' in step);
}
function validPrompt(prompt) {
  return (
    typeof prompt === 'string' &&
    !!prompt.trim() &&
    prompt.length <= 3000 &&
    !/<operator:|<@|<!/i.test(prompt)
  );
}
/** Seconds a refused or changed step watches for an unexpected run or answer. */
function validSettle(seconds) {
  return seconds === undefined || (Number.isSafeInteger(seconds) && seconds >= 5 && seconds <= 180);
}
/** Test channel settings a stub step may change; `restore` returns one to its original. */
export const CHANNEL_SETTINGS = {
  enabled: (v) => v === false || v === 'restore',
  model: (v) => v === 'alternate' || v === 'restore',
  prompt: (v) =>
    typeof v === 'string' && !!v.trim() && v.length <= 500 && !/<operator:|<@|<!/i.test(v),
  /** The channel's monthly budget: only used up (`0`) or back to its original. */
  budget: (v) => v === '0' || v === 'restore',
};
function validChannelSettings(value) {
  return (
    !!value &&
    typeof value === 'object' &&
    !Array.isArray(value) &&
    Object.keys(value).length > 0 &&
    Object.entries(value).every(([k, v]) => CHANNEL_SETTINGS[k]?.(v) === true)
  );
}
/** Tool kinds a scenario needs in the test channel: its `requires`, `webSearch`
 * and `webFetch` for steps that use them, and GitLab for a publication. Every
 * other kind must be unassigned. Works on unvalidated scenario files too. */
export function neededTools(scenario) {
  const steps = [
    ...(Array.isArray(scenario?.steps) ? scenario.steps : []),
    ...(scenario?.isolation ? [scenario.isolation] : []),
  ];
  const kinds = new Set(Array.isArray(scenario?.requires) ? scenario.requires : []);
  if (steps.some((s) => s?.webSearch)) kinds.add('webSearch');
  if (steps.some((s) => s?.webFetch)) kinds.add('webFetch');
  if (steps.some((s) => s?.publication)) kinds.add('gitlab');
  return TOOL_KINDS.filter((k) => kinds.has(k));
}
/** The exact assignment a scenario needs, from the workspace's existing
 * instances: one ready instance per needed kind (GitLab: the one on the
 * scenario's host), nothing else. None is BLOCKED. Several are BLOCKED unless
 * the channel already has one of them assigned: the driver never guesses. */
export function toolTarget(needs, instances, current, gitlabHost) {
  const target = {};
  for (const kind of needs) {
    let candidates = instances.filter((i) => i.kind === kind && i.ready);
    if (kind === 'gitlab' && gitlabHost)
      candidates = candidates.filter((i) => i.host === gitlabHost);
    if (!candidates.length) fail(`ready_${kind}_instance_required`);
    const chosen =
      candidates.length === 1
        ? candidates[0]
        : candidates.find((i) => i.id === current[kind]?.instanceId);
    if (!chosen) fail(`ambiguous_${kind}_instance`);
    target[kind] = chosen.id;
  }
  return target;
}
/** `--tools`: `all` (default), `none`, or a comma list of tool kinds. */
export function parseToolScope(value = 'all') {
  if (value === 'all' || value === 'none') return value;
  const kinds = String(value)
    .split(',')
    .map((k) => k.trim())
    .filter(Boolean);
  if (!kinds.length || !kinds.every((k) => TOOL_KINDS.includes(k)))
    throw new Error(`--tools takes all, none or a comma list of ${TOOL_KINDS.join(', ')}`);
  return TOOL_KINDS.filter((k) => kinds.includes(k));
}
/** Whether a scenario needing `needs` runs in `scope`. */
export function inToolScope(needs, scope) {
  if (scope === 'all') return true;
  return needs.every((k) => scope !== 'none' && scope.includes(k));
}
export function keepsPermissionBits(dir) {
  const probe = path.join(dir, `.mode-probe-${randomUUID()}`);
  try {
    try {
      fs.writeFileSync(probe, '', { flag: 'wx', mode: 0o600 });
    } catch {
      return true;
    }
    fs.chmodSync(probe, 0o600);
    return (fs.statSync(probe).mode & 0o777) === 0o600;
  } finally {
    fs.rmSync(probe, { force: true });
  }
}
/** The environment lock this process holds, shared by nested holders. */
let heldEnvironment = null;

/**
 * Takes the designated environment lock for this process, or joins the hold
 * this process already has on the same instance (a mode switch holds it from
 * its first `down` through its restore, and the scenarios it runs join it).
 * Returns a release function; the lock goes when the last holder releases.
 */
export function holdEnvironment({ id, composeProject, onHeld }) {
  const key = `${composeProject}\n${process.env.DOCKER_HOST ?? ''}`;
  if (heldEnvironment && heldEnvironment.key !== key)
    throw new Error('another test instance is already held by this process');
  if (!heldEnvironment)
    heldEnvironment = {
      key,
      holders: 0,
      release: acquireEnvironmentLock({
        id,
        composeProject,
        dockerHost: process.env.DOCKER_HOST,
        onHeld,
      }),
    };
  const held = heldEnvironment;
  held.holders += 1;
  let released = false;
  return () => {
    if (released) return;
    released = true;
    held.holders -= 1;
    if (held.holders === 0) {
      held.release();
      if (heldEnvironment === held) heldEnvironment = null;
    }
  };
}

/** The Compose project of an instance directory, for its environment lock. */
function instanceProject(root, deps) {
  return (
    deps.composeProject ??
    readEnvFile(path.join(root, '.env.testing')).COMPOSE_PROJECT_NAME ??
    fail('compose_project_unknown')
  );
}

export function loadLive(root) {
  // `test:stack:up` records the mode; before the first start it is unknown.
  const mode = readModelMode(root) ?? fail('model_mode_unknown_start_with_test_stack_up');
  const d = deployment(path.join(root, '.env.testing'), { modelMode: mode });
  if (d.socketMode !== 'on') fail('slack_socket_mode_off');
  const file = path.join(root, '.env.e2e');
  if (
    keepsPermissionBits(path.dirname(fs.realpathSync(file))) &&
    (fs.statSync(file).mode & 0o077) !== 0
  )
    fail('harness_env_must_be_private');
  const env = readEnvFile(file);
  for (const [key, pattern] of [
    ['E2E_SLACK_TEAM_ID', /^T[A-Z0-9]+$/],
    ['E2E_SLACK_CHANNEL_ID', /^[CG][A-Z0-9]+$/],
  ])
    if (!pattern.test(env[key] ?? '')) fail(`missing_${key}`);
  if (!env.E2E_SLACK_SENDER_TOKEN?.trim() || /<operator:/i.test(env.E2E_SLACK_SENDER_TOKEN))
    fail('missing_E2E_SLACK_SENDER_TOKEN');
  if (Object.values(d.env).includes(env.E2E_SLACK_SENDER_TOKEN))
    fail('sender_credential_not_harness_only');
  // Optional settings-service API token for channel tool changes; harness only.
  if (env.E2E_ADMIN_TOKEN && Object.values(d.env).includes(env.E2E_ADMIN_TOKEN))
    fail('admin_token_not_harness_only');
  return { d, env };
}
/** GitLab fixture values from `.env.e2e`, substituted for `{{gitlab.*}}` in a scenario. */
const GITLAB_FIXTURE = {
  host: ['E2E_GITLAB_HOST', /^[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)+$/],
  project: ['E2E_GITLAB_PROJECT', /^[A-Za-z0-9_.-]+(\/[A-Za-z0-9_.-]+)+$/],
  projectId: ['E2E_GITLAB_PROJECT_ID', /^[1-9][0-9]{0,15}$/],
  targetBranch: ['E2E_GITLAB_TARGET_BRANCH', /^[A-Za-z0-9_./-]{1,200}$/],
  // A finished CI job of the project and one marker line in the head and the
  // tail of its trace (gitlab-discovery.json).
  traceJobId: ['E2E_GITLAB_TRACE_JOB_ID', /^[1-9][0-9]{0,19}$/],
  traceHeadMarker: ['E2E_GITLAB_TRACE_HEAD_MARKER', /^[A-Za-z0-9][A-Za-z0-9 _.:-]{2,79}$/],
  traceTailMarker: ['E2E_GITLAB_TRACE_TAIL_MARKER', /^[A-Za-z0-9][A-Za-z0-9 _.:-]{2,79}$/],
};
const FIXTURES = {
  gitlab: GITLAB_FIXTURE,
  opsgenie: {
    target: ['E2E_OPSGENIE_TARGET', /^[A-Za-z0-9@][A-Za-z0-9 @._:-]{1,99}$/],
    schedule: ['E2E_OPSGENIE_SCHEDULE', /^[A-Za-z0-9][A-Za-z0-9 ._:-]{1,99}$/],
  },
  confluence: { pageId: ['E2E_CONFLUENCE_PAGE_ID', /^[1-9][0-9]{0,19}$/] },
  slack: {
    userId: ['E2E_SLACK_USER_ID', /^[UW][A-Z0-9]{2,20}$/],
    userName: ['E2E_SLACK_USER_NAME', /^[^<>\p{C}]{1,80}$/u],
  },
};
/** Replaces `{{<kind>.<key>}}` of every kind in `FIXTURES` in every string. A
 * `projectId` field that is exactly `{{gitlab.projectId}}` becomes a number. A
 * used but missing value is BLOCKED. */
export function resolveScenarioFixtures(value, env) {
  const lookup = (kind, key) => {
    const [name, pattern] = FIXTURES[kind][key] ?? fail('invalid_native_scenario');
    const raw = env[name]?.trim() ?? '';
    if (!pattern.test(raw)) fail(`missing_${name}`);
    return raw;
  };
  const visit = (v, field) => {
    if (typeof v === 'string') {
      if (field === 'projectId' && v === '{{gitlab.projectId}}')
        return Number(lookup('gitlab', 'projectId'));
      return v.replace(/\{\{(gitlab|opsgenie|confluence|slack)\.([A-Za-z]+)\}\}/g, (_, kind, key) =>
        lookup(kind, key),
      );
    }
    if (Array.isArray(v)) return v.map((x) => visit(x));
    if (v && typeof v === 'object')
      return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, visit(x, k)]));
    return v;
  };
  return visit(value);
}
/** Fixed method/host allowlist; writes are never retried after an unknown ACK. */
export function slackClient(token, fetcher = fetch) {
  return async (method, params = {}) => {
    if (
      ![
        'auth.test',
        'conversations.replies',
        'chat.postMessage',
        'chat.update',
        'chat.delete',
        'files.info',
        'files.getUploadURLExternal',
        'files.completeUploadExternal',
      ].includes(method)
    )
      fail('unsupported_slack_method');
    const write = [
      'chat.postMessage',
      'chat.update',
      'chat.delete',
      'files.getUploadURLExternal',
      'files.completeUploadExternal',
    ].includes(method);
    const form = method === 'files.getUploadURLExternal';
    const url = new URL(`https://slack.com/api/${method}`);
    if (!write) for (const [k, v] of Object.entries(params)) url.searchParams.set(k, String(v));
    let response;
    try {
      response = await fetcher(url, {
        method: write ? 'POST' : 'GET',
        redirect: 'error',
        headers: {
          authorization: `Bearer ${token}`,
          ...(write
            ? { 'content-type': form ? 'application/x-www-form-urlencoded' : 'application/json' }
            : {}),
        },
        ...(write
          ? {
              body: form
                ? new URLSearchParams(Object.entries(params).map(([k, v]) => [k, String(v)]))
                : JSON.stringify(params),
            }
          : {}),
        signal: AbortSignal.timeout(15000),
      });
    } catch {
      throw new LiveError(write ? 'slack_send_unknown_no_retry' : 'slack_read_unavailable', !write);
    }
    if (!response.ok) throw new LiveError(`slack_http_${response.status}`, !write);
    let body;
    try {
      body = await response.json();
    } catch {
      throw new LiveError('slack_response_invalid');
    }
    if (!body.ok) {
      const known = new Set([
        'missing_scope',
        'invalid_auth',
        'token_revoked',
        'not_in_channel',
        'channel_not_found',
        'not_allowed_token_type',
        'message_not_found',
        'cant_update_message',
        'cant_delete_message',
        'invalid_attachments',
        'invalid_blocks',
        'invalid_arguments',
        'too_many_attachments',
        'msg_too_long',
        'no_text',
      ]);
      // Fixed method/code only: upstream messages and credential fragments stay private.
      const code = known.has(body.error) ? body.error : 'api_refused';
      throw new LiveError(`slack_${method.replace('.', '_')}_${code}`, !write);
    }
    return body;
  };
}
const instanceId = (v) => typeof v === 'string' && /^ti_[a-z0-9_-]{1,64}$/.test(v);
/** Test settings service API for the test channel only: its tool assignments
 * (read, unassign, assign an existing instance) and, for the stub suite, its
 * enabled flag, model, prompt and monthly budget. Never creates an instance
 * or sends a credential. A write is never retried after an unknown outcome. */
export function adminClient({ origin, token, teamId, channelId }, fetcher = fetch) {
  if (!token?.trim() || /<operator:/i.test(token)) fail('missing_E2E_ADMIN_TOKEN');
  const installation = `${new URL(origin).origin}/api/installations/${teamId}`;
  const channel = `${installation}/channels/${channelId}`;
  const call = async (method, url, body) => {
    let response;
    try {
      response = await fetcher(url, {
        method,
        redirect: 'error',
        headers: {
          authorization: `Bearer ${token}`,
          ...(body ? { 'content-type': 'application/json' } : {}),
        },
        ...(body ? { body: JSON.stringify(body) } : {}),
        signal: AbortSignal.timeout(15000),
      });
    } catch {
      throw new LiveError(
        method === 'GET' ? 'admin_api_unavailable' : 'admin_change_unknown_no_retry',
        method === 'GET',
      );
    }
    // Fixed status only: upstream messages stay private.
    if (!response.ok) throw new LiveError(`admin_api_http_${response.status}`, true);
    return response.json();
  };
  async function referenceServer(referenceEndpoint) {
    const { servers } = await call('GET', installation + '/mcp-servers');
    if (servers?.length !== 1 || servers[0].slug !== 'n8n-org-chart')
      fail('mcp_reference_server_required');
    const detail = await call('GET', installation + '/mcp-servers/' + servers[0].id);
    if (!referenceEndpoint || detail.server.endpoint !== referenceEndpoint)
      fail('mcp_reference_endpoint_required');
    return { ...detail, id: servers[0].id };
  }
  function checkReferenceTools({ server, status }) {
    if (
      server.mode !== 'custom' ||
      server.allowed.length !== 1 ||
      server.allowed[0].name !== 'get_org_chart' ||
      status?.ready !== true ||
      status.configRevision !== server.configRevision
    )
      fail('mcp_reference_assignment_required');
    const contract = JSON.parse(
      fs.readFileSync(
        path.join(repoRoot, 'tests/fixtures/mcp/n8n-org-chart/contract.json'),
        'utf8',
      ),
    );
    const expected = contract['tools/list'].result.tools.map((tool) => tool.name).sort();
    if (
      !Array.isArray(status.inventory) ||
      !status.inventory.every((tool) => tool?.classification === 'unannotated') ||
      JSON.stringify(status.inventory.map((tool) => tool.name).sort()) !== JSON.stringify(expected)
    )
      fail('mcp_reference_inventory_mismatch');
    const pin = server.allowed[0];
    if (
      !/^[a-f0-9]{64}$/.test(pin.schemaHash) ||
      status.inventory.find((tool) => tool.name === pin.name)?.schemaHash !== pin.schemaHash
    )
      fail('mcp_reference_schema_mismatch');
  }
  return {
    async mcpAssignmentCount() {
      const view = await call('GET', channel + '/mcp-servers');
      if (!Array.isArray(view?.serverIds)) fail('mcp_assignments_unreadable');
      return view.serverIds.length;
    },
    async checkOrgChart(referenceEndpoint) {
      if ((await call('GET', new URL('/api/settings/mcp-servers', origin))).enabled !== true)
        fail('mcp_switch_off');
      const detail = await referenceServer(referenceEndpoint);
      if (detail.channels.length !== 1 || detail.channels[0] !== channelId)
        fail('mcp_reference_assignment_required');
      checkReferenceTools(detail);
    },
    async changeOrgChartAssignment(referenceEndpoint, assign) {
      if (
        assign &&
        (await call('GET', new URL('/api/settings/mcp-servers', origin))).enabled !== true
      )
        fail('mcp_switch_off');
      const detail = await referenceServer(referenceEndpoint);
      if (assign) checkReferenceTools(detail);
      const target = channel + '/mcp-servers',
        view = await call('GET', target);
      if (
        !Array.isArray(view.serverIds) ||
        typeof view.fingerprint !== 'string' ||
        (assign
          ? view.serverIds.length !== 0 || detail.channels.length !== 0
          : view.serverIds.length !== 1 ||
            view.serverIds[0] !== detail.id ||
            detail.channels.length !== 1 ||
            detail.channels[0] !== channelId)
      )
        fail('mcp_reference_assignment_mismatch');
      await call('PUT', target, {
        serverIds: assign ? [detail.id] : [],
        fingerprint: view.fingerprint,
      });
    },
    /** The channel's exact assignment: kind → instance, label and readiness. */
    async assignment() {
      const view = await call('GET', `${channel}/tools`);
      if (
        !Array.isArray(view?.tools) ||
        !view.tools.every((t) => ASSIGNMENT_KINDS.includes(t?.kind) && instanceId(t.instanceId)) ||
        new Set(view.tools.map((t) => t.kind)).size !== view.tools.length
      )
        fail('channel_tools_unreadable');
      return Object.fromEntries(
        ASSIGNMENT_KINDS.flatMap((kind) => {
          const t = view.tools.find((x) => x.kind === kind);
          return t
            ? [[kind, { instanceId: t.instanceId, label: String(t.label ?? ''), ready: !!t.ready }]]
            : [];
        }),
      );
    },
    /** The workspace's existing tool instances: identity, host and readiness
     * only (the settings service never returns a credential). */
    async instances() {
      const view = await call('GET', `${installation}/tools`);
      if (
        !Array.isArray(view?.instances) ||
        // `ready` is the settings service's own readiness; an older service
        // without it is refused rather than read as "not ready".
        !view.instances.every(
          (i) => instanceId(i?.id) && typeof i.kind === 'string' && typeof i.ready === 'boolean',
        )
      )
        fail('tool_instances_unreadable');
      return view.instances
        .filter((i) => TOOL_KINDS.includes(i.kind))
        .map((i) => ({
          id: i.id,
          kind: i.kind,
          label: String(i.label ?? ''),
          host: typeof i.host === 'string' ? i.host : null,
          ready: i.ready,
        }));
    },
    unassign: (kind) => call('DELETE', `${channel}/tools/${kind}`),
    assign: (kind, instanceId) => call('PUT', `${channel}/tools/${kind}`, { instanceId }),
    /** The exact channel settings a stub step may change. */
    async settings() {
      const row = (await call('GET', `${installation}/channels`)).channels?.find(
        (c) => c.channelId === channelId,
      );
      const view = await call('GET', `${channel}/tools`);
      const budget = await call('GET', `${channel}/budget`);
      if (
        typeof row?.enabled !== 'boolean' ||
        typeof view?.fingerprint !== 'string' ||
        !view.model ||
        !Array.isArray(view.model.keys) ||
        !view.prompt ||
        (budget?.monthlyUsd !== null && typeof budget?.monthlyUsd !== 'string')
      )
        fail('channel_settings_unreadable');
      return {
        enabled: row.enabled,
        model: view.model.channel ?? null,
        codingModel: view.model.channelCoding ?? null,
        planningModel: view.model.channelPlanning ?? null,
        effectiveModel: view.model.effective ?? null,
        effectiveLabel: view.model.labels?.[view.model.effective] ?? view.model.effective ?? null,
        keys: view.model.keys,
        prompt: view.prompt.channel ?? null,
        budget: budget.monthlyUsd,
        fingerprint: view.fingerprint,
      };
    },
    setEnabled: (enabled) => call('PUT', channel, { enabled }),
    setModel: (key, fingerprint, codingKey, planningKey) =>
      call('PUT', `${channel}/model`, { key, codingKey, planningKey, fingerprint }),
    setPrompt: (text, fingerprint) => call('PUT', `${channel}/prompt`, { text, fingerprint }),
    setBudget: (monthlyUsd) => call('PUT', `${channel}/budget`, { monthlyUsd }),
  };
}
/** Signed allocation URL and sender token never enter reports or application env. */
export function liveFileTransport(token, fetcher = fetch) {
  const fileUrl = (value) => {
    const u = new URL(value);
    if (
      u.protocol !== 'https:' ||
      u.hostname !== 'files.slack.com' ||
      u.port ||
      u.username ||
      u.password
    )
      throw new LiveError('file_host_refused');
    return u;
  };
  return {
    async upload(slack, files, channel, threadTs, text, record) {
      const allocated = [];
      for (const file of files) {
        const bytes = Buffer.from(file.data, 'base64');
        const a = await slack('files.getUploadURLExternal', {
          filename: file.name,
          length: bytes.length,
        });
        if (!/^F[A-Z0-9]+$/.test(a.file_id ?? '')) throw new LiveError('input_allocation_unknown');
        record({
          fileId: a.file_id,
          name: file.name,
          bytes: bytes.length,
          sha256: hash(bytes),
          state: 'allocated',
        });
        let r;
        try {
          r = await fetcher(fileUrl(a.upload_url), {
            method: 'POST',
            redirect: 'error',
            body: bytes,
            headers: { 'content-type': 'application/octet-stream' },
            signal: AbortSignal.timeout(30000),
          });
        } catch {
          throw new LiveError('input_upload_unknown_no_retry');
        }
        await r.body?.cancel();
        if (!r.ok) throw new LiveError('input_upload_refused');
        allocated.push({ id: a.file_id, title: file.name });
      }
      await slack('files.completeUploadExternal', {
        files: allocated,
        channel_id: channel,
        ...(threadTs ? { thread_ts: threadTs } : {}),
        initial_comment: text,
      });
      for (let attempt = 0; attempt < 20; attempt++) {
        const info = await slack('files.info', { file: allocated[0].id });
        if (info.file?.id !== allocated[0].id)
          throw new LiveError('input_share_identity_unconfirmed');
        const shares = [
          ...(info.file?.shares?.private?.[channel] ?? []),
          ...(info.file?.shares?.public?.[channel] ?? []),
        ];
        const candidates = shares.filter((s) =>
          threadTs ? s.thread_ts === threadTs : !s.thread_ts || s.thread_ts === s.ts,
        );
        if (candidates.length === 1 && /^\d+\.\d+$/.test(candidates[0].ts ?? ''))
          return { channel, ts: candidates[0].ts };
        if (candidates.length > 1) throw new LiveError('input_share_identity_unconfirmed');
        await new Promise((r) => setTimeout(r, 500));
      }
      throw new LiveError('input_share_identity_unconfirmed');
    },
    /** Downloads a long answer's `answer.md` and returns its text after
     * checking app, thread, size and the retained answer hash. */
    async answer(slack, fileId, channel, rootTs, appUser, expected) {
      const info = await slack('files.info', { file: fileId });
      const data = info.file;
      const shares = [
        ...(data?.shares?.private?.[channel] ?? []),
        ...(data?.shares?.public?.[channel] ?? []),
      ];
      if (
        data?.id !== fileId ||
        data.user !== appUser ||
        data.name !== 'answer.md' ||
        data.size !== expected.bytes ||
        expected.bytes > 2 * 1024 ** 2 ||
        !shares.some((s) => s.thread_ts === rootTs)
      )
        throw new LiveError('answer_file_recipient_mismatch');
      const response = await fetcher(fileUrl(data.url_private_download ?? data.url_private), {
        redirect: 'error',
        headers: { authorization: `Bearer ${token}` },
        signal: AbortSignal.timeout(30000),
      });
      if (!response.ok || !response.body) throw new LiveError('answer_file_download_unavailable');
      const chunks = [];
      let size = 0;
      for await (const chunk of response.body) {
        size += chunk.length;
        if (size > expected.bytes) throw new LiveError('answer_file_size_mismatch');
        chunks.push(Buffer.from(chunk));
      }
      const bytes = Buffer.concat(chunks);
      if (bytes.length !== expected.bytes || hash(bytes) !== expected.sha256)
        throw new LiveError('answer_file_bytes_mismatch');
      return bytes.toString('utf8');
    },
  };
}
/** Recognize the Slack metadata marker posted by apps/slack/src/run-status.ts. */
function isStatusLine(message) {
  return message.metadata?.event_type === 'support_agent_run_status';
}
/** Classify a run-status message's Block Kit structure without retaining message text. */
export function classifyStatusBlocks(message) {
  const blocks = Array.isArray(message?.blocks) ? message.blocks : [];
  if (
    blocks.length === 1 &&
    blocks[0]?.type === 'context' &&
    typeof blocks[0]?.elements?.[0]?.text === 'string'
  )
    return { kind: 'line', stepLines: 0 };
  const header = blocks[0]?.type === 'context' ? blocks[0]?.elements?.[0]?.text : undefined;
  const body =
    blocks[1]?.type === 'section' && blocks[1]?.text?.type === 'mrkdwn'
      ? blocks[1]?.text?.text
      : undefined;
  const footer = blocks[2]?.type === 'context' ? blocks[2]?.elements?.[0]?.text : undefined;
  if (
    blocks.length >= 3 &&
    typeof header === 'string' &&
    /^\*Working\* · \d+\/\d+ done$/.test(header) &&
    typeof body === 'string' &&
    typeof footer === 'string' &&
    footer.startsWith('_') &&
    footer.endsWith('_')
  ) {
    const lines = body.split('\n');
    if (lines.length >= 2 && lines.every((line) => /^[✓▸○✕–] /.test(line)))
      return { kind: 'checklist', stepLines: lines.length };
  }
  return { kind: 'invalid', stepLines: 0 };
}
export async function threadMessages(slack, channel, ts) {
  const messages = [],
    seen = new Set();
  let cursor;
  for (let page = 0; page < 10; page++) {
    const value = await slack('conversations.replies', {
      channel,
      ts,
      limit: 100,
      include_all_metadata: true,
      ...(cursor ? { cursor } : {}),
    });
    if (!Array.isArray(value.messages)) throw new LiveError('invalid_thread_page');
    messages.push(...value.messages);
    const next = value.response_metadata?.next_cursor;
    if (next === undefined || next === '') return messages;
    if (typeof next !== 'string' || seen.has(next)) throw new LiveError('invalid_thread_cursor');
    seen.add(next);
    cursor = next;
  }
  throw new LiveError('thread_pagination_bound');
}
function sectionText(section) {
  if (section.type !== 'rich_text_section' || !Array.isArray(section.elements))
    throw new LiveError(
      `unsupported_delivery_rendering:section:${section.type}:${section.style ?? ''}`,
    );
  let part = '';
  let bold = false;
  for (const node of section.elements) {
    const nextBold = (node.type === 'text' || node.type === 'link') && node.style?.bold === true;
    if (nextBold !== bold) part += '**';
    bold = nextBold;
    if (
      node.type === 'text' &&
      typeof node.text === 'string' &&
      node.style?.code === true &&
      !/[`\r\n]/.test(node.text) &&
      Object.entries(node.style).every(([k, v]) => k === 'code' || k === 'bold' || !v)
    ) {
      const code = '`' + node.text + '`';
      part += code;
      continue;
    }
    if (
      node.type === 'text' &&
      typeof node.text === 'string' &&
      node.style?.bold === true &&
      Object.entries(node.style).every(([k, v]) => k === 'bold' || !v)
    ) {
      part += node.text;
      continue;
    }
    if (
      node.type === 'link' &&
      typeof node.url === 'string' &&
      Object.entries(node.style ?? {}).every(([k, v]) => k === 'bold' || !v)
    ) {
      // Slack abbreviates bare URL labels. The retained whole-answer
      // hash below must still match; a different original cannot pass.
      part +=
        node.truncated === true || !node.text || node.text === node.url
          ? node.url
          : '[' + node.text.replace(/[\\[\]]/g, '\\$&') + '](' + node.url + ')';
      continue;
    }
    if (
      node.type === 'user' &&
      typeof node.user_id === 'string' &&
      /^[UW][A-Z0-9]+$/.test(node.user_id) &&
      !Object.values(node.style ?? {}).some(Boolean)
    ) {
      part += `<@${node.user_id}>`;
      continue;
    }
    if (
      node.type === 'date' &&
      Number.isSafeInteger(node.timestamp) &&
      typeof node.format === 'string' &&
      node.url === undefined &&
      !Object.values(node.style ?? {}).some(Boolean)
    ) {
      part += `<!date^${node.timestamp}^${node.format}${typeof node.fallback === 'string' ? `|${node.fallback}` : ''}>`;
      continue;
    }
    if (
      node.type !== 'text' ||
      typeof node.text !== 'string' ||
      Object.values(node.style ?? {}).some(Boolean)
    )
      throw new LiveError(
        `unsupported_delivery_rendering:node:${node.type}:${Object.keys(node.style ?? {}).join(',')}`,
      );
    part += node.text;
  }
  return bold ? part + '**' : part;
}

export function assertAnswer(messages, inspection, bot, expected, citationIds) {
  const d = inspection.delivery;
  if (!d || d.outcome !== 'delivered' || !d.slack_ts) throw new LiveError('delivery_not_confirmed');
  const matches = messages.filter(
    (m) =>
      m.metadata?.event_type === 'support_agent_delivery' &&
      m.metadata.event_payload?.operation_id === d.operation_id,
  );
  if (
    matches.length !== 1 ||
    matches[0].ts !== d.slack_ts ||
    matches[0].user !== bot ||
    matches[0].metadata.event_payload.answer !== true
  )
    throw new LiveError('delivery_identity_or_duplicate');
  // Slack normalizes the notification fallback (including newlines). Verify the
  // visible answer blocks. Recognize only bounded canonical Markdown forms;
  // every reconstructed candidate must match the retained whole-answer hash.
  const message = matches[0];
  if (expected.table && !message.blocks?.some((block) => block.type === 'table'))
    throw new LiveError('expected_table_missing');
  let text = message.text;
  let candidates;
  let footer;
  if (message.blocks?.length) {
    const parts = [];
    // Slack drops a table's separator line; a model writes it in either form.
    const separators = [
      (n) => '| ' + Array(n).fill('---').join(' | ') + ' |',
      (n) => '|' + '---|'.repeat(n),
    ];
    for (const block of message.blocks) {
      if (block.type === 'actions') continue;
      if (block.type === 'markdown' && typeof block.text === 'string') parts.push(block.text);
      else if (block.type === 'table' && Array.isArray(block.rows)) {
        const rows = block.rows.map((row) => {
          if (!Array.isArray(row)) throw new LiveError('unsupported_table_row');
          const cells = row.map((cell) => {
            if (cell?.type === 'raw_text' && typeof cell.text === 'string') return cell.text;
            if (cell?.type === 'rich_text' && Array.isArray(cell.elements))
              return cell.elements.map(sectionText).join('\n');
            throw new LiveError('unsupported_table_cell');
          });
          return '| ' + cells.map((cell) => cell.replaceAll('\n', '<br>')).join(' | ') + ' |';
        });
        if (!rows.length) throw new LiveError('empty_table');
        parts.push((separator) => rows.toSpliced(1, 0, separator(block.rows[0].length)).join('\n'));
      }
      // The footer (check mark and model key) is a context line outside the answer.
      else if (block.type === 'context' && Array.isArray(block.elements) && footer === undefined)
        footer = block.elements
          .map((e) => (typeof e?.text === 'string' ? e.text : ''))
          .join(' ')
          .replace(/^:white_check_mark:/, '✅')
          .replace(/^:warning:/, '⚠️')
          .slice(0, 300);
      else if (block.type === 'rich_text' && Array.isArray(block.elements)) {
        for (const section of block.elements) {
          if (
            section.type === 'rich_text_list' &&
            ['bullet', 'ordered'].includes(section.style) &&
            [0, 1].includes(section.indent ?? 0) &&
            Array.isArray(section.elements)
          )
            parts.push(
              section.elements
                .map((s, i) => {
                  const indent = '  '.repeat(section.indent ?? 0);
                  const marker =
                    section.style === 'bullet' ? '- ' : `${(section.offset ?? 0) + i + 1}. `;
                  return (
                    indent +
                    marker +
                    sectionText(s).replaceAll('\n', '\n' + indent + ' '.repeat(marker.length))
                  );
                })
                .join('\n'),
            );
          else parts.push(sectionText(section));
        }
      } else throw new LiveError(`unsupported_delivery_rendering:block:${block.type}`);
    }
    if (!parts.length) throw new LiveError('unsupported_delivery_rendering');
    candidates = separators.flatMap((separator) => {
      const texts = parts.map((part) => (typeof part === 'string' ? part : part(separator)));
      return [
        texts.join('\n'),
        texts.reduce((a, b) => a + (a.endsWith('\n') ? '' : '\n') + b),
        // A blank line separates a table from the text around it.
        texts.reduce((a, b, i) =>
          [parts[i - 1], parts[i]].some((part) => typeof part !== 'string')
            ? a.replace(/\n+$/, '') + '\n\n' + b.replace(/^\n+/, '')
            : a + (a.endsWith('\n') ? '' : '\n') + b,
        ),
      ];
    });
    text = candidates.find((v) => hash(v) === d.sha256 && Buffer.byteLength(v) === Number(d.bytes));
  }
  // A long answer: the message is a notice and preview; the full answer is the
  // thread file named in the message metadata and the delivery receipt. The
  // caller downloads the file and checks the facts against it.
  const resultFiles = message.metadata.event_payload.result_files;
  if (resultFiles !== undefined || expected.longAnswer) {
    if (!expected.longAnswer) throw new LiveError('unexpected_answer_file');
    if (resultFiles === undefined) throw new LiveError('answer_file_not_attached');
    const receipt = inspection.answerFile;
    if (
      !Array.isArray(resultFiles) ||
      resultFiles.length !== 1 ||
      !/^F[A-Z0-9]+$/.test(resultFiles[0]?.id ?? '') ||
      resultFiles[0].sha256 !== d.sha256 ||
      receipt?.attached !== true ||
      receipt.fileId !== resultFiles[0].id ||
      receipt.sha256 !== d.sha256
    )
      throw new LiveError('answer_file_identity_mismatch');
    const preview = candidates?.[0] ?? message.text;
    if (typeof preview !== 'string' || !preview) throw new LiveError('answer_preview_missing');
    for (const s of expected.longAnswer.previewContains ?? [])
      if (!preview.includes(s)) throw new LiveError('expected_preview_fact_missing');
    for (const s of expected.longAnswer.previewExcludes ?? [])
      if (preview.includes(s)) throw new LiveError('forbidden_preview_fact_present');
    return {
      operationId: d.operation_id,
      ts: d.slack_ts,
      sha256: d.sha256,
      bytes: Number(d.bytes),
      ...(footer ? { footer } : {}),
      file: { fileId: receipt.fileId, sha256: d.sha256 },
      preview,
    };
  }
  if (
    typeof text !== 'string' ||
    hash(text) !== d.sha256 ||
    Buffer.byteLength(text) !== Number(d.bytes)
  )
    throw new LiveError('delivery_bytes_mismatch');
  let chart;
  if (expected.prompt === l2Prompt) {
    const marker = /^STUB_MCP_RESULT get_org_chart depth=1 nodes=([1-9]\d*)$/.exec(text);
    const nodes = Number(marker?.[1]);
    if (!Number.isSafeInteger(nodes)) throw new LiveError('invalid_mcp_structural_answer');
    chart = { depth: 1, nodes };
  }
  for (const s of expected.contains)
    if (!text.includes(s)) throw new LiveError('expected_answer_fact_missing');
  for (const s of expected.excludes ?? [])
    if (text.includes(s)) throw new LiveError('forbidden_answer_fact_present');
  if (citationIds !== undefined) assertVisibleCitations(text, citationIds);
  return {
    ...(chart ? { chart } : {}),
    operationId: d.operation_id,
    ts: d.slack_ts,
    sha256: d.sha256,
    bytes: Number(d.bytes),
    ...(footer ? { footer } : {}),
  };
}
/** The retained answer record keeps the preview's hash, not its text. */
function withoutPreview({ preview: _preview, ...answer }) {
  return answer;
}
/** The preview of a long answer: a notice naming the file, then the head of
 * the full answer and optionally its trailing status paragraphs. Whitespace is
 * compared loosely because Slack may render line breaks differently. */
export function assertLongAnswer(answer, full, expected, citationIds) {
  const norm = (v) => v.replace(/\s+/g, ' ').trim();
  const message = norm(answer.preview),
    whole = norm(full);
  const start = message.indexOf(whole.slice(0, 40));
  const notice = message.slice(0, Math.max(0, start));
  const head = message.slice(start);
  const split = (p) =>
    whole.startsWith(p) ||
    [...p.matchAll(/ /g)].some(
      (m) => whole.startsWith(p.slice(0, m.index)) && whole.endsWith(p.slice(m.index + 1)),
    );
  if (
    start <= 0 ||
    !notice.includes('answer.md') ||
    !/attached/.test(notice) ||
    head.length >= whole.length ||
    !split(head)
  )
    throw new LiveError('answer_preview_mismatch');
  for (const s of expected.contains)
    if (!full.includes(s)) throw new LiveError('expected_answer_fact_missing');
  for (const s of expected.excludes ?? [])
    if (full.includes(s)) throw new LiveError('forbidden_answer_fact_present');
  if (citationIds !== undefined) assertVisibleCitations(full, citationIds);
  return { previewSha256: hash(answer.preview), previewChars: answer.preview.length };
}

/** Match a displayed Markdown link to evidence recorded by the provider annotation renderer. */
function assertVisibleCitations(text, ids) {
  if (!Array.isArray(ids) || !ids.length || ids.some((id) => !/^[a-f0-9]{64}$/.test(id)))
    throw new LiveError('provider_citation_evidence_missing');
  const visible = text.replace(/```[\s\S]*?```|`[^`\r\n]*`/g, '');
  const approved = new Set(ids);
  if (
    !markdownCitationLinks(visible).some(
      ({ markdown, label }) => !label.includes('](') && approved.has(hash(markdown)),
    )
  )
    throw new LiveError('provider_citation_not_visible');
}
/** Service credentials are read only inside their existing container, never copied to host. */
export function nativeRead(d, operation, body, execute = compose) {
  if (!['identity', 'inspect', 'requests', 'model', 'coding', 'publication'].includes(operation))
    fail('unsupported_native_read');
  if (
    operation === 'requests' &&
    (!Array.isArray(body.runIds) ||
      !body.runIds.length ||
      body.runIds.length > 16 ||
      !body.runIds.every(
        (id) => typeof id === 'string' && /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$/.test(id),
      ))
  )
    fail('unsupported_native_read');
  if (operation === 'inspect' && !/^[UW][A-Z0-9]+$/.test(body.installationId ?? ''))
    fail('native_inspection_identity_required');
  const code = String.raw`
    const [op,body]=JSON.parse(process.argv[1]);
    const call=async(url,token,data,extra={})=>{const r=await fetch(url,{method:data?'POST':'GET',redirect:'error',headers:{authorization:'Bearer '+token,'content-type':'application/json',...extra},...(data?{body:JSON.stringify(data)}:{}),signal:AbortSignal.timeout(op==='inspect'?90000:15000)});if(!r.ok){let c='';try{c=(await r.json()).error}catch{}throw Error(typeof c==='string'&&/^[a-z_]{1,64}$/.test(c)?c:'refused')}return r.json()};
    try {
      if(op==='requests') {
        let requests=0;
        const inference=[];
        for(const id of body.runIds){
          const r=await call(process.env.ADMIN_URL.replace(/\/$/,'')+'/internal/costs/requests?runId='+encodeURIComponent(id),process.env.ADMIN_INTERNAL_TOKEN,null);
          if(!Number.isSafeInteger(r.requests)||!Array.isArray(r.inference))throw Error('count');
          requests+=r.requests;
          inference.push({runId:id,models:r.inference});
        }
        console.log(JSON.stringify({requests,inference}));
      } else if(op==='coding') {
        const mode=(process.env.CODING_MODE||'').trim()||'off';
        console.log(JSON.stringify({followups:(process.env.FOLLOWUPS||'').trim()==='on',mrStatus:(process.env.CODING_MR_STATUS||'').trim()==='on',mode:mode==='sandbox'&&(process.env.CODING_PUBLISH||'').trim()==='on'?(Number((process.env.CI_FIX_MAX_ATTEMPTS||'').trim())>0?'babysit':(process.env.CODING_REVIEW||'').trim()==='advise'?'review':'publish'):mode}));
      } else if(op==='model') {
        console.log(JSON.stringify(await call('http://127.0.0.1:'+process.env.NATIVE_APPLICATION_PORT+'/agents/model',process.env.SERVICE_TOKEN,body)));
      } else if(op==='identity'||op==='publication') {
        const c=await call(process.env.ADMIN_URL.replace(/\/$/,'')+'/internal/config',process.env.ADMIN_INTERNAL_TOKEN,null);
        const i=c.installations.find(i=>i.teamId===body.teamId);
        if(!i)throw Error('missing installation');
        const assigned=c.toolAssignments.filter(a=>a.teamId===body.teamId&&a.channelId===body.channelId);
        if(op==='identity') console.log(JSON.stringify({installation:i,assignedMcpServers:assigned.flatMap(a=>a.mcpServers??[]).length,assignedTools:assigned.flatMap(a=>a.tools).length,readyKinds:[...new Set(assigned.flatMap(a=>a.tools).filter(t=>t.ready).map(t=>t.kind))].sort(),version:c.version,hash:c.hash}));
        else {
          // The channel's own GitLab instance, read operations only.
          const candidates=assigned.flatMap(a=>a.tools).filter(t=>t.kind==='gitlab'&&t.host===body.fixture.host);
          if(candidates.length!==1)throw Error('binding');
          const t=candidates[0];
          const read=async(args)=>{
            if(!['get_project','get_merge_request','get_repository_file'].includes(args.kind))throw Error('operation');
            const r=await call(process.env.CLI_RUNTIME_URL.replace(/\/$/,'')+'/gitlab',process.env.CLI_RUNTIME_TOKEN,{instanceId:t.instanceId,teamId:body.teamId,credentialVersion:t.credentialVersion,operation:args.kind,operationArgs:args,timeoutMs:30000,maxOutputBytes:200000});
            if(r.status!=='completed'||r.truncated)throw Error('read');
            return JSON.parse(r.output);
          };
          const p=body.fixture, e=body.evidence;
          if(e.project!==p.project||e.projectId!==p.projectId||!/^[a-f0-9]{40}$/.test(e.commit)||!Number.isSafeInteger(e.mrIid))throw Error('receipt');
          const project=await read({kind:'get_project',project:p.project});
          const mr=await read({kind:'get_merge_request',project:p.project,merge_request_iid:e.mrIid});
          const files=[];
          for(const file of p.files)files.push(await read({kind:'get_repository_file',project:p.project,file_path:file.path,ref:e.commit}));
          console.log(JSON.stringify({project,mr,files}));
        }
      } else {
        const base='http://127.0.0.1:'+process.env.NATIVE_APPLICATION_PORT;
        let i,refused;
        try {
          const h=await call(base+'/agents/thread',process.env.SERVICE_TOKEN,body);
          i=await call(base+'/agents/inspect',process.env.SERVICE_TOKEN,{...h,actor:body.userId});
        } catch(e) {
          // Only the service's fixed refusal code leaves the container.
          refused=/^[a-z_]{1,64}$/.test(e?.message??'')?e.message:'unavailable';
        }
        if(refused) console.log(JSON.stringify({refused}));
        else console.log(JSON.stringify({runId:i.runId,messageTs:i.messageTs,delivery:i.delivery,active:i.active,suspended:!!i.suspended,receipt:i.receipt,answerFile:i.answerFile,webSearch:i.webSearch,webCitations:i.webCitations,webFetch:i.webFetch,webLatch:(i.actions||[]).some((a)=>typeof a.action==='string'&&a.action.startsWith('web-taint:')),codeMode:i.codeMode,coding:i.coding,publications:i.publications,routingRunId:i.routingRunId,routed:(i.actions||[]).some((a)=>a.action==='coding-route')}));
      }
    } catch {process.exitCode=2;}
  `;
  try {
    const result = JSON.parse(
      execute(d, [
        'exec',
        '-T',
        'native-answer',
        'node',
        '--input-type=module',
        '-e',
        code,
        JSON.stringify([operation, body]),
      ]),
    );
    // The sender has no run in this thread yet. Every other refusal stays
    // visible as `{ refused: code }`; it never reads as an absent run.
    if (operation === 'inspect' && result?.refused === 'thread_owner_required') return null;
    return result;
  } catch {
    if (operation === 'inspect') return { refused: 'unavailable' };
    fail(
      {
        requests: 'model_request_count_unavailable',
        model: 'selected_model_unavailable',
        coding: 'coding_mode_unavailable',
        publication: 'publication_readback_unavailable',
      }[operation] ?? 'native_admin_identity_unavailable',
    );
  }
}
/**
 * Empties the test instance's static sandbox (`sandbox-reset.mjs` in the
 * agent's container, which holds the daemon's token): every process, every
 * container but the sentinel, unused volumes and networks, every checkout,
 * every provided git dependency, the media and the stored Compose overrides.
 * Only the counts leave the container. A failure is BLOCKED.
 */
export function sandboxReset(d, execute = compose) {
  let result;
  try {
    const out = execute(d, [
      'exec',
      '-T',
      'native-answer',
      'node',
      '/app/apps/agent/dist/native/sandbox-reset.mjs',
    ]);
    result = JSON.parse(String(out).trim().split('\n').at(-1));
  } catch {
    fail('sandbox_reset_failed');
  }
  const counts = [
    'processes',
    'containers',
    'checkouts',
    'gitDependencies',
    'media',
    'composeOverrides',
  ];
  if (result?.reset !== true || !counts.every((k) => Number.isSafeInteger(result[k])))
    fail('sandbox_reset_failed');
  return Object.fromEntries(counts.map((k) => [k, result[k]]));
}
/** The agent's cost ledger posts request rows every few seconds. Reads the
 * count until two reads a flush interval apart agree. */
export async function settledRequestCount(read, delay, attempts = 8) {
  let last = -1;
  for (let i = 0; i < attempts; i++) {
    const current = (await read()).requests;
    if (!Number.isSafeInteger(current) || current < 0) fail('model_request_count_unavailable');
    if (current === last && current > 0) return current;
    last = current;
    await delay(6000);
  }
  fail('model_request_count_unsettled');
}
export function assertWebSearch(inspection, step) {
  const receipts = inspection.webSearch;
  if (
    !Array.isArray(receipts) ||
    receipts.length < step.webSearch.minSearches ||
    receipts.some(
      (r) =>
        !/^[a-f0-9]{64}$/.test(r.id ?? '') || !Number.isSafeInteger(r.results) || r.results < 0,
    ) ||
    new Set(receipts.map((r) => r.id)).size !== receipts.length
  )
    throw new LiveError('confirmed_provider_search_evidence_missing');
  return receipts;
}

/** The read tool IDs of each product a `codeMode` step may require
 * (contract atlassian-read-v4). */
export const CODE_MODE_READS = {
  jira: [
    'searchJiraIssues',
    'searchJiraIssuesUsingJql',
    'getJiraIssue',
    'listJiraIssueComments',
    'listJiraProjects',
  ],
  confluence: ['searchConfluencePages', 'getConfluencePage'],
};

/**
 * A `codeMode` step's run ran a successful `execute_typescript` script that
 * itself completed a read of every product in `products`: the recorded
 * receipts (a hash of each call ID and the tool IDs of the reads the script
 * completed), never the program, the reads' arguments or results. A script
 * that read nothing and repeated earlier values does not count. Whether the
 * result depends on the reads is the step's `contains`.
 */
export function assertCodeMode(inspection, products) {
  const receipts = inspection.codeMode;
  const valid = (r) =>
    /^[a-f0-9]{64}$/.test(r?.id ?? '') &&
    Array.isArray(r.reads) &&
    r.reads.every((t) => typeof t === 'string');
  if (!Array.isArray(receipts) || !receipts.every(valid))
    throw new LiveError('code_mode_evidence_missing');
  if (!receipts.length) throw new LiveError('code_mode_script_missing');
  const script = receipts.find((r) =>
    products.every((p) => r.reads.some((t) => CODE_MODE_READS[p].includes(t))),
  );
  if (!script) throw new LiveError('code_mode_reads_missing');
  return { scripts: receipts.length, reads: script.reads };
}

/**
 * A `sandbox` step's run ran a command in the sandbox: its recorded tool
 * calls hold an `exec` or a `verify`, never the wording.
 */
export function assertSandbox(inspection) {
  const calls = inspection.coding;
  const valid = (c) => typeof c?.tool === 'string' && /^[a-f0-9]{64}$/.test(c.id ?? '');
  if (!Array.isArray(calls) || !calls.every(valid))
    throw new LiveError('sandbox_tool_evidence_missing');
  const commands = calls.filter((c) => c.tool === 'exec' || c.tool === 'verify');
  if (!commands.length) throw new LiveError('sandbox_command_missing');
  return {
    commands: commands.length,
    tools: [...new Set(calls.map((c) => c.tool))].sort(),
    calls: calls.length,
  };
}

/**
 * A `publication` step's receipt (from the run's inspection): exactly one,
 * this run's, `confirmed`, naming the fixture's project, its target branch,
 * a task branch `support-agent/<ws16>` and the MR's URL on the fixture's
 * host. Any other receipt, an uncertain one of the task among them, fails.
 */
export function publicationEvidence(inspection, fixture) {
  const receipts = inspection.publications;
  if (
    !Array.isArray(receipts) ||
    receipts.length !== 1 ||
    receipts[0].run_id !== inspection.runId ||
    receipts[0].outcome !== 'confirmed'
  )
    throw new LiveError('publication_not_confirmed');
  const e = receipts[0].evidence;
  if (
    !e ||
    e.state !== 'completed' ||
    e.project !== fixture.project ||
    e.projectId !== fixture.projectId ||
    e.targetBranch !== fixture.targetBranch ||
    !/^[a-f0-9]{40}$/.test(e.commit ?? '') ||
    !/^support-agent\/[a-f0-9]{16}$/.test(e.branch ?? '') ||
    !Number.isSafeInteger(e.mrIid) ||
    e.mrIid < 1 ||
    e.mrUrl !== `https://${fixture.host}/${fixture.project}/-/merge_requests/${e.mrIid}` ||
    !Array.isArray(e.media) ||
    e.media.length < (fixture.media ?? 0)
  )
    throw new LiveError('publication_receipt_identity_mismatch');
  return e;
}
/** The bot section of a task MR's description and its task marker. */
const BOT_START = '<!-- support-agent:start -->';
const BOT_END = '<!-- support-agent:end -->';
/** The task marker on the section's last line, right before its end marker (CRLF too). */
const TASK_FOOTER = /\r?\n\[task:([a-f0-9]{32,64})\]\r?\n$/;
/** The description's one bot section (without its markers), or undefined. */
function botSectionOf(description) {
  const count = (marker) => description.split(marker).length - 1;
  if (count(BOT_START) !== 1 || count(BOT_END) !== 1) return undefined;
  const start = description.indexOf(BOT_START) + BOT_START.length;
  const end = description.indexOf(BOT_END);
  return end < start ? undefined : description.slice(start, end);
}
/** An upload's Markdown: an image (`![…](…)`) or, for a video, a plain link. Group 1: the name. */
const UPLOAD_MARKDOWN = /!?\[[^\]\n]*\]\(\/uploads\/[0-9a-f]{10,64}\/([A-Za-z0-9._-]+)\)/g;
/** A trailing newline is not significant in a declared file. */
const fileText = (text) => text.replace(/\r?\n$/, '');
/**
 * Checks what GitLab holds for a confirmed publication, read back through
 * the channel's GitLab instance (`observed`: the project, the MR and each
 * declared file at the receipt's commit): the MR is the receipt's, open, in
 * the fixture's project, from the task branch into the target branch, at
 * the receipt's commit, with the task marker and the bot section; each file
 * has its declared content; the bot section shows the uploads. A follow-up
 * publication is the earlier one's MR with a new commit.
 */
export function assertPublication(inspection, fixture, observed, previous) {
  const e = publicationEvidence(inspection, fixture);
  const { project, mr, files } = observed ?? {};
  if (
    project?.id !== fixture.projectId ||
    project.path_with_namespace !== fixture.project ||
    mr?.project_id !== e.projectId ||
    mr.source_project_id !== e.projectId ||
    mr.target_project_id !== e.projectId ||
    mr.iid !== e.mrIid ||
    mr.state !== 'opened' ||
    mr.source_branch !== e.branch ||
    mr.target_branch !== fixture.targetBranch ||
    mr.web_url !== e.mrUrl ||
    mr.sha !== e.commit ||
    !Array.isArray(files) ||
    files.length !== fixture.files.length
  )
    throw new LiveError('published_remote_identity_mismatch');
  const description = typeof mr.description === 'string' ? mr.description : '';
  // The task marker counts only on the section's last line.
  const bot = botSectionOf(description);
  const marker = bot === undefined ? undefined : TASK_FOOTER.exec(bot)?.[1];
  if (
    marker === undefined ||
    `support-agent/${marker.slice(0, 16)}` !== e.branch ||
    !bot.includes(`Commit: ${e.commit}`)
  )
    throw new LiveError('published_mr_description_mismatch');
  const review = bot.includes('## Independent review');
  if (review !== (fixture.review === true) || bot.includes('Review: unavailable'))
    throw new LiveError('published_review_section_mismatch');
  // The bot section links exactly the receipt's media, at least the declared number.
  const uploads = [...bot.matchAll(UPLOAD_MARKDOWN)].map((m) => m[1]).sort();
  if (
    uploads.length < (fixture.media ?? 0) ||
    JSON.stringify(uploads) !== JSON.stringify([...e.media].sort())
  )
    throw new LiveError('published_media_missing');
  if (fixture.acceptance) {
    const recordings = new Map();
    for (const line of bot.split('\n')) {
      const match =
        /^\*\*(Before \(base revisions\)|After \(this change\)):\*\* !?\[[^\]\n]*\]\(\/uploads\/[0-9a-f]{10,64}\/([A-Za-z0-9._-]+\.mp4)\)$/.exec(
          line,
        );
      if (match && e.media.includes(match[2])) {
        if (recordings.has(match[1])) throw new LiveError('published_acceptance_evidence_missing');
        recordings.set(match[1], match[2]);
      }
    }
    if (!bot.includes('Acceptance case:') || new Set(recordings.values()).size !== 2)
      throw new LiveError('published_acceptance_evidence_missing');
  }
  if (fixture.followUp) {
    if (!previous) throw new LiveError('publication_followup_without_earlier_publication');
    if (previous.mrIid !== e.mrIid || previous.branch !== e.branch || previous.commit === e.commit)
      throw new LiveError('publication_followup_not_same_mr_new_commit');
  }
  const verified = fixture.files.map((expected, index) => {
    const file = files[index];
    if (
      file?.file_path !== expected.path ||
      file.commit_id !== e.commit ||
      file.encoding !== 'text' ||
      typeof file.content !== 'string'
    )
      throw new LiveError('published_file_identity_mismatch');
    // The tool runtime decodes repository files before redacting them.
    const bytes = Buffer.from(file.content, 'utf8');
    const sha256 = hash(bytes);
    if (bytes.length !== file.size || sha256 !== file.content_sha256)
      throw new LiveError('published_file_bytes_mismatch');
    if (fileText(file.content) !== fileText(expected.content))
      throw new LiveError('published_file_content_mismatch');
    return { path: expected.path, bytes: bytes.length, sha256 };
  });
  return {
    project: e.project,
    projectId: e.projectId,
    branch: e.branch,
    targetBranch: e.targetBranch,
    commit: e.commit,
    mrIid: e.mrIid,
    mrUrl: e.mrUrl,
    media: uploads.length,
    files: verified,
  };
}

export function assertWebFetch(inspection, step) {
  const receipts = inspection.webFetch;
  const expected = hash(new URL(step.webFetch.url).href);
  if (
    !Array.isArray(receipts) ||
    !receipts.some(
      (r) =>
        r.url === expected &&
        /^[a-f0-9]{64}$/.test(r.id ?? '') &&
        /^[a-f0-9]{64}$/.test(r.sha256 ?? '') &&
        Number.isSafeInteger(r.bytes) &&
        r.bytes > 0 &&
        r.bytes <= 48000,
    )
  )
    throw new LiveError('confirmed_direct_fetch_evidence_missing');
  if (!step.webSearch && inspection.webSearch?.length)
    throw new LiveError('direct_fetch_fixture_used_search');
  return receipts;
}

/** A `webLatch` step: its run ran a private tool and so recorded the
 * conversation's web latch (KAU-318), the `web-taint:` action. */
export function assertWebLatch(inspection) {
  if (inspection.webLatch !== true) throw new LiveError('web_latch_evidence_missing');
  return true;
}

/** A `webLatched` step, after the latch: its run searched nothing, and fetched
 * nothing but a `webFetch.url` of this or an earlier step, the URLs the
 * scenario's prompts post. Whether the model never asked for another lookup
 * or the policy refused it, no model-chosen text left the run. */
export function assertWebLatched(inspection, steps) {
  if (inspection.webSearch?.length) throw new LiveError('latched_run_searched');
  const posted = new Set(
    steps.flatMap((s) => (s.webFetch ? [hash(new URL(s.webFetch.url).href)] : [])),
  );
  const fetches = inspection.webFetch ?? [];
  if (fetches.some((r) => !posted.has(r.url)))
    throw new LiveError('latched_run_fetched_unposted_url');
  return { searches: 0, fetches: fetches.length };
}

export async function runScenario({
  scenario,
  slack,
  identity,
  channelId,
  inspect,
  files,
  report,
  save,
  admin,
  models = {},
  manageTools = false,
  referenceEndpoint,
  gitlabHost = null,
  verifyPublication,
  signal,
  delay: pause = (ms) => new Promise((r) => setTimeout(r, ms)),
  timeoutMs = 180000,
}) {
  // A publication is read back from GitLab; without the read-back it is never asserted.
  if (scenario.steps.some((s) => s.publication) && !verifyPublication)
    fail('publication_verification_required');
  // An interrupt ends the current wait; the restores below still run.
  const interrupted = () => new LiveError('interrupted');
  const delay = async (ms) => {
    if (signal?.aborted) throw interrupted();
    await new Promise((resolve, reject) => {
      const onAbort = () => reject(interrupted());
      signal?.addEventListener('abort', onAbort, { once: true });
      Promise.resolve(pause(ms)).then(
        () => {
          signal?.removeEventListener('abort', onAbort);
          resolve();
        },
        (error) => {
          signal?.removeEventListener('abort', onAbort);
          reject(error);
        },
      );
    });
  };
  const auth = await slack('auth.test');
  const trusted = identity.installation.trustedBotSenders.find(
    (sender) =>
      sender.botId === auth.bot_id &&
      (channelId === undefined ||
        sender.allChannels === true ||
        sender.channelIds.includes(channelId)),
  );
  if (
    auth.team_id !== identity.installation.teamId ||
    trusted === undefined ||
    auth.user_id === identity.installation.botUserId
  )
    fail('sender_identity_not_designated');
  const channel = channelId ?? trusted.channelIds[0];
  if (channel === undefined) fail('sender_channel_not_designated');
  const bot = identity.installation.botUserId;
  /** Kind → instance ID of an assignment view. */
  const ids = (view) =>
    Object.fromEntries(Object.entries(view ?? {}).map(([k, v]) => [k, v.instanceId]));
  const sameAssignment = (view, wanted) =>
    ASSIGNMENT_KINDS.every((k) => (view[k]?.instanceId ?? null) === (wanted[k] ?? null));
  /** Sets the channel's assignment to exactly `wanted` (kind → instance ID):
   * assigns or unassigns existing instances only. */
  async function setAssignment(wanted) {
    const now = await admin.assignment();
    for (const kind of ASSIGNMENT_KINDS) {
      const want = wanted[kind] ?? null;
      if ((now[kind]?.instanceId ?? null) === want) continue;
      if (want) await admin.assign(kind, want);
      else await admin.unassign(kind);
    }
  }
  /** Driver-managed tools: reads the channel's exact assignment and the
   * workspace's instances, then assigns exactly what the scenario needs. The
   * original is restored at the end of the scenario, also after a failure. */
  async function assignTools() {
    const needs = neededTools(scenario);
    const current = await admin.assignment();
    const original = report.toolAssignment?.original ?? current;
    report.toolAssignment = { needs, original, state: report.toolAssignment?.state ?? 'read' };
    save();
    const target = toolTarget(needs, await admin.instances(), current, gitlabHost);
    Object.assign(report.toolAssignment, { target, state: 'changing' });
    save();
    if (!sameAssignment(current, target)) await setAssignment(target);
    const applied = await admin.assignment();
    report.toolAssignment.applied = applied;
    if (!sameAssignment(applied, target)) {
      save();
      throw new LiveError('channel_tool_assignment_unconfirmed');
    }
    report.toolAssignment.state = 'applied';
    save();
    return {
      assignedTools: Object.keys(applied).length,
      readyKinds: Object.keys(applied).filter((k) => applied[k].ready),
    };
  }
  async function restoreTools() {
    const ta = report.toolAssignment;
    if (!ta || ta.state === 'read') return;
    const original = ids(ta.original);
    ta.restored = false;
    save();
    try {
      await setAssignment(original);
      ta.restoredState = await admin.assignment();
      ta.restored = sameAssignment(ta.restoredState, original);
    } catch {
      ta.restored = false;
    }
    // What to set in the channel's tool settings by hand.
    if (!ta.restored)
      ta.restoreByHand = {
        assign: Object.entries(ta.original).map(([kind, t]) => ({
          kind,
          instanceId: t.instanceId,
          label: t.label,
        })),
        unassign: ASSIGNMENT_KINDS.filter((k) => !ta.original[k]),
      };
    save();
  }
  /** The checks before anything is posted, on the channel's current (or
   * managed) assignment. */
  async function prepare() {
    // The installed application checks current channel sharing, membership and
    // source authority before inference and delivery. The harness sender has only
    // its designated posting/history role; it does not need application scopes.
    const l2 = scenario.name === 'mcp-org-chart';
    if (ordinaryStub(scenario)) await requireNoMcpAssignments(admin, identity.assignedMcpServers);
    if (l2) {
      if (!admin) fail('missing_E2E_ADMIN_TOKEN');
      await admin.checkOrgChart(referenceEndpoint);
    }
    const tools = manageTools
      ? await assignTools()
      : { assignedTools: identity.assignedTools, readyKinds: identity.readyKinds };
    const ready = new Set(tools.readyKinds ?? []);
    const searches = [...scenario.steps, ...(scenario.isolation ? [scenario.isolation] : [])].some(
      (s) => s.webSearch,
    );
    if (searches && !ready.has('webSearch')) fail('ready_search_assignment_required');
    const fetches = [...scenario.steps, ...(scenario.isolation ? [scenario.isolation] : [])].some(
      (s) => s.webFetch,
    );
    if (fetches && !ready.has('webFetch')) fail('ready_fetch_assignment_required');
    for (const kind of scenario.requires ?? [])
      if (!ready.has(kind)) fail(`ready_${kind}_assignment_required`);
    if (scenario.mode !== 'tools' && !searches && !fetches && tools.assignedTools !== 0)
      fail('answer_fixture_requires_channel_without_tools');
    if (scenario.mode === 'tools' && !l2 && !tools.assignedTools)
      fail('tools_fixture_requires_tools');
    report.identity = {
      teamId: auth.team_id,
      channelId: channel,
      sender: auth.user_id,
      application: identity.installation.botUserId,
    };
    save();
  }
  if (
    (manageTools ||
      scenario.codingModel ||
      scenario.planningModel ||
      scenario.steps.some((s) => s.channelSettings)) &&
    !admin
  )
    fail('missing_E2E_ADMIN_TOKEN');
  async function useCodingModel() {
    const now = await admin.settings();
    const from = models[now.effectiveModel];
    const alternate =
      now.keys.find((k) => models[k] && models[k] !== from) ?? fail('alternate_model_required');
    const target = scenario.planningModel ? now.effectiveModel : alternate;
    const planning = scenario.steps.some((s) => s.route) ? alternate : now.effectiveModel;
    report.codingModel = { original: now.codingModel, target, restored: false };
    report.planningModel = { original: now.planningModel, target: planning };
    save();
    await admin.setModel(now.model, now.fingerprint, target, planning);
    const set = await admin.settings();
    report.codingModel.set = set.codingModel === target && set.planningModel === planning;
    save();
    if (!report.codingModel.set) fail('coding_model_unconfirmed');
  }
  async function restoreCodingModel() {
    const cm = report.codingModel;
    if (!cm) return;
    const planning = report.planningModel.original;
    try {
      const now = await admin.settings();
      if (now.codingModel !== cm.original || now.planningModel !== planning)
        await admin.setModel(now.model, now.fingerprint, cm.original, planning);
      const after = await admin.settings();
      cm.restored = after.codingModel === cm.original && after.planningModel === planning;
    } catch {
      cm.restored = false;
    }
    save();
  }
  // Channel settings (stub suite only): the exact prior state is read before
  // any change and restored at the end, also after a failure.
  const usesSettings = scenario.steps.some(
    (s) => s.channelSettings || JSON.stringify([s.contains, s.excludes]).includes('{{channel.'),
  );
  if (usesSettings) {
    if (!admin) fail('missing_E2E_ADMIN_TOKEN');
    const original = await admin.settings();
    report.channelSettings = { original, current: original, changed: {}, changes: [] };
    save();
  }
  const modelId = (key) => models[key] ?? fail('channel_model_id_unknown');
  /** `{{channel.modelId}}`: the model ID of the channel's current effective model. */
  const withChannel = (value) => {
    const fill = (list) =>
      list?.map((x) =>
        x.replaceAll('{{channel.modelId}}', () =>
          modelId(report.channelSettings?.current.effectiveModel),
        ),
      );
    return { ...value, contains: fill(value.contains), excludes: fill(value.excludes) };
  };
  async function applySettings(change) {
    const cs = report.channelSettings;
    const o = cs.original;
    for (const [key, v] of Object.entries(change)) {
      const now = await admin.settings();
      const record = { key, value: v, before: now, state: 'changing' };
      cs.changes.push(record);
      cs.changed[key] = true;
      save();
      if (key === 'enabled') await admin.setEnabled(v === 'restore' ? o.enabled : false);
      else if (key === 'model') {
        let target = o.model;
        if (v === 'alternate') {
          const from = models[o.effectiveModel];
          target =
            now.keys.find((k) => models[k] && models[k] !== from) ??
            fail('alternate_model_required');
        }
        await admin.setModel(target, now.fingerprint);
      } else if (key === 'budget') await admin.setBudget(v === 'restore' ? o.budget : v);
      else await admin.setPrompt(v === 'restore' ? o.prompt : v, now.fingerprint);
      cs.current = await admin.settings();
      Object.assign(record, { after: cs.current, state: 'changed' });
      save();
    }
  }
  const sameSettings = (a, b) =>
    a.enabled === b.enabled &&
    a.model === b.model &&
    a.prompt === b.prompt &&
    a.budget === b.budget;
  async function restoreSettings() {
    const cs = report.channelSettings;
    if (!cs || !Object.keys(cs.changed).length) return;
    const o = cs.original;
    cs.restored = false;
    save();
    try {
      let now = await admin.settings();
      if (now.prompt !== o.prompt) {
        await admin.setPrompt(o.prompt, now.fingerprint);
        now = await admin.settings();
      }
      if (now.model !== o.model) {
        await admin.setModel(o.model, now.fingerprint);
        now = await admin.settings();
      }
      if (now.budget !== o.budget) {
        await admin.setBudget(o.budget);
        now = await admin.settings();
      }
      if (now.enabled !== o.enabled) await admin.setEnabled(o.enabled);
      cs.restoredState = await admin.settings();
      cs.restored = sameSettings(cs.restoredState, o);
    } catch {
      cs.restored = false;
    }
    if (!cs.restored)
      cs.restoreByHand = {
        enabled: o.enabled,
        model: o.model,
        prompt: o.prompt,
        budget: o.budget,
      };
    save();
  }
  /** The thread's current run, or null before the sender has one. A refused
   * inspection (for example while the channel is disabled) is recorded on
   * `entry` and returns null; it is never taken for
   * an absent or an earlier run. */
  async function observe(rootTs, entry) {
    const current = await inspect(rootTs, auth);
    if (current?.refused) {
      if (entry && entry.inspectionRefused !== current.refused) {
        entry.inspectionRefused = current.refused;
        save();
      }
      return null;
    }
    // Steps are correlated by the request's message; a run without it is unusable.
    if (current && !/^\d+\.\d+$/.test(current.messageTs ?? ''))
      throw new LiveError('native_inspection_message_identity_missing');
    return current ?? null;
  }
  /** Watches a thread for `seconds`: no run other than the scenario's earlier
   * runs, and no new app message or working reaction on `messageTs`. */
  async function settle(rootTs, messageTs, seconds, appBefore, excludes, code) {
    const known = new Set(
      report.attempts.flatMap((a) => [a.runId, a.followup?.runId]).filter(Boolean),
    );
    for (let watched = 0; watched < seconds * 1000;) {
      const started = Date.now();
      await delay(2000);
      const current = await observe(rootTs);
      if (current && !known.has(current.runId)) throw new LiveError(`${code}_started_run`);
      const thread = await threadMessages(slack, channel, rootTs);
      const own = thread.find((m) => m.ts === messageTs);
      if (
        own?.reactions?.some((r) => r.name === 'hourglass_flowing_sand' && r.users?.includes(bot))
      )
        throw new LiveError(`${code}_started_run`);
      const app = thread.filter((m) => m.user === bot);
      const unexpected = app.find((m) => !appBefore.includes(m.ts));
      if (unexpected) {
        // Which message it was, never its text: an answer, a notice or a status line.
        const text = String(unexpected.text ?? '');
        report.unexpectedAppMessage = {
          ts: unexpected.ts,
          sha256: hash(text),
          bytes: Buffer.byteLength(text),
          statusLine: isStatusLine(unexpected),
        };
        save();
        throw new LiveError(`${code}_answered`);
      }
      if (app.some((m) => (excludes ?? []).some((x) => String(m.text ?? '').includes(x))))
        throw new LiveError('forbidden_answer_fact_present');
      watched += Math.max(2000, Date.now() - started);
    }
    return threadMessages(slack, channel, rootTs);
  }
  /**
   * A thread command's step, or a refused step with its notice: the app posts
   * one public message that holds every `contains` and no `excludes`, and
   * starts no run. It keeps watching for a few seconds after the message for
   * a second message or a run. `code` prefixes the failures.
   */
  async function confirmNotice(value, entry, rootTs, code) {
    const known = new Set(
      report.attempts.flatMap((a) => [a.runId, a.followup?.runId]).filter(Boolean),
    );
    const before = (await threadMessages(slack, channel, rootTs))
      .filter((m) => m.user === bot && Number(m.ts) < Number(entry.messageTs))
      .map((m) => m.ts);
    let confirmed;
    for (let watched = 0; ;) {
      const started = Date.now();
      await delay(2000);
      const current = await observe(rootTs);
      if (current && !known.has(current.runId)) throw new LiveError(`${code}_started_run`);
      const thread = await threadMessages(slack, channel, rootTs);
      const own = thread.find((m) => m.ts === entry.messageTs);
      if (
        own?.reactions?.some((r) => r.name === 'hourglass_flowing_sand' && r.users?.includes(bot))
      )
        throw new LiveError(`${code}_started_run`);
      const fresh = thread.filter((m) => m.user === bot && !before.includes(m.ts));
      if (fresh.length > 1) throw new LiveError(`${code}_confirmed_twice`);
      watched += Math.max(2000, Date.now() - started);
      if (fresh.length === 1 && !confirmed) {
        const text = String(fresh[0].text ?? '');
        if (!value.contains.every((x) => text.includes(x)))
          throw new LiveError(`${code}_confirmation_mismatch`);
        if ((value.excludes ?? []).some((x) => text.includes(x)))
          throw new LiveError('forbidden_answer_fact_present');
        confirmed = { ts: fresh[0].ts, sha256: hash(text), at: watched };
      }
      if (confirmed && watched - confirmed.at >= 6000) break;
      if (!confirmed && watched >= 30000) throw new LiveError(`${code}_confirmation_missing`);
    }
    return { ts: confirmed.ts, sha256: confirmed.sha256 };
  }
  /**
   * A `!fork` step: the app's link-back after the `!fork` message in the
   * source thread (read with conversations.replies) names the new thread.
   * Both carry the fork ID the agent derives from the team, channel and
   * `!fork` message; the root must be the app's top-level message whose
   * fork metadata names the sender and its bot. Exactly one link-back.
   */
  const expectedForkId = (messageTs) =>
    createHash('sha256')
      .update(JSON.stringify(['fork', auth.team_id, `msg:${channel}:${messageTs}`]))
      .digest('hex')
      .slice(0, 32);
  const forkLinks = async (sourceRootTs, forkId) =>
    (await threadMessages(slack, channel, sourceRootTs)).filter(
      (m) =>
        m.user === bot &&
        m.metadata?.event_type === 'support_agent_fork_link' &&
        m.metadata.event_payload?.forkId === forkId,
    );
  /** The fork's root as Slack holds it now, or a failure. */
  async function forkRoot(rootTs, forkId) {
    const root = (await threadMessages(slack, channel, rootTs)).find((m) => m.ts === rootTs);
    const payload = root?.metadata?.event_payload;
    if (
      !root ||
      root.user !== bot ||
      (root.thread_ts !== undefined && root.thread_ts !== root.ts) ||
      root.metadata?.event_type !== 'support_agent_fork' ||
      payload?.forkId !== forkId ||
      payload?.requester !== auth.user_id ||
      (payload?.authorBotId ?? null) !== (auth.bot_id ?? null)
    )
      throw new LiveError('fork_root_mismatch');
    return root;
  }
  /** The root a link-back names by its permalink in this channel, or a failure. */
  function linkTarget(link) {
    const target = /\/archives\/([CG][A-Z0-9]+)\/p(\d+)(\d{6})[>|?]/.exec(String(link.text ?? ''));
    if (!target || target[1] !== channel) throw new LiveError('fork_link_unreadable');
    return `${target[2]}.${target[3]}`;
  }
  async function followFork(entry) {
    const forkId = expectedForkId(entry.messageTs);
    // About a minute: 30 reads, two seconds apart.
    for (let read = 1; ; read++) {
      const links = await forkLinks(entry.rootTs, forkId);
      if (links.length > 1) throw new LiveError('fork_linked_twice');
      if (links.length === 1) {
        const link = links[0];
        const rootTs = linkTarget(link);
        const root = await forkRoot(rootTs, forkId);
        return { rootTs, linkTs: link.ts, forkId, sha256: hash(String(root.text ?? '')) };
      }
      if (read >= 30) throw new LiveError('fork_link_missing');
      await delay(2000);
    }
  }
  /**
   * A followed fork still has its one link-back and its saved root. The
   * fork is this step's own: its ID is derived again from the `!fork`
   * message, and the link-back names the root the step went on in (a
   * retained report from an older driver may hold another fork's pair).
   */
  async function recheckFork(entry) {
    const forkId = expectedForkId(entry.messageTs);
    if (entry.fork.forkId !== forkId || entry.rootTs !== entry.fork.rootTs)
      throw new LiveError('fork_identity_mismatch');
    const links = await forkLinks(entry.sourceRootTs, forkId);
    if (links.length === 0) throw new LiveError('fork_link_missing');
    if (links.length > 1) throw new LiveError('fork_linked_twice');
    if (links[0].ts !== entry.fork.linkTs) throw new LiveError('fork_link_changed');
    if (linkTarget(links[0]) !== entry.fork.rootTs) throw new LiveError('fork_link_changed');
    await forkRoot(entry.fork.rootTs, forkId);
  }
  /** Edits or deletes the sender's own message of an earlier step (stub only).
   * The message's timestamp and hash are recorded before the change. */
  /**
   * Edits or deletes an earlier message of the run in its own thread (a
   * `!fork` message in its source thread) and keeps `active`, the thread
   * the scenario is in, for the later steps. A fork's new thread is watched
   * as well: the change starts no run and posts nothing there.
   */
  async function change(value, index, active) {
    const kind = value.edit ? 'edit' : 'delete';
    const targetStep = value[kind].step;
    const retained = report.attempts[index];
    if (retained) {
      if (
        retained.change !== kind ||
        retained.targetStep !== targetStep ||
        retained.rootTs !== active
      )
        fail('retained_attempt_identity_unconfirmed');
      if (retained.state === 'passed') return active;
      fail('retained_message_change_unconfirmed');
    }
    const target = report.attempts[targetStep];
    if (
      !active ||
      !target?.messageTs ||
      !target.rootTs ||
      !['passed', 'held'].includes(target.state)
    )
      fail('change_target_unconfirmed');
    const sourceRootTs = target.sourceRootTs ?? target.rootTs;
    const forkRootTs = target.rootTs === sourceRootTs ? undefined : target.rootTs;
    const thread = await threadMessages(slack, channel, sourceRootTs);
    const message = thread.find((m) => m.ts === target.messageTs);
    if (
      !message ||
      message.user !== auth.user_id ||
      (message.bot_id !== undefined && message.bot_id !== auth.bot_id)
    )
      fail('message_change_not_own');
    const appBefore = thread.filter((m) => m.user === bot).map((m) => m.ts);
    const forkBefore = forkRootTs
      ? (await threadMessages(slack, channel, forkRootTs))
          .filter((m) => m.user === bot)
          .map((m) => m.ts)
      : undefined;
    const text = String(message.text ?? '');
    const entry = {
      change: kind,
      targetStep,
      rootTs: active,
      ...(sourceRootTs === active ? {} : { sourceRootTs }),
      messageTs: target.messageTs,
      before: { sha256: hash(text), bytes: Buffer.byteLength(text) },
      state: 'changing',
    };
    report.attempts.push(entry);
    save();
    if (kind === 'edit') {
      const edited =
        scenario.steps[targetStep].mention === false
          ? value.edit.prompt
          : `<@${bot}> ${value.edit.prompt}`;
      const result = await slack('chat.update', { channel, ts: target.messageTs, text: edited });
      if (result.ts !== target.messageTs) throw new LiveError('message_change_unconfirmed');
      entry.after = { sha256: hash(edited), bytes: Buffer.byteLength(edited) };
    } else {
      const result = await slack('chat.delete', { channel, ts: target.messageTs });
      if (result.ts !== target.messageTs) throw new LiveError('message_change_unconfirmed');
      entry.after = { deleted: true };
    }
    entry.state = 'settling';
    save();
    const seconds = value.settleSeconds ?? 20;
    const [after] = await Promise.all([
      settle(sourceRootTs, target.messageTs, seconds, appBefore, value.excludes, 'changed_message'),
      forkRootTs &&
        settle(
          forkRootTs,
          target.messageTs,
          seconds,
          forkBefore,
          value.excludes,
          'changed_message',
        ),
    ]);
    const now = after.find((m) => m.ts === target.messageTs);
    if (kind === 'delete') {
      if (now && now.subtype !== 'tombstone') throw new LiveError('message_delete_unconfirmed');
      entry.after.tombstone = !!now;
    } else if (!now?.edited) throw new LiveError('message_edit_unconfirmed');
    entry.state = 'passed';
    save();
    return active;
  }
  /** Downloads a long answer's file and checks the preview and the facts. */
  async function verifyLong(answer, expected, rootTs, citationIds) {
    const full = await files.answer(slack, answer.file.fileId, channel, rootTs, bot, {
      sha256: answer.sha256,
      bytes: answer.bytes,
    });
    return assertLongAnswer(answer, full, withChannel(expected), citationIds);
  }
  /**
   * The pipeline watch (`publication.watch`): after the step's publication the
   * agent watches the task MR's pipeline. The driver posts nothing. It waits
   * for the watch's one report in the thread, and checks each fix run the agent
   * starts for the step's request (admitted for its message, never another
   * one): delivered, and the last one with a confirmed publication of a new
   * commit to the same MR holding the declared files. The fix runs' model
   * requests count toward the scenario's budget. With `statusMessage` the
   * report is the task MR's status message: one message, posted once and edited
   * in place (the driver sees at least two of its texts), and no other app
   * message reports the watch's end.
   */
  async function watchPipeline(value, entry, rootTs) {
    const w = value.publication.watch;
    // The fix run's publication: the same project and MR, the fixed files, no media.
    const { host, project, projectId, targetBranch } = value.publication;
    const fixture = { host, project, projectId, targetBranch, files: w.files, followUp: true };
    // Fix runs are admitted for the request of the run that published: for a
    // resumed run (a plan confirmed by a reply), the message that started it.
    const requestTs = report.attempts.find((a) => a.runId === entry.runId)?.messageTs;
    entry.watch ??= { fixRuns: [] };
    entry.watch.state = 'watching';
    save();
    const deadline = Date.now() + w.timeoutSeconds * 1000;
    for (;;) {
      const current = await observe(rootTs, entry);
      if (current && current.runId !== entry.runId) {
        if (current.messageTs !== requestTs) throw new LiveError('ci_fix_run_identity_mismatch');
        let fix = entry.watch.fixRuns.find((f) => f.runId === current.runId);
        if (!fix) {
          fix = { runId: current.runId, state: 'running' };
          entry.watch.fixRuns.push(fix);
          save();
          if (entry.watch.fixRuns.length > w.fixRuns) throw new LiveError('ci_fix_runs_exceeded');
        }
        if (fix.state === 'running') {
          if (current.delivery?.outcome === 'delivered') {
            const previous =
              entry.watch.fixRuns.findLast((f) => f.publication)?.publication ?? entry.publication;
            fix.publication = current.publications?.length
              ? await verifyPublication(current, fixture, previous)
              : null;
            const answer = assertAnswer(
              await threadMessages(slack, channel, rootTs),
              current,
              bot,
              {
                contains: [],
                excludes: [],
              },
            );
            Object.assign(fix, { state: 'passed', answer: withoutPreview(answer) });
            save();
          } else if (current.suspended || (!current.active && current.receipt))
            throw new LiveError('ci_fix_run_not_successful');
        }
      }
      // The watch's report: a message of the app after the step's answer that
      // is no run's answer. The agent delivers it like an answer (the same
      // delivery metadata), so the runs' own answers are excluded by operation.
      const answers = new Set(
        [
          entry.answer.operationId,
          current?.delivery?.operation_id,
          ...entry.watch.fixRuns.map((f) => f.answer?.operationId),
        ].filter(Boolean),
      );
      const messages = await threadMessages(slack, channel, rootTs);
      const statusOf = (m) =>
        m.user === bot &&
        m.metadata?.event_type === MR_STATUS_TYPE &&
        m.metadata.event_payload?.mergeRequest === entry.publication?.mrUrl;
      let reports = messages.filter(
        (m) =>
          m.user === bot &&
          (!w.statusMessage || !statusOf(m)) &&
          Number(m.ts) > Number(entry.answer.ts) &&
          !answers.has(m.metadata?.event_payload?.operation_id) &&
          typeof m.text === 'string' &&
          m.text.includes(WATCH_END),
      );
      if (w.statusMessage) {
        if (reports.length) throw new LiveError('ci_watch_reported_twice');
        const statuses = messages.filter(statusOf);
        if (statuses.length > 1) throw new LiveError('mr_status_posted_twice');
        if (statuses.length === 1) {
          const shown = (entry.watch.statusMessage ??= { ts: statuses[0].ts, texts: [] });
          if (shown.ts !== statuses[0].ts) throw new LiveError('mr_status_posted_twice');
          const texted = hash(String(statuses[0].text ?? ''));
          if (!shown.texts.includes(texted)) shown.texts.push(texted);
          save();
        }
        reports = statuses.filter((m) => typeof m.text === 'string' && m.text.includes(WATCH_END));
      }
      if (reports.length > 1) throw new LiveError('ci_watch_reported_twice');
      if (reports.length === 1) {
        const text = reports[0].text;
        entry.watch.report = { ts: reports[0].ts, sha256: hash(text) };
        save();
        if (!w.report.every((x) => text.includes(x)))
          throw new LiveError('ci_watch_report_mismatch');
        // The report comes after the last fix run's answer; this poll may have missed it.
        if (entry.watch.fixRuns.every((f) => f.state === 'passed')) {
          if (entry.watch.fixRuns.length !== w.fixRuns)
            throw new LiveError('ci_fix_run_count_mismatch');
          if (w.fixRuns > 0 && !entry.watch.fixRuns.at(-1).publication)
            throw new LiveError('ci_fix_run_published_nothing');
          if (w.statusMessage && entry.watch.statusMessage.texts.length < 2)
            throw new LiveError('mr_status_not_edited');
          entry.watch.state = 'passed';
          save();
          return;
        }
      }
      if (Date.now() >= deadline) throw new LiveError('ci_watch_report_timeout');
      await delay(15000);
    }
  }
  async function awaitFollowup(value, entry, rootTs) {
    const f = value.followup;
    entry.followup ??= { state: 'waiting' };
    save();
    const deadline = Date.now() + f.timeoutSeconds * 1000;
    for (;;) {
      const current = await observe(rootTs, entry);
      if (current && current.runId !== entry.runId) {
        if (current.messageTs !== entry.messageTs)
          throw new LiveError('followup_run_identity_mismatch');
        if (!entry.followup.runId) {
          entry.followup.runId = current.runId;
          save();
        } else if (entry.followup.runId !== current.runId)
          throw new LiveError('followup_ran_twice');
        if (current.delivery?.outcome === 'delivered') {
          const answer = assertAnswer(await threadMessages(slack, channel, rootTs), current, bot, {
            contains: f.contains,
            excludes: [],
          });
          if (answer.footer?.startsWith('⚠️ Stopped · ')) throw new LiveError('followup_stopped');
          Object.assign(entry.followup, { state: 'passed', answer: withoutPreview(answer) });
          save();
          return;
        }
        if (current.suspended || (!current.active && current.receipt))
          throw new LiveError('followup_not_successful');
      }
      if (Date.now() >= deadline) throw new LiveError('followup_timeout');
      await delay(10000);
    }
  }
  async function step(value, rootTs, index) {
    if (isChangeStep(value)) return change(value, index, rootTs);
    if (value.mention === false && !rootTs) fail('unmentioned_step_requires_thread');
    const retained = report.attempts[index];
    // A resume continues the suspended run of the preceding question step.
    // Every other step accepts only the run admitted for its own message.
    const resumed = value.resume ? report.attempts[index - 1] : undefined;
    if (value.resume && (!resumed?.question || !resumed.runId))
      fail('resume_requires_suspended_question');
    // The step whose message started that run: a handed-off run keeps its timestamp.
    let started = index;
    while (scenario.steps[started]?.resume) started--;
    const steered = value.steer ? report.attempts[index - 1] : undefined;
    if (value.steer && !['held', 'passed'].includes(steered?.state))
      fail('steer_requires_held_run');
    if (retained) {
      if (
        retained.promptHash !== hash(value.prompt) ||
        (retained.mention ?? true) !== (value.mention !== false) ||
        !retained.rootTs ||
        !retained.messageTs ||
        (rootTs && (retained.sourceRootTs ?? retained.rootTs) !== rootTs)
      )
        fail('retained_attempt_identity_unconfirmed');
      rootTs = retained.rootTs;
      if (value.wait === false && ['held', 'passed'].includes(retained.state)) return rootTs;
      if (value.refused && retained.state === 'passed' && retained.refused) return rootTs;
      if (value.command && retained.state === 'passed' && retained.command) return rootTs;
      if (value.cancel && retained.state === 'passed' && retained.cancelled) return rootTs;
      if (retained.state === 'passed' && value.question && retained.question) {
        const asked = (await threadMessages(slack, channel, rootTs)).find(
          (m) => m.ts === retained.question.ts,
        );
        if (
          asked?.user !== identity.installation.botUserId ||
          hash(asked.text) !== retained.question.sha256
        )
          fail('retained_question_evidence_missing');
        return rootTs;
      }
      if (
        retained.state === 'passed' &&
        retained.answer &&
        (!value.publication || retained.publication) &&
        (!value.webSearch || retained.webSearch) &&
        (!value.webFetch || retained.webFetch) &&
        (!value.webLatch || retained.webLatch) &&
        (!value.webLatched || retained.webLatched)
      ) {
        if (value.working && (!retained.workingObserved || !retained.workingCleared))
          fail('retained_working_evidence_missing');
        const search = value.webSearch ? await observe(rootTs, retained) : undefined;
        if (value.webSearch && search?.runId !== retained.runId)
          fail('retained_search_run_changed');
        if (search) assertWebSearch(search, value);
        const citations =
          search && report.selectedModel?.route === 'openai'
            ? (search.webCitations ?? [])
            : undefined;
        const answer = assertAnswer(
          await threadMessages(slack, channel, rootTs),
          {
            delivery: {
              ...retained.answer,
              outcome: 'delivered',
              slack_ts: retained.answer.ts,
              operation_id: retained.answer.operationId,
            },
            answerFile: retained.answer.file ? { attached: true, ...retained.answer.file } : null,
          },
          identity.installation.botUserId,
          withChannel(value),
          citations,
        );
        if (answer.file) await verifyLong(answer, value, rootTs, citations);
        if (value.webFetch || value.webLatch || value.webLatched) {
          const current = await observe(rootTs, retained);
          if (current?.runId !== retained.runId) fail('retained_fetch_run_changed');
          if (value.webFetch) assertWebFetch(current, value);
          if (value.webLatch) assertWebLatch(current);
          if (value.webLatched) assertWebLatched(current, scenario.steps.slice(0, index + 1));
        }
        // A watch the earlier run left unfinished continues; a passed one stands.
        if (value.publication?.watch && retained.watch?.state !== 'passed')
          await watchPipeline(value, retained, rootTs);
        if (value.followup && retained.followup?.state !== 'passed')
          await awaitFollowup(value, retained, rootTs);
        return rootTs;
      }
      // A fork's `!fork` message is in its source thread.
      const sent = (await threadMessages(slack, channel, retained.sourceRootTs ?? rootTs)).filter(
        (m) => m.user === auth.user_id,
      );
      if (sent.at(-1)?.ts !== retained.messageTs) fail('retained_attempt_overtaken');
    } else {
      if (value.channelSettings) await applySettings(value.channelSettings);
      report.attempts.push({
        promptHash: hash(value.prompt),
        mention: value.mention !== false,
        rootTs: rootTs ?? null,
        state: 'posting',
      });
      save();
      const message = {
        channel,
        text:
          value.mention === false
            ? value.prompt
            : `<@${identity.installation.botUserId}> ${value.prompt}`,
        unfurl_links: false,
        unfurl_media: false,
        ...(value.messageAttachments ? { attachments: value.messageAttachments } : {}),
        ...(rootTs ? { thread_ts: rootTs } : {}),
      };
      const sent = value.attachments
        ? await files.upload(slack, value.attachments, channel, rootTs, message.text, (receipt) => {
            const entry = report.attempts.at(-1);
            (entry.inputs ??= []).push(receipt);
            save();
          })
        : await slack('chat.postMessage', message);
      if (sent.channel !== channel || !/^\d+\.\d+$/.test(sent.ts ?? ''))
        throw new LiveError('send_identity_unconfirmed');
      rootTs ??= sent.ts;
      const entry = report.attempts.at(-1);
      Object.assign(entry, { rootTs, messageTs: sent.ts, state: 'waiting' });
      save();
    }
    const entry = report.attempts[index];
    if (value.fork) {
      if (!entry.fork) {
        Object.assign(entry, { sourceRootTs: entry.rootTs, fork: await followFork(entry) });
        entry.rootTs = entry.fork.rootTs;
        save();
      }
      rootTs = entry.rootTs;
    }
    const own = (current) =>
      !!current &&
      (value.fork
        ? current.messageTs === entry.fork.rootTs
        : value.handoff
          ? current.runId !== resumed.runId &&
            current.messageTs === report.attempts[started].messageTs
          : value.route
            ? current.messageTs === entry.messageTs && !current.routed
            : (resumed ?? steered)
              ? current.runId === (resumed ?? steered).runId
              : current.messageTs === entry.messageTs);
    if (value.command) {
      Object.assign(entry, {
        state: 'passed',
        command: await confirmNotice(value, entry, rootTs, 'command'),
      });
      save();
      return rootTs;
    }
    if (value.refused && value.contains) {
      // Refused with one public notice (a used-up budget): no run, no answer.
      const notice = await confirmNotice(value, entry, rootTs, 'refusal_notice');
      Object.assign(entry, { state: 'passed', refused: { ts: entry.messageTs, notice } });
      save();
      return rootTs;
    }
    if (value.refused) {
      // The request must start no run and get no answer (its refusal notice is
      // ephemeral). Only explicit later changes may restore the setting.
      const thread = await threadMessages(slack, channel, rootTs);
      await settle(
        rootTs,
        entry.messageTs,
        value.settleSeconds ?? 20,
        thread
          .filter((m) => m.user === bot && Number(m.ts) < Number(entry.messageTs))
          .map((m) => m.ts),
        value.excludes,
        'refused_request',
      );
      Object.assign(entry, { state: 'passed', refused: { ts: entry.messageTs } });
      save();
      return rootTs;
    }
    if (value.steer && !entry.correctionAcknowledged) {
      const deadline = Date.now() + 20000;
      for (;;) {
        const message = (await threadMessages(slack, channel, rootTs)).find(
          (m) => m.ts === entry.messageTs,
        );
        if (message?.reactions?.some((r) => r.name === 'eyes' && r.users?.includes(bot))) {
          entry.correctionAcknowledged = true;
          save();
          break;
        }
        if (Date.now() >= deadline) fail('correction_not_acknowledged');
        await delay(1000);
      }
    }
    if (value.working && !entry.workingObserved) {
      const deadline = Date.now() + 20000;
      for (;;) {
        const message = (await threadMessages(slack, channel, rootTs)).find(
          (m) => m.ts === entry.messageTs,
        );
        if (
          message?.reactions?.some(
            (r) =>
              r.name === 'hourglass_flowing_sand' &&
              r.users?.includes(identity.installation.botUserId),
          )
        ) {
          entry.workingObserved = true;
          save();
          break;
        }
        if (Date.now() >= deadline) fail('working_indication_not_observed');
        await delay(1000);
      }
    }
    const reactionCleared = async (messageTs) => {
      // Presentation removes the reaction after the run's outcome is settled.
      const deadline = Date.now() + 20000;
      for (;;) {
        const message = (await threadMessages(slack, channel, rootTs)).find(
          (m) => m.ts === messageTs,
        );
        if (
          message &&
          !message.reactions?.some(
            (r) => r.name === 'hourglass_flowing_sand' && r.users?.includes(bot),
          )
        )
          return true;
        if (Date.now() >= deadline) fail('working_indication_not_cleared');
        await delay(1000);
      }
    };
    if (value.wait === false) {
      // A held run is not awaited: record its identity once it is admitted.
      // When the next step deletes the held message, also wait for the run's
      // status line: the delete's watch takes every later app message for an
      // answer, and the run posts its line a few seconds after admission.
      const deleted = scenario.steps[index + 1]?.delete?.step === index;
      const deadline = Date.now() + 60000;
      for (;;) {
        const current = await observe(rootTs, entry);
        if (own(current)) {
          if (current.delivery) throw new LiveError('held_run_delivered_before_cancel');
          const line = deleted
            ? (await threadMessages(slack, channel, rootTs)).find(
                (m) => m.user === bot && Number(m.ts) > Number(entry.messageTs) && isStatusLine(m),
              )
            : undefined;
          if (!deleted || line) {
            Object.assign(entry, {
              state: 'held',
              runId: current.runId,
              ...(line ? { statusLine: { ts: line.ts } } : {}),
            });
            save();
            return rootTs;
          }
        }
        if (Date.now() >= deadline)
          throw new LiveError(own(current) ? 'held_run_status_not_shown' : 'held_run_not_started');
        await delay(1000);
      }
    }
    if (value.cancel) {
      const held = report.attempts[index - 1];
      const heldStep = scenario.steps[index - 1];
      if (held?.state !== 'held' || !held.runId) fail('cancel_requires_held_run');
      const deadline = Date.now() + timeoutMs;
      for (;;) {
        const current = await observe(rootTs, entry);
        if (
          current?.runId === held.runId &&
          !current.active &&
          /Cancellation recorded/.test(current.receipt ?? '')
        ) {
          if (current.delivery) throw new LiveError('cancelled_run_delivered');
          const thread = await threadMessages(slack, channel, rootTs);
          const own = thread.filter((m) => m.user === bot && typeof m.text === 'string');
          if (own.some((m) => (heldStep.excludes ?? []).some((x) => m.text.includes(x))))
            throw new LiveError('cancelled_answer_delivered');
          const notice = own.find(
            (m) =>
              Number(m.ts) > Number(entry.messageTs) &&
              value.contains.every((x) => m.text.includes(x)),
          );
          if (notice) {
            if (heldStep.working) held.workingCleared = await reactionCleared(held.messageTs);
            Object.assign(entry, {
              state: 'passed',
              runId: held.runId,
              cancelled: { ts: notice.ts, sha256: hash(notice.text) },
            });
            save();
            return rootTs;
          }
        }
        if (Date.now() >= deadline) throw new LiveError('cancel_not_confirmed');
        await delay(2000);
      }
    }
    const until = Date.now() + timeoutMs;
    // Polls that saw the run suspended and app messages without the question:
    // the question may still be on its way (a status line can come first).
    let unmatchedQuestionPolls = 0;
    const checklistTrack = value.statusChecklist
      ? { initialTs: null, checklistSeen: false, stepLines: 0 }
      : null;
    const observeStatusChecklist = async () => {
      if (!checklistTrack) return;
      const statusMsgs = (await threadMessages(slack, channel, rootTs)).filter(
        (m) => m.user === bot && Number(m.ts) > Number(entry.messageTs) && isStatusLine(m),
      );
      if (statusMsgs.length > 1) throw new LiveError('status_checklist_duplicate_message');
      if (statusMsgs.length === 1) {
        const msg = statusMsgs[0];
        if (checklistTrack.initialTs !== null && msg.ts !== checklistTrack.initialTs)
          throw new LiveError('status_checklist_duplicate_message');
        const classified = classifyStatusBlocks(msg);
        if (classified.kind === 'invalid') throw new LiveError('status_checklist_invalid_blocks');
        if (checklistTrack.initialTs === null) {
          if (classified.kind !== 'line') throw new LiveError('status_initial_line_missing');
          checklistTrack.initialTs = msg.ts;
        } else if (classified.kind === 'checklist') {
          checklistTrack.checklistSeen = true;
          checklistTrack.stepLines = classified.stepLines;
        }
      }
    };
    for (;;) {
      await observeStatusChecklist();
      const current = await observe(rootTs, entry);
      // The routing run: its model requests are the scenario's too.
      const routingRunId = current?.routingRunId ?? (current?.routed ? current.runId : null);
      if (
        value.route &&
        routingRunId &&
        current.messageTs === entry.messageTs &&
        entry.routingRunId !== routingRunId
      ) {
        entry.routingRunId = routingRunId;
        save();
      }
      if (own(current)) {
        if (value.question && current.delivery?.outcome === 'delivered')
          throw new LiveError('native_question_not_asked');
        if (value.question && current.suspended) {
          // The question is a notice from the app, posted after this request.
          const asked = (await threadMessages(slack, channel, rootTs)).filter(
            (m) =>
              m.user === identity.installation.botUserId &&
              Number(m.ts) > Number(entry.messageTs) &&
              typeof m.text === 'string',
          );
          const notice = asked.find(
            (m) =>
              value.contains.every((s) => m.text.includes(s)) &&
              !(value.excludes ?? []).some((s) => m.text.includes(s)),
          );
          if (notice) {
            Object.assign(entry, {
              state: 'passed',
              runId: current.runId,
              question: { ts: notice.ts, sha256: hash(notice.text) },
            });
            save();
            return rootTs;
          }
          if (asked.length && ++unmatchedQuestionPolls >= QUESTION_POLLS)
            throw new LiveError('expected_question_fact_missing');
        } else if (current.delivery?.outcome === 'delivered') {
          // A step that declares no publication must create none.
          if (!value.publication && current.publications?.length)
            throw new LiveError('step_produced_unexpected_publication');
          const webSearch = value.webSearch ? assertWebSearch(current, value) : undefined;
          const citations =
            webSearch && report.selectedModel?.route === 'openai'
              ? (current.webCitations ?? [])
              : undefined;
          const webFetch = value.webFetch ? assertWebFetch(current, value) : undefined;
          const webLatch = value.webLatch ? assertWebLatch(current) : undefined;
          const webLatched = value.webLatched
            ? assertWebLatched(current, scenario.steps.slice(0, index + 1))
            : undefined;
          const codeMode = value.codeMode
            ? assertCodeMode(current, value.codeMode.reads)
            : undefined;
          const sandbox = value.sandbox ? assertSandbox(current) : undefined;
          const publication = value.publication
            ? await verifyPublication(
                current,
                value.publication,
                report.attempts.findLast((a, i) => a.publication && i < index)?.publication,
              )
            : undefined;
          const expected = withChannel(value);
          const answer = assertAnswer(
            await threadMessages(slack, channel, rootTs),
            current,
            identity.installation.botUserId,
            expected,
            citations,
          );
          const long = answer.file
            ? await verifyLong(answer, expected, rootTs, citations)
            : undefined;
          // After a model change, the footer names the channel's current model.
          const label = report.channelSettings?.current.effectiveLabel;
          if (
            Object.keys(report.channelSettings?.changed ?? {}).includes('model') &&
            ![label, ...['Low', 'Mid', 'High', 'XHigh', 'Max'].map((w) => `${label} ${w}`)].some(
              (name) => answer.footer?.startsWith(`✅ Done · *${name}*`),
            )
          )
            throw new LiveError('answer_footer_model_mismatch');
          // A run that ended without a final answer is marked Stopped, never Done.
          if (!!value.stopped !== !!answer.footer?.startsWith('⚠️ Stopped · '))
            throw new LiveError('answer_footer_stopped_mismatch');
          if (value.working) {
            // Presentation removes the reaction after the delivery receipt commits.
            const deadline = Date.now() + 20000;
            for (;;) {
              const message = (await threadMessages(slack, channel, rootTs)).find(
                (m) => m.ts === entry.messageTs,
              );
              if (
                message &&
                !message.reactions?.some(
                  (r) =>
                    r.name === 'hourglass_flowing_sand' &&
                    r.users?.includes(identity.installation.botUserId),
                )
              ) {
                entry.workingCleared = true;
                break;
              }
              if (Date.now() >= deadline) fail('working_indication_not_cleared');
              await delay(1000);
            }
          }
          if (checklistTrack) {
            if (checklistTrack.initialTs === null)
              throw new LiveError('status_initial_line_missing');
            if (!checklistTrack.checklistSeen) throw new LiveError('status_checklist_missing');
            const clearDeadline = Date.now() + 20000;
            for (;;) {
              const afterRequest = (await threadMessages(slack, channel, rootTs)).filter(
                (m) => m.user === bot && Number(m.ts) > Number(entry.messageTs),
              );
              const statusLines = afterRequest.filter((m) => isStatusLine(m));
              if (
                statusLines.length > 1 ||
                statusLines.some((m) => m.ts !== checklistTrack.initialTs)
              )
                throw new LiveError('status_checklist_duplicate_message');
              const originalSurvived = afterRequest.some((m) => m.ts === checklistTrack.initialTs);
              if (!originalSurvived && statusLines.length === 0) break;
              if (Date.now() >= clearDeadline)
                throw new LiveError('status_checklist_survived_answer');
              await delay(1000);
            }
          }
          Object.assign(entry, {
            state: 'passed',
            runId: current.runId,
            answer: { ...withoutPreview(answer), ...(long ? { long } : {}) },
            ...(checklistTrack
              ? {
                  statusChecklist: {
                    observedInitialLine: true,
                    upgradedInPlace: true,
                    stepLines: checklistTrack.stepLines,
                    cleared: true,
                  },
                }
              : {}),
            ...(webSearch ? { webSearch } : {}),
            ...(citations ? { webCitations: citations } : {}),
            ...(webFetch ? { webFetch } : {}),
            ...(webLatch ? { webLatch } : {}),
            ...(webLatched ? { webLatched } : {}),
            ...(codeMode ? { codeMode } : {}),
            ...(sandbox ? { sandbox } : {}),
            ...(publication ? { publication } : {}),
          });
          save();
          if (value.publication?.watch) await watchPipeline(value, entry, rootTs);
          if (value.followup) await awaitFollowup(value, entry, rootTs);
          return rootTs;
        }
        // A resume waits while the adapter hands the answer to the suspended run.
        if (
          (current.suspended && !value.question && !value.resume) ||
          (!current.active && current.receipt)
        )
          throw new LiveError('native_request_not_successful');
      }
      if (Date.now() >= until) throw new LiveError('native_answer_timeout_no_retry');
      // Inspection revalidates source bytes and current Slack authority. Avoid
      // exhausting Slack read limits while a tool turn is still running.
      await delay(
        value.statusChecklist
          ? 1000
          : scenario.mode === 'tools'
            ? 15000
            : scenario.model === 'stub'
              ? 2000
              : 5000,
      );
    }
  }
  let rootTs;
  let failure;
  try {
    await prepare();
    if (scenario.codingModel || scenario.planningModel) await useCodingModel();
    for (const [index, value] of scenario.steps.entries()) {
      if (signal?.aborted) throw interrupted();
      rootTs = await step(value, rootTs, index);
      if (value.fork) await recheckFork(report.attempts[index]);
    }
    if (signal?.aborted) throw interrupted();
    if (scenario.isolation) await step(scenario.isolation, undefined, scenario.steps.length);
  } catch (error) {
    failure = error;
  }
  {
    // Every changed channel setting and the tool assignment return to their
    // original, also after a failure. An unconfirmed restore fails the scenario first.
    await restoreSettings();
    await restoreCodingModel();
    // The managed assignment last: it returns the channel to the exact
    // assignment it had before the scenario.
    await restoreTools();
  }
  if (report.toolAssignment?.restored === false)
    throw new LiveError('channel_tool_restore_unconfirmed');
  if (report.codingModel?.restored === false)
    throw new LiveError('coding_model_restore_unconfirmed');
  // The report names the original settings to restore by hand.
  if (report.channelSettings?.restored === false)
    throw new LiveError('channel_settings_restore_unconfirmed');
  if (failure) throw failure;
  // A fork's link-back and root once more: a late second link-back fails.
  for (const attempt of report.attempts.filter((a) => a.fork)) await recheckFork(attempt);
  // Recheck every delivered operation once more for late duplicates or edits.
  // A question, held or cancel attempt has no answer; a resumed run delivers once.
  const answered = report.attempts.filter((a) => a.answer);
  const delivered = [
    ...answered,
    ...report.attempts
      .filter((a) => a.followup?.answer)
      .map((a) => ({ rootTs: a.rootTs, runId: a.followup.runId, answer: a.followup.answer })),
  ];
  if (
    answered.length !==
      report.attempts.filter(
        (a) =>
          !a.question &&
          !a.cancelled &&
          !a.refused &&
          !a.command &&
          !a.change &&
          a.state !== 'held',
      ).length ||
    new Set(delivered.map((a) => a.runId)).size !== delivered.length ||
    new Set(delivered.map((a) => a.answer.operationId)).size !== delivered.length
  )
    throw new LiveError('scenario_reused_prior_execution');
  for (const entry of delivered) {
    const current = {
      delivery: {
        ...entry.answer,
        outcome: 'delivered',
        slack_ts: entry.answer.ts,
        operation_id: entry.answer.operationId,
      },
      answerFile: entry.answer.file ? { attached: true, ...entry.answer.file } : null,
    };
    assertAnswer(
      await threadMessages(slack, channel, entry.rootTs),
      current,
      identity.installation.botUserId,
      { contains: [], excludes: [], ...(entry.answer.file ? { longAnswer: {} } : {}) },
    );
  }
  for (const rootTs of new Set(report.attempts.filter((a) => a.followup).map((a) => a.rootTs))) {
    const current = await inspect(rootTs, auth);
    const recorded = report.attempts
      .filter((a) => a.rootTs === rootTs)
      .flatMap((a) => [
        a.runId,
        a.routingRunId,
        a.followup?.runId,
        ...(a.watch?.fixRuns ?? []).map((f) => f.runId),
      ]);
    if (current?.runId && !recorded.includes(current.runId))
      throw new LiveError('followup_unexpected_run');
    const known = new Set(
      delivered.filter((a) => a.rootTs === rootTs).map((a) => a.answer.operationId),
    );
    if (
      (await threadMessages(slack, channel, rootTs)).some(
        (m) =>
          m.user === identity.installation.botUserId &&
          m.metadata?.event_payload?.answer &&
          !known.has(m.metadata.event_payload.operation_id),
      )
    )
      throw new LiveError('followup_unexpected_answer');
  }
}
const SWITCH_MODE_HINT =
  'The instance runs in another model or coding mode. Add --switch-mode to switch it for this run and back afterwards.';
/** Scenario folders of `--suite`. */
export const SUITES = {
  stub: 'tests/live/scenarios/stub',
  gateway: 'tests/live/scenarios',
};
const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
/** Running services and their image IDs: a changed image runs a scenario again. */
export function imageIds(services) {
  return Object.fromEntries(
    services
      .filter((c) => c.running)
      .map((c) => [c.service, c.image])
      .sort(([a], [b]) => a.localeCompare(b)),
  );
}
const passedFile = (root, sha256) =>
  path.join(root, 'artifacts', 'native-live', 'passed', `${sha256}.json`);
/** The earlier passing report for this scenario hash and these images, if any. */
export function priorPass(root, sha256, images, model) {
  let prior;
  try {
    prior = JSON.parse(fs.readFileSync(passedFile(root, sha256), 'utf8'));
  } catch {
    return null;
  }
  return prior?.sha256 === sha256 &&
    JSON.stringify(prior.images) === JSON.stringify(images) &&
    JSON.stringify(prior.selectedModel) === JSON.stringify(model)
    ? prior
    : null;
}
/** Runs or validates one scenario file and writes its report. */
/** How long a run waits for an earlier run's work to settle before it is
 * BLOCKED with `native_test_work_not_idle`, and how often it checks. */
export const IDLE_WAIT_MS = 120000;
const IDLE_POLL_MS = 5000;
function l2Original(tools) {
  if (!tools || typeof tools !== 'object' || Array.isArray(tools)) fail('channel_tools_unreadable');
  return Object.fromEntries(
    Object.entries(tools).map(([kind, tool]) => {
      if (!ASSIGNMENT_KINDS.includes(kind) || !instanceId(tool?.instanceId))
        fail('channel_tools_unreadable');
      return [kind, { instanceId: tool.instanceId }];
    }),
  );
}
function l2Model({ key, route, model, webSearch, contextTokens, connection }) {
  return { key, route, model, webSearch, contextTokens, connection };
}
function l2Chart(chart) {
  return chart?.depth === 1 && Number.isSafeInteger(chart.nodes) && chart.nodes > 0
    ? { depth: 1, nodes: chart.nodes }
    : undefined;
}
// Every L2 report write, including intermediate saves and mode restoration,
// uses only host-defined fields. Tool output and Slack text stay in memory.
function driverEvidence(report) {
  if (report.file !== l2Path) return report;
  const chart = l2Chart(report.attempts?.[0]?.answer?.chart);
  const ta = report.toolAssignment;
  return {
    file: l2Path,
    project: report.project,
    channel: report.channel,
    scenario: report.scenario && { name: 'mcp-org-chart', sha256: report.scenario.sha256 },
    selectedModel: report.selectedModel && l2Model(report.selectedModel),
    attempts: report.attempts.map(
      ({ promptHash, mention, rootTs, messageTs, runId, state, answer }) => ({
        promptHash,
        mention,
        rootTs,
        messageTs,
        runId,
        state,
        answer: answer && {
          operationId: answer.operationId,
          ts: answer.ts,
          sha256: answer.sha256,
          bytes: answer.bytes,
          chart: l2Chart(answer.chart),
        },
      }),
    ),
    toolAssignment: ta && {
      original: l2Original(ta.original),
      state: ta.state,
      restored: ta.restored,
    },
    outcome: ['passed', 'blocked', 'failed', 'configuration_valid_live_not_run'].includes(
      report.outcome,
    )
      ? report.outcome
      : 'failed',
    ...(report.reason
      ? {
          reason: [
            'mcp_switch_off',
            'mcp_test_instance_required',
            'mcp_reference_server_required',
            'mcp_reference_inventory_mismatch',
            'mcp_reference_assignment_required',
            'mcp_reference_endpoint_required',
            'missing_E2E_ADMIN_TOKEN',
            'invalid_mcp_structural_answer',
            'stub_mode_required',
            'channel_tool_restore_unconfirmed',
            'interrupted',
          ].includes(report.reason)
            ? report.reason
            : 'mcp_instance_check_failed',
        }
      : {}),
    ...(chart ? { tool: 'get_org_chart', ...chart } : {}),
    ...(typeof report.modelModeSwitch?.restored === 'boolean'
      ? {
          gatewayRestored:
            report.modelModeSwitch.restored && report.modelModeSwitch.from === 'gateway',
        }
      : {}),
  };
}
export async function runOne({ root, file, values, skipPassed = false, deps = {} }) {
  const output = path.join(root, 'artifacts', 'native-live', randomUUID());
  fs.mkdirSync(output, { recursive: true, mode: 0o700 });
  const report = {
    outcome: 'blocked',
    mode: values.run ? 'live' : 'configuration-only',
    file: path.relative(repoRoot, path.resolve(file ?? '.')),
    attempts: [],
  };
  const save = () =>
    fs.writeFileSync(
      path.join(output, 'report.json'),
      JSON.stringify(driverEvidence(report), null, 2),
      {
        mode: 0o600,
      },
    );
  let release;
  try {
    if (!file) fail('scenario_required');
    const { d, env } = loadLive(root);
    const scenario = validateScenario(
      resolveScenarioFixtures(JSON.parse(fs.readFileSync(path.resolve(file), 'utf8')), env),
      file,
    );
    if (scenario.name === 'mcp-org-chart') {
      if (report.file !== l2Path) fail('mcp_test_instance_required');
      requireMcpTestTarget(root, d);
    }
    assertPublicationProject(scenario, env);
    report.scenario = { name: scenario.name, sha256: hash(JSON.stringify(scenario)) };
    if (scenario.covers) report.covers = scenario.covers;
    if (scenario.budget) report.budget = scenario.budget;
    // Each mode runs only its own scenarios: directives sent to a real model
    // prove nothing, and stub replies prove no model behavior.
    report.modelMode = d.modelMode;
    const stub = report.modelMode === 'stub';
    if (stub) report.acceptance = 'deterministic, not live acceptance';
    if (stub && scenario.model !== 'stub') fail('gateway_mode_required');
    if (!stub && scenario.model === 'stub') fail('stub_mode_required');
    // web_fetch needs the page reader.
    if (scenario.steps.some((s) => s.webFetch) && !d.webFetch)
      fail('direct_fetch_transport_required');
    // A video is described only by the Gemini page reader.
    if (
      [...scenario.steps, scenario.isolation ?? {}].some((s) =>
        s.attachments?.some((f) => /\.(mp4|mov|webm)$/i.test(f.name)),
      ) &&
      d.webFetch !== 'reader'
    )
      fail('video_reader_required');
    if (!values.run) {
      report.outcome = 'configuration_valid_live_not_run';
      return { code: 0, report, output };
    }
    if (!stub && !values['gateway-ready']) fail('gateway_availability_confirmation_required');
    release = holdEnvironment({
      id: path.basename(output),
      composeProject: d.project,
      onHeld: () => fail('designated_environment_locked'),
    });
    if (scenario.name === 'mcp-org-chart') await checkL2Target(root, d, env, deps);
    const services = (deps.services ?? requireNativeProject)(d);
    if (
      !['native-answer', 'native-postgres', 'adapter', ...(stub ? ['model-stub'] : [])].every((s) =>
        services.some((c) => c.service === s && c.running),
      )
    )
      fail('native_test_services_not_running');
    // A gateway run must not reach a stub left running from a stub start.
    if (!stub && services.some((c) => c.service === 'model-stub' && c.running))
      fail('model_stub_running_in_gateway_mode');
    report.images = imageIds(services);
    // The agent's effective coding mode, read in its container, must be the
    // scenario's: its `coding` mode for a coding scenario, off for every other one.
    const modes = (deps.nativeRead ?? nativeRead)(d, 'coding', {});
    report.codingMode = modes?.mode;
    if (report.codingMode !== (scenario.coding ?? 'off'))
      fail(scenario.coding ? 'coding_mode_required' : 'coding_mode_off_required');
    if (scenario.steps.some((s) => s.followup) && !modes?.followups) fail('followups_required');
    if (scenario.steps.some((s) => s.publication?.watch?.statusMessage) && !modes?.mrStatus)
      fail('mr_status_required');
    // Work of an earlier run (a failed scenario's last request, a delivery)
    // usually settles within seconds. Wait for it, bounded, before blocking.
    const readStatus = deps.status ?? status;
    const pause = deps.delay ?? ((ms) => new Promise((r) => setTimeout(r, ms)));
    let before = readStatus(d);
    let waited = 0;
    while (!before.idle && waited < IDLE_WAIT_MS && !deps.signal?.aborted) {
      await pause(IDLE_POLL_MS);
      waited += IDLE_POLL_MS;
      before = readStatus(d);
    }
    if (waited) report.idleWaitMs = waited;
    if (deps.signal?.aborted) throw new LiveError('interrupted');
    if (!before.idle) {
      report.before = before;
      fail('native_test_work_not_idle');
    }
    const read = deps.nativeRead ?? nativeRead;
    const teamId = env.E2E_SLACK_TEAM_ID;
    const channelId = env.E2E_SLACK_CHANNEL_ID;
    const catalog = stub ? stubModelCatalog(d.catalog) : d.catalog;
    if (stub && values['model-key']) fail('model_key_override_requires_gateway_mode');
    const selection = read(d, 'model', { teamId, channelId });
    const expectedKey = stub ? selection?.key : (values['model-key'] ?? catalog.defaultKey);
    const expected = catalog.models.find(({ key }) => key === expectedKey);
    if (!expected) fail('expected_model_key_not_in_catalog');
    if (
      !selection ||
      selection.key !== expected.key ||
      selection.model !== expected.model ||
      selection.route !== expected.route ||
      selection.webSearch !== expected.webSearch ||
      typeof selection.connection !== 'string' ||
      !selection.connection
    )
      fail('preselected_channel_model_required');
    if (scenario.steps.some((step) => step.webSearch) && !selection.webSearch)
      fail('selected_model_hosted_search_unavailable');
    report.selectedModel = selection;
    const identity = read(d, 'identity', { teamId, channelId });
    const admin = env.E2E_ADMIN_TOKEN?.trim() ? channelAdmin(d, env, deps) : undefined;
    if (ordinaryStub(scenario) && !admin) fail('missing_E2E_ADMIN_TOKEN');
    if (skipPassed && !values['resume-report']) {
      const prior = priorPass(root, report.scenario.sha256, report.images, report.selectedModel);
      if (prior) {
        if (ordinaryStub(scenario))
          await requireNoMcpAssignments(admin, identity.assignedMcpServers);
        report.outcome = 'skipped_unchanged';
        report.passedReport = prior.report;
        return { code: 0, report, output };
      }
    }
    report.project = d.project;
    if (report.file === l2Path) report.channel = { teamId, channelId };
    if (values['resume-report']) {
      const prior = JSON.parse(fs.readFileSync(path.resolve(values['resume-report']), 'utf8'));
      if (
        prior.project !== d.project ||
        (report.file === l2Path &&
          (prior.channel?.teamId !== teamId || prior.channel?.channelId !== channelId)) ||
        prior.scenario?.sha256 !== report.scenario.sha256 ||
        JSON.stringify(prior.selectedModel) !==
          JSON.stringify(report.file === l2Path ? l2Model(selection) : selection) ||
        !Array.isArray(prior.attempts) ||
        !prior.attempts.length ||
        prior.attempts.length > scenario.steps.length
      )
        fail('retained_report_scope_mismatch');
      report.resumedFrom = path.resolve(values['resume-report']);
      report.attempts = prior.attempts;
      if (report.file === l2Path && prior.toolAssignment && !prior.toolAssignment.restored)
        report.toolAssignment = {
          original: l2Original(prior.toolAssignment.original),
          state: 'changing',
        };
    }
    // A sandbox or publish scenario starts on an empty static sandbox (reset
    // between scenarios); a resumed report continues on the sandbox it left.
    if (CODING_SCENARIO_MODES.includes(scenario.coding) && !values['resume-report']) {
      report.sandboxReset = (deps.sandboxReset ?? sandboxReset)(d);
      save();
    }
    report.before = before;
    save();
    report.toolsManaged = Boolean(admin);
    if (
      !identity.installation.trustedBotSenders.some(
        (sender) => sender.allChannels === true || sender.channelIds.includes(channelId),
      )
    )
      fail('designated_channel_not_trusted');
    await (deps.runScenario ?? runScenario)({
      scenario,
      slack: slackClient(env.E2E_SLACK_SENDER_TOKEN),
      files: liveFileTransport(env.E2E_SLACK_SENDER_TOKEN),
      identity,
      channelId,
      report,
      save,
      models: Object.fromEntries(catalog.models.map(({ key, model }) => [key, model])),
      admin,
      manageTools: Boolean(admin),
      referenceEndpoint: env.E2E_MCP_REFERENCE_ENDPOINT,
      gitlabHost: GITLAB_FIXTURE.host[1].test(env.E2E_GITLAB_HOST?.trim() ?? '')
        ? env.E2E_GITLAB_HOST.trim()
        : null,
      signal: deps.signal,
      ...(deps.delay ? { delay: deps.delay } : {}),
      timeoutMs: scenario.mode === 'tools' ? 660000 : 180000,
      // Read operations through the channel's GitLab instance only; the runner writes nothing.
      verifyPublication: async (current, fixture, previous) => {
        const evidence = publicationEvidence(current, fixture);
        const observed = read(d, 'publication', { teamId, channelId, fixture, evidence });
        return assertPublication(current, fixture, observed, previous);
      },
      inspect: (rootTs, auth) =>
        read(d, 'inspect', {
          installationId: identity.installation.botUserId,
          teamId,
          channelId,
          rootTs,
          userId: auth.user_id,
          authorBotId: auth.bot_id,
        }),
    });
    // Every model request of the scenario's runs, from the settings service's
    // cost ledger. This also proves the agent's ledger reaches the service.
    // The pipeline watch's fix runs are the scenario's runs too.
    const runIds = [
      ...new Set(
        report.attempts
          .flatMap((a) => [
            a.routingRunId,
            a.runId,
            ...(a.watch?.fixRuns ?? []).map((f) => f.runId),
            a.followup?.runId,
          ])
          .filter(Boolean),
      ),
    ];
    let inference;
    report.modelRequests = await settledRequestCount(
      async () => {
        const snapshot = read(d, 'requests', { runIds });
        inference = snapshot.inference;
        return snapshot;
      },
      deps.delay ?? ((ms) => new Promise((r) => setTimeout(r, ms))),
    );
    report.inference = inference;
    const catalogModel = (role) =>
      role ? catalog.models.find(({ key }) => key === role.target) : undefined;
    const roleModels = new Map([
      ...report.attempts
        .filter((a, i) => scenario.steps[i]?.handoff)
        .map((a) => [a.runId, catalogModel(report.codingModel) ?? null]),
      ...report.attempts
        .filter((a, i) => scenario.steps[i]?.route)
        .map((a) => [a.runId, catalogModel(report.planningModel) ?? null]),
    ]);
    const asked = (m, want) =>
      m.route === want.route &&
      m.model === want.model &&
      Number.isSafeInteger(m.requests) &&
      m.requests >= 1;
    const reviewed = scenario.coding === 'review';
    if (
      !stub &&
      (!Array.isArray(inference) ||
        inference.length !== runIds.length ||
        inference.some(({ runId, models }) => {
          const other = roleModels.get(runId);
          if (other === null) return true;
          const want = other ?? selection;
          const allowed = reviewed && other ? [want, selection] : [want];
          return (
            !Array.isArray(models) ||
            models.length < 1 ||
            models.length > allowed.length ||
            !models.some((m) => asked(m, want)) ||
            !models.every((m) => allowed.some((a) => asked(m, a))) ||
            (!other && models[0].connection !== selection.connection)
          );
        }) ||
        (reviewed &&
          roleModels.size > 0 &&
          !inference.some(
            ({ runId, models }) => roleModels.get(runId) && models.some((m) => asked(m, selection)),
          )))
    )
      throw new LiveError('provider_inference_identity_mismatch');
    save();
    if (scenario.budget && report.modelRequests > scenario.budget.modelRequests)
      throw new LiveError('model_request_budget_exceeded');
    report.outcome = 'passed';
    if (report.file === l2Path) {
      if (!driverEvidence(report).nodes) throw new LiveError('invalid_mcp_structural_answer');
      return { code: 0, report, output };
    }
    fs.mkdirSync(path.dirname(passedFile(root, report.scenario.sha256)), {
      recursive: true,
      mode: 0o700,
    });
    fs.writeFileSync(
      passedFile(root, report.scenario.sha256),
      JSON.stringify({
        scenario: report.scenario.name,
        file: report.file,
        sha256: report.scenario.sha256,
        modelMode: report.modelMode,
        selectedModel: report.selectedModel,
        images: report.images,
        report: output,
        at: new Date().toISOString(),
      }),
      { mode: 0o600 },
    );
    return { code: 0, report, output };
  } catch (error) {
    report.outcome = error instanceof LiveError && !error.blocked ? 'failed' : 'blocked';
    if (['gateway_mode_required', 'stub_mode_required'].includes(error?.message))
      report.hint = SWITCH_MODE_HINT;
    report.reason =
      error instanceof LiveError
        ? error.message
        : /^[A-Z][A-Z0-9_]+ is required$/.test(error?.message ?? '')
          ? error.message
          : 'configuration_or_runtime_prerequisite_unavailable';
    return { code: report.outcome === 'blocked' ? 2 : 1, report, output };
  } finally {
    // The lock goes even when the report write fails.
    try {
      save();
    } finally {
      release?.();
    }
    const evidence = driverEvidence(report);
    console.log(
      `Native live evidence: ${output} (${evidence.outcome}${evidence.reason ? `: ${evidence.reason}` : ''}${evidence.acceptance ? `; stub: ${evidence.acceptance}` : ''})`,
    );
    if (report.hint && !values.suite) console.log(report.hint);
  }
}
/** Runs `scripts/test-stack.mjs`, the code path of `npm run test:stack:*`.
 * Its messages carry no credentials; the last line is kept. */
export function testStack(action, root, mode, coding) {
  const label = `test:stack:${action}${mode ? ` --model-mode ${mode}` : ''}${coding ? ` --coding-mode ${coding}` : ''}`;
  console.log(`${label}: running`);
  return new Promise((resolve) => {
    const child = spawn(
      process.execPath,
      [
        path.join(repoRoot, 'scripts', 'test-stack.mjs'),
        action,
        '--instance-dir',
        root,
        ...(mode ? ['--model-mode', mode] : []),
        ...(coding ? ['--coding-mode', coding] : []),
      ],
      { stdio: ['ignore', 'pipe', 'pipe'] },
    );
    let stdout = '',
      stderr = '';
    child.stdout.on('data', (chunk) => (stdout += chunk));
    child.stderr.on('data', (chunk) => (stderr += chunk));
    child.on('error', () => resolve({ ok: false, message: 'test-stack could not start' }));
    child.on('close', (code) => {
      const ok = code === 0;
      const message = ((ok ? stdout : stderr || stdout).trim().split('\n').at(-1) ?? '').slice(
        0,
        300,
      );
      console.log(`${label}: ${message || (ok ? 'done' : 'failed')}`);
      resolve({ ok, message });
    });
  });
}
/** `--switch-mode` for a coding scenario: runs `body` with the agent in the
 * scenario's coding mode, keeping the recorded model mode, and always returns
 * the instance to coding `off` afterwards, also after a failure. Without
 * `--switch-mode` the scenario itself checks the mode and blocks. */
export async function inCodingMode({ root, needed, values, deps = {}, record }, body) {
  if (!values['switch-mode']) return body();
  const stack = deps.testStack ?? testStack;
  // The hold comes first: the modes are read, switched and restored only
  // while this process holds the instance, so a concurrent runner can never
  // change them between the read and the restore. The hold lasts through the
  // restore, and the scenario's own hold joins it.
  const release = holdEnvironment({
    id: `coding-switch-${randomUUID()}`,
    composeProject: instanceProject(root, deps),
    onHeld: () => fail('designated_environment_locked'),
  });
  try {
    const from = (deps.readCodingMode ?? readCodingMode)(root);
    if (from === needed) return await body();
    const model = (deps.readModelMode ?? readModelMode)(root) ?? 'gateway';
    const state = { from, to: needed, switched: false, restored: null };
    const note = () => record?.({ ...state });
    note();
    try {
      const down = await stack('down', root);
      if (!down.ok) {
        state.error = `test:stack:down: ${down.message}`;
        fail('coding_mode_switch_failed');
      }
      const up = await stack('up', root, model, needed);
      if (!up.ok) {
        state.error = `test:stack:up --coding-mode ${needed}: ${up.message}`;
        fail('coding_mode_switch_failed');
      }
      state.switched = true;
      note();
      return await body();
    } finally {
      const down = await stack('down', root);
      const up = down.ok ? await stack('up', root, model, from) : null;
      state.restored = !!up?.ok;
      if (!state.restored) {
        state.restoreByHand = [
          `npm run test:stack:down -- --instance-dir ${root}`,
          `npm run test:stack:up -- --instance-dir ${root} --model-mode ${model}${from === 'off' ? '' : ` --coding-mode ${from}`}`,
        ];
        console.error(
          [
            `CODING MODE NOT RESTORED: the test instance should rest with coding ${from}.`,
            'Restore it by hand:',
            ...state.restoreByHand.map((c) => `  ${c}`),
          ].join('\n'),
        );
      }
      note();
    }
  } finally {
    release();
  }
}
/** `--switch-mode`: runs `body` with the instance in the `needed` model mode.
 * When the recorded mode differs, it runs `test:stack:down` and
 * `test:stack:up --model-mode <needed>` first and always returns the instance
 * to the recorded mode afterwards with `down` and `up`, also after a failure,
 * a block or an interrupt. `record` receives the switch state; `restored:
 * false` means the instance was left in another state (see `leftIn`). */
export async function inModelMode({ root, needed, values, deps = {}, record }, body) {
  const stack = deps.testStack ?? testStack;
  const state = { to: needed, switched: false };
  const note = () => record?.({ ...state });
  // The hold comes first, as in inCodingMode: both modes are read under it,
  // and the restore uses that snapshot. It lasts through the restore, and
  // every scenario's own hold joins it.
  const release = holdEnvironment({
    id: `model-switch-${randomUUID()}`,
    composeProject: instanceProject(root, deps),
    onHeld: () => {
      state.reason = 'designated_environment_locked';
      note();
      fail(state.reason);
    },
  });
  try {
    if (values.scenario && path.resolve(values.scenario) === path.join(repoRoot, l2Path)) {
      const { d, env } = loadLive(root);
      await checkL2Target(root, d, env, deps);
    }
    const from = (deps.readModelMode ?? readModelMode)(root);
    state.from = from;
    // Without a recorded mode the driver blocks (model_mode_unknown_…).
    if (!from || from === needed) {
      note();
      return await body();
    }
    state.restored = null;
    if (needed === 'gateway' && !values['gateway-ready']) {
      state.reason = 'gateway_availability_confirmation_required';
      note();
      fail(state.reason);
    }
    // The coding mode stays as it is: only the model mode changes and returns.
    const codingMode = (deps.readCodingMode ?? readCodingMode)(root);
    const coding = codingMode === 'off' ? undefined : codingMode;
    note();
    let running = from;
    try {
      const down = await stack('down', root);
      if (!down.ok) {
        state.error = `test:stack:down: ${down.message}`;
        fail('model_mode_switch_failed');
      }
      running = null;
      const up = await stack('up', root, needed, coding);
      if (!up.ok) {
        state.error = `test:stack:up --model-mode ${needed}: ${up.message}`;
        fail('model_mode_switch_failed');
      }
      running = needed;
      state.switched = true;
      note();
      return await body();
    } finally {
      const down = await stack('down', root);
      const up = down.ok ? await stack('up', root, from, coding) : null;
      state.restored = !!up?.ok;
      if (state.restored) state.restoredMode = from;
      else {
        const failed = down.ok
          ? `test:stack:up --model-mode ${from} failed: ${up.message}`
          : `test:stack:down failed: ${down.message}`;
        state.leftIn = down.ok
          ? 'stopped'
          : running
            ? `${running} mode, intake stopped`
            : `partly started in ${needed} mode, intake stopped`;
        state.restoreError = failed;
        state.restoreByHand = [
          `npm run test:stack:down -- --instance-dir ${root}`,
          `npm run test:stack:up -- --instance-dir ${root} --model-mode ${from}${coding ? ` --coding-mode ${coding}` : ''}`,
        ];
        console.error(
          [
            `MODEL MODE NOT RESTORED: the test instance is left ${state.leftIn === 'stopped' ? 'stopped' : `in ${state.leftIn}`}; it should rest in ${from} mode.`,
            `${failed}.`,
            `Restore it by hand${down.ok ? '' : ' once native execution is idle'}:`,
            ...state.restoreByHand.map((c) => `  ${c}`),
          ].join('\n'),
        );
      }
      note();
    }
  } finally {
    release();
  }
}
/** Runs every scenario of a suite folder in name order, those of one coding
 * mode together (without one first), and writes one summary. With
 * `--switch-mode` each coding mode's scenarios share one switch.
 * `--tools` selects the scenarios whose needed tool kinds are in scope. */
export async function runSuite({ root, suite, values, deps = {} }) {
  const output = path.join(root, 'artifacts', 'native-live', `suite-${randomUUID()}`);
  fs.mkdirSync(output, { recursive: true, mode: 0o700 });
  const summary = {
    suite,
    mode: values.run ? 'live' : 'configuration-only',
    rerun: !!values.rerun,
    tools: values.tools ?? 'all',
    startedAt: new Date().toISOString(),
    outcome: 'blocked',
    scenarios: [],
  };
  const save = () =>
    fs.writeFileSync(path.join(output, 'summary.json'), JSON.stringify(summary, null, 2), {
      mode: 0o600,
    });
  try {
    const scope = parseToolScope(values.tools);
    summary.tools = scope;
    const dir = path.join(deps.repo ?? repoRoot, SUITES[suite] ?? fail('unknown_suite'));
    const files = fs
      .readdirSync(dir)
      .filter((n) => n.endsWith('.json'))
      .sort()
      .map((n) => path.join(dir, n));
    if (!files.length) fail('empty_suite');
    // Gate rule 2: no two gateway scenarios claim the same behaviour.
    const claimed = new Map();
    const plan = [];
    for (const file of files) {
      const raw = JSON.parse(fs.readFileSync(file, 'utf8'));
      for (const c of (raw.model ?? 'gateway') === 'gateway' ? (raw.covers ?? []) : []) {
        if (claimed.has(c)) fail('gateway_covers_duplicate');
        claimed.set(c, file);
      }
      const needs = neededTools(raw);
      plan.push({ file, raw, needs, selected: inToolScope(needs, scope) });
    }
    if (!plan.some((p) => p.selected)) fail('no_scenario_in_tool_scope');
    const codingOf = (p) => p.raw.coding ?? 'off';
    const rank = (p) => (codingOf(p) === 'off' ? '' : String(codingOf(p)));
    plan.sort((a, b) => rank(a).localeCompare(rank(b)));
    const notSelected = ({ file, raw, needs }) => {
      summary.scenarios.push({
        file: path.relative(deps.repo ?? repoRoot, file),
        name: typeof raw.name === 'string' ? raw.name : null,
        outcome: 'not_selected',
        reason: 'tools_outside_scope',
        needs,
      });
      save();
    };
    const runAll = async () => {
      for (let next = 0; next < plan.length;) {
        const needed = codingOf(plan[next]);
        const group = [];
        while (next < plan.length && codingOf(plan[next]) === needed) group.push(plan[next++]);
        if (!group.some((p) => p.selected)) {
          group.forEach(notSelected);
          continue;
        }
        if (deps.signal?.aborted) {
          summary.interrupted = true;
          break;
        }
        let codingSwitch;
        const ran = [];
        await inCodingMode(
          { root, needed, values, deps, record: (state) => (codingSwitch = state) },
          async () => {
            for (const p of group) {
              if (!p.selected) {
                notSelected(p);
                continue;
              }
              if (deps.signal?.aborted) break;
              const { file } = p;
              const { report, output: scenarioOutput } = await runOne({
                root,
                file,
                values,
                skipPassed: !values.rerun,
                deps,
              });
              const entry = {
                file: path.relative(deps.repo ?? repoRoot, file),
                name: report.scenario?.name ?? null,
                outcome: report.outcome,
                ...(report.reason ? { reason: report.reason } : {}),
                ...(report.modelRequests !== undefined
                  ? { modelRequests: report.modelRequests }
                  : {}),
                report: path.join(scenarioOutput, 'report.json'),
                ...(report.passedReport ? { passedReport: report.passedReport } : {}),
              };
              summary.scenarios.push(entry);
              save();
              ran.push({ entry, report, scenarioOutput });
            }
          },
        );
        if (codingSwitch) {
          // The reports were written before the restore: write them again with it.
          for (const { entry, report, scenarioOutput } of ran) {
            report.codingModeSwitch = codingSwitch;
            fs.writeFileSync(
              path.join(scenarioOutput, 'report.json'),
              JSON.stringify(report, null, 2),
              { mode: 0o600 },
            );
            entry.codingModeSwitch = codingSwitch;
          }
          save();
        }
        // An instance left in another coding mode runs nothing more.
        if (codingSwitch?.restored === false) {
          summary.codingModeNotRestored = true;
          break;
        }
        if (deps.signal?.aborted) {
          summary.interrupted = true;
          break;
        }
      }
    };
    if (values['switch-mode'])
      await inModelMode(
        {
          root,
          needed: suite === 'stub' ? 'stub' : 'gateway',
          values,
          deps,
          record: (state) => {
            summary.modelModeSwitch = state;
            save();
          },
        },
        runAll,
      );
    else await runAll();
    const count = (o) => summary.scenarios.filter((s) => s.outcome === o).length;
    summary.counts = Object.fromEntries(
      [
        'passed',
        'skipped_unchanged',
        'configuration_valid_live_not_run',
        'failed',
        'blocked',
        'not_selected',
      ].map((o) => [o, count(o)]),
    );
    summary.outcome =
      summary.interrupted || summary.codingModeNotRestored || count('failed')
        ? 'failed'
        : count('blocked')
          ? 'blocked'
          : 'passed';
    if (summary.interrupted) summary.reason = 'interrupted';
    else if (summary.codingModeNotRestored) summary.reason = 'coding_mode_not_restored';
    if (summary.outcome === 'passed' && !values.run) summary.outcome = 'configuration_valid';
    if (
      summary.scenarios.some((s) =>
        [
          'gateway_mode_required',
          'stub_mode_required',
          'coding_mode_required',
          'coding_mode_off_required',
        ].includes(s.reason),
      )
    )
      summary.hint = SWITCH_MODE_HINT;
  } catch (error) {
    summary.outcome = 'blocked';
    summary.reason = error instanceof LiveError ? error.message : 'suite_unavailable';
  } finally {
    summary.finishedAt = new Date().toISOString();
    save();
    const sw = summary.modelModeSwitch;
    console.log(
      `Native live suite ${suite} (tools ${[summary.tools].flat().join(',')}): ${summary.outcome}${summary.reason ? ` (${summary.reason})` : ''}${sw?.switched || sw?.restored === false ? `; model mode ${sw.restored ? `restored to ${sw.restoredMode}` : `NOT restored (${sw.leftIn})`}` : ''}; summary ${output}/summary.json`,
    );
    if (summary.hint) console.log(summary.hint);
  }
  const code = summary.outcome === 'failed' ? 1 : summary.outcome === 'blocked' ? 2 : 0;
  return summary.modelModeSwitch?.restored === false && code === 0 ? 1 : code;
}
/** SIGINT or SIGTERM ends the current wait; the driver then restores the
 * channel's tools and the model mode. A second signal exits at once. */
function interruptSignal() {
  const controller = new AbortController();
  const handler = (name) => {
    if (controller.signal.aborted) process.exit(130);
    console.error(
      `${name}: interrupting. Restoring the channel's tools and the model mode; send ${name} again to exit at once without restoring.`,
    );
    controller.abort();
  };
  process.on('SIGINT', handler);
  process.on('SIGTERM', handler);
  return {
    signal: controller.signal,
    dispose: () => {
      process.off('SIGINT', handler);
      process.off('SIGTERM', handler);
    },
  };
}
/** One scenario with `--switch-mode`; the switch state goes into its report. */
async function runOneInMode({ root, values, deps }) {
  let needed = 'gateway';
  let coding = 'off';
  let codingState;
  try {
    const raw = JSON.parse(fs.readFileSync(path.resolve(values.scenario), 'utf8'));
    if (raw.name === 'mcp-org-chart' || /STUB_MCP\b/.test(JSON.stringify(raw))) {
      if (path.resolve(values.scenario) !== path.join(repoRoot, l2Path)) return 2;
      validateScenario(raw, values.scenario);
    }
    if (raw.model === 'stub') needed = 'stub';
    if (typeof raw.coding === 'string') coding = raw.coding;
  } catch {
    return 2;
  }
  let result, state;
  try {
    await inModelMode(
      { root, needed, values, deps, record: (s) => (state = s) },
      async () =>
        (result = await inCodingMode(
          { root, needed: coding, values, deps, record: (s) => (codingState = s) },
          () => runOne({ root, file: values.scenario, values, deps }),
        )),
    );
  } catch (error) {
    console.error(
      `Native live scenario: blocked (${error instanceof LiveError ? error.message : 'model_mode_switch_failed'})`,
    );
  }
  if (result && codingState) result.report.codingModeSwitch = codingState;
  if (result && (state || codingState)) {
    if (state) result.report.modelModeSwitch = state;
    fs.writeFileSync(
      path.join(result.output, 'report.json'),
      JSON.stringify(driverEvidence(result.report), null, 2),
      { mode: 0o600 },
    );
  }
  const code = result?.code ?? 2;
  return (state?.restored === false || codingState?.restored === false) && code === 0 ? 1 : code;
}
export async function main(argv = process.argv.slice(2), deps = {}) {
  const { values } = parseArgs({
    args: argv,
    options: {
      'instance-dir': { type: 'string' },
      'mcp-reference-assignment': { type: 'string' },
      scenario: { type: 'string' },
      suite: { type: 'string' },
      run: { type: 'boolean' },
      rerun: { type: 'boolean' },
      'gateway-ready': { type: 'boolean' },
      'model-key': { type: 'string' },
      'resume-report': { type: 'string' },
      tools: { type: 'string' },
      'switch-mode': { type: 'boolean' },
    },
  });
  if (!values['instance-dir'])
    throw new Error('--instance-dir is required; configuration lives outside the checkout');
  if (values.suite && (values.scenario || values['resume-report']))
    throw new Error('--suite runs a whole folder; it takes no --scenario or --resume-report');
  if (values.rerun && !values.suite) throw new Error('--rerun applies to --suite only');
  if (values.tools !== undefined && !values.suite)
    throw new Error('--tools applies to --suite only');
  parseToolScope(values.tools);
  if (values['switch-mode'] && !values.run) throw new Error('--switch-mode requires --run');
  const root = path.resolve(values['instance-dir']);
  const interrupt = deps.signal ? null : interruptSignal();
  deps = { ...deps, signal: deps.signal ?? interrupt.signal };
  try {
    if (values['mcp-reference-assignment'] !== undefined) {
      const action = values['mcp-reference-assignment'];
      if (
        !['assign', 'remove'].includes(action) ||
        Object.keys(values).some(
          (key) => !['instance-dir', 'mcp-reference-assignment'].includes(key),
        )
      )
        fail('invalid_mcp_assignment_command');
      const { d, env } = loadLive(root);
      requireMcpTestTarget(root, d);
      const release = holdEnvironment({
        id: 'mcp-reference-assignment',
        composeProject: d.project,
        onHeld: () => fail('designated_environment_locked'),
      });
      try {
        await channelAdmin(d, env, deps).changeOrgChartAssignment(
          env.E2E_MCP_REFERENCE_ENDPOINT,
          action === 'assign',
        );
        return 0;
      } finally {
        release();
      }
    }
    if (values.suite) return await runSuite({ root, suite: values.suite, values, deps });
    if (values['switch-mode'] && values.scenario) return await runOneInMode({ root, values, deps });
    return (await runOne({ root, file: values.scenario, values, deps })).code;
  } finally {
    interrupt?.dispose();
  }
}
if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url))
  process.exitCode = await main();
