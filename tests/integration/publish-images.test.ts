/**
 * The image pair's publish logic (scripts/publish-images.mjs) against a fake
 * docker, and the publish workflow's shape. Publishing for real is the
 * workflow's dispatch run (docs/sandbox.md).
 */
import { createHash } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { parse } from 'yaml';
// @ts-expect-error operational JavaScript
import { lookup, promote, publish, recordKey, shaRef } from '../../scripts/publish-images.mjs';

const REPO_ROOT = fileURLToPath(new URL('../..', import.meta.url));
const SHA = '0123456789abcdef0123456789abcdef01234567';
const OLDER = 'a'.repeat(40);
const NEWER = 'b'.repeat(40);
// main's history, oldest first: OLDER, SHA, NEWER.
const HISTORY = [OLDER, SHA, NEWER];
const RUNTIME = 'ghcr.io/example/runtime';
const SANDBOX = 'ghcr.io/example/sandbox';
const REVISION = 'org.opencontainers.image.revision';
const OCI_MANIFEST = 'application/vnd.oci.image.manifest.v1+json';
const DOCKER_MANIFEST = 'application/vnd.docker.distribution.manifest.v2+json';
const digestOf = (name: string) => `sha256:${createHash('sha256').update(name).digest('hex')}`;

interface Fake {
  /** tag → digest */
  registry: Record<string, string>;
  /** local image → revision label */
  labels: Record<string, string>;
  /** digest → revision label of the published manifest */
  revisions?: Record<string, string>;
  /** digest → raw manifest of the promotion record */
  records?: Record<string, string>;
  /** files of each record build's context, read during the build */
  recordContexts?: { dir: string; files: Record<string, string> }[];
  failPush?: string;
  lookupError?: string;
  /** tag, or `tag=digest` for one target, → how many `imagetools create` attempts fail */
  failCreate?: Record<string, number>;
}

function fakeDocker(state: Fake) {
  const calls: string[][] = [];
  const revisions = (state.revisions ??= {});
  const records = (state.records ??= {});
  const recordContexts = (state.recordContexts ??= []);
  const failCreate = (state.failCreate ??= {});
  const run = (args: string[]) => {
    calls.push(args);
    const done = (stdout = '') => ({ status: 0, stdout, stderr: '' });
    const fail = (stderr: string) => ({ status: 1, stdout: '', stderr });
    if (args[0] === 'buildx' && args[2] === 'inspect' && args[5] === '{{json .Manifest}}') {
      const ref = args[3]!;
      if (state.lookupError) return fail(state.lookupError);
      const digest = state.registry[ref];
      return digest ? done(JSON.stringify({ digest })) : fail(`ERROR: ${ref}: not found`);
    }
    if (args[0] === 'buildx' && args[2] === 'inspect' && args[5] === '{{json .Image}}') {
      const revision = revisions[args[3]!.split('@')[1]!];
      if (revision === undefined) return fail(`ERROR: ${args[3]}: not found`);
      const config = { config: { Labels: { [REVISION]: revision } } };
      return done(JSON.stringify(config));
    }
    if (args[0] === 'buildx' && args[2] === 'inspect' && args[4] === '--raw')
      return done(
        records[args[3]!.split('@')[1]!] ??
          JSON.stringify({ schemaVersion: 2, config: {}, layers: [] }),
      );
    if (args[0] === 'buildx' && args[2] === 'create') {
      const tag = args[args.indexOf('-t') + 1]!;
      const source = args.at(-1)!.split('@')[1]!;
      const key = [`${tag}=${source}`, tag].find((k) => (failCreate[k] ?? 0) > 0);
      if (key) {
        failCreate[key]! -= 1;
        return fail('ERROR: 502 Bad Gateway');
      }
      // The published pair has Docker media types (`docker push`): buildx
      // wraps it in a Docker manifest list, which takes no annotations.
      if (args.includes('--annotation'))
        return fail(
          'ERROR: annotations are not supported for Docker manifest lists; use "oci-mediatypes=true" when building the source images',
        );
      state.registry[tag] = source;
      return done();
    }
    // The promotion record: a small image built and pushed in one write.
    if (args[0] === 'buildx' && args[1] === 'build') {
      const output = Object.fromEntries(
        args[args.indexOf('--output') + 1]!.split(',').map((part) => part.split('=')),
      );
      const tag = output.name!;
      const dir = args.at(-1)!;
      recordContexts.push({
        dir,
        files: Object.fromEntries(
          ['Dockerfile', 'main-pair.json'].map((name) => [
            name,
            readFileSync(path.join(dir, name), 'utf8'),
          ]),
        ),
      });
      if ((failCreate[tag] ?? 0) > 0) {
        failCreate[tag]! -= 1;
        return fail('ERROR: 502 Bad Gateway');
      }
      const annotations = args.flatMap((arg, i) =>
        args[i - 1] === '--annotation' ? [arg.replace(/^manifest:/, '').split('=')] : [],
      );
      const record = JSON.stringify({
        schemaVersion: 2,
        mediaType: output['oci-mediatypes'] === 'true' ? OCI_MANIFEST : DOCKER_MANIFEST,
        annotations: Object.fromEntries(annotations),
      });
      state.registry[tag] = digestOf(record);
      records[digestOf(record)] = record;
      return done();
    }
    if (args[0] === 'image' && args[1] === 'inspect')
      return done(`${state.labels[args.at(-1)!] ?? ''}\n`);
    if (args[0] === 'push') {
      const ref = args.at(-1)!;
      if (ref === state.failPush) return fail('denied');
      state.registry[ref] = digestOf(ref);
      revisions[digestOf(ref)] = state.labels[ref] ?? '';
      return done();
    }
    if (args[0] === 'pull' || args[0] === 'tag') return done();
    return fail(`unexpected docker ${args.join(' ')}`);
  };
  return { calls, run };
}

