import {
  MAX_TRACE_BYTES,
  type GitlabNormalizedResult,
  type GitlabTraceData,
} from '../../integrations/gitlab/gitlab-rest-adapter.js';
import type { ComparisonAnchor } from './ci-watch.js';
import { literal } from './mr-digest.js';

interface Job {
  id: number;
  name: string;
  stage: string;
  status: string;
}

export interface TargetProof {
  target: ComparisonAnchor;
  targetPipelineId: number;
  targetJobId: number;
  pipelineId: number;
  jobId: number;
  stage: string;
}

export function sameTargetProof(
  stored: TargetProof | undefined,
  current: TargetProof | undefined,
): boolean {
  return (
    !!stored &&
    !!current &&
    stored.target?.branch === current.target.branch &&
    stored.target?.sha === current.target.sha &&
    stored.pipelineId === current.pipelineId &&
    stored.jobId === current.jobId &&
    stored.stage === current.stage &&
    stored.targetPipelineId === current.targetPipelineId &&
    stored.targetJobId === current.targetJobId
  );
}

interface Comparison {
  summary: string;
  proven: Map<number, TargetProof>;
}

class Inconclusive extends Error {}

type Read = (operation: string, args: Record<string, unknown>) => Promise<GitlabNormalizedResult>;

const RUNNER_TIMESTAMP = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z (?:\d{2}[OE][ +])?/gm;
const EXIT_LINE = /^ERROR: Job failed: exit (?:code|status) \d+$/;
const FILE_FAILURE =
  /^(?:(?:fatal )?error(?: [\w.-]+)?:|fatal:|undefined:|unresolved:|undefined value\b|type mismatch\b)/i;
const DOCKER_IMAGE =
  /^Using docker image sha256:[a-f0-9]{64} for \S+(?: with digest \S+@sha256:[a-f0-9]{64})? \.\.\.$/;
const PULL_POLICY =
  /^Using effective pull policy of \[(?:always|never|if-not-present)(?: (?:always|never|if-not-present))*\] for container \S+$/;

function pytestFailure(line: string) {
  const prefix = 'FAILED ';
  if (!line.startsWith(prefix)) return;
  // Find the message first so colon separators never compete for a match.
  const delimiter = line.indexOf(' - ', prefix.length);
  if (delimiter === -1) return;
  const id = line.slice(prefix.length, delimiter);
  const separator = id.indexOf('::', 1);
  if (separator === -1 || separator + 2 >= id.length || /\s/.test(id)) return;
  const message = line.slice(delimiter + 3);
  if (/^\S.*$/.test(message)) return { id, message };
}

/**
 * A span the runtime or GitLab hid: redacted, masked or filtered values,
 * a withheld private key block, a withheld answer. Two traces that differ
 * only inside such spans read the same, so neither is comparable evidence.
 */
