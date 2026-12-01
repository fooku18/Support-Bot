#!/usr/bin/env node
/**
 * Publishes the runtime and the sandbox image as a pair, for
 * .github/workflows/publish-runtime-image.yml:
 *
 *   node scripts/publish-images.mjs lookup    reuse an existing sha- build, per image
 *   node scripts/publish-images.mjs publish   push and verify both sha- tags
 *   node scripts/publish-images.mjs promote   record the pair, then move both main tags to it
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
 * by the workflow. Two registry repositories cannot change atomically, so
 * the authority for "the current main pair" is one record in one
 * repository: the tag `<runtime image>:main-pair`, a small image of its own
 * (built from scratch with OCI media types; its one file repeats the record)
 * whose manifest annotations name the commit
 * (`org.opencontainers.image.revision`) and both digests
 * (`io.github.fooku18.support-bot.<key>.digest`). It doesn't wrap the
 * runtime manifest: the pair is pushed with Docker media types, and a Docker
 * manifest list cannot carry annotations. One tag write replaces it, so a
 * reader sees the old pair or the new one. It moves forward only,
 * to the newest qualified pair on `main`: walking origin/main's history
 * from its head down to this run's commit, the first commit that is the
 * record's or descends from it and has both `sha-` tags published (a newer
 * commit's run may have finished first). The `main` tags follow
 * the record; if the second cannot move, the first moves back to the digest
 * it held, so both tags name the previous pair until a re-run or the next
 * promotion. The job then fails and names the record and both tags.
 */
