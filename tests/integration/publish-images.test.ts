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
import { checkedTags, lookup, publish, shaRef } from '../../scripts/publish-images.mjs';

const REPO_ROOT = fileURLToPath(new URL('../..', import.meta.url));
const SHA = '0123456789abcdef0123456789abcdef01234567';
const RUNTIME = 'ghcr.io/example/runtime';
const SANDBOX = 'ghcr.io/example/sandbox';
const digestOf = (name: string) =>
  `sha256:${Buffer.from(name).toString('hex').padEnd(64, '0').slice(0, 64)}`;

interface Fake {
  registry: Record<string, string>;
  labels: Record<string, string>;
  failPush?: string;
  lookupError?: string;
}

function fakeDocker(state: Fake) {
  const calls: string[][] = [];
  const run = (args: string[]) => {
    calls.push(args);
    const done = (stdout = '') => ({ status: 0, stdout, stderr: '' });
    const fail = (stderr: string) => ({ status: 1, stdout: '', stderr });
    if (args[0] === 'buildx' && args[2] === 'inspect' && args[4] === '--format') {
      const ref = args[3]!;
      if (state.lookupError) return fail(state.lookupError);
      const digest = state.registry[ref];
      return digest ? done(JSON.stringify({ digest })) : fail(`ERROR: ${ref}: not found`);
    }
    if (args[0] === 'buildx' && args[2] === 'inspect' && args[4] === '--raw')
      return done(JSON.stringify({ schemaVersion: 2, config: {}, layers: [] }));
    if (args[0] === 'buildx' && args[2] === 'create') return done();
    if (args[0] === 'image' && args[1] === 'inspect')
      return done(`${state.labels[args.at(-1)!] ?? ''}\n`);
    if (args[0] === 'push') {
      const ref = args.at(-1)!;
      if (ref === state.failPush) return fail('denied');
      state.registry[ref] = digestOf(ref);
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
const tags = (image: string, ...more: string[]) =>
  [shaRef(image, SHA), ...more.map((tag) => `${image}:${tag}`)].join('\n');
const main = { sha: SHA, ref: 'refs/heads/main' };
const branch = { sha: SHA, ref: 'refs/heads/feat/x' };

function pair(existing: { runtime?: string; sandbox?: string } = {}, extra: string[] = ['main']) {
  return [
    {
      key: 'runtime',
      image: RUNTIME,
      tags: tags(RUNTIME, ...extra),
      existing: existing.runtime ?? '',
    },
    {
      key: 'sandbox',
      image: SANDBOX,
      tags: tags(SANDBOX, ...extra),
      existing: existing.sandbox ?? '',
    },
  ];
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
  it('pushes and verifies both sha- tags before it moves either main tag', () => {
    const fake = fakeDocker({ registry: {}, labels: labelled() });
    const outputs: string[] = [];
    const summary = publish(pair(), {
      ...main,
      run: fake.run,
      output: (name: string, value: string) => outputs.push(`${name}=${value}`),
    });
    expect(pushes(fake.calls)).toEqual([shaRef(RUNTIME, SHA), shaRef(SANDBOX, SHA)]);
    expect(moved(fake.calls)).toEqual([`${RUNTIME}:main`, `${SANDBOX}:main`]);
    const lastPush = fake.calls.findLastIndex((c) => c[0] === 'push');
    const lastVerify = fake.calls.findLastIndex((c) => c[4] === '--raw');
    const firstMove = fake.calls.findIndex((c) => c[2] === 'create');
    expect(lastPush).toBeLessThan(firstMove);
    expect(lastVerify).toBeLessThan(firstMove);
    const runtimeRef = `${RUNTIME}@${digestOf(shaRef(RUNTIME, SHA))}`;
    const sandboxRef = `${SANDBOX}@${digestOf(shaRef(SANDBOX, SHA))}`;
    expect(summary).toContain(`| runtime | \`${runtimeRef}\` | pushed |`);
    expect(summary).toContain(`| sandbox | \`${sandboxRef}\` | pushed |`);
    expect(summary).toContain(`FROM ${RUNTIME}:main@${digestOf(shaRef(RUNTIME, SHA))}`);
    expect(outputs).toEqual([
      `runtime-digest=${digestOf(shaRef(RUNTIME, SHA))}`,
      `sandbox-digest=${digestOf(shaRef(SANDBOX, SHA))}`,
    ]);
  });

  it('pushes only the image that was built; a reused one keeps its digest and gets the tags', () => {
    const existing = digestOf('runtime-earlier');
    const fake = fakeDocker({ registry: { [shaRef(RUNTIME, SHA)]: existing }, labels: labelled() });
    const summary = publish(pair({ runtime: existing }), { ...main, run: fake.run });
    expect(pushes(fake.calls)).toEqual([shaRef(SANDBOX, SHA)]);
    expect(moved(fake.calls)).toEqual([`${RUNTIME}:main`, `${SANDBOX}:main`]);
    expect(summary).toContain(`| runtime | \`${RUNTIME}@${existing}\` | reused |`);
  });

  it('moves no tag when the second push fails', () => {
    const fake = fakeDocker({ registry: {}, labels: labelled(), failPush: shaRef(SANDBOX, SHA) });
    expect(() => publish(pair(), { ...main, run: fake.run })).toThrow(
      /docker push .* failed: denied/,
    );
    expect(moved(fake.calls)).toEqual([]);
  });

  it('pushes nothing when a revision label differs from the commit', () => {
    const labels = { ...labelled(), [shaRef(SANDBOX, SHA)]: 'f'.repeat(40) };
    const fake = fakeDocker({ registry: {}, labels });
    expect(() => publish(pair(), { ...main, run: fake.run })).toThrow(/revision label f{40}/);
    expect(pushes(fake.calls)).toEqual([]);
  });

  it('pushes nothing when a reused sha- tag moved since the lookup', () => {
    const fake = fakeDocker({
      registry: { [shaRef(RUNTIME, SHA)]: digestOf('other') },
      labels: labelled(),
    });
    expect(() =>
      publish(pair({ runtime: digestOf('runtime-earlier') }), { ...main, run: fake.run }),
    ).toThrow(/moved from/);
    expect(moved(fake.calls)).toEqual([]);
  });

  it('publishes only sha- tags from a branch and refuses any other tag before a push', () => {
    const fake = fakeDocker({ registry: {}, labels: labelled() });
    const summary = publish(pair({}, []), { ...branch, run: fake.run });
    expect(pushes(fake.calls)).toHaveLength(2);
    expect(moved(fake.calls)).toEqual([]);
    expect(summary).toContain(`FROM ${RUNTIME}@${digestOf(shaRef(RUNTIME, SHA))}`);

    const refused = fakeDocker({ registry: {}, labels: labelled() });
    expect(() => publish(pair({}, ['main']), { ...branch, run: refused.run })).toThrow(
      /runtime:main: a run for refs\/heads\/feat\/x publishes only sha- tags/,
    );
    expect(pushes(refused.calls)).toEqual([]);
  });
});

describe('checkedTags', () => {
  it('has no release tags: a tag ref publishes only sha- tags; main needs the sha- tag', () => {
    const tag = { sha: SHA, ref: 'refs/tags/v1.2.3' };
    expect(checkedTags(RUNTIME, tags(RUNTIME), tag)).toHaveLength(1);
    for (const name of ['1.2.3', '1.2', '1', 'latest'])
      expect(() => checkedTags(RUNTIME, tags(RUNTIME, name), tag)).toThrow(/only sha- tags/);
    expect(checkedTags(RUNTIME, tags(RUNTIME, 'main'), main)).toHaveLength(2);
    expect(() => checkedTags(RUNTIME, tags(RUNTIME, 'latest'), main)).toThrow(/only sha- tags/);
    expect(() => checkedTags(RUNTIME, `${RUNTIME}:main`, main)).toThrow(/the tags lack/);
    expect(() =>
      checkedTags(RUNTIME, tags(RUNTIME, 'x').replace(RUNTIME + ':x', 'other:main'), main),
    ).toThrow(/not a tag of/);
  });
});

describe('the publish workflow', () => {
  const file = path.join(REPO_ROOT, '.github/workflows/publish-runtime-image.yml');
  const workflow = parse(readFileSync(file, 'utf8')) as {
    on: {
      push: { paths: string[]; branches?: string[]; tags?: string[] };
      workflow_dispatch: unknown;
    };
    env: Record<string, string>;
    jobs: Record<
      string,
      { steps: { name?: string; uses?: string; run?: string; 'continue-on-error'?: boolean }[] }
    >;
  };
  const steps = workflow.jobs.publish!.steps;
  const index = (pattern: RegExp) => steps.findIndex((step) => pattern.test(step.run ?? ''));

  it('pins every action by commit', () => {
    for (const step of steps.filter((s) => s.uses))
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
    expect(steps.filter((step) => /docker push|imagetools create/.test(step.run ?? ''))).toEqual(
      [],
    );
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