const HIDDEN_SPAN = /\[(?:redacted|masked|filtered)\]|\[private key withheld\]|\[withheld\b/i;

function diagnostics(text: string) {
  if (HIDDEN_SPAN.test(text)) return;
  if (/^\d{4}-[^\n]*Z (?:\d{2}[OE][ +])?\[section step_script\]/m.test(text))
    text = text.replace(RUNNER_TIMESTAMP, '');
  const exits = text.split('\n').filter((line) => EXIT_LINE.test(line.trim()));
  const exitCode = exits.length ? Number(exits[0]!.trim().split(' ').at(-1)) : null;
  if (exits.length > 1 || (exitCode !== null && (exitCode < 1 || exitCode >= 126))) return;
  const context: string[] = [];
  if (text.includes('[section ')) {
    const parts = text.split(
      /^\[section step_script\](?: Executing (?:"step_script" stage of the job script|job script))? *\n/m,
    );
    if (parts.length !== 2 || /\b(?:error|failed|failure)\b/i.test(parts[0]!)) return;
    context.push(...parts[0]!.split('\n').filter((line) => line.startsWith('$ ')));
    const steps = parts[1]!.split(/^\[end section step_script\]$/m);
    if (steps.length !== 2) return;
    const cleanup = steps[1]!.trim().split('\n');
    if (
      !cleanup.every(
        (line) =>
          !line.trim() ||
          /^\[section cleanup_file_variables\](?: Cleaning up project directory and file based variables)?$/.test(
            line.trim(),
          ) ||
          line.trim() === 'Cleaning up project directory and file based variables' ||
          line.trim() === '[end section cleanup_file_variables]' ||
          EXIT_LINE.test(line.trim()),
      )
    )
      return;
    text = steps[0]!;
  }
  const lines = text.split('\n');
  while (lines.length && !lines.at(-1)!.trim()) lines.pop();
  if (EXIT_LINE.test(lines.at(-1)?.trim() ?? '')) {
    lines.pop();
    while (lines.length && !lines.at(-1)!.trim()) lines.pop();
  }
  while (
    lines.length &&
    (!lines[0]!.trim() ||
      lines[0] === 'Executing "step_script" stage of the job script' ||
      DOCKER_IMAGE.test(lines[0]!.trimEnd()) ||
      PULL_POLICY.test(lines[0]!))
  )
    lines.shift();

  const lastCommand = lines.findLastIndex((line) => line.startsWith('$ '));
  const command = lines[lastCommand] ?? '';
  if (lastCommand >= 0) {
    if (!lines[0]!.startsWith('$ ')) return;
    context.push(...lines.splice(0, lastCommand + 1));
  }
  while (lines.length && !lines[0]!.trim()) lines.shift();
  if (
    /^\$ npm (?:run |test\b)/.test(command) &&
    /^> \S+@\S+ \S+/.test(lines[0] ?? '') &&
    lines[1]?.startsWith('> ')
  )
    context.push(...lines.splice(0, 2));

  const summary = lines.findIndex((line) => /^=+ short test summary info =+$/.test(line.trim()));
  if (summary >= 0) {
    const prefix = lines.splice(0, summary + 1).slice(0, -1);
    if (!prefix.every((line) => !line.trim() || /^[.FsxX]+\s+\[\s*\d+%\]$/.test(line.trim()))) {
      if (
        !/^=+ test session starts =+$/.test(prefix[0]?.trim() ?? '') ||
        !prefix.some((line) => /^=+ FAILURES =+$/.test(line.trim()))
      )
        return;
      context.push(...prefix);
    }
    const counts =
      /^(?:=+ )?(\d+) failed(?:, \d+ (?:passed|skipped|xfailed|xpassed|deselected|warnings?))* in [\d.]+s(?: =+)?$/.exec(
        lines.pop()?.trim() ?? '',
      );
    if (
      !counts ||
      Number(counts[1]) !== lines.length ||
      !lines.every((line) => line.startsWith('FAILED ') && !/(?:\.\.\.|…)$/.test(line.trimEnd()))
    )
      return;
  }
  const items = new Map<string, string>();
  let hasFailure = false;
  for (const raw of lines) {
    const line = raw.trim();
    if (!line) continue;
    const file =
      /^([\w./-]+\.[\w-]+):(\d+(?::\d+)?):\s*(\S.*)$/.exec(line) ??
      /^([\w./-]+\.[\w-]+)\((\d+,\d+)\):\s*(\S.*)$/.exec(line);
    const test = pytestFailure(line);
    if (!file && !test) return;
    const message = file ? file[3]! : test!.message;
    if (test || FILE_FAILURE.test(message)) hasFailure = true;
    const key = JSON.stringify([file ? file[1] : test!.id, message]);
    if (items.has(key)) return;
    items.set(key, file ? file[2]!.replace(',', ':') : '');
  }
  return hasFailure ? { items, exitCode, context: JSON.stringify(context) } : undefined;
}

async function trace(read: Read, job: Job) {
  const result = await read('get_job_trace', { job_id: job.id });
  const data = result.data as Partial<GitlabTraceData> | null;
  if (
    !result.ok ||
    result.truncated ||
    data?.truncated !== false ||
    typeof data.total_bytes !== 'number' ||
    !Number.isSafeInteger(data.total_bytes) ||
    data.total_bytes <= 0 ||
    data.total_bytes > MAX_TRACE_BYTES ||
    data.returned_bytes !== data.total_bytes ||
    typeof data.text !== 'string'
  )
    return;
  return diagnostics(data.text);
}

async function targetPipeline(target: ComparisonAnchor, read: Read) {
  let newest: number | undefined;
  for (const status of ['failed', 'success']) {
    for (let page = 1; page <= 3; page++) {
      const result = await read('list_pipelines', {
        ref: target.branch,
        status,
        page,
        per_page: 50,
      });
      if (!result.ok || result.truncated || !Array.isArray(result.data))
        throw new Inconclusive('incomplete target pipeline list');
      const rows = result.data as Array<{ id: number; ref: string; sha: string; status: string }>;
      if (
        !rows.every(
          (row) =>
            row?.ref === target.branch &&
            row.status === status &&
            Number.isSafeInteger(row.id) &&
            typeof row.sha === 'string',
        )
      )
        throw new Inconclusive('invalid target pipeline list');
      const match = rows.find((row) => row.sha === target.sha);
      if (match) {
        newest = Math.max(newest ?? 0, match.id);
        break;
      }
      if (rows.length < 50) break;
      if (page === 3) throw new Inconclusive('target pipeline page limit reached');
    }
  }
  if (newest === undefined)
    throw new Inconclusive('no finished target pipeline at the recorded base commit');
  return newest;
}

export async function compareTarget(
  target: ComparisonAnchor | undefined,
  selectedBranch: unknown,
  pipelineId: number,
  failed: Job[],
  read: Read,
  targetJobs: (id: number) => Promise<Job[]>,
): Promise<Comparison> {
  const proven = new Map<number, TargetProof>();
  const inconclusive = (reason: string) => ({
    summary: 'Target comparison inconclusive: ' + reason + '.',
    proven,
  });
  if (!target) return inconclusive('no target branch and base commit recorded');
  if (target.branch !== selectedBranch)
    return inconclusive('the MR target no longer matches the recorded branch');
  if (!failed.length || failed.length > 10)
    return inconclusive('comparison requires one to ten failed jobs');
  let targetId: number;
  let jobs: Job[];
  try {
    const bridges = await read('get_failed_pipeline_triggers', { pipeline_id: pipelineId });
    if (!bridges.ok || bridges.truncated || !Array.isArray(bridges.data))
      return inconclusive('failed trigger jobs could not be checked');
    if (bridges.data.length) return inconclusive('the selected pipeline has a failed trigger job');
    targetId = await targetPipeline(target, read);
    jobs = await targetJobs(targetId);
  } catch (error) {
    return inconclusive(
      error instanceof Inconclusive
        ? error.message
        : 'target pipelines or jobs could not be read completely',
    );
  }
  const outcomes: string[] = [];
  for (const job of failed) {
    const matches = jobs.filter((other) => other.name === job.name && other.stage === job.stage);
    const same = matches[0];
    let outcome = 'inconclusive (no unique comparable job)';
    if (
      job.stage &&
      !/\[redacted\]/i.test(job.name + job.stage) &&
      matches.length === 1 &&
      failed.filter((other) => other.name === job.name && other.stage === job.stage).length === 1 &&
      same
    ) {
      if (same.status === 'success') outcome = 'regression (target job passed)';
      if (same.status === 'failed') {
        const [mrItems, targetItems] = await Promise.all([
          trace(read, job),
          trace(read, same),
        ]).catch(() => []);
        if (!mrItems || !targetItems)
          outcome = 'inconclusive (incomplete or unrecognized failure evidence)';
        else if (mrItems.exitCode !== targetItems.exitCode)
          outcome = 'inconclusive (job exit codes differ)';
        else if (mrItems.context !== targetItems.context)
          outcome = 'inconclusive (commands or their output differ)';
        else if (![...mrItems.items.keys()].every((item) => targetItems.items.has(item)))
          outcome = 'regression (new diagnostic)';
        else if (
          [...mrItems.items].some(([item, position]) => targetItems.items.get(item) !== position)
        )
          outcome = 'inconclusive (file diagnostic moved)';
        else {
          outcome = 'already failing on the target branch';
          proven.set(job.id, {
            target,
            targetPipelineId: targetId,
            targetJobId: same.id,
            pipelineId,
            jobId: job.id,
            stage: job.stage,
          });
        }
      }
    }
    outcomes.push(literal(job.name) + ': ' + outcome);
  }
  return {
    proven,
    summary: `Target pipeline ${targetId} at ${target.sha.slice(0, 12)}: ${outcomes.join('; ')}.`,
  };
}