import { spawnSync } from 'node:child_process';
import { appendFileSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const DIGEST_RE = /^sha256:[0-9a-f]{64}$/;
const COMMIT_RE = /^[0-9a-f]{40}$/;
const REVISION_LABEL = 'org.opencontainers.image.revision';
const MAIN_REF = 'refs/heads/main';
/** The promotion record's tag in the runtime repository and its annotation namespace. */
const RECORD_TAG = 'main-pair';
const RECORD_NAMESPACE = 'io.github.fooku18.support-bot';
const ORIGIN_MAIN = 'refs/remotes/origin/main';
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

function gitOk(git, args) {
  const result = git(args);
  if (result.status !== 0) throw new Error(`git ${args[0]} failed: ${result.stderr.trim()}`);
  return result.stdout;
}

/**
 * The commits `main` may move to, newest first: origin/main's first-parent
 * history down to this run's commit, freshly fetched. None when main no
 * longer contains this commit.
 */
function mainSince(sha, git) {
  gitOk(git, ['fetch', '--no-tags', 'origin', `+refs/heads/main:${ORIGIN_MAIN}`]);
  if (!isAncestor(sha, ORIGIN_MAIN, git)) return [];
  const newer = gitOk(git, ['rev-list', '--first-parent', ORIGIN_MAIN, `^${sha}`]);
  return [...newer.split('\n').filter(Boolean), sha];
}

/** A commit's published pair: both `sha-` tags, each with its revision label; else null. */
function publishedPair(plan, commit, run) {
  const pair = {};
  for (const item of plan) {
    const digest = registryDigest(item.image, commit, run);
    if (!digest || revisionOf(item.image, digest, run) !== commit) return null;
    pair[item.key] = digest;
  }
  return pair;
}

/**
 * The newest pair `main` may move to: the first commit, newest first, that
 * is the record's commit (nothing newer qualifies) or descends from it with
 * a published pair. This run's own pair is the one its publish job
 * verified. Null when none qualifies.
 */
function newestEligible(plan, sha, own, record, { run, git }) {
  for (const commit of mainSince(sha, git)) {
    if (commit === record?.revision) return { revision: commit, pair: record.pair };
    if (record && !isAncestor(record.revision, commit, git)) continue;
    const pair = commit === sha ? own : publishedPair(plan, commit, run);
    if (pair) return { revision: commit, pair };
  }
  return null;
}

/** The annotation that names one image's digest in the promotion record. */
export function recordKey(key) {
  return `${RECORD_NAMESPACE}.${key}.digest`;
}

/**
 * The promotion record `<runtime image>:main-pair`: `{digest, revision,
 * pair}` with `pair` mapping each image key to its digest, or null before
 * the first promotion. A record without a commit or a digest per image
 * fails: nothing moves until an operator repairs it.
 */
function readRecord(plan, home, run) {
  const ref = `${home.image}:${RECORD_TAG}`;
  const digest = tagDigest(ref, run);
  if (!digest) return null;
  const manifest = JSON.parse(
    ok(run, ['buildx', 'imagetools', 'inspect', `${home.image}@${digest}`, '--raw']),
  );
  const annotations = manifest?.annotations ?? {};
  const revision = annotations[REVISION_LABEL];
  if (typeof revision !== 'string' || !COMMIT_RE.test(revision))
    throw new Error(`${ref}: the ${REVISION_LABEL} annotation is not a commit`);
  const pair = {};
  for (const item of plan) {
    const value = annotations[recordKey(item.key)];
    if (typeof value !== 'string' || !DIGEST_RE.test(value))
      throw new Error(`${ref}: the ${recordKey(item.key)} annotation is not a digest`);
    pair[item.key] = value;
  }
  return { digest, revision, pair };
}

/** Runs one registry write up to MOVE_ATTEMPTS times; returns '' or the last failure. */
function retried(run, args, sleep) {
  let failure = '';
  for (let attempt = 1; attempt <= MOVE_ATTEMPTS; attempt += 1) {
    const result = run(args);
    failure = result.status === 0 ? '' : result.stderr.trim() || `exit ${result.status}`;
    if (!failure) break;
    if (attempt < MOVE_ATTEMPTS) sleep(RETRY_DELAY_MS * attempt);
  }
  return failure;
}

/**
 * Writes the record with one tag write: a one-file image built from
 * scratch, with OCI media types so its manifest can carry the annotations
 * that name the commit and both digests. Not an index over the runtime
 * manifest: that manifest has Docker media types (`docker push`), and
 * buildx makes a Docker manifest list of it, which takes no annotations
 * (some buildx versions refuse, others drop them).
 */
function writeRecord(plan, home, target, run, sleep) {
  const values = {
    [REVISION_LABEL]: target.revision,
    ...Object.fromEntries(plan.map((item) => [recordKey(item.key), target.pair[item.key]])),
  };
  const context = mkdtempSync(path.join(os.tmpdir(), 'main-pair-'));
  try {
    // One small file rather than no layer at all: every registry accepts it.
    writeFileSync(path.join(context, 'Dockerfile'), 'FROM scratch\nCOPY main-pair.json /\n');
    writeFileSync(path.join(context, 'main-pair.json'), `${JSON.stringify(values, null, 2)}\n`);
    return retried(
      run,
      [
        'buildx',
        'build',
        '--platform',
        'linux/amd64',
        '--provenance=false',
        '--sbom=false',
        ...Object.entries(values).flatMap(([key, value]) => [
          '--annotation',
          `manifest:${key}=${value}`,
        ]),
        '--output',
        `type=image,name=${home.image}:${RECORD_TAG},push=true,oci-mediatypes=true`,
        context,
      ],
      sleep,
    );
  } finally {
    rmSync(context, { recursive: true, force: true });
  }
}

function moveTag(item, digest, run, sleep) {
  return retried(
    run,
    [
      'buildx',
      'imagetools',
      'create',
      '--prefer-index=false',
      '-t',
      item.tag,
      `${item.image}@${digest}`,
    ],
    sleep,
  );
}

function describeState(item, state) {
  if (state instanceof Error) return `\`${item.tag}\`: unknown (${state.message})`;
  if (!state) return `\`${item.tag}\`: no tag`;
  return `\`${item.tag}\` → commit \`${state.revision || '(none)'}\` (\`${item.image}@${state.digest}\`)`;
}

/** The value `read` returns, or the error it throws. */
function attempted(read) {
  try {
    return read();
  } catch (error) {
    return error instanceof Error ? error : new Error(String(error));
  }
}

function describeRecord(plan, home, record) {
  const ref = `\`${home.image}:${RECORD_TAG}\``;
  if (record instanceof Error) return [`The promotion record ${ref} is unknown: ${record.message}`];
  if (!record) return [`There is no promotion record ${ref} yet.`];
  return [
    `The promotion record ${ref} is authoritative. It names commit \`${record.revision}\`:`,
    '',
    ...plan.map((item) => `- \`${item.image}@${record.pair[item.key]}\``),
  ];
}

/** The failure summary: the reason, then what the record and each `main` tag hold now. */
function failed(plan, home, run, reason) {
  const record = attempted(() => readRecord(plan, home, run));
  return [
    '### `main` promotion failed',
    '',
    reason,
    '',
    ...describeRecord(plan, home, record),
    '',
    'The `main` tags hold:',
    '',
    ...plan.map(
      (item) =>
        `- ${describeState(
          item,
          attempted(() => mainState(item.image, run)),
        )}`,
    ),
    '',
    'Consumers pin by digest and take the current `main` pair from the record. A re-run of this',
    'job, or the next `main` promotion, moves both `main` tags to the pair the record names.',
    '',
  ].join('\n');
}

/**
 * Promotes a verified pair; returns `{ok, summary}`. First the promotion
 * record, one atomic write that moves forward only; then both `main` tags
 * follow it. When the second tag cannot move, the first moves back to the
 * digest it held before, so the tags stay an (older) pair. `ok` is false
 * whenever the record or the tags do not end on the target pair.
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
    return { key, image, digest, tag: `${image}:main` };
  });
  const home = plan.find((item) => item.key === 'runtime');
  if (!home) throw new Error('PUBLISH_IMAGES names no runtime image for the promotion record');

  // Forward only, to the newest qualified pair on main: promotions queue in
  // one slot that the last arrival takes, whatever its commit.
  const record = readRecord(plan, home, run);
  const own = Object.fromEntries(plan.map((item) => [item.key, item.digest]));
  const target = newestEligible(plan, sha, own, record, { run, git });
  if (!target)
    return {
      ok: true,
      summary: [
        '### `main` not moved',
        '',
        `No commit from \`${sha}\` to the head of \`main\` is the record's commit or descends from it with a published pair, so nothing moves.`,
        '',
        ...describeRecord(plan, home, record),
        '',
        `The \`sha-\` pair of \`${sha}\` is published; pin it by digest.`,
        '',
      ].join('\n'),
    };
  const result = promoteTo(plan, home, record, target, { run, sleep });
  if (target.revision === sha) return result;
  return {
    ...result,
    summary: `${result.summary}\nThis run's commit \`${sha}\` is superseded: \`main\` moves to the newest qualified commit \`${target.revision}\`.\n`,
  };
}

/** Writes the record unless it already names `target`, then moves both `main` tags to it. */
function promoteTo(plan, home, record, target, { run, sleep }) {
  const samePair = (pair) => plan.every((item) => pair?.[item.key] === target.pair[item.key]);
  // Remembered before anything moves: compensation restores these digests.
  const before = plan.map((item) => mainState(item.image, run));

  if (record?.revision !== target.revision) {
    const failure = writeRecord(plan, home, target, run, sleep);
    const written = failure ? null : attempted(() => readRecord(plan, home, run));
    if (failure || written?.revision !== target.revision || !samePair(written?.pair))
      return {
        ok: false,
        summary: failed(
          plan,
          home,
          run,
          failure
            ? `Writing the promotion record failed ${MOVE_ATTEMPTS} times: ${failure}. No \`main\` tag moved.`
            : `The promotion record does not name commit \`${target.revision}\` after its write. No \`main\` tag moved.`,
        ),
      };
  }

  // The tags follow the record, one after the other.
  const moves = plan.filter((item, i) => before[i]?.digest !== target.pair[item.key]);
  for (const [n, item] of moves.entries()) {
    const failure = moveTag(item, target.pair[item.key], run, sleep);
    if (!failure) continue;
    const reason = [`Moving \`${item.tag}\` failed ${MOVE_ATTEMPTS} times: ${failure}.`];
    for (const earlier of moves.slice(0, n)) {
      const was = before[plan.indexOf(earlier)];
      const undo = was
        ? moveTag(earlier, was.digest, run, sleep)
        : 'it had no `main` tag before, and a tag cannot be removed this way';
      reason.push(
        undo
          ? `Moving \`${earlier.tag}\` back failed too: ${undo}. The \`main\` tags disagree; the record is authoritative.`
          : `\`${earlier.tag}\` moved back to \`${earlier.image}@${was.digest}\`, so both \`main\` tags hold the previous pair again.`,
      );
    }
    return { ok: false, summary: failed(plan, home, run, reason.join(' ')) };
  }

  // Both main tags must now hold the record's pair with its revision.
  let reason = 'After the moves, the `main` tags do not hold the pair the record names.';
  let consistent = false;
  try {
    const after = plan.map((item) => mainState(item.image, run));
    consistent = plan.every(
      (item, i) =>
        after[i]?.digest === target.pair[item.key] && after[i]?.revision === target.revision,
    );
  } catch (error) {
    reason = `Verifying the \`main\` tags failed: ${error instanceof Error ? error.message : String(error)}`;
  }
  if (!consistent) return { ok: false, summary: failed(plan, home, run, reason) };
  return {
    ok: true,
    summary: [
      '### `main` promotion',
      '',
      `The promotion record \`${home.image}:${RECORD_TAG}\` and both \`main\` tags hold commit \`${target.revision}\`:`,
      '',
      ...plan.map((item) => `- \`${item.tag}\` = \`${item.image}@${target.pair[item.key]}\``),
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
      if (!result.ok) throw new Error('the main promotion failed; see the summary');
    } else throw new Error('usage: publish-images.mjs lookup|publish|promote');
  } catch (error) {
    console.error(`publish-images: ${error instanceof Error ? error.message : String(error)}`);
    process.exit(1);
  }
}
