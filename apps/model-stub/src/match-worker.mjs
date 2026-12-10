import { parentPort, workerData } from 'node:worker_threads';

function match({ source, corpus, maxMatches, maxEcho }) {
  let pattern;
  try {
    pattern = new RegExp(source, 'g');
  } catch {
    return 'invalid';
  }
  const seen = new Set();
  for (const match of corpus.matchAll(pattern)) {
    const value = match[0].slice(0, maxEcho);
    if (value) seen.add(value);
    if (seen.size >= maxMatches) break;
  }
  return [...seen];
}

parentPort.postMessage(match(workerData));
