#!/usr/bin/env node
/**
 * Publishes the runtime and the sandbox image as a pair, for
 * .github/workflows/publish-runtime-image.yml:
 *
 *   node scripts/publish-images.mjs lookup    reuse an existing sha- build, per image
 *   node scripts/publish-images.mjs publish   push and verify both sha- tags
 *   node scripts/publish-images.mjs promote   move both main tags to the verified pair
 *
 * PUBLISH_IMAGES is a JSON list of `{key, image, existing}` for `publish`
 * (`existing` is the digest `lookup` found, empty when the image was built
 * in this run) and of `{key, image, digest}` for `promote` (the digests
 * `publish` verified). GitHub's GITHUB_SHA, GITHUB_REF, GITHUB_OUTPUT and
 * GITHUB_STEP_SUMMARY complete the settings.
 *
 * Both or neither: `publish` runs only after both images passed their
 * qualification; it checks both revision labels before it pushes anything
 * and verifies both `sha-<commit>` tags. A failure part-way can leave one
 * `sha-` tag that nothing follows; a re-run reuses it. There are no release
 * tags.
 *
 * `promote` runs only for `main`, after `publish`, serialized across commits
 * by the workflow. It moves `main` forward only: when either `main` tag
 * already holds a commit this one does not descend from, it moves neither.
 * Two registry repositories cannot change atomically, so a failure between
 * the two moves (after bounded retries) leaves the `main` tags on different
 * commits; the job then fails and names the pair. The `sha-` pair is always
 * consistent, which is why consumers pin by digest.
 */
