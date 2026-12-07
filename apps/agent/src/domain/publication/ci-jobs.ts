import { createHash } from 'node:crypto';
import fs from 'node:fs/promises';
import { constants } from 'node:fs';
import path from 'node:path';
import { parseDocument } from 'yaml';
import type { VerificationRecord } from './checkouts.js';
import { changedPaths, listCommitTree, readBlobHead } from './publisher.js';

const CONFIG = '.gitlab-ci.yml';
const LIMIT = 256 * 1024;

export interface CiJob {
  name: string | null;
  command?: string;
  scriptHash?: string;
  reason?: string;
  base?: boolean;
  discoveryFailed?: true;
}

const map = (v: unknown): v is Record<string, unknown> =>
  v !== null && typeof v === 'object' && !Array.isArray(v);

function lines(v: unknown): string[] | null {
  if (typeof v === 'string') return [v];
  return Array.isArray(v) && v.every((item) => typeof item === 'string') ? v : null;
}

function applies(rules: unknown, files: string[]): boolean | null {
  if (rules === undefined) return true;
  if (!Array.isArray(rules)) return null;
  for (const rule of rules) {
    if (!map(rule) || Object.keys(rule).some((key) => key !== 'changes')) return null;
    const patterns = rule.changes;
    if (!Array.isArray(patterns) || !patterns.length) return null;
    for (const pattern of patterns) {
      if (typeof pattern !== 'string' || !/^[\w. /*?-]+$/.test(pattern)) return null;
      // GitLab's FNM_DOTMATCH lets wildcards match a leading period.
      const glob = pattern.replaceAll('.', '\x01');
      if (
        !files.length ||
        files.some((file) => path.posix.matchesGlob(file.replaceAll('.', '\x01'), glob))
      )
        return true;
    }
  }
  return false;
}

function resolveJob(
  root: Record<string, unknown>,
  raw: unknown,
  seen: string[] = [],
): Record<string, unknown> | null {
  if (!map(raw)) return null;
  if (raw.extends === undefined) return raw;
  const name = raw.extends;
  if (
    typeof name !== 'string' ||
    seen.length >= 11 ||
    seen.includes(name) ||
    !Object.hasOwn(root, name)
  )
    return null;
  const parent = resolveJob(root, root[name], [...seen, name]);
  if (!parent) return null;
  const combined = { ...parent, ...raw };
  delete combined.extends;
  return combined;
}

function jobsFromYaml(source: string | null, files: string[], deselected?: Set<string>): CiJob[] {
  if (source === null) return [];
  const doc = parseDocument(source);
  if (doc.errors.length || doc.warnings.length) throw new Error('unreadable CI YAML');
  const root: unknown = doc.toJS({ maxAliasCount: 100 });
  if (!map(root)) throw new Error('expected a CI mapping');
  const jobs: CiJob[] = [];
  const globals = [
    'stages',
    'default',
    'before_script',
    'after_script',
    'include',
    'workflow',
    'variables',
    'image',
    'services',
    'cache',
    'spec',
  ];
  const inherited = [
    'include',
    'workflow',
    'variables',
    'image',
    'services',
    'cache',
    'after_script',
    'spec',
  ].find((key) => key in root);
  const defaults = root.default ?? {};
  const globalReason =
    inherited ??
    (!map(defaults) ? 'default' : Object.keys(defaults).find((key) => key !== 'before_script'));
  if (inherited === 'include')
    jobs.push({ name: null, reason: 'include may define additional jobs' });
  for (const [name, raw] of Object.entries(root)) {
    if (name.startsWith('.') || globals.includes(name)) continue;
    const job = resolveJob(root, raw);
    if (!job) {
      jobs.push({ name, reason: 'unresolved or unreadable job definition' });
      continue;
    }
    const selected = applies(job.rules, files);
    if (selected === false && !globalReason) {
      deselected?.add(name);
      continue;
    }
    const unsupported =
      globalReason ??
      Object.keys(job).find((key) => !['script', 'before_script', 'stage', 'rules'].includes(key));
    if (unsupported || selected === null) {
      jobs.push({ name, reason: `${unsupported || 'rules'} needs GitLab runner configuration` });
      continue;
    }
    const before = lines(
      job.before_script ??
        (map(defaults) ? defaults.before_script : undefined) ??
        root.before_script ??
        [],
    );
    const script = lines(job.script);
    if (
      !before ||
      !script?.length ||
      [...before, ...script].some((line) => !line.trim() || line.includes('\0'))
    ) {
      jobs.push({ name, reason: 'unsupported CI script' });
      continue;
    }
    const command = ['set -eo pipefail', ...before, ...script].join('\n');
    if (/\$\{?CI_\w+/.test(command)) {
      jobs.push({ name, reason: 'script uses GitLab CI variables' });
      continue;
    }
    jobs.push({ name, command, scriptHash: createHash('sha256').update(command).digest('hex') });
  }
  return jobs;
}

async function baseConfig(
  dir: string,
  commit: string,
  signal?: AbortSignal,
): Promise<string | null> {
  let oid = '';
  await listCommitTree(
    dir,
    commit,
    (entry) => {
      if (entry.path !== CONFIG || !['100644', '100755'].includes(entry.mode) || entry.size > LIMIT)
        throw new Error('unsupported base CI file');
      oid = entry.oid;
    },
    signal,
    CONFIG,
  );
  return oid ? (await readBlobHead(dir, oid, LIMIT + 1, signal)).toString('utf8') : null;
}

async function candidateConfig(dir: string): Promise<string | null> {
  const file = await fs
    .open(path.join(dir, CONFIG), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
    .catch((error: NodeJS.ErrnoException) => {
      if (error.code === 'ENOENT') return null;
      throw error;
    });
  if (!file) return null;
  try {
    const stat = await file.stat();
    if (!stat.isFile() || stat.size > LIMIT) throw new Error('unsupported candidate CI file');
    return await file.readFile('utf8');
  } finally {
    await file.close();
  }
}

export async function checkoutCiJobs(
  dir: string,
  commit: string,
  signal?: AbortSignal,
  previouslyFailed: string[] = [],
) {
  const read = async (input: Promise<string | null>) => {
    try {
      return await input;
    } catch {
      signal?.throwIfAborted();
      return undefined;
    }
  };
  const [base, candidate] = await Promise.all([
    read(baseConfig(dir, commit, signal)),
    read(candidateConfig(dir)),
  ]);
  if (base === null && candidate === null && !previouslyFailed.length)
    return { jobs: [], atBase: false };
  let files: string[];
  try {
    const { changed, moved } = await changedPaths(dir, commit, signal);
    files = [...changed, ...moved];
  } catch {
    signal?.throwIfAborted();
    return {
      jobs: [
        { name: null, reason: 'changed paths could not be read', discoveryFailed: true },
      ] as CiJob[],
      atBase: false,
    };
  }
  const unreadable: CiJob = {
    name: null,
    reason: 'CI configuration could not be read completely',
    discoveryFailed: true,
  };
  const parse = (source: string | null | undefined, deselected?: Set<string>): CiJob[] => {
    try {
      return source === undefined ? [unreadable] : jobsFromYaml(source, files, deselected);
    } catch {
      return [unreadable];
    }
  };
  const deselected = new Set<string>();
  const jobs = parse(candidate, deselected);
  if (base !== candidate) {
    for (const old of parse(base)) {
      const current = jobs.find((job) => job.name === old.name);
      if (current && current.scriptHash === old.scriptHash && current.reason === old.reason)
        continue;
      jobs.push(
        current || old.name === null || deselected.has(old.name)
          ? { ...old, base: true }
          : { name: old.name, base: true, reason: 'removed by this change' },
      );
    }
  }
  for (const name of previouslyFailed) {
    if (!jobs.some((job) => job.name === name || job.discoveryFailed) && !deselected.has(name))
      jobs.push({ name, base: true, reason: 'removed by this change' });
  }
  return { jobs, atBase: !files.length && base === candidate && base !== undefined };
}

export interface CiEvidence {
  job: CiJob;
  status: VerificationRecord['status'] | 'preexisting' | 'unknown' | 'not run';
  reason: string;
  treeDigest?: string;
}

export function ciEvidence(
  jobs: CiJob[],
  runs: VerificationRecord[],
  digest: string,
): CiEvidence[] {
  const baseScripts = new Map(
    jobs.filter((job) => job.base).map((job) => [job.name, job.scriptHash]),
  );
  return jobs.map((job) => {
    const matches = (r: VerificationRecord) =>
      r.ciJob?.name === job.name && r.ciJob?.scriptHash === job.scriptHash && r.cwd === '';
    const run =
      runs.findLast((r) => matches(r) && r.treeDigest === digest) ?? runs.findLast(matches);
    if (job.reason) {
      const prior =
        job.name &&
        !job.base &&
        runs.findLast(
          (entry) =>
            entry.ciJob?.name === job.name &&
            entry.ciJob.scriptHash !== baseScripts.get(job.name) &&
            entry.status !== 'timed_out',
        );
      if (prior && prior.status === 'failed' && !(prior.preexisting && prior.treeDigest === digest))
        return {
          job,
          status: 'failed',
          treeDigest: prior.treeDigest,
          reason: `${job.reason}; restore a runnable definition and verify the previously failed job`,
        };
      return { job, status: 'unknown', reason: job.reason };
    }
    if (!run) return { job, status: 'not run', reason: 'no sandbox job result' };
    if (run.treeDigest !== digest)
      return {
        job,
        status: run.status === 'failed' || run.status === 'timed_out' ? run.status : 'not run',
        reason: 'rerun on the current tree',
        treeDigest: run.treeDigest,
      };
    return run.preexisting
      ? { job, status: 'preexisting', reason: run.preexisting }
      : { job, status: run.status, reason: run.reason ?? '' };
  });
}