const labelled = (): Record<string, string> => ({
  [shaRef(RUNTIME, SHA)]: SHA,
  [shaRef(SANDBOX, SHA)]: SHA,
});
const main = { sha: SHA, ref: 'refs/heads/main' };
const branch = { sha: SHA, ref: 'refs/heads/feat/x' };

function pair(existing: { runtime?: string; sandbox?: string } = {}) {
  return [
    { key: 'runtime', image: RUNTIME, existing: existing.runtime ?? '' },
    { key: 'sandbox', image: SANDBOX, existing: existing.sandbox ?? '' },
  ];
}

const ORIGIN_MAIN = 'refs/remotes/origin/main';

/**
 * git over HISTORY as main's first-parent history, with origin/main at
 * `head`: fetch, `rev-list --first-parent <ref> ^<commit>` and
 * `merge-base --is-ancestor`; unknown commits exit 128.
 */
function fakeGit({ head = NEWER, fetchError = '' } = {}) {
  const calls: string[][] = [];
  const at = (name: string) => HISTORY.indexOf(name === ORIGIN_MAIN ? head : name);
  const git = (args: string[]) => {
    calls.push(args);
    const done = (stdout = '') => ({ status: 0, stdout, stderr: '' });
    if (args[0] === 'fetch')
      return fetchError ? { status: 128, stdout: '', stderr: fetchError } : done();
    if (args[0] === 'rev-list' && args[1] === '--first-parent') {
      const newer = HISTORY.slice(at(args[3]!.slice(1)) + 1, at(args[2]!) + 1);
      return done(
        newer
          .reverse()
          .map((commit) => `${commit}\n`)
          .join(''),
      );
    }
    const [ancestor, descendant] = [at(args[2]!), at(args[3]!)];
    if (args[0] !== 'merge-base' || args[1] !== '--is-ancestor' || ancestor < 0 || descendant < 0)
      return { status: 128, stdout: '', stderr: `fatal: Not a valid commit name ${args[2]}` };
    return { status: ancestor <= descendant ? 0 : 1, stdout: '', stderr: '' };
  };
  return { calls, git };
}

const pushes = (calls: string[][]) => calls.filter((c) => c[0] === 'push').map((c) => c.at(-1));
/** Every tag write, in order: record builds and `main` moves. */
const moved = (calls: string[][]) =>
  calls.flatMap((c) => {
    if (c[0] === 'buildx' && c[2] === 'create') return [c[c.indexOf('-t') + 1]];
    if (c[0] === 'buildx' && c[1] === 'build')
      return [/name=([^,]+)/.exec(c[c.indexOf('--output') + 1]!)![1]];
    return [];
  });

describe('lookup', () => {
  it('reuses each image independently: only the one that exists is pulled', () => {
    const fake = fakeDocker({
      registry: { [shaRef(SANDBOX, SHA)]: digestOf('sandbox') },
      labels: {},
    });
    const outputs: string[] = [];
    const found = lookup(
      [
        { key: 'runtime', image: RUNTIME },
        { key: 'sandbox', image: SANDBOX },
      ],
      {
        sha: SHA,
        run: fake.run,
        output: (name: string, value: string) => outputs.push(`${name}=${value}`),
      },
    );
    expect(found).toEqual({ runtime: '', sandbox: digestOf('sandbox') });
    expect(outputs).toEqual(['runtime-digest=', `sandbox-digest=${digestOf('sandbox')}`]);
    expect(fake.calls.filter((c) => c[0] === 'pull')).toEqual([
      ['pull', '--platform', 'linux/amd64', `${SANDBOX}@${digestOf('sandbox')}`],
    ]);
    expect(fake.calls).toContainEqual([
      'tag',
      `${SANDBOX}@${digestOf('sandbox')}`,
      shaRef(SANDBOX, SHA),
    ]);
  });

  it('fails on a registry error instead of rebuilding a published commit', () => {
    const fake = fakeDocker({ registry: {}, labels: {}, lookupError: 'ERROR: unauthorized' });
    expect(() => lookup([{ key: 'runtime', image: RUNTIME }], { sha: SHA, run: fake.run })).toThrow(
      /looking up .* failed: ERROR: unauthorized/,
    );
  });
});

