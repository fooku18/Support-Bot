import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { expect, it } from 'vitest';

const root = fileURLToPath(new URL('../..', import.meta.url));
const mapPath = path.join(root, 'docs/feature-map.md');
const map = readFileSync(mapPath, 'utf8');
const entryLabels = [
  'Ask',
  'Variants',
  'Entry point',
  'Source of truth',
  'Prerequisites',
  'Checks',
  'Observable success',
  'Boundaries',
];

it('gives each feature map entry the same labeled fields', () => {
  const entries = map.split(/(?=^#{1,3} )/m).filter((section) => section.startsWith('### '));
  expect(entries.length).toBeGreaterThan(0);
  for (const entry of entries) {
    const title = entry.slice(4).split('\n')[0];
    const labels = Array.from(entry.matchAll(/^- \*\*([^*]+)\.\*\*/gm), ([, label]) => label);
    expect(labels, title).toEqual(entryLabels);
  }
});

// Resolving an evidence reference checks the map, not the behavior it describes.
it('resolves local links, heading anchors, and repository paths', () => {
  for (const [link, target = ''] of map.matchAll(/\]\(([^)\s]+)\)/g)) {
    if (/^(?:[a-z][a-z\d+.-]*:|\/\/)/i.test(target)) continue;
    const [file = '', anchor] = target.split('#');
    const resolved = file ? path.resolve(path.dirname(mapPath), file) : mapPath;
    expect(existsSync(resolved), link).toBe(true);
    if (anchor && path.extname(resolved) === '.md') {
      const doc = readFileSync(resolved, 'utf8');
      const headings = Array.from(doc.matchAll(/^#{1,6} (.+)$/gm), ([, title = '']) =>
        title
          .trim()
          .toLowerCase()
          .replace(/[^\p{L}\p{N} _-]/gu, '')
          .replaceAll(' ', '-'),
      );
      expect(headings, link).toContain(anchor);
    }
  }

  const inlinePaths = map.matchAll(/`((?:\.{1,2}\/|(?:apps|docs|scripts|tests)\/)[^`\s]+)`/g);
  const scenarioPaths = map.matchAll(/--scenario[ \t]+([^`\s]+)/g);
  for (const [reference, relativePath = ''] of [...inlinePaths, ...scenarioPaths]) {
    const base = relativePath.startsWith('.') ? path.dirname(mapPath) : root;
    expect(existsSync(path.resolve(base, relativePath)), reference).toBe(true);
  }
});

it.each(['AGENTS.md', 'README.md'])('links to the feature map from %s', (file) => {
  expect(readFileSync(path.join(root, file), 'utf8')).toMatch(/\]\(docs\/feature-map\.md\)/);
});
