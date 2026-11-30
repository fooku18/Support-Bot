#!/usr/bin/env node
/**
 * Publishes the runtime and the sandbox image as a pair, for
 * .github/workflows/publish-runtime-image.yml:
 *
 *   node scripts/publish-images.mjs lookup    reuse an existing sha- build, per image
 *   node scripts/publish-images.mjs publish   push, verify, then move the other tags
 *
 * PUBLISH_IMAGES is a JSON list of `{key, image, tags, existing}`: `tags` are
 * the metadata action's newline-separated tags, `existing` the digest
 * `lookup` found (empty when the image was built in this run). GitHub's
 * GITHUB_SHA, GITHUB_REF, GITHUB_REF_TYPE, GITHUB_REF_NAME, GITHUB_OUTPUT
 * and GITHUB_STEP_SUMMARY complete the settings.
 *
 * Both or neither: `publish` runs only after both images passed their
 * qualification; it checks both revision labels and every tag before it
 * pushes anything, pushes and verifies both `sha-<commit>` tags, and only
 * then moves any other tag (`main`, release tags). A failure part-way can
 * leave one `sha-` tag that nothing follows; a re-run reuses it. Outside
 * `main` and release tags only `sha-` tags are allowed.
 */
import { spawnSync } from 'node:child_process';
import { appendFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';

const DIGEST_RE = /^sha256:[0-9a-f]{64}$/;
const REVISION_LABEL = 'org.opencontainers.image.revision';

/** `image:sha-<commit>`: the tag every run publishes and reuses. */
export function shaRef(image, sha) {
  return `${image}:sha-${sha}`;
}

function runDocker(args) {
  const result = spawnSync('docker', args, { encoding: 'utf8', maxBuffer: 16 * 1024 ** 2 });
  return {
    status: result.status ?? 1,
    stdout: result.stdout ?? '',
    stderr: `${result.stderr ?? ''}${result.error ? String(result.error) : ''}`,
  };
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
 * The registry digest of `image:sha-<commit>`, or '' when it does not exist.
 * Any other lookup error fails: a registry outage must not rebuild and
 * overwrite a published commit.
 */
export function registryDigest(image, sha, run = runDocker) {
  const ref = shaRef(image, sha);
  const result = run(['buildx', 'imagetools', 'inspect', ref, '--format', '{{json .Manifest}}']);
  if (result.status === 0) return manifestDigest(result.stdout, ref);
  if (result.stderr.includes(`${ref}: not found`)) return '';
  throw new Error(`looking up ${ref} failed: ${result.stderr.trim()}`);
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

/** The metadata action's tags, refused unless this ref may move each of them. */
export function checkedTags(image, tags, { sha, ref, refType }) {
  const list = tags
    .split('\n')
    .map((tag) => tag.trim())
    .filter(Boolean);
  const own = shaRef(image, sha);
  if (!list.includes(own)) throw new Error(`${image}: the tags lack ${own}`);
  const release = refType === 'tag' && /^refs\/tags\/v/.test(ref);
  for (const tag of list) {
    if (tag === own) continue;
    if (!tag.startsWith(`${image}:`)) throw new Error(`${tag}: not a tag of ${image}`);
    const name = tag.slice(image.length + 1);
    const allowed =
      (ref === 'refs/heads/main' && name === 'main') ||
      (release && (name === 'latest' || /^\d+(?:\.\d+){0,2}(?:-[0-9A-Za-z.-]+)?$/.test(name)));
    if (!allowed) throw new Error(`${tag}: a run for ${ref} publishes only sha- tags`);
  }
  return list;
}

/** The runtime's digest-pinned base reference, as the summary has always shown it. */
function baseRef(image, digest, { ref, refType, refName }) {
  if (refType === 'tag' && refName.startsWith('v')) return `${image}:${refName.slice(1)}@${digest}`;
  if (ref === 'refs/heads/main') return `${image}:main@${digest}`;
  return `${image}@${digest}`;
}

/** Publishes both images or moves no tag; returns the summary (Markdown). */
export function publish(images, context) {
  const { sha, run = runDocker, output = () => {} } = context;
  // Everything that can be checked locally is checked before the first push.
  const plan = images.map(({ key, image, tags, existing }) => {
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
    return { key, image, local, existing, tags: checkedTags(image, tags, context) };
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
  // Both sha- tags are pushed and verified: only now does any other tag move.
  for (const item of plan) {
    for (const tag of item.tags)
      if (tag !== item.local)
        ok(run, [
          'buildx',
          'imagetools',
          'create',
          '--prefer-index=false',
          '-t',
          tag,
          `${item.image}@${item.digest}`,
        ]);
    output(`${item.key}-digest`, item.digest);
  }
  const rows = plan.map(
    (item) =>
      `| ${item.key} | \`${item.image}@${item.digest}\` | ${item.existing ? 'reused' : 'pushed'} |`,
  );
  const runtime = plan.find((item) => item.key === 'runtime');
  return [
    '### Published images',
    '',
    `Commit \`${sha}\`; both carry \`${REVISION_LABEL}=${sha}\`.`,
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
          `FROM ${baseRef(runtime.image, runtime.digest, context)}`,
          '```',
          '',
        ]
      : []),
  ].join('\n');
}

function githubOutput(file) {
  return (name, value) => {
    if (file) appendFileSync(file, `${name}=${value}\n`);
  };
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  const env = process.env;
  try {
    const images = JSON.parse(env.PUBLISH_IMAGES ?? '');
    if (!Array.isArray(images) || images.length === 0) throw new Error('PUBLISH_IMAGES is empty');
    if (!/^[0-9a-f]{40}$/.test(env.GITHUB_SHA ?? '')) throw new Error('GITHUB_SHA is not a commit');
    const context = {
      sha: env.GITHUB_SHA,
      ref: env.GITHUB_REF ?? '',
      refType: env.GITHUB_REF_TYPE ?? '',
      refName: env.GITHUB_REF_NAME ?? '',
      output: githubOutput(env.GITHUB_OUTPUT),
    };
    const command = process.argv[2];
    if (command === 'lookup') lookup(images, context);
    else if (command === 'publish') {
      const summary = publish(images, context);
      if (env.GITHUB_STEP_SUMMARY) appendFileSync(env.GITHUB_STEP_SUMMARY, summary);
      console.log(summary);
    } else throw new Error('usage: publish-images.mjs lookup|publish');
  } catch (error) {
    console.error(`publish-images: ${error instanceof Error ? error.message : String(error)}`);
    process.exit(1);
  }
}