describe('publish', () => {
  it('pushes and verifies both sha- tags, moves no other tag and offers the pair to promote', () => {
    const fake = fakeDocker({ registry: {}, labels: labelled() });
    const outputs: string[] = [];
    const summary = publish(pair(), {
      ...main,
      run: fake.run,
      output: (name: string, value: string) => outputs.push(`${name}=${value}`),
    });
    expect(pushes(fake.calls)).toEqual([shaRef(RUNTIME, SHA), shaRef(SANDBOX, SHA)]);
    expect(moved(fake.calls)).toEqual([]);
    const lastPush = fake.calls.findLastIndex((c) => c[0] === 'push');
    const firstVerify = fake.calls.findIndex((c) => c[4] === '--raw');
    expect(lastPush).toBeLessThan(firstVerify);
    const runtimeRef = `${RUNTIME}@${digestOf(shaRef(RUNTIME, SHA))}`;
    const sandboxRef = `${SANDBOX}@${digestOf(shaRef(SANDBOX, SHA))}`;
    expect(summary).toContain(`| runtime | \`${runtimeRef}\` | pushed |`);
    expect(summary).toContain(`| sandbox | \`${sandboxRef}\` | pushed |`);
    expect(summary).toContain(`FROM ${shaRef(RUNTIME, SHA)}@${digestOf(shaRef(RUNTIME, SHA))}`);
    expect(outputs).toEqual([
      `runtime-digest=${digestOf(shaRef(RUNTIME, SHA))}`,
      `sandbox-digest=${digestOf(shaRef(SANDBOX, SHA))}`,
    ]);
  });

  it('pushes only the image that was built; a reused one keeps its digest', () => {
    const existing = digestOf('runtime-earlier');
    const fake = fakeDocker({ registry: { [shaRef(RUNTIME, SHA)]: existing }, labels: labelled() });
    const outputs: string[] = [];
    const summary = publish(pair({ runtime: existing }), {
      ...main,
      run: fake.run,
      output: (name: string, value: string) => outputs.push(`${name}=${value}`),
    });
    expect(pushes(fake.calls)).toEqual([shaRef(SANDBOX, SHA)]);
    expect(summary).toContain(`| runtime | \`${RUNTIME}@${existing}\` | reused |`);
    expect(outputs[0]).toBe(`runtime-digest=${existing}`);
  });

  it('offers no pair when the second push fails', () => {
    const fake = fakeDocker({ registry: {}, labels: labelled(), failPush: shaRef(SANDBOX, SHA) });
    const outputs: string[] = [];
    expect(() =>
      publish(pair(), { ...main, run: fake.run, output: (name: string) => outputs.push(name) }),
    ).toThrow(/docker push .* failed: denied/);
    expect(outputs).toEqual([]);
    expect(moved(fake.calls)).toEqual([]);
  });

  it('pushes nothing when a revision label differs from the commit', () => {
    const labels = { ...labelled(), [shaRef(SANDBOX, SHA)]: 'f'.repeat(40) };
    const fake = fakeDocker({ registry: {}, labels });
    expect(() => publish(pair(), { ...main, run: fake.run })).toThrow(/revision label f{40}/);
    expect(pushes(fake.calls)).toEqual([]);
  });

  it('offers no pair when a reused sha- tag moved since the lookup', () => {
    const fake = fakeDocker({
      registry: { [shaRef(RUNTIME, SHA)]: digestOf('other') },
      labels: labelled(),
    });
    const outputs: string[] = [];
    expect(() =>
      publish(pair({ runtime: digestOf('runtime-earlier') }), {
        ...main,
        run: fake.run,
        output: (name: string) => outputs.push(name),
      }),
    ).toThrow(/moved from/);
    expect(outputs).toEqual([]);
  });

  it('publishes the same sha- tags from a branch', () => {
    const fake = fakeDocker({ registry: {}, labels: labelled() });
    const summary = publish(pair(), { ...branch, run: fake.run });
    expect(pushes(fake.calls)).toEqual([shaRef(RUNTIME, SHA), shaRef(SANDBOX, SHA)]);
    expect(moved(fake.calls)).toEqual([]);
    expect(summary).toContain(`FROM ${shaRef(RUNTIME, SHA)}@${digestOf(shaRef(RUNTIME, SHA))}`);
  });
});

