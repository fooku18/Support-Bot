/**
 * `POST /v1/files/grep`'s search, in a worker thread: a regular expression
 * from the request may backtrack for minutes, which must never stall the
 * daemon's event loop (keep-alive lines, other requests). The daemon ends
 * the worker after `HARD_LIMIT_MS`; the worker itself stops at a soft
 * deadline between files and lines and answers what it found.
 *
 * This module is its own worker entry (`new Worker(import.meta.url)`): the
 * bundle runs it as `dist/main.js`, the tests as this file with Node's type
 * stripping, so it imports nothing at runtime but Node's own modules.
 */
import fs from 'node:fs';
import { Worker, isMainThread, parentPort, workerData } from 'node:worker_threads';
import type { GrepMatch, GrepResult } from './protocol.js';

const MARK = 'support-agent-sandbox-grep';
const DIR_FLAGS = fs.constants.O_RDONLY | fs.constants.O_DIRECTORY | fs.constants.O_NOFOLLOW;
const READ_FLAGS = fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK;
const BINARY_PROBE_BYTES = 8192;
const MAX_LINE_CHARS = 2000;

/** One search; the root is an open descriptor of the caller's (a directory, or a file's parent). */
export interface GrepJob {
  /** `/proc/self/fd/<fd>` of the search root directory, or of the file's parent. */
  base: string;
  /** The file's name below `base`; null: search the directory `base`. */
  file: string | null;
  pattern: string;
  flags: string;
  includeHidden: boolean;
  maxCountPerFile: number;
  maxTotalMatches: number;
  contextLines: number;
  skip: string[];
  maxFiles: number;
  maxFileBytes: number;
  /** Wall-clock time after which the search stops with `incomplete: 'time'`. */
  deadline: number;
}

/** The search itself (the worker's body). */
function search(job: GrepJob): GrepResult {
  const regex = new RegExp(job.pattern, job.flags);
  const result: GrepResult = { files: [], incomplete: null, scanned: 0 };
  let total = 0;

  const scan = (fd: number, entryPath: string): void => {
    const stat = fs.fstatSync(fd);
    if (!stat.isFile() || stat.size > job.maxFileBytes) return;
    const content = fs.readFileSync(fd);
    result.scanned += 1;
    if (content.subarray(0, BINARY_PROBE_BYTES).includes(0)) return;
    const lines = content.toString('utf8').split('\n');
    const matches: GrepMatch[] = [];
    for (let index = 0; index < lines.length; index += 1) {
      if (index % 1000 === 0 && Date.now() > job.deadline) {
        result.incomplete = 'time';
        break;
      }
      const line = lines[index] as string;
      regex.lastIndex = 0;
      const found = regex.exec(line);
      if (found === null) continue;
      const match: GrepMatch = {
        line: index + 1,
        column: found.index,
        text: line.slice(0, MAX_LINE_CHARS),
      };
      if (job.contextLines > 0) {
        match.before = lines
          .slice(Math.max(0, index - job.contextLines), index)
          .map((text) => text.slice(0, MAX_LINE_CHARS));
        match.after = lines
          .slice(index + 1, index + 1 + job.contextLines)
          .map((text) => text.slice(0, MAX_LINE_CHARS));
      }
      matches.push(match);
      total += 1;
      if (total >= job.maxTotalMatches) {
        result.incomplete = 'matches';
        break;
      }
      if (matches.length >= job.maxCountPerFile) break;
    }
    if (matches.length > 0) result.files.push({ path: entryPath, matches });
  };

  const open = (target: string, flags: number): number | null => {
    try {
      return fs.openSync(target, flags);
    } catch {
      return null; // gone, a link put in its place, unreadable: never followed
    }
  };

  const walk = (base: string, prefix: string): void => {
    let names: string[];
    try {
      names = fs
        .readdirSync(base, { encoding: 'buffer' })
        .map((name) => name.toString('utf8'))
        .filter((name) => !name.includes('�'))
        .sort();
    } catch {
      return;
    }
    for (const name of names) {
      if (result.incomplete !== null) return;
      if (name.toLowerCase() === '.git') continue;
      if (!job.includeHidden && name.startsWith('.')) continue;
      if (Date.now() > job.deadline) {
        result.incomplete = 'time';
        return;
      }
      let stat: fs.Stats;
      try {
        stat = fs.lstatSync(`${base}/${name}`);
      } catch {
        continue;
      }
      const entryPath = prefix === '' ? name : `${prefix}/${name}`;
      if (stat.isDirectory()) {
        if (job.skip.includes(name)) continue;
        const fd = open(`${base}/${name}`, DIR_FLAGS);
        if (fd === null) continue;
        try {
          walk(`/proc/self/fd/${fd}`, entryPath);
        } finally {
          fs.closeSync(fd);
        }
      } else if (stat.isFile()) {
        if (result.scanned >= job.maxFiles) {
          result.incomplete = 'files';
          return;
        }
        const fd = open(`${base}/${name}`, READ_FLAGS);
        if (fd === null) continue;
        try {
          scan(fd, entryPath);
        } finally {
          fs.closeSync(fd);
        }
      }
    }
  };

  if (job.file === null) walk(job.base, '');
  else {
    const fd = open(`${job.base}/${job.file}`, READ_FLAGS);
    if (fd !== null) {
      try {
        scan(fd, '');
      } finally {
        fs.closeSync(fd);
      }
    }
  }
  return result;
}

if (!isMainThread && parentPort !== null) {
  const data = workerData as Record<string, unknown> | null;
  if (data !== null && typeof data === 'object' && MARK in data) {
    parentPort.postMessage(search(data[MARK] as GrepJob));
  }
}

/** The search in a worker; rejects with `timedOut` when it had to be ended after `hardLimitMs`. */
export function grepInWorker(job: GrepJob, hardLimitMs: number): Promise<GrepResult> {
  return new Promise((resolve, reject) => {
    const worker = new Worker(new URL(import.meta.url), {
      workerData: { [MARK]: job },
      resourceLimits: { maxOldGenerationSizeMb: 512 },
    });
    let settled = false;
    const finish = (settle: () => void) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      settle();
      void worker.terminate();
    };
    const timer = setTimeout(() => finish(() => reject(new GrepTimeout(hardLimitMs))), hardLimitMs);
    worker.once('message', (result: GrepResult) => finish(() => resolve(result)));
    worker.once('error', (err) => finish(() => reject(err)));
    worker.once('exit', (exitCode) =>
      finish(() => reject(new Error(`the grep worker exited with ${exitCode}`))),
    );
  });
}

/** The worker was ended: its pattern ran past the hard limit. */
export class GrepTimeout extends Error {
  constructor(limitMs: number) {
    super(`the search did not end within ${limitMs} ms; use a simpler pattern or a smaller path`);
    this.name = 'GrepTimeout';
  }
}