import { spawnSync } from 'node:child_process';
import { appendFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';

const DIGEST_RE = /^sha256:[0-9a-f]{64}$/;
const COMMIT_RE = /^[0-9a-f]{40}$/;
const REVISION_LABEL = 'org.opencontainers.image.revision';
const MAIN_REF = 'refs/heads/main';
const MOVE_ATTEMPTS = 3;
const RETRY_DELAY_MS = 5000;

/** `image:sha-<commit>`: the tag every run publishes and reuses. */
export function shaRef(image, sha) {
  return `${image}:sha-${sha}`;
}

function command(name) {
  return (args) => {
    const result = spawnSync(name, args, { encoding: 'utf8', maxBuffer: 16 * 1024 ** 2 });
    return {
      status: result.status ?? 1,
      stdout: result.stdout ?? '',
      stderr: `${result.stderr ?? ''}${result.error ? String(result.error) : ''}`,
    };
  };
}

const runDocker = command('docker');
const runGit = command('git');

function sleepSync(ms) {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

function ok(run, args) {
  const result = run(args);
  if (result.status !== 0)
    throw new Error(`docker ${args.slice(0, 3).join(' ')} failed: ${result.stderr.trim()}`);
  return result.stdout;
}

function manifestDigest(stdout, ref) {
  const digest = JSON.parse(stdout)?.digest;
  if (typeof digest !== 'string' || !DIGEST_RE.test(digest))
    throw new Error(`${ref}: the registry returned no valid digest`);
  return digest;
}

/**
 * The registry digest of a tag, or '' when it does not exist. Any other
 * lookup error fails: a registry outage must not rebuild and overwrite a
 * published commit, nor pass for a missing `main` tag.
 */
function tagDigest(ref, run) {
  const result = run(['buildx', 'imagetools', 'inspect', ref, '--format', '{{json .Manifest}}']);
  if (result.status === 0) return manifestDigest(result.stdout, ref);
  if (result.stderr.includes(`${ref}: not found`)) return '';
  throw new Error(`looking up ${ref} failed: ${result.stderr.trim()}`);
}

/** The revision label of a published single-platform manifest. */
function revisionOf(image, digest, run) {
  const config = JSON.parse(
    ok(run, [
      'buildx',
      'imagetools',
      'inspect',
      `${image}@${digest}`,
      '--format',
      '{{json .Image}}',
    ]),
  );
  const revision = config?.config?.Labels?.[REVISION_LABEL];
  return typeof revision === 'string' ? revision : '';
}

/** What `image:main` holds now: `{digest, revision}`, or null without a `main` tag. */
function mainState(image, run) {
  const digest = tagDigest(`${image}:main`, run);
  return digest ? { digest, revision: revisionOf(image, digest, run) } : null;
}

/** The registry digest of `image:sha-<commit>`, or '' when it does not exist. */
export function registryDigest(image, sha, run = runDocker) {
  return tagDigest(shaRef(image, sha), run);
}

/** Per image: an existing build is pulled and tagged locally for its qualification. */
export function lookup(images, { sha, run = runDocker, output = () => {} }) {
  const found = {};
  for (const { key, image } of images) {
    const digest = registryDigest(image, sha, run);
    if (digest) {
      ok(run, ['pull', '--platform', 'linux/amd64', `${image}@${digest}`]);
      ok(run, ['tag', `${image}@${digest}`, shaRef(image, sha)]);
    }
    found[key] = digest;
    output(`${key}-digest`, digest);
  }
  return found;
}

/** Publishes both `sha-` tags or neither verified pair; returns the summary (Markdown). */
export function publish(images, context) {
  const { sha, run = runDocker, output = () => {} } = context;
  // Everything that can be checked locally is checked before the first push.
  const plan = images.map(({ key, image, existing }) => {
    const local = shaRef(image, sha);
    const revision = ok(run, [
      'image',
      'inspect',
      '--format',
      `{{index .Config.Labels "${REVISION_LABEL}"}}`,
      local,
    ]).trim();
    if (revision !== sha) throw new Error(`${local}: revision label ${revision || '(none)'}`);
    if (existing && !DIGEST_RE.test(existing))
      throw new Error(`${key}: invalid digest ${existing}`);
    return { key, image, local, existing };
  });
  for (const item of plan)
    if (!item.existing) ok(run, ['push', '--platform', 'linux/amd64', item.local]);
  for (const item of plan) {
    item.digest = manifestDigest(
      ok(run, ['buildx', 'imagetools', 'inspect', item.local, '--format', '{{json .Manifest}}']),
      item.local,
    );
    if (item.existing && item.digest !== item.existing)
      throw new Error(`${item.local} moved from ${item.existing} to ${item.digest}`);
    const manifest = JSON.parse(
      ok(run, ['buildx', 'imagetools', 'inspect', `${item.image}@${item.digest}`, '--raw']),
    );
    if (manifest?.schemaVersion !== 2 || !manifest.config || !manifest.layers)
      throw new Error(`${item.image}@${item.digest} is not a single-platform image manifest`);
  }
  // The outputs feed `promote`: only a verified pair is ever offered to `main`.
  for (const item of plan) output(`${item.key}-digest`, item.digest);
  const rows = plan.map(
    (item) =>
      `| ${item.key} | \`${item.image}@${item.digest}\` | ${item.existing ? 'reused' : 'pushed'} |`,
  );
  const runtime = plan.find((item) => item.key === 'runtime');
  return [
    '### Published images',
    '',
    `Commit \`${sha}\`; both carry \`${REVISION_LABEL}=${sha}\`. Pin both by digest.`,
    '',
    '| Image | Pinned reference | Build |',
    '| --- | --- | --- |',
    ...rows,
    '',
    ...(runtime
      ? [
          '### Digest-pinned base image',
          '',
          '```dockerfile',
          `FROM ${shaRef(runtime.image, sha)}@${runtime.digest}`,
          '```',
          '',
        ]
      : []),
  ].join('\n');
}

/** `git merge-base --is-ancestor`: true, false, or an error for an unknown commit. */
function isAncestor(ancestor, descendant, git) {
  const result = git(['merge-base', '--is-ancestor', ancestor, descendant]);
  if (result.status === 0) return true;
  if (result.status === 1) return false;
  throw new Error(
    `git merge-base --is-ancestor ${ancestor} ${descendant} failed: ${result.stderr.trim()}`,
  );
}

function describeState(item, state) {
  if (state instanceof Error) return `\`${item.image}:main\`: unknown (${state.message})`;
  if (!state) return `\`${item.image}:main\`: no tag`;
  return `\`${item.image}:main\` → commit \`${state.revision || '(none)'}\` (\`${item.image}@${state.digest}\`)`;
}

function mismatch(plan, sha, run, reason) {
  const states = plan.map((item) => {
    try {
      return describeState(item, mainState(item.image, run));
    } catch (error) {
      return describeState(item, error instanceof Error ? error : new Error(String(error)));
    }
  });
  return [
    '### `main` promotion failed',
    '',
    reason,
    '',
    ...states.map((line) => `- ${line}`),
    '',
    `Consumers must pin by digest. The \`sha-\` pair of \`${sha}\` is consistent:`,
    '',
    ...plan.map((item) => `- \`${item.image}@${item.digest}\``),
    '',
    'The next `main` publish moves both `main` tags again.',
    '',
  ].join('\n');
}

/**
 * Moves both `main` tags to the verified pair, forward only; returns
 * `{ok, summary}`. `ok` is false when a move or its check failed: the job
 * fails, and the summary names what each `main` tag holds.
 */
export function promote(images, context) {
  const { sha, ref, run = runDocker, git = runGit, sleep = sleepSync } = context;
  if (ref !== MAIN_REF) throw new Error(`a run for ${ref} publishes only sha- tags`);
  // Nothing moves unless both digests are this commit's verified builds.
  const plan = images.map(({ key, image, digest }) => {
    if (!DIGEST_RE.test(digest ?? '')) throw new Error(`${key}: invalid digest ${digest}`);
    const revision = revisionOf(image, digest, run);
    if (revision !== sha)
      throw new Error(`${image}@${digest}: revision label ${revision || '(none)'}`);
    return { key, image, digest, tag: `${image}:main`, current: mainState(image, run) };
  });

  // Forward only: this commit must descend from (or be) what each main tag holds.
  const newer = [];
  for (const item of plan) {
    const revision = item.current?.revision;
    if (revision === undefined || revision === sha) continue;
    if (!COMMIT_RE.test(revision))
      throw new Error(`${item.tag}: revision label ${revision || '(none)'} is not a commit`);
    if (!isAncestor(revision, sha, git)) newer.push(item);
  }
  if (newer.length > 0)
    return {
      ok: true,
      summary: [
        '### `main` tags not moved',
        '',
        `Commit \`${sha}\` does not descend from the commit \`main\` already holds, so neither \`main\` tag moves:`,
        '',
        ...newer.map((item) => `- ${describeState(item, item.current)}`),
        '',
        `The \`sha-\` pair of \`${sha}\` is published; pin it by digest.`,
        '',
      ].join('\n'),
    };

  // Bounded retries per move; the second move never starts unless the first landed.
  for (const item of plan) {
    if (item.current?.digest === item.digest) continue;
    const args = ['buildx', 'imagetools', 'create', '--prefer-index=false', '-t', item.tag];
    let failure = '';
    for (let attempt = 1; attempt <= MOVE_ATTEMPTS; attempt += 1) {
      const result = run([...args, `${item.image}@${item.digest}`]);
      failure = result.status === 0 ? '' : result.stderr.trim() || `exit ${result.status}`;
      if (!failure) break;
      if (attempt < MOVE_ATTEMPTS) sleep(RETRY_DELAY_MS * attempt);
    }
    if (failure)
      return {
        ok: false,
        summary: mismatch(
          plan,
          sha,
          run,
          `Moving \`${item.tag}\` failed ${MOVE_ATTEMPTS} times: ${failure}`,
        ),
      };
  }

  // Both main tags must now hold this pair: the same revision and the verified digests.
  let reason = 'After the moves, the `main` tags do not hold this pair.';
  let consistent = false;
  try {
    const after = plan.map((item) => mainState(item.image, run));
    consistent = plan.every(
      (item, i) => after[i]?.digest === item.digest && after[i]?.revision === sha,
    );
  } catch (error) {
    reason = `Verifying the \`main\` tags failed: ${error instanceof Error ? error.message : String(error)}`;
  }
  if (!consistent) return { ok: false, summary: mismatch(plan, sha, run, reason) };
  return {
    ok: true,
    summary: [
      '### `main` tags',
      '',
      `Both \`main\` tags hold commit \`${sha}\`:`,
      '',
      ...plan.map((item) => `- \`${item.tag}\` = \`${item.image}@${item.digest}\``),
      '',
    ].join('\n'),
  };
}

function githubOutput(file) {
  return (name, value) => {
    if (file) appendFileSync(file, `${name}=${value}\n`);
  };
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  const env = process.env;
  const report = (summary) => {
    if (env.GITHUB_STEP_SUMMARY) appendFileSync(env.GITHUB_STEP_SUMMARY, summary);
    console.log(summary);
  };
  try {
    const images = JSON.parse(env.PUBLISH_IMAGES ?? '');
    if (!Array.isArray(images) || images.length === 0) throw new Error('PUBLISH_IMAGES is empty');
    if (!COMMIT_RE.test(env.GITHUB_SHA ?? '')) throw new Error('GITHUB_SHA is not a commit');
    const context = {
      sha: env.GITHUB_SHA,
      ref: env.GITHUB_REF ?? '',
      output: githubOutput(env.GITHUB_OUTPUT),
    };
    const command = process.argv[2];
    if (command === 'lookup') lookup(images, context);
    else if (command === 'publish') report(publish(images, context));
    else if (command === 'promote') {
      const result = promote(images, context);
      report(result.summary);
      if (!result.ok) throw new Error('the main tags may disagree; see the summary');
    } else throw new Error('usage: publish-images.mjs lookup|publish|promote');
  } catch (error) {
    console.error(`publish-images: ${error instanceof Error ? error.message : String(error)}`);
    process.exit(1);
  }
}