describe('promote', () => {
  const RUNTIME_MAIN = `${RUNTIME}:main`;
  const SANDBOX_MAIN = `${SANDBOX}:main`;
  const RECORD = `${RUNTIME}:main-pair`;
  /** The digest of an image's `sha-` build of a commit. */
  const build = (image: string, commit: string) => digestOf(`${image}-${commit}`);

  /** Publishes both `sha-` builds of a commit on a fake registry. */
  function published(state: Fake, commit: string) {
    for (const image of [RUNTIME, SANDBOX]) {
      state.registry[shaRef(image, commit)] = build(image, commit);
      state.revisions![build(image, commit)] = commit;
    }
  }

  /** A promotion record naming a commit's pair, as the script writes it. */
  function recordOf(state: Fake, commit: string) {
    const record = JSON.stringify({
      schemaVersion: 2,
      mediaType: OCI_MANIFEST,
      annotations: {
        [REVISION]: commit,
        [recordKey('runtime')]: build(RUNTIME, commit),
        [recordKey('sandbox')]: build(SANDBOX, commit),
      },
    });
    state.registry[RECORD] = digestOf(record);
    state.records![digestOf(record)] = record;
  }

  /** What the record names now: its annotations. */
  const recordIn = (state: Fake) =>
    JSON.parse(state.records![state.registry[RECORD]!]!).annotations as Record<string, string>;

  /**
   * A registry where SHA is published, the record names `record` and the
   * main tags hold the given commits (none: no such tag yet).
   */
  function registryAt(at: { record?: string; runtime?: string; sandbox?: string }): Fake {
    const state: Fake = { registry: {}, labels: labelled(), revisions: {}, records: {} };
    for (const commit of new Set([SHA, at.record, at.runtime, at.sandbox]))
      if (commit) published(state, commit);
    if (at.record) recordOf(state, at.record);
    if (at.runtime) state.registry[RUNTIME_MAIN] = build(RUNTIME, at.runtime);
    if (at.sandbox) state.registry[SANDBOX_MAIN] = build(SANDBOX, at.sandbox);
    return state;
  }
  const at = (commit: string) => ({ record: commit, runtime: commit, sandbox: commit });

  /** Prepares `promote` for a run of `sha` (default SHA) on a fake registry; main's head is NEWER. */
  function promoting(state: Fake, { sha = SHA, head = NEWER, fetchError = '' } = {}) {
    const fake = fakeDocker(state);
    const images = [
      { key: 'runtime', image: RUNTIME, digest: build(RUNTIME, sha) },
      { key: 'sandbox', image: SANDBOX, digest: build(SANDBOX, sha) },
    ];
    const git = fakeGit({ head, fetchError });
    const sleeps: number[] = [];
    const sleep = (ms: number) => sleeps.push(ms);
    const context = { ...main, sha, run: fake.run, git: git.git, sleep };
    return { fake, images, git, sleeps, context };
  }

  /** Both main tags hold this commit's pair. */
  const tagsAt = (state: Fake, commit: string) => {
    expect(state.registry[RUNTIME_MAIN]).toBe(build(RUNTIME, commit));
    expect(state.registry[SANDBOX_MAIN]).toBe(build(SANDBOX, commit));
  };
  const recordAt = (state: Fake, commit: string) =>
    expect(recordIn(state)).toEqual({
      [REVISION]: commit,
      [recordKey('runtime')]: build(RUNTIME, commit),
      [recordKey('sandbox')]: build(SANDBOX, commit),
    });

  it('writes the record in one write, then moves both main tags forward and verifies them', () => {
    const state = registryAt(at(OLDER));
    const { fake, git, images, context } = promoting(state);
    const result = promote(images, context);
    expect(result.ok).toBe(true);
    expect(moved(fake.calls)).toEqual([RECORD, RUNTIME_MAIN, SANDBOX_MAIN]);
    // The record: a one-file image with OCI media types, its manifest
    // annotated with the commit and both digests, pushed in one write.
    const values = {
      [REVISION]: SHA,
      [recordKey('runtime')]: build(RUNTIME, SHA),
      [recordKey('sandbox')]: build(SANDBOX, SHA),
    };
    const [built] = state.recordContexts!;
    expect(fake.calls.find((c) => c[1] === 'build')).toEqual([
      'buildx',
      'build',
      '--platform',
      'linux/amd64',
      '--provenance=false',
      '--sbom=false',
      ...Object.entries(values).flatMap(([k, v]) => ['--annotation', `manifest:${k}=${v}`]),
      '--output',
      `type=image,name=${RECORD},push=true,oci-mediatypes=true`,
      built!.dir,
    ]);
    expect(built!.files).toEqual({
      Dockerfile: 'FROM scratch\nCOPY main-pair.json /\n',
      'main-pair.json': `${JSON.stringify(values, null, 2)}\n`,
    });
    expect(existsSync(built!.dir)).toBe(false);
    expect(JSON.parse(state.records![state.registry[RECORD]!]!).mediaType).toBe(OCI_MANIFEST);
    // Fresh main history from its head (NEWER, unpublished) down to this commit.
    expect(git.calls).toEqual([
      ['fetch', '--no-tags', 'origin', `+refs/heads/main:${ORIGIN_MAIN}`],
      ['merge-base', '--is-ancestor', SHA, ORIGIN_MAIN],
      ['rev-list', '--first-parent', ORIGIN_MAIN, `^${SHA}`],
      ['merge-base', '--is-ancestor', OLDER, NEWER],
      ['merge-base', '--is-ancestor', OLDER, SHA],
    ]);
    const lookups = fake.calls.filter((c) => c[5] === '{{json .Manifest}}').map((c) => c[3]);
    expect(lookups).toContain(shaRef(RUNTIME, NEWER));
    expect(lookups).not.toContain(shaRef(SANDBOX, NEWER));
    recordAt(state, SHA);
    tagsAt(state, SHA);
    // The check after the moves reads both main tags again.
    const lastMove = fake.calls.findLastIndex((c) => c[2] === 'create');
    const reads = fake.calls.slice(lastMove).filter((c) => /:main$/.test(c[3] ?? ''));
    expect(reads.map((c) => c[3])).toEqual([RUNTIME_MAIN, SANDBOX_MAIN]);
    expect(result.summary).toContain(`\`${RECORD}\` and both \`main\` tags hold commit \`${SHA}\``);
    expect(result.summary).toContain(`\`${RUNTIME_MAIN}\` = \`${RUNTIME}@${images[0]!.digest}\``);
  });

  it('promotes the pair the publish job verified', () => {
    const state: Fake = { registry: {}, labels: labelled() };
    const fake = fakeDocker(state);
    const outputs: Record<string, string> = {};
    publish(pair(), { ...main, run: fake.run, output: (k: string, v: string) => (outputs[k] = v) });
    const images = [
      { key: 'runtime', image: RUNTIME, digest: outputs['runtime-digest']! },
      { key: 'sandbox', image: SANDBOX, digest: outputs['sandbox-digest']! },
    ];
    const result = promote(images, { ...main, run: fake.run, git: fakeGit().git });
    expect(result.ok).toBe(true);
    expect(recordIn(state)[recordKey('sandbox')]).toBe(outputs['sandbox-digest']);
    expect(state.registry[SANDBOX_MAIN]).toBe(outputs['sandbox-digest']);
  });

  it('creates the record and both main tags on the first promotion without an ancestry check', () => {
    const state = registryAt({});
    const { fake, images, git, context } = promoting(state);
    expect(promote(images, context).ok).toBe(true);
    expect(moved(fake.calls)).toEqual([RECORD, RUNTIME_MAIN, SANDBOX_MAIN]);
    expect(git.calls.filter((c) => c[0] === 'merge-base')).toEqual([
      ['merge-base', '--is-ancestor', SHA, ORIGIN_MAIN],
    ]);
    recordAt(state, SHA);
    tagsAt(state, SHA);
  });

  it('writes nothing on a re-run for the commit the record names', () => {
    const { fake, images, context } = promoting(registryAt(at(OLDER)));
    expect(promote(images, context).ok).toBe(true);
    const calls = fake.calls.length;
    expect(promote(images, context).ok).toBe(true);
    expect(moved(fake.calls.slice(calls))).toEqual([]);
  });

  it('writes nothing when the record already names a newer commit', () => {
    const state = registryAt(at(NEWER));
    const before = { ...state.registry };
    const { fake, images, context } = promoting(state);
    const result = promote(images, context);
    expect(result.ok).toBe(true);
    expect(moved(fake.calls)).toEqual([]);
    expect(state.registry).toEqual(before);
    expect(result.summary).toContain(
      `This run's commit \`${SHA}\` is superseded: \`main\` moves to the newest qualified commit \`${NEWER}\`.`,
    );
  });

  it('moves nothing when main no longer contains this commit; its sha- pair stays published', () => {
    const state = registryAt(at(OLDER));
    const before = { ...state.registry };
    const { fake, images, context } = promoting(state, { head: OLDER });
    const result = promote(images, context);
    expect(result.ok).toBe(true);
    expect(moved(fake.calls)).toEqual([]);
    expect(state.registry).toEqual(before);
    expect(result.summary).toContain('### `main` not moved');
    expect(result.summary).toContain(`It names commit \`${OLDER}\``);
    expect(result.summary).toContain('pin it by digest');
  });

  it('completion order A, C, B with A promoted: B promotes the newer qualified C; C then writes nothing', () => {
    // A (OLDER) holds main; C (NEWER) qualified and published before B (SHA) finished.
    const state = registryAt(at(OLDER));
    published(state, NEWER);
    const b = promoting(state);
    const result = promote(b.images, b.context);
    expect(result.ok).toBe(true);
    expect(moved(b.fake.calls)).toEqual([RECORD, RUNTIME_MAIN, SANDBOX_MAIN]);
    recordAt(state, NEWER);
    tagsAt(state, NEWER);
    expect(result.summary).toContain(
      `This run's commit \`${SHA}\` is superseded: \`main\` moves to the newest qualified commit \`${NEWER}\`.`,
    );

    // C's own promotion, whenever it runs, finds the record at C.
    const c = promoting(state, { sha: NEWER });
    expect(promote(c.images, c.context).ok).toBe(true);
    expect(moved(c.fake.calls)).toEqual([]);
    recordAt(state, NEWER);
    tagsAt(state, NEWER);
  });

  it('passes over a newer commit with one sha- tag or a foreign label and promotes its own', () => {
    const halfPublished = (state: Fake) => {
      state.registry[shaRef(RUNTIME, NEWER)] = build(RUNTIME, NEWER);
      state.revisions![build(RUNTIME, NEWER)] = NEWER;
    };
    const mislabelled = (state: Fake) => {
      published(state, NEWER);
      state.revisions![build(SANDBOX, NEWER)] = OLDER;
    };
    for (const newer of [halfPublished, mislabelled]) {
      const state = registryAt(at(OLDER));
      newer(state);
      const { images, context } = promoting(state);
      const result = promote(images, context);
      expect(result.ok).toBe(true);
      recordAt(state, SHA);
      tagsAt(state, SHA);
      expect(result.summary).not.toContain('superseded');
    }
  });

  it('moves nothing when main cannot be fetched', () => {
    const { fake, images, context } = promoting(registryAt(at(OLDER)), {
      fetchError: 'fatal: unable to access',
    });
    expect(() => promote(images, context)).toThrow('git fetch failed: fatal: unable to access');
    expect(moved(fake.calls)).toEqual([]);
  });

  it('the record decides: main tags that disagree both follow it', () => {
    // The sandbox tag holds a commit main's head (SHA) does not contain.
    const state = registryAt({ record: OLDER, runtime: OLDER, sandbox: NEWER });
    const { fake, images, context } = promoting(state, { head: SHA });
    expect(promote(images, context).ok).toBe(true);
    expect(moved(fake.calls)).toEqual([RECORD, RUNTIME_MAIN, SANDBOX_MAIN]);
    recordAt(state, SHA);
    tagsAt(state, SHA);
  });

  it('retries a transient failure of the second move, then verifies the pair', () => {
    const { fake, images, sleeps, context } = promoting({
      ...registryAt(at(OLDER)),
      failCreate: { [SANDBOX_MAIN]: 2 },
    });
    expect(promote(images, context).ok).toBe(true);
    expect(moved(fake.calls)).toEqual([
      RECORD,
      RUNTIME_MAIN,
      SANDBOX_MAIN,
      SANDBOX_MAIN,
      SANDBOX_MAIN,
    ]);
    expect(sleeps).toEqual([5000, 10000]);
  });

  it('moves the first main tag back when the second keeps failing: tags old, record new, job fails', () => {
    const state = { ...registryAt(at(OLDER)), failCreate: { [SANDBOX_MAIN]: 3 } };
    const { fake, images, sleeps, context } = promoting(state);
    const result = promote(images, context);
    expect(result.ok).toBe(false);
    expect(moved(fake.calls)).toEqual([
      RECORD,
      RUNTIME_MAIN,
      SANDBOX_MAIN,
      SANDBOX_MAIN,
      SANDBOX_MAIN,
      RUNTIME_MAIN,
    ]);
    expect(fake.calls.findLast((c) => c[2] === 'create')?.at(-1)).toBe(
      `${RUNTIME}@${build(RUNTIME, OLDER)}`,
    );
    expect(sleeps).toEqual([5000, 10000]);
    recordAt(state, SHA);
    tagsAt(state, OLDER);
    expect(result.summary).toContain('### `main` promotion failed');
    expect(result.summary).toContain(`Moving \`${SANDBOX_MAIN}\` failed 3 times: ERROR: 502`);
    expect(result.summary).toContain(
      `\`${RUNTIME_MAIN}\` moved back to \`${RUNTIME}@${build(RUNTIME, OLDER)}\`, so both \`main\` tags hold the previous pair again.`,
    );
    expect(result.summary).toContain(
      `The promotion record \`${RECORD}\` is authoritative. It names commit \`${SHA}\`:`,
    );
    expect(result.summary).toContain(`- \`${SANDBOX}@${build(SANDBOX, SHA)}\``);
    expect(result.summary).toContain(`\`${RUNTIME_MAIN}\` → commit \`${OLDER}\``);
    expect(result.summary).toContain(`\`${SANDBOX_MAIN}\` → commit \`${OLDER}\``);

    // A re-run moves both tags to the pair the record names and leaves the record alone.
    const calls = fake.calls.length;
    expect(promote(images, context).ok).toBe(true);
    expect(moved(fake.calls.slice(calls))).toEqual([RUNTIME_MAIN, SANDBOX_MAIN]);
    tagsAt(state, SHA);
  });

  it('names every tag and the authoritative record when moving the first tag back fails too', () => {
    const state = {
      ...registryAt(at(OLDER)),
      failCreate: { [SANDBOX_MAIN]: 3, [`${RUNTIME_MAIN}=${build(RUNTIME, OLDER)}`]: 3 },
    };
    const { fake, images, context } = promoting(state);
    const result = promote(images, context);
    expect(result.ok).toBe(false);
    expect(moved(fake.calls).slice(-3)).toEqual([RUNTIME_MAIN, RUNTIME_MAIN, RUNTIME_MAIN]);
    recordAt(state, SHA);
    expect(state.registry[RUNTIME_MAIN]).toBe(build(RUNTIME, SHA));
    expect(state.registry[SANDBOX_MAIN]).toBe(build(SANDBOX, OLDER));
    expect(result.summary).toContain(
      `Moving \`${RUNTIME_MAIN}\` back failed too: ERROR: 502 Bad Gateway. The \`main\` tags disagree; the record is authoritative.`,
    );
    expect(result.summary).toContain(
      `\`${RUNTIME_MAIN}\` → commit \`${SHA}\` (\`${RUNTIME}@${build(RUNTIME, SHA)}\`)`,
    );
    expect(result.summary).toContain(
      `\`${SANDBOX_MAIN}\` → commit \`${OLDER}\` (\`${SANDBOX}@${build(SANDBOX, OLDER)}\`)`,
    );
    expect(result.summary).toContain(`It names commit \`${SHA}\``);
  });

  it('says a first main tag cannot be moved back when it did not exist before', () => {
    const state = { ...registryAt({}), failCreate: { [SANDBOX_MAIN]: 3 } };
    const { images, context } = promoting(state);
    const result = promote(images, context);
    expect(result.ok).toBe(false);
    expect(result.summary).toContain(
      `Moving \`${RUNTIME_MAIN}\` back failed too: it had no \`main\` tag before`,
    );
    expect(result.summary).toContain(`\`${SANDBOX_MAIN}\`: no tag`);
  });

  it('moves no main tag when the record write keeps failing', () => {
    const state = { ...registryAt(at(OLDER)), failCreate: { [RECORD]: 3 } };
    const { fake, images, context } = promoting(state);
    const result = promote(images, context);
    expect(result.ok).toBe(false);
    expect(moved(fake.calls)).toEqual([RECORD, RECORD, RECORD]);
    recordAt(state, OLDER);
    tagsAt(state, OLDER);
    expect(result.summary).toContain(
      'Writing the promotion record failed 3 times: ERROR: 502 Bad Gateway. No `main` tag moved.',
    );
    expect(result.summary).toContain(`It names commit \`${OLDER}\``);
  });

  it('never starts the second move when the first keeps failing', () => {
    const state = { ...registryAt(at(OLDER)), failCreate: { [RUNTIME_MAIN]: 3 } };
    const { fake, images, context } = promoting(state);
    const result = promote(images, context);
    expect(result.ok).toBe(false);
    expect(moved(fake.calls)).toEqual([RECORD, RUNTIME_MAIN, RUNTIME_MAIN, RUNTIME_MAIN]);
    recordAt(state, SHA);
    tagsAt(state, OLDER);
    expect(result.summary).toContain(`\`${SANDBOX_MAIN}\` → commit \`${OLDER}\``);
  });

  it('fails when a main tag does not hold the pair after the moves', () => {
    const state = registryAt(at(OLDER));
    const { fake, images, context } = promoting(state);
    const older = state.registry[SANDBOX_MAIN]!;
    // Another writer puts the sandbox tag back right after this run's move.
    const run = (args: string[]) => {
      const result = fake.run(args);
      if (args[2] === 'create' && args.includes(SANDBOX_MAIN)) state.registry[SANDBOX_MAIN] = older;
      return result;
    };
    const result = promote(images, { ...context, run });
    expect(result.ok).toBe(false);
    expect(result.summary).toContain(
      'After the moves, the `main` tags do not hold the pair the record names.',
    );
    expect(result.summary).toContain(`\`${SANDBOX_MAIN}\` → commit \`${OLDER}\``);
  });

  it('refuses before any write: a branch, a foreign digest, an unknown or broken record', () => {
    const onBranch = promoting(registryAt(at(OLDER)));
    expect(() => promote(onBranch.images, { ...onBranch.context, ...branch })).toThrow(
      /refs\/heads\/feat\/x publishes only sha- tags/,
    );

    const state = registryAt(at(OLDER));
    const foreign = promoting(state);
    const other = digestOf('sandbox-older-build');
    state.revisions![other] = OLDER;
    const images = [foreign.images[0]!, { ...foreign.images[1]!, digest: other }];
    expect(() => promote(images, foreign.context)).toThrow(
      new RegExp(`${SANDBOX}@${other}: revision label ${OLDER}`),
    );

    const unknown = promoting(registryAt(at('c'.repeat(40))));
    expect(() => promote(unknown.images, unknown.context)).toThrow(/Not a valid commit name/);

    const brokenState = registryAt(at(OLDER));
    const record = JSON.stringify({ schemaVersion: 2, annotations: { [REVISION]: OLDER } });
    brokenState.registry[RECORD] = digestOf(record);
    brokenState.records![digestOf(record)] = record;
    const broken = promoting(brokenState);
    expect(() => promote(broken.images, broken.context)).toThrow(
      `${RECORD}: the ${recordKey('runtime')} annotation is not a digest`,
    );

    for (const { fake } of [onBranch, foreign, unknown, broken])
      expect(moved(fake.calls)).toEqual([]);
  });
});

