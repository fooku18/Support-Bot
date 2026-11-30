/**
 * The image pair's publish logic (scripts/publish-images.mjs) against a fake
 * docker, and the publish workflow's shape. Publishing for real is the
 * workflow's dispatch run (docs/sandbox.md).
 */
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { parse } from 'yaml';
// @ts-expect-error operational JavaScript
import { lookup, promote, publish, shaRef } from '../../scripts/publish-images.mjs';

const REPO_ROOT = fileURLToPath(new URL('../..', import.meta.url));
const SHA = '0123456789abcdef0123456789abcdef01234567';
const OLDER = 'a'.repeat(40);
const NEWER = 'b'.repeat(40);
// main's history, oldest first: OLDER, SHA, NEWER.
const HISTORY = [OLDER, SHA, NEWER];
const RUNTIME = 'ghcr.io/example/runtime';
const SANDBOX = 'ghcr.io/example/sandbox';
const digestOf = (name: string) =>
  `sha256:${Buffer.from(name).toString('hex').padEnd(64, '0').slice(0, 64)}`;

interface Fake {
  /** tag → digest */
  registry: Record<string, string>;
  /** local image → revision label */
  labels: Record<string, string>;
  /** digest → revision label of the published manifest */
  revisions?: Record<string, string>;
  failPush?: string;
  lookupError?: string;
  /** tag → how many `imagetools create` attempts for it fail */
  failCreate?: Record<string, number>;
}

