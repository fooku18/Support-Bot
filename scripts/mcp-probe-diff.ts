import { isDeepStrictEqual } from 'node:util';

export function compareProbeTools(expected: { name: string }[], live: { name: string }[]) {
  // Report names from the known fixture only. Count untrusted additions.
  const removed: string[] = [];
  const changed: string[] = [];
  let added = 0;
  const names = new Set(expected.map((tool) => tool.name));
  for (const name of names) {
    const before = expected.filter((tool) => tool.name === name);
    const after = live.filter((tool) => tool.name === name);
    added += Math.max(0, after.length - before.length);
    removed.push(...before.slice(after.length).map((tool) => tool.name));
    if (after.length === before.length && !isDeepStrictEqual(before, after)) changed.push(name);
  }
  added += live.filter((tool) => !names.has(tool.name)).length;
  return { added, removed, changed };
}