describe('the publish workflow', () => {
  const file = path.join(REPO_ROOT, '.github/workflows/publish-runtime-image.yml');
  interface Job {
    needs?: string;
    if?: string;
    concurrency?: { group: string; 'cancel-in-progress': boolean };
    outputs?: Record<string, string>;
    steps: {
      name?: string;
      id?: string;
      uses?: string;
      run?: string;
      with?: Record<string, unknown>;
      env?: Record<string, string>;
      'continue-on-error'?: boolean;
    }[];
  }
  const text = readFileSync(file, 'utf8');
  const workflow = parse(text) as {
    on: {
      push: { paths: string[]; branches?: string[]; tags?: string[] };
      workflow_dispatch: unknown;
    };
    concurrency?: unknown;
    env: Record<string, string>;
    jobs: Record<string, Job>;
  };
  const publishJob = workflow.jobs.publish!;
  const promoteJob = workflow.jobs.promote!;
  const steps = publishJob.steps;
  const index = (pattern: RegExp) => steps.findIndex((step) => pattern.test(step.run ?? ''));

  it('pins every action by commit', () => {
    for (const job of Object.values(workflow.jobs))
      for (const step of job.steps.filter((s) => s.uses))
        expect(step.uses, step.name).toMatch(/^[\w.-]+\/[\w.-]+@[0-9a-f]{40}$/);
  });

  it('qualifies both images, the sandbox under runc and gVisor, before it publishes', () => {
    const publishing = index(/publish-images\.mjs publish/);
    expect(index(/runtime-image\.sh --prebuilt/)).toBeLessThan(publishing);
    expect(index(/sandbox-image\.sh --runtime runc/)).toBeLessThan(publishing);
    expect(index(/runsc install -- --platform=systrap/)).toBeLessThan(
      index(/sandbox-image\.sh --runtime runsc/),
    );
    expect(index(/sandbox-image\.sh --runtime runsc/)).toBeLessThan(publishing);
    expect(publishing).toBe(steps.length - 1);
    for (const job of Object.values(workflow.jobs))
      expect(
        job.steps.filter((step) => /docker push|imagetools create/.test(step.run ?? '')),
      ).toEqual([]);
  });

  it('derives only sha- tags; main moves in the promote job alone', () => {
    expect(text).not.toMatch(/type=raw|type=semver|value=main/);
    for (const step of steps.filter((s) => s.uses?.startsWith('docker/metadata-action@')))
      expect(step.with?.tags).toBe('type=sha,format=long');
  });

  it('serializes main promotion across commits and keeps branch runs independent', () => {
    // No workflow-wide group: builds of different commits run side by side.
    expect(workflow).not.toHaveProperty('concurrency');
    expect(publishJob.concurrency).toEqual({
      group: 'publish-runtime-${{ github.sha }}',
      'cancel-in-progress': false,
    });
    // One fixed group for every main promotion: it queues and never cancels a running one.
    expect(promoteJob.concurrency).toEqual({
      group: 'publish-runtime-main',
      'cancel-in-progress': false,
    });
    expect(promoteJob.needs).toBe('publish');
    expect(promoteJob.if).toBe("github.ref == 'refs/heads/main'");
  });

  it('promotes the verified pair with the full history for the forward-only check', () => {
    const checkout = promoteJob.steps.find((s) => s.uses?.startsWith('actions/checkout@'));
    expect(checkout?.with?.['fetch-depth']).toBe(0);
    // The record is built and pushed by a buildx builder of its own (docker-container).
    const builder = promoteJob.steps.findIndex((s) =>
      s.uses?.startsWith('docker/setup-buildx-action@'),
    );
    expect(builder).toBeGreaterThanOrEqual(0);
    expect(builder).toBeLessThan(promoteJob.steps.length - 1);
    const last = promoteJob.steps.at(-1)!;
    expect(last.run).toBe('node scripts/publish-images.mjs promote');
    expect(last.env?.PUBLISH_IMAGES).toContain('${{ needs.publish.outputs.runtime-digest }}');
    expect(last.env?.PUBLISH_IMAGES).toContain('${{ needs.publish.outputs.sandbox-digest }}');
    expect(steps.at(-1)!.id).toBe('publish');
    expect(publishJob.outputs).toEqual({
      'runtime-digest': '${{ steps.publish.outputs.runtime-digest }}',
      'sandbox-digest': '${{ steps.publish.outputs.sandbox-digest }}',
    });
  });

  it('only reports the Trivy scan', () => {
    const scan = steps.find((step) => step.uses?.startsWith('aquasecurity/trivy-action@'));
    expect(scan?.['continue-on-error']).toBe(true);
  });

  it('runs on dispatch and on changes to either image', () => {
    expect(workflow.on).toHaveProperty('workflow_dispatch');
    // No release tags (handover section 2): only main pushes and dispatches.
    expect(workflow.on.push).toEqual(expect.objectContaining({ branches: ['main'] }));
    expect(workflow.on.push).not.toHaveProperty('tags');
    expect(workflow.on.push.paths).toEqual(
      expect.arrayContaining([
        'apps/**',
        'deploy/Dockerfile',
        'deploy/sandbox/**',
        'scripts/publish-images.mjs',
        'tests/integration/sandbox-image.sh',
        'tests/integration/sandbox-image/**',
      ]),
    );
    expect(workflow.env.SANDBOX_IMAGE).toBe('ghcr.io/fooku18/support-bot-sandbox');
    expect(workflow.env.GVISOR_SHA512).toMatch(/^[0-9a-f]{128}$/);
  });
});