function fakeDocker(state: Fake) {
  const calls: string[][] = [];
  const revisions = (state.revisions ??= {});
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
      const config = { config: { Labels: { 'org.opencontainers.image.revision': revision } } };
      return done(JSON.stringify(config));
    }
    if (args[0] === 'buildx' && args[2] === 'inspect' && args[4] === '--raw')
      return done(JSON.stringify({ schemaVersion: 2, config: {}, layers: [] }));
    if (args[0] === 'buildx' && args[2] === 'create') {
      const tag = args[5]!;
      const failures = state.failCreate?.[tag] ?? 0;
      if (failures > 0) {
        state.failCreate![tag] = failures - 1;
        return fail('ERROR: 502 Bad Gateway');
      }
      state.registry[tag] = args[6]!.split('@')[1]!;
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

/** `git merge-base --is-ancestor` over HISTORY; unknown commits exit 128. */
function fakeGit() {
  const calls: string[][] = [];
  const git = (args: string[]) => {
    calls.push(args);
    const [ancestor, descendant] = [HISTORY.indexOf(args[2]!), HISTORY.indexOf(args[3]!)];
    if (args[0] !== 'merge-base' || args[1] !== '--is-ancestor' || ancestor < 0 || descendant < 0)
      return { status: 128, stdout: '', stderr: `fatal: Not a valid commit name ${args[2]}` };
    return { status: ancestor <= descendant ? 0 : 1, stdout: '', stderr: '' };
  };
  return { calls, git };
}

const pushes = (calls: string[][]) => calls.filter((c) => c[0] === 'push').map((c) => c.at(-1));
const moved = (calls: string[][]) =>
  calls.filter((c) => c[0] === 'buildx' && c[2] === 'create').map((c) => c[5]);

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

  /** A registry whose main tags hold the given commits (none: no main tag yet). */
  function registryAt(runtime?: string, sandbox?: string): Fake {
    const state = { registry: {}, labels: labelled(), revisions: {} } satisfies Fake;
    for (const [tag, revision] of [
      [RUNTIME_MAIN, runtime],
      [SANDBOX_MAIN, sandbox],
    ] as const) {
      if (!revision) continue;
      const digest = digestOf(`${tag}-${revision}`);
      (state.registry as Record<string, string>)[tag] = digest;
      (state.revisions as Record<string, string>)[digest] = revision;
    }
    return state;
  }

  /** Publishes SHA on a fake registry and prepares `promote` for the pair it offers. */
  function promoting(state: Fake) {
    const fake = fakeDocker(state);
    const outputs: Record<string, string> = {};
    publish(pair(), {
      ...main,
      run: fake.run,
      output: (name: string, value: string) => (outputs[name] = value),
    });
    const images = [
      { key: 'runtime', image: RUNTIME, digest: outputs['runtime-digest']! },
      { key: 'sandbox', image: SANDBOX, digest: outputs['sandbox-digest']! },
    ];
    const git = fakeGit();
    const sleeps: number[] = [];
    const sleep = (ms: number) => sleeps.push(ms);
    return { fake, images, git, sleeps, context: { ...main, run: fake.run, git: git.git, sleep } };
  }

  it('moves both main tags forward from an older commit and verifies they hold the pair', () => {
    const state = registryAt(OLDER, OLDER);
    const { fake, images, git, context } = promoting(state);
    const result = promote(images, context);
    expect(result.ok).toBe(true);
    expect(moved(fake.calls)).toEqual([RUNTIME_MAIN, SANDBOX_MAIN]);
    expect(git.calls).toEqual([
      ['merge-base', '--is-ancestor', OLDER, SHA],
      ['merge-base', '--is-ancestor', OLDER, SHA],
    ]);
    expect(state.registry[RUNTIME_MAIN]).toBe(images[0]!.digest);
    expect(state.registry[SANDBOX_MAIN]).toBe(images[1]!.digest);
    // The check after the moves reads both main tags again.
    const lastMove = fake.calls.findLastIndex((c) => c[2] === 'create');
    const reads = fake.calls.slice(lastMove).filter((c) => /:main$/.test(c[3] ?? ''));
    expect(reads.map((c) => c[3])).toEqual([RUNTIME_MAIN, SANDBOX_MAIN]);
    expect(result.summary).toContain(`Both \`main\` tags hold commit \`${SHA}\``);
    expect(result.summary).toContain(`\`${RUNTIME_MAIN}\` = \`${RUNTIME}@${images[0]!.digest}\``);
  });

  it('creates both main tags on the first publish without asking git', () => {
    const { fake, images, git, context } = promoting(registryAt());
    expect(promote(images, context).ok).toBe(true);
    expect(moved(fake.calls)).toEqual([RUNTIME_MAIN, SANDBOX_MAIN]);
    expect(git.calls).toEqual([]);
  });

  it('writes nothing on a re-run for the commit main already holds', () => {
    const { fake, images, context } = promoting(registryAt(OLDER, OLDER));
    expect(promote(images, context).ok).toBe(true);
    const calls = fake.calls.length;
    expect(promote(images, context).ok).toBe(true);
    expect(moved(fake.calls.slice(calls))).toEqual([]);
  });

  it('an older commit leaves main at the newer revision; its sha- pair stays published', () => {
    const state = registryAt(NEWER, NEWER);
    const before = { ...state.registry };
    const { fake, images, context } = promoting(state);
    const result = promote(images, context);
    expect(result.ok).toBe(true);
    expect(moved(fake.calls)).toEqual([]);
    expect(state.registry[RUNTIME_MAIN]).toBe(before[RUNTIME_MAIN]);
    expect(state.registry[SANDBOX_MAIN]).toBe(before[SANDBOX_MAIN]);
    expect(state.registry[shaRef(RUNTIME, SHA)]).toBe(images[0]!.digest);
    expect(state.registry[shaRef(SANDBOX, SHA)]).toBe(images[1]!.digest);
    expect(result.summary).toContain('### `main` tags not moved');
    expect(result.summary).toContain(`\`${RUNTIME_MAIN}\` → commit \`${NEWER}\``);
    expect(result.summary).toContain('pin it by digest');
  });

  it('moves neither main tag when only one of them already holds a newer commit', () => {
    const { fake, images, context } = promoting(registryAt(OLDER, NEWER));
    const result = promote(images, context);
    expect(result.ok).toBe(true);
    expect(moved(fake.calls)).toEqual([]);
    expect(result.summary).toContain(`\`${SANDBOX_MAIN}\` → commit \`${NEWER}\``);
    expect(result.summary).not.toContain(`\`${RUNTIME_MAIN}\` → commit`);
  });

  it('retries a transient failure of the second move, then verifies the pair', () => {
    const { fake, images, sleeps, context } = promoting({
      ...registryAt(OLDER, OLDER),
      failCreate: { [SANDBOX_MAIN]: 2 },
    });
    expect(promote(images, context).ok).toBe(true);
    expect(moved(fake.calls)).toEqual([RUNTIME_MAIN, SANDBOX_MAIN, SANDBOX_MAIN, SANDBOX_MAIN]);
    expect(sleeps).toEqual([5000, 10000]);
  });

  it('fails loudly naming both main tags when the second move keeps failing', () => {
    const { fake, images, sleeps, context } = promoting({
      ...registryAt(OLDER, OLDER),
      failCreate: { [SANDBOX_MAIN]: 99 },
    });
    const result = promote(images, context);
    expect(result.ok).toBe(false);
    expect(moved(fake.calls)).toEqual([RUNTIME_MAIN, SANDBOX_MAIN, SANDBOX_MAIN, SANDBOX_MAIN]);
    expect(sleeps).toEqual([5000, 10000]);
    expect(result.summary).toContain('### `main` promotion failed');
    expect(result.summary).toContain(`Moving \`${SANDBOX_MAIN}\` failed 3 times: ERROR: 502`);
    expect(result.summary).toContain(
      `\`${RUNTIME_MAIN}\` → commit \`${SHA}\` (\`${RUNTIME}@${images[0]!.digest}\`)`,
    );
    expect(result.summary).toContain(`\`${SANDBOX_MAIN}\` → commit \`${OLDER}\``);
    expect(result.summary).toContain('Consumers must pin by digest');
    expect(result.summary).toContain(`- \`${RUNTIME}@${images[0]!.digest}\``);
    expect(result.summary).toContain(`- \`${SANDBOX}@${images[1]!.digest}\``);
  });

  it('never starts the second move when the first keeps failing', () => {
    const { fake, images, context } = promoting({
      ...registryAt(OLDER, OLDER),
      failCreate: { [RUNTIME_MAIN]: 99 },
    });
    const result = promote(images, context);
    expect(result.ok).toBe(false);
    expect(moved(fake.calls)).toEqual([RUNTIME_MAIN, RUNTIME_MAIN, RUNTIME_MAIN]);
    expect(result.summary).toContain(`\`${SANDBOX_MAIN}\` → commit \`${OLDER}\``);
  });

  it('fails when a main tag does not hold the pair after the moves', () => {
    const state = registryAt(OLDER, OLDER);
    const { fake, images, context } = promoting(state);
    const older = state.registry[SANDBOX_MAIN]!;
    // Another writer puts the sandbox tag back right after this run's move.
    const run = (args: string[]) => {
      const result = fake.run(args);
      if (args[2] === 'create' && args[5] === SANDBOX_MAIN) state.registry[SANDBOX_MAIN] = older;
      return result;
    };
    const result = promote(images, { ...context, run });
    expect(result.ok).toBe(false);
    expect(result.summary).toContain('After the moves, the `main` tags do not hold this pair.');
    expect(result.summary).toContain(`\`${SANDBOX_MAIN}\` → commit \`${OLDER}\``);
  });

  it('refuses before any move: a branch, a digest of another commit, an unknown main commit', () => {
    const onBranch = promoting(registryAt(OLDER, OLDER));
    expect(() => promote(onBranch.images, { ...onBranch.context, ...branch })).toThrow(
      /refs\/heads\/feat\/x publishes only sha- tags/,
    );

    const state = registryAt(OLDER, OLDER);
    const foreign = promoting(state);
    const other = digestOf('sandbox-older-build');
    state.revisions![other] = OLDER;
    const images = [foreign.images[0]!, { ...foreign.images[1]!, digest: other }];
    expect(() => promote(images, foreign.context)).toThrow(
      new RegExp(`${SANDBOX}@${other}: revision label ${OLDER}`),
    );

    const unknown = promoting(registryAt('c'.repeat(40), OLDER));
    expect(() => promote(unknown.images, unknown.context)).toThrow(/Not a valid commit name/);

    for (const { fake } of [onBranch, foreign, unknown]) expect(moved(fake.calls)).toEqual([]);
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
