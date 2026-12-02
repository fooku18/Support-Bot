import { isDeepStrictEqual } from 'node:util';

export function compareProbeTools(expected: { name: string }[], live: unknown[]) {
  // Report names from the known fixture only. Count untrusted additions.
  const removed: string[] = [];
  const changed: string[] = [];
  const named = live.filter(
    (tool): tool is { name: string } =>
      tool !== null && typeof tool === 'object' && 'name' in tool && typeof tool.name === 'string',
  );
  let added = live.length - named.length;
  const names = new Set(expected.map((tool) => tool.name));
  for (const name of names) {
    const before = expected.filter((tool) => tool.name === name);
    const after = named.filter((tool) => tool.name === name);
    added += Math.max(0, after.length - before.length);
    removed.push(...before.slice(after.length).map((tool) => tool.name));
    if (after.length === before.length && !isDeepStrictEqual(before, after)) changed.push(name);
  }
  added += named.filter((tool) => !names.has(tool.name)).length;
  return { added, removed, changed };
}
