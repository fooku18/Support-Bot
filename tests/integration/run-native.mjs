#!/usr/bin/env node
/** Native integration suites (T3): real PostgreSQL, synthetic HTTP peers.
 * Each run gets a fresh folder under artifacts/native/<suite>/<id> and its own
 * containers and volumes. Containers and volumes stay stopped; no cleanup. */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { randomBytes, createHash } from 'node:crypto';
import { spawn, spawnSync } from 'node:child_process';
import { gzipSync } from 'node:zlib';
import { build } from 'esbuild';
import { parseArgs } from 'node:util';
import { OAUTH_MCP_HOST, startMcpDummy } from './native-mcp-dummy.mjs';
import { verifyMcpIsolation } from './native-mcp-network.mjs';
import { credentialHits, oauthClientCredentials } from './native-tools-evidence.mjs';

const suites = ['application', 'backup', 'telemetry', 'tools', 'sandbox', 'settings'];
const imageSuites = ['backup', 'telemetry', 'tools', 'sandbox'];
const { values } = parseArgs({
  options: {
    suite: { type: 'string', default: 'application' },
    'image-tag': { type: 'string' },
    'previous-image-tag': { type: 'string' },
    // `sandbox` only: the sandbox image's tag when it differs from the runtime image's.
    'sandbox-image-tag': { type: 'string' },
  },
});
const suite = values.suite;
if (!suites.includes(suite)) throw new Error(`unknown native suite; use ${suites.join('|')}`);
const tag = values['image-tag'];
if (imageSuites.includes(suite) !== Boolean(tag))
  throw new Error(
    imageSuites.includes(suite)
      ? `--suite ${suite} needs --image-tag <tag> of local ${{ tools: 'native-answer, cli-runtime and egress images', sandbox: 'runtime and sandbox images', backup: 'native-answer and code-mode images' }[suite] ?? 'native-answer image'}`
      : `--suite ${suite} takes no --image-tag`,
  );
const sandboxTag = values['sandbox-image-tag'] ?? (suite === 'sandbox' ? tag : undefined);
if (sandboxTag && suite !== 'sandbox')
  throw new Error('--sandbox-image-tag belongs to --suite sandbox');
const previousTag = values['previous-image-tag'];
if (previousTag && (suite !== 'backup' || previousTag === tag))
  throw new Error(
    '--previous-image-tag requires the backup suite and a distinct native-answer image',
  );
for (const value of [tag, sandboxTag, previousTag])
  if (value && !/^[A-Za-z0-9_][A-Za-z0-9_.-]{0,127}$/.test(value))
    throw new Error('invalid image tag');

const repo = process.cwd();
const { Pool } = createRequire(path.join(repo, 'apps/agent/package.json'))('pg');
const id = randomBytes(4).toString('hex');
const root = path.join(repo, 'artifacts', 'native', suite, id);
fs.mkdirSync(root, { recursive: true, mode: 0o700 });
// The image fixture runs as the image's unprivileged user and writes here.
if (imageSuites.includes(suite) && !['tools', 'sandbox'].includes(suite)) fs.chmodSync(root, 0o777);
const prefix = `native-test-${suite}-${id}`;
const label = `org.support-agent.native-test=${suite}`;
const pgImage = 'postgres@sha256:f3bd19c606e442c3d7bdfa8002e03fe260a1023351e0ea4598032022b68dd6e3';
const image =
  tag && suite !== 'tools' && suite !== 'sandbox'
    ? `support-agent/native-answer:${tag}`
    : undefined;
const started = Date.now();
const pgs = [],
  volumes = [],
  networks = [];
let failed = false;
let records = 0;
const summary = {};
const reportDirs = [root];

function timingsBetween(marks) {
  return Object.fromEntries(
    marks.flatMap(([name, at], i) =>
      marks[i + 1] ? [[name, Math.round((marks[i + 1][1] - at) / 100) / 10]] : [],
    ),
  );
}

function run(cmd, args, { env = process.env, timeout = 180000, input, stdout, log } = {}) {
  const result = spawnSync(cmd, args, {
    env,
    timeout,
    input,
    stdio: [input === undefined ? 'ignore' : 'pipe', stdout ?? 'pipe', 'pipe'],
    encoding: stdout ? undefined : 'utf8',
    maxBuffer: 64 * 1024 ** 2,
  });
  fs.appendFileSync(
    path.join(root, 'commands.jsonl'),
    JSON.stringify({ cmd, args, code: result.status, signal: result.signal }) + '\n',
  );
  if (log)
    fs.writeFileSync(
      path.join(root, log),
      (stdout ? '' : (result.stdout ?? '')) + String(result.stderr ?? ''),
    );
  if (result.status !== 0)
    throw new Error(`${cmd} ${args[0]} failed (exit ${result.status}): ${result.stderr ?? ''}`);
  return result.stdout;
}
const docker = (...args) => run('docker', args);
const psql = (database, statement) =>
  docker(
    'exec',
    `${prefix}-pg`,
    'psql',
    '-U',
    'postgres',
    '-d',
    database,
    '-v',
    'ON_ERROR_STOP=1',
    '-Atc',
    statement,
  ).trim();
const sha256 = (file) => createHash('sha256').update(fs.readFileSync(file)).digest('hex');
function reserve() {
  const s = fs.statfsSync(root);
  if (s.bavail * s.bsize < 2 * 1024 ** 3 + 128 * 1024 ** 2)
    throw new Error('2 GiB reserve plus fixture headroom required');
}
function mkdir(dir, mode = 0o777) {
  fs.mkdirSync(dir, { recursive: true });
  fs.chmodSync(dir, mode);
  return dir;
}
function socketDir(name) {
  const dir = mkdir(path.join(root, name));
  // Unix socket paths are limited to 107 bytes.
  if (path.join(dir, '.s.PGSQL.5432').length > 107)
    throw new Error(`checkout path too long for a PostgreSQL socket under ${dir}`);
  return dir;
}

/** Bundles entry points from the current source. Package imports stay
 * external and resolve from links to the locked workspace installs. */
async function bundle(entries, outdir, banner = false) {
  const result = await build({
    entryPoints: entries,
    bundle: true,
    packages: 'external',
    platform: 'node',
    format: 'esm',
    target: 'node26',
    outdir,
    outExtension: { '.js': '.mjs' },
    metafile: true,
    ...(banner
      ? {
          banner: {
            js: "import { createRequire as nativeRequire } from 'node:module'; const require = nativeRequire(import.meta.url);",
          },
        }
      : {}),
  });
  fs.writeFileSync(path.join(outdir, 'metafile.json'), JSON.stringify(result.metafile, null, 2));
  return result.metafile;
}
function linkExternals(metafile, workspaces = ['apps/agent', 'apps/slack', 'apps/admin', '']) {
  for (const name of new Set(
    Object.values(metafile.outputs)
      .flatMap((o) => o.imports)
      .filter((i) => i.external && !i.path.startsWith('node:'))
      .map((i) =>
        i.path
          .split('/')
          .slice(0, i.path.startsWith('@') ? 2 : 1)
          .join('/'),
      ),
  )) {
    const target = path.join(root, 'node_modules', name);
    if (fs.existsSync(target)) continue;
    const source = workspaces
      .map((p) => path.join(repo, p, 'node_modules', name))
      .find((p) => fs.existsSync(p));
    if (!source) throw new Error(`Missing locked dependency ${name}`);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.symlinkSync(source, target);
  }
}

/** One PostgreSQL 17 container. `tcp` publishes a loopback port; `socket`
 * exposes only a Unix socket directory in the run folder (network none). */
async function startPg(
  name,
  { tcp = false, socket, hba, password, network, connections = 30 } = {},
) {
  const volume = `${name}-data`;
  docker('volume', 'create', '--label', label, volume);
  volumes.push(volume);
  const remote = process.env.DOCKER_HOST?.startsWith('tcp://');
  const args = [
    'run',
    '-d',
    '--pull=never',
    '--name',
    name,
    '--label',
    label,
    '--memory',
    '256m',
    '--pids-limit',
    '64',
    '--log-opt',
    'max-size=1m',
    '--mount',
    `type=volume,src=${volume},dst=/var/lib/postgresql/data`,
    ...(tcp
      ? ['-p', remote ? '5432' : '127.0.0.1::5432']
      : ['--network', network ?? 'none', ...(network ? ['--network-alias', 'postgres'] : [])]),
    ...(socket ? ['--mount', `type=bind,src=${socket},dst=/socket`] : []),
    ...(hba ? ['--mount', `type=bind,src=${hba},dst=/config/pg_hba.conf,readonly`] : []),
    '-e',
    password ? 'POSTGRES_PASSWORD' : 'POSTGRES_HOST_AUTH_METHOD=trust',
    pgImage,
    'postgres',
    '-c',
    'shared_buffers=16MB',
    '-c',
    `max_connections=${connections}`,
    '-c',
    'max_wal_size=64MB',
    ...(socket ? ['-c', 'unix_socket_directories=/var/run/postgresql,/socket'] : []),
    ...(hba ? ['-c', 'hba_file=/config/pg_hba.conf'] : []),
  ];
  run('docker', args, {
    env: { ...process.env, ...(password ? { POSTGRES_PASSWORD: password } : {}) },
  });
  pgs.push(name);
  const end = Date.now() + 30000;
  for (;;) {
    const ready = spawnSync(
      'docker',
      ['exec', name, 'sh', '-c', 'test "$(cat /proc/1/comm)" = postgres && pg_isready -U postgres'],
      { stdio: 'ignore' },
    );
    if (ready.status === 0) break;
    if (Date.now() > end) throw new Error(`${name} readiness timed out`);
    await new Promise((r) => setTimeout(r, 100));
  }
  if (!tcp) return {};
  const inspected = JSON.parse(docker('inspect', name))[0];
  const host = remote
    ? new URL(process.env.DOCKER_HOST.replace('tcp://', 'http://')).hostname
    : process.env.NATIVE_TEST_DOCKER_LOOPBACK || '127.0.0.1';
  return { host, port: inspected.NetworkSettings.Ports['5432/tcp'][0].HostPort };
}

/** Counts the test records of every phase report in the run folder and the
 * application suite's chain folders. */
function countRecords() {
  let n = 0;
  for (const dir of reportDirs)
    for (const file of fs.readdirSync(dir).filter((f) => f.endsWith('.json'))) {
      try {
        const report = JSON.parse(fs.readFileSync(path.join(dir, file), 'utf8'));
        if (Array.isArray(report.tests)) {
          assert(report.tests.every((t) => t.status === 'pass' || t.outcome === 'pass'));
          n += report.tests.length;
        }
      } catch (e) {
        if (e instanceof assert.AssertionError)
          throw new Error(`failed record in ${path.relative(root, path.join(dir, file))}`, {
            cause: e,
          });
      }
    }
  return n;
}

// --- application: in-process vertical, Node on the host --------------------

async function inProcessSuite() {
  const verticalBundle = bundle(
    {
      vertical: 'tests/integration/mastra/durable-answer-vertical.ts',
      'publication-crash': 'tests/integration/mastra/publication-crash.ts',
    },
    root,
  );
  const entryBundle = bundle(
    {
      provision: 'apps/agent/src/bootstrap/provision.ts',
      upgrade: 'apps/agent/src/bootstrap/upgrade.ts',
    },
    root,
    true,
  );
  const slots = Math.min(4, os.availableParallelism());
  const password = randomBytes(32).toString('hex');
  const builds = Promise.all([verticalBundle, entryBundle]);
  builds.catch(() => {});
  const { host, port } = await startPg(`${prefix}-pg`, {
    tcp: true,
    password,
    connections: 10 * slots + 10,
  });
  const [vertical, entries] = await builds;
  linkExternals(vertical, ['apps/agent', 'apps/slack', '']);
  linkExternals(entries);
  const runtimePassword = randomBytes(32).toString('hex');
  const maintenance = {
    PATH: process.env.PATH,
    NATIVE_PG_HOST: host,
    NATIVE_PG_PORT: port,
    NATIVE_PG_ADMIN_PASSWORD: password,
    NATIVE_PG_PASSWORD: runtimePassword,
    NODE_COMPILE_CACHE: path.join(root, 'compile-cache'),
  };
  const entry = (name) =>
    spawnSync(process.execPath, [path.join(root, `${name}.mjs`)], {
      env: maintenance,
      timeout: 60000,
    });
  const provision = () => entry('provision');
  const upgrade = () => entry('upgrade');
  const store = new Pool({
    host,
    port,
    user: 'postgres',
    password,
    database: 'native_answer',
    max: 1,
  });
  const sql = async (statement) => {
    const value = Object.values([await store.query(statement)].flat().at(-1).rows[0] ?? {})[0];
    return value === true ? 't' : value === false ? 'f' : String(value ?? '');
  };
  assert.equal(upgrade().status, 1, 'refuse upgrade without a native store');
  assert.equal(provision().status, 0, 'fresh TCP provisioning');
  assert.equal(provision().status, 1, 'refuse existing TCP database');
  const migrations = "SELECT string_agg(id, ',' ORDER BY id) FROM native_agents.schema_migrations";
  const all =
    '0001-baseline,0002-drop-exports,0003-publications,0004-mcp-run-pins,0005-followups,0006-recurring-followups,0007-merge-requests,0008-release-notice-claim,0009-gitlab-mentions,0010-release-mention-reply,0011-merge-request-digests,0012-thread-state,0013-thread-mute-position,0014-forks,0015-studio-web-access,0016-studio-web-access-stays-private,0017-cross-posts,0018-mcp-approvals';
  assert.equal(await sql(migrations), all, 'fresh store migrated');
  // The publications table as the catalog shows it, its identity, and the
  // runtime's receipt grants (has_*_privilege is true for any listed one).
  const publications = `SELECT (SELECT string_agg(a.attname||' '||format_type(a.atttypid,a.atttypmod)||' '||a.attnotnull||' '||a.atthasdef, ',' ORDER BY a.attnum)
      FROM pg_attribute a WHERE a.attrelid=t.oid AND a.attnum>0 AND NOT a.attisdropped)
    ||'|'||(SELECT string_agg(pg_get_constraintdef(k.oid), ';' ORDER BY pg_get_constraintdef(k.oid) COLLATE "C")
      FROM pg_constraint k WHERE k.conrelid=t.oid AND k.contype<>'n')
    FROM (SELECT 'native_agents.publications'::regclass AS oid) t`;
  const tableOid = "SELECT 'native_agents.publications'::regclass::oid";
  const receipts = `SELECT has_table_privilege('native_answer','native_agents.publications','SELECT')
    AND has_table_privilege('native_answer','native_agents.publications','INSERT')
    AND has_column_privilege('native_answer','native_agents.publications','outcome','UPDATE')
    AND has_column_privilege('native_answer','native_agents.publications','evidence','UPDATE')
    AND NOT has_column_privilege('native_answer','native_agents.publications','project','UPDATE')
    AND NOT has_table_privilege('native_answer','native_agents.publications','DELETE')`;
  const freshPublications = await sql(publications);
  assert.equal(
    freshPublications,
    'task_key text true false,run_id uuid true false,project text true false,outcome text true false,evidence jsonb false false|FOREIGN KEY (run_id) REFERENCES native_agents.requests(run_id);PRIMARY KEY (run_id, project)',
    'fresh store has the pre-#51 publications table',
  );
  assert.equal(await sql(receipts), 't', 'fresh store grants the publication receipts');
  // The runtime frees only a notice claim and a mention's reply claim,
  // through the functions, never a row itself.
  const noticeRelease = `SELECT has_function_privilege('native_answer','native_agents.release_notice_claim(uuid,text)','EXECUTE')
    AND NOT has_function_privilege('public','native_agents.release_notice_claim(uuid,text)','EXECUTE')
    AND has_function_privilege('native_answer','native_agents.release_mention_reply(uuid,text,text)','EXECUTE')
    AND NOT has_function_privilege('public','native_agents.release_mention_reply(uuid,text,text)','EXECUTE')
    AND NOT has_table_privilege('native_answer','native_agents.actions','DELETE')`;
  assert.equal(await sql(noticeRelease), 't', 'fresh store grants only the claim releases');
  // A mention's record: its outcome and run change, nothing else, and none goes.
  const mentionRecords = `SELECT has_table_privilege('native_answer','native_agents.gitlab_mentions','INSERT')
    AND has_column_privilege('native_answer','native_agents.gitlab_mentions','outcome','UPDATE')
    AND has_column_privilege('native_answer','native_agents.gitlab_mentions','run_id','UPDATE')
    AND NOT has_column_privilege('native_answer','native_agents.gitlab_mentions','todo_id','UPDATE')
    AND NOT has_table_privilege('native_answer','native_agents.gitlab_mentions','DELETE')`;
  assert.equal(await sql(mentionRecords), 't', 'fresh store grants the mention records');
  const threadState = `SELECT has_table_privilege('native_answer','native_agents.thread_state','INSERT')
    AND has_column_privilege('native_answer','native_agents.thread_state','muted_at','UPDATE')
    AND has_column_privilege('native_answer','native_agents.thread_state','mute_ts','UPDATE')
    AND has_column_privilege('native_answer','native_agents.thread_state','restarted_at','UPDATE')
    AND NOT has_column_privilege('native_answer','native_agents.thread_state','task_key','UPDATE')
    AND NOT has_table_privilege('native_answer','native_agents.thread_state','DELETE')`;
  assert.equal(await sql(threadState), 't', 'fresh store grants the thread state');
  // A fork's source, prompt and owner never change, and no fork row goes.
  const forkRecords = `SELECT has_table_privilege('native_answer','native_agents.forks','INSERT')
    AND (SELECT bool_and(has_column_privilege('native_answer','native_agents.forks',c,'UPDATE'))
      FROM unnest(ARRAY['root_ts','task_key','run_id','source_reply_ts','failed','cleared_at']) AS c)
    AND NOT has_column_privilege('native_answer','native_agents.forks','prompt','UPDATE')
    AND NOT has_column_privilege('native_answer','native_agents.forks','requester','UPDATE')
    AND NOT has_table_privilege('native_answer','native_agents.forks','DELETE')`;
  assert.equal(await sql(forkRecords), 't', 'fresh store grants the fork records');
  // A Studio chat's web access latch only turns private; its key never changes and no row goes.
  const studioWebAccess = `SELECT has_table_privilege('native_answer','native_agents.studio_web_access','INSERT')
    AND has_column_privilege('native_answer','native_agents.studio_web_access','private','UPDATE')
    AND NOT has_column_privilege('native_answer','native_agents.studio_web_access','thread_id','UPDATE')
    AND NOT has_column_privilege('native_answer','native_agents.studio_web_access','resource_id','UPDATE')
    AND NOT has_table_privilege('native_answer','native_agents.studio_web_access','DELETE')`;
  assert.equal(await sql(studioWebAccess), 't', 'fresh store grants the Studio web access latch');
  // A cross-post's frozen text, its target and its requester never change, and no row goes.
  const crossPosts = `SELECT has_table_privilege('native_answer','native_agents.cross_posts','INSERT')
    AND (SELECT bool_and(has_column_privilege('native_answer','native_agents.cross_posts',c,'UPDATE'))
      FROM unnest(ARRAY['outcome','failure','slack_ts','updated_at']) AS c)
    AND (SELECT bool_and(NOT has_column_privilege('native_answer','native_agents.cross_posts',c,'UPDATE'))
      FROM unnest(ARRAY['body','footer','payload_sha256','target_channel','requester','permalink','operation_id']) AS c)
    AND NOT has_table_privilege('native_answer','native_agents.cross_posts','DELETE')`;
  assert.equal(await sql(crossPosts), 't', 'fresh store grants the cross-post records');
  // Neither do an approval's call and its requester.
  const mcpApprovals = `SELECT has_table_privilege('native_answer','native_agents.mcp_approvals','INSERT')
    AND (SELECT bool_and(has_column_privilege('native_answer','native_agents.mcp_approvals',c,'UPDATE'))
      FROM unnest(ARRAY['outcome','failure','updated_at']) AS c)
    AND (SELECT bool_and(NOT has_column_privilege('native_answer','native_agents.mcp_approvals',c,'UPDATE'))
      FROM unnest(ARRAY['run_id','tool_call_id','requester','pin','tool','arguments','estimate']) AS c)
    AND NOT has_table_privilege('native_answer','native_agents.mcp_approvals','DELETE')`;
  assert.equal(await sql(mcpApprovals), 't', 'fresh store grants the MCP approval records');
  // A store provisioned before #51 and migrations: the empty publications
  // table is still there (the orphan), as is exports.
  const orphanOid = await sql(tableOid);
  await sql(`DROP TABLE native_agents.schema_migrations;
    DROP TABLE native_agents.mcp_approvals, native_agents.cross_posts;
    DROP TABLE native_agents.studio_web_access;
    DROP FUNCTION native_agents.studio_web_access_stays_private();
    DROP TABLE native_agents.forks;
    DROP TABLE native_agents.thread_state;
    DROP TABLE native_agents.followups;
    DROP TABLE native_agents.gitlab_mentions;
    DROP TABLE native_agents.merge_requests;
    DROP FUNCTION native_agents.release_notice_claim(uuid,text);
    DROP FUNCTION native_agents.release_mention_reply(uuid,text,text);
    ALTER TABLE native_agents.requests DROP COLUMN mcp_pins;
    CREATE TABLE native_agents.exports (id text PRIMARY KEY,
      run_id uuid NOT NULL REFERENCES native_agents.requests);
    GRANT SELECT ON native_agents.exports TO native_answer`);
  await sql('ALTER TABLE framework.mastra_workflow_run_entries DROP COLUMN first_seq');
  await sql('REVOKE ALL ON framework.mastra_workflow_run_entries FROM native_answer');
  const upgraded = upgrade();
  assert.equal(upgraded.status, 0, 'upgrade a store of an older framework version');
  assert.match(
    String(upgraded.stdout),
    /native migrations applied: 0001-baseline, 0002-drop-exports, 0003-publications, 0004-mcp-run-pins, 0005-followups, 0006-recurring-followups, 0007-merge-requests, 0008-release-notice-claim, 0009-gitlab-mentions, 0010-release-mention-reply, 0011-merge-request-digests, 0012-thread-state, 0013-thread-mute-position, 0014-forks, 0015-studio-web-access, 0016-studio-web-access-stays-private, 0017-cross-posts, 0018-mcp-approvals\n/,
    'adopt a store from before migrations',
  );
  assert.equal(await sql(migrations), all, 'adopted store migrated');
  assert.equal(await sql(noticeRelease), 't', 'adopted store grants only the claim releases');
  assert.equal(await sql(mentionRecords), 't', 'adopted store grants the mention records');
  assert.equal(await sql(threadState), 't', 'adopted store grants the thread state');
  assert.equal(await sql(forkRecords), 't', 'adopted store grants the fork records');
  assert.equal(await sql(studioWebAccess), 't', 'adopted store grants the Studio web access latch');
  assert.equal(
    await sql("SELECT to_regclass('native_agents.exports') IS NULL"),
    't',
    'exports dropped',
  );
  assert.equal(await sql(tableOid), orphanOid, 'orphan publications table adopted without DDL');
  assert.equal(
    await sql(
      "SELECT has_table_privilege('native_answer','native_agents.schema_migrations','SELECT')",
    ),
    't',
    'runtime reads the applied migrations',
  );
  assert.equal(
    await sql(
      "SELECT has_table_privilege('native_answer','framework.mastra_workflow_run_entries','SELECT,INSERT,UPDATE,DELETE') AND has_column_privilege('native_answer','framework.mastra_workflow_run_entries','first_seq','SELECT,UPDATE')",
    ),
    't',
    'upgraded column granted to the runtime',
  );
  const sealed = '{"version":"coding-application@2"}';
  const seal = await sql("SELECT obj_description('native_agents'::regnamespace,'pg_namespace')");
  assert.equal(seal, sealed, 'seal unchanged');
  // A store migrated to 0002 (after #51, after migrations) has no publications table.
  const before0003 = (table) =>
    sql(`DELETE FROM native_agents.schema_migrations WHERE id IN ('0003-publications','0004-mcp-run-pins','0005-followups','0006-recurring-followups','0007-merge-requests','0008-release-notice-claim','0009-gitlab-mentions','0010-release-mention-reply','0011-merge-request-digests','0012-thread-state','0013-thread-mute-position','0014-forks','0015-studio-web-access','0016-studio-web-access-stays-private','0017-cross-posts','0018-mcp-approvals');
      DROP TABLE native_agents.mcp_approvals, native_agents.cross_posts;
      DROP TABLE native_agents.studio_web_access;
      DROP FUNCTION native_agents.studio_web_access_stays_private();
      DROP TABLE native_agents.forks;
      DROP TABLE native_agents.thread_state;
      DROP TABLE native_agents.followups;
      DROP TABLE native_agents.gitlab_mentions;
      DROP TABLE native_agents.merge_requests;
      DROP FUNCTION native_agents.release_notice_claim(uuid,text);
      DROP FUNCTION native_agents.release_mention_reply(uuid,text,text);
      ALTER TABLE native_agents.requests DROP COLUMN mcp_pins;
      DROP TABLE native_agents.publications;
      ${table ?? ''}`);
  await before0003();
  const added = upgrade();
  assert.equal(added.status, 0, 'upgrade a store migrated to 0002');
  assert.match(
    String(added.stdout),
    /native migrations applied: 0003-publications, 0004-mcp-run-pins, 0005-followups, 0006-recurring-followups, 0007-merge-requests, 0008-release-notice-claim, 0009-gitlab-mentions, 0010-release-mention-reply, 0011-merge-request-digests, 0012-thread-state, 0013-thread-mute-position, 0014-forks, 0015-studio-web-access, 0016-studio-web-access-stays-private, 0017-cross-posts, 0018-mcp-approvals\n/,
    'apply only 0003-publications',
  );
  assert.equal(await sql(migrations), all, 'store migrated to 0003');
  assert.equal(await sql(publications), freshPublications, 'publications created');
  assert.equal(await sql(receipts), 't', 'upgrade grants the publication receipts');
  // An orphan of another shape that holds a row is left to the operator;
  // once emptied, it is recreated.
  const otherShape = `CREATE TABLE native_agents.publications (task_key text,
    run_id uuid, project text, outcome text, PRIMARY KEY(run_id,project));
    GRANT SELECT ON native_agents.publications TO native_answer`;
  await before0003(`${otherShape};
    INSERT INTO native_agents.publications VALUES ('task', gen_random_uuid(), 'group/project', 'merged')`);
  const held = upgrade();
  assert.equal(held.status, 1, 'refuse an orphan of another shape that holds rows');
  assert.match(
    String(held.stderr),
    /native upgrade refused \(publications-shape-differs-with-rows\)/,
  );
  assert.equal(await sql(migrations), '0001-baseline,0002-drop-exports', '0003 not recorded');
  assert.equal(await sql('SELECT count(*) FROM native_agents.publications'), '1', 'row kept');
  assert.notEqual(await sql(publications), freshPublications, 'held orphan left unchanged');
  const otherOid = await sql(tableOid);
  await sql('DELETE FROM native_agents.publications');
  assert.equal(upgrade().status, 0, 'upgrade once the operator emptied it');
  assert.notEqual(await sql(tableOid), otherOid, 'emptied orphan recreated');
  assert.equal(await sql(publications), freshPublications, 'recreated with the pre-#51 shape');
  assert.equal(await sql(receipts), 't', 'emptied orphan grants the publication receipts');
  // An older image's upgrade sees later migrations as ahead and applies nothing.
  await sql("INSERT INTO native_agents.schema_migrations (id) VALUES ('9999-later')");
  const ahead = upgrade();
  assert.equal(ahead.status, 0, 'upgrade a store ahead of this image');
  assert.match(String(ahead.stdout), /native store ahead of this image: 9999-later/);
  assert.match(String(ahead.stdout), /native migrations applied: none/);
  await sql("DELETE FROM native_agents.schema_migrations WHERE id='9999-later'");
  assert.equal(await sql(migrations), all, 'every migration applied once');
  assert.equal(
    await sql("SELECT obj_description('native_agents'::regnamespace,'pg_namespace')"),
    sealed,
    'seal unchanged by the migrations',
  );
  await sql(`COMMENT ON SCHEMA native_agents IS '{"version":"other"}'`);
  assert.equal(upgrade().status, 1, 'refuse upgrade of a store with another seal');
  await sql(`COMMENT ON SCHEMA native_agents IS '${seal}'`);
  await store.end();
  const chains = [
    ['inputs', 'inputs-cold'],
    ['boundary-busy'],
    ['inputs-corrections'],
    ['boundary-policy'],
    ['mcp', 'mcp-cold'],
    ['review', 'review-killed', 'review-cold'],
    ['checks'],
    ['discovery', 'discovery-cold'],
    ['followups'],
    ['length-suspend', 'length-resume'],
    ['suspend', 'resume'],
    ['memory', 'memory-cold'],
    ['boundary-shutdown', 'interrupt', 'inspect-interrupted'],
    ['gitlab-mentions', 'gitlab-mentions-cold'],
    ['mr-digests', 'mr-digests-cold'],
    ['mr-status', 'mr-status-cold'],
    ['skills'],
    ['progress'],
  ];
  // These phases never exit: the driver kills them once their files show the
  // state to cut (a model call in flight, a suspended run). The next phase is
  // a new process on the same database.
  const killed = {
    interrupt: ['interrupted-handle.json', 'interrupted-model-barrier.json'],
    suspend: ['ready-to-terminate.json'],
    'review-killed': ['review-killed.json'],
  };
  const phaseStarted = Date.now();
  const durations = {};
  async function runPhase(phase, folder, database) {
    reserve();
    const started = Date.now();
    const out = fs.openSync(path.join(root, `${phase}.log`), 'w');
    const child = spawn(
      process.execPath,
      [
        // The mcp phases host the Code Mode worker, whose isolates need it.
        ...(phase.startsWith('mcp') ? ['--no-node-snapshot'] : []),
        path.join(root, 'vertical.mjs'),
        phase,
      ],
      {
        cwd: repo,
        env: {
          PATH: process.env.PATH,
          NATIVE_TEST_ROOT: folder,
          NATIVE_TEST_REPO: repo,
          NATIVE_TEST_PG_HOST: host,
          NATIVE_TEST_PG_PORT: port,
          NATIVE_TEST_PG_DATABASE: database,
          NATIVE_TEST_PG_PASSWORD: runtimePassword,
          NODE_COMPILE_CACHE: path.join(root, 'compile-cache'),
        },
        stdio: ['ignore', out, out],
      },
    );
    fs.closeSync(out);
    const exited = new Promise((resolve, reject) => {
      child.once('exit', (code) => resolve(code));
      child.once('error', reject);
    });
    const end = started + (killed[phase] ? 60000 : 180000);
    let ready = false;
    while (child.exitCode === null && child.signalCode === null && Date.now() < end) {
      ready = killed[phase]?.every((f) => fs.existsSync(path.join(folder, f))) ?? false;
      if (ready) break;
      await Promise.race([
        exited,
        new Promise((r) => setTimeout(r, killed[phase] ? 100 : end - Date.now()).unref()),
      ]);
    }
    child.kill('SIGKILL');
    const code = await exited;
    durations[phase] = Math.round((Date.now() - started) / 100) / 10;
    if (killed[phase] && !ready) throw new Error(`${phase} did not reach its kill point`);
    if (!killed[phase] && code !== 0) throw new Error(`${phase} failed`);
  }
  const queue = [...chains];
  const cluster = new Pool({ host, port, user: 'postgres', password, max: slots });
  let failure;
  await Promise.all(
    Array.from({ length: slots }, async () => {
      for (let chain; !failure && (chain = queue.shift());) {
        const folder = path.join(root, chain[0]);
        const database = `native_${chain[0].replaceAll('-', '_')}`;
        reportDirs.push(folder);
        try {
          fs.cpSync(
            path.join(repo, 'tests/fixtures/native-inputs'),
            path.join(folder, 'source-fixtures'),
            { recursive: true },
          );
          await cluster.query(`CREATE DATABASE ${database} TEMPLATE native_answer`);
          await cluster.query(`REVOKE ALL ON DATABASE ${database} FROM PUBLIC`);
          await cluster.query(`GRANT CONNECT ON DATABASE ${database} TO native_answer`);
          for (const phase of chain) await runPhase(phase, folder, database);
        } catch (e) {
          failure ??= e;
        }
      }
    }),
  );
  await cluster.end();
  summary.timings = {
    setup: Math.round((phaseStarted - started) / 100) / 10,
    phases: Math.round((Date.now() - phaseStarted) / 100) / 10,
    ...Object.fromEntries(
      chains.flat().flatMap((p) => (p in durations ? [[p, durations[p]]] : [])),
    ),
  };
  if (failure) throw failure;
}

// --- backup: real entrypoints inside the native-answer image -----------------

const nodeModules = ['node_modules', 'apps/agent/node_modules']
  .concat(
    fs.existsSync(path.join(repo, 'apps/admin/node_modules')) ? ['apps/admin/node_modules'] : [],
  )
  .map((p) => path.join(repo, p));

async function prepareImageRun() {
  const imageId = docker('image', 'inspect', image, '--format', '{{.Id}}').trim();
  summary.image = { name: image, id: imageId };
  docker('image', 'inspect', pgImage);
  for (const dir of ['tls', 'native', 'adapter', 'fixture']) mkdir(path.join(root, dir), 0o755);
  // Synthetic values only; the root-run fixture without DAC_OVERRIDE reads them.
  const secret = (name, value) =>
    fs.writeFileSync(path.join(root, name), value, { mode: 0o644, flag: 'wx' });
  secret('runtime-secret', randomBytes(24).toString('hex'));
  secret('restore-runtime-secret', randomBytes(24).toString('hex'));
  fs.writeFileSync(
    path.join(root, 'pg_hba.conf'),
    'local all native_answer scram-sha-256\nlocal all postgres trust\n',
    { mode: 0o644 },
  );
  run(
    'openssl',
    [
      'req',
      '-x509',
      '-newkey',
      'rsa:2048',
      '-nodes',
      '-keyout',
      path.join(root, 'tls/key.pem'),
      '-out',
      path.join(root, 'tls/cert.pem'),
      '-days',
      '2',
      '-subj',
      '/CN=gitlab.synthetic.invalid',
      '-addext',
      'subjectAltName=DNS:gitlab.synthetic.invalid,DNS:files.slack.com',
    ],
    { log: 'tls.log' },
  );
  fs.chmodSync(path.join(root, 'tls/key.pem'), 0o644);
  await bundle(
    {
      main: 'apps/agent/src/bootstrap/main.ts',
      provision: 'apps/agent/src/bootstrap/provision.ts',
      telemetry: 'apps/agent/src/bootstrap/telemetry.ts',
      'code-mode-probe': 'apps/agent/src/bootstrap/code-mode-probe.ts',
    },
    path.join(root, 'native'),
    true,
  );
  await bundle({ index: 'apps/slack/src/index.ts' }, path.join(root, 'adapter'), true);
  fs.symlinkSync(path.join(repo, 'node_modules'), path.join(root, 'adapter/node_modules'));
  linkExternals(
    await bundle(
      { vertical: 'tests/integration/mastra/native-image-vertical.ts' },
      path.join(root, 'fixture'),
      true,
    ),
  );
}

/** One fixture phase in a network-none native-answer container, with the
 * same user, capabilities and security options as the Compose service. */
function imagePhase(phase, { socket, password }) {
  reserve();
  const args = [
    'run',
    '--rm',
    '--pull=never',
    '--name',
    `${prefix}-${phase}`,
    '--label',
    label,
    '--network',
    'none',
    '--add-host',
    'model-stub:127.0.0.1',
    '--read-only',
    '--cap-drop',
    'ALL',
    '--security-opt',
    'no-new-privileges:true',
    '--memory',
    '768m',
    '--pids-limit',
    '256',
    '--tmpfs',
    '/tmp:rw,nosuid,nodev,size=128m',
    '--mount',
    `type=bind,src=${root},dst=${root}`,
    ...(phase === 'previous-reader'
      ? []
      : ['--mount', `type=bind,src=${root}/native,dst=/app/apps/agent/dist/native,readonly`]),
    '--mount',
    `type=bind,src=${root}/tls/cert.pem,dst=/etc/ssl/certs/ca-certificates.crt,readonly`,
    ...nodeModules.flatMap((dir) => ['--mount', `type=bind,src=${dir},dst=${dir},readonly`]),
    '-e',
    `NATIVE_TEST_ROOT=${root}`,
    '-e',
    `NATIVE_TEST_REPO=${repo}`,
    '-e',
    `NATIVE_TEST_PG_SOCKET=${socket}`,
    '-e',
    `NATIVE_TEST_PASSWORD_FILE=${password}`,
    '--entrypoint',
    'node',
    phase === 'previous-reader' ? `support-agent/native-answer:${previousTag}` : image,
    `${root}/fixture/vertical.mjs`,
    phase,
  ];
  run('docker', args, { log: `${phase}.log`, timeout: 300000 });
}

async function snapshot(socket) {
  const pool = new Pool({ host: socket, user: 'postgres', database: 'native_answer', max: 1 });
  try {
    const sessions = (
      await pool.query(
        "SELECT count(*)::int AS n FROM pg_stat_activity WHERE datname=current_database() AND usename='native_answer'",
      )
    ).rows[0].n;
    assert.equal(sessions, 0, 'runtime database sessions must end before backup or inspection');
    const tables = (
      await pool.query(
        "SELECT schemaname,tablename FROM pg_tables WHERE schemaname IN ('framework','native_agents') ORDER BY 1,2",
      )
    ).rows;
    const rows = {};
    for (const { schemaname, tablename } of tables) {
      const ident = `"${schemaname}"."${tablename.replaceAll('"', '""')}"`;
      const data = (
        await pool.query(
          `SELECT to_jsonb(t)::text AS v FROM ${ident} t ORDER BY to_jsonb(t)::text COLLATE "C"`,
        )
      ).rows.map((r) => r.v);
      rows[`${schemaname}.${tablename}`] = {
        count: data.length,
        sha256: createHash('sha256').update(JSON.stringify(data)).digest('hex'),
      };
    }
    const catalog = {};
    for (const [key, sql] of Object.entries({
      schemas:
        "SELECT nspname,pg_get_userbyid(nspowner) AS owner,nspacl,obj_description(oid,'pg_namespace') AS seal FROM pg_namespace WHERE nspname IN ('framework','native_agents','public') ORDER BY 1",
      relations:
        "SELECT n.nspname,c.relname,c.relkind,pg_get_userbyid(c.relowner) AS owner,c.relacl FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace WHERE n.nspname IN ('framework','native_agents') ORDER BY 1,2",
      columns:
        "SELECT n.nspname,c.relname,a.attname,format_type(a.atttypid,a.atttypmod) AS type,a.attnotnull,a.attacl,pg_get_expr(d.adbin,d.adrelid) AS default_value FROM pg_attribute a JOIN pg_class c ON c.oid=a.attrelid JOIN pg_namespace n ON n.oid=c.relnamespace LEFT JOIN pg_attrdef d ON d.adrelid=a.attrelid AND d.adnum=a.attnum WHERE n.nspname IN ('framework','native_agents') AND a.attnum>0 AND NOT a.attisdropped ORDER BY 1,2,a.attnum",
      constraints:
        "SELECT n.nspname,c.relname,k.conname,pg_get_constraintdef(k.oid) AS definition FROM pg_constraint k JOIN pg_class c ON c.oid=k.conrelid JOIN pg_namespace n ON n.oid=c.relnamespace WHERE n.nspname IN ('framework','native_agents') ORDER BY 1,2,3",
      indexes:
        "SELECT schemaname,tablename,indexname,indexdef FROM pg_indexes WHERE schemaname IN ('framework','native_agents') ORDER BY 1,2,3",
      defaults:
        'SELECT pg_get_userbyid(defaclrole) AS owner,n.nspname,defaclobjtype,defaclacl FROM pg_default_acl d LEFT JOIN pg_namespace n ON n.oid=d.defaclnamespace ORDER BY 1,2,3',
      database:
        'SELECT datname,pg_get_userbyid(datdba) AS owner,datacl FROM pg_database WHERE datname=current_database()',
      role: "SELECT rolname,rolsuper,rolinherit,rolcreaterole,rolcreatedb,rolcanlogin,rolreplication,rolbypassrls FROM pg_roles WHERE rolname='native_answer'",
    }))
      catalog[key] = (await pool.query(sql)).rows;
    return { rows, catalog };
  } finally {
    await pool.end();
  }
}

/** Code Mode across images, each from its own production install: the
 * code-mode worker image (read-only, no capabilities, an internal network
 * with no route out) refuses to start with a credential variable, then runs
 * scripts for the agent image's own transport (the code-mode-probe entry):
 * callbacks, and the concurrency cap with its refusal. */
function imageCodeMode() {
  const workerImage = `support-agent/code-mode:${tag}`;
  summary.codeModeImage = {
    name: workerImage,
    id: docker('image', 'inspect', workerImage, '--format', '{{.Id}}').trim(),
  };
  const hardened = ['--read-only', '--cap-drop', 'ALL', '--security-opt', 'no-new-privileges:true'];
  const tests = [];
  const refused = spawnSync(
    'docker',
    [
      'run',
      '--rm',
      '--pull=never',
      '--label',
      label,
      '--network',
      'none',
      ...hardened,
      '-e',
      'SERVICE_TOKEN=synthetic-refused',
      workerImage,
    ],
    { encoding: 'utf8', timeout: 60000 },
  );
  tests.push({
    name: 'code-mode-image-refuses-a-credential-variable',
    status:
      refused.status === 1 &&
      refused.stderr.includes('must not receive credentials or service settings (SERVICE_TOKEN)') &&
      !`${refused.stdout}${refused.stderr}`.includes('synthetic-refused')
        ? 'pass'
        : 'fail',
  });
  const net = `${prefix}-code-mode`;
  docker('network', 'create', '--internal', '--label', label, net);
  networks.push(net);
  const worker = `${prefix}-code-mode`;
  docker(
    'run',
    '-d',
    '--pull=never',
    '--name',
    worker,
    '--label',
    label,
    '--network',
    net,
    '--network-alias',
    'code-mode',
    ...hardened,
    '--memory',
    '1g',
    '-e',
    'CODE_MODE_MAX_CONCURRENT=2',
    workerImage,
  );
  try {
    // The probe's first health read has no retry: wait until the worker
    // answers /healthz inside its container (as the Compose health check
    // does), for at most 30 s.
    const ready = Date.now() + 30000;
    for (;;) {
      const health = spawnSync(
        'docker',
        [
          'exec',
          worker,
          'node',
          '-e',
          "fetch('http://127.0.0.1:9885/healthz').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))",
        ],
        { encoding: 'utf8', timeout: 10000 },
      );
      if (health.status === 0) break;
      if (Date.now() > ready)
        throw new Error('the code-mode worker did not answer /healthz in 30 s');
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 250);
    }
    // The probe exits 1 when its latency target fails too; that target is
    // measured on the deployment, so only its report is checked here.
    const probe = spawnSync(
      'docker',
      [
        'run',
        '--rm',
        '--pull=never',
        '--name',
        `${prefix}-code-mode-probe`,
        '--label',
        label,
        '--network',
        net,
        ...hardened,
        '--mount',
        `type=bind,src=${root}/native,dst=/app/apps/agent/dist/native,readonly`,
        '-e',
        'CODE_MODE_URL=http://code-mode:9885',
        '--entrypoint',
        'node',
        image,
        '/app/apps/agent/dist/native/code-mode-probe.mjs',
        '--callbacks',
        '20',
        '--hold-mb',
        '8',
        '--hold-ms',
        '500',
        '--expect-capacity',
        '2',
      ],
      { encoding: 'utf8', timeout: 120000 },
    );
    fs.writeFileSync(path.join(root, 'image-code-mode.log'), `${probe.stdout}${probe.stderr}`);
    const report = JSON.parse(probe.stdout);
    tests.push(
      {
        name: 'agent-image-runs-a-script-with-callbacks-in-the-worker-image',
        status: report.overhead.callbacks === 20 && !report.overhead.error ? 'pass' : 'fail',
        detail: report.overhead,
      },
      {
        name: 'worker-image-refuses-a-script-beyond-its-cap',
        status: report.concurrency.pass ? 'pass' : 'fail',
        detail: report.concurrency,
      },
    );
  } finally {
    fs.writeFileSync(
      path.join(root, 'code-mode-worker.log'),
      spawnSync('docker', ['logs', worker], { encoding: 'utf8' }).stdout ?? '',
    );
    spawnSync('docker', ['rm', '-f', worker]);
  }
  fs.writeFileSync(path.join(root, 'image-code-mode.json'), JSON.stringify({ tests }, null, 2));
  for (const test of tests) assert.equal(test.status, 'pass', `image Code Mode: ${test.name}`);
}

async function backupSuite() {
  await prepareImageRun();
  const hba = path.join(root, 'pg_hba.conf');
  const source = {
    socket: socketDir('pg-source'),
    password: path.join(root, 'runtime-secret'),
  };
  const sourcePg = `${prefix}-source-pg`;
  await startPg(sourcePg, { socket: source.socket, hba });
  for (const phase of ['provision', 'answer-only', 'backup-source']) imagePhase(phase, source);
  if (previousTag) {
    // Seed a pinned request on the migrated store before starting the previous image.
    const { answer } = JSON.parse(fs.readFileSync(path.join(root, 'backup-cases.json'), 'utf8'));
    const pin = {
      id: 'a'.repeat(24),
      slug: 'reference',
      endpointDigest: 'b'.repeat(64),
      endpointRevision: 1,
      grantGeneration: 1,
      toolCatalogHash: 'c'.repeat(64),
    };
    const maintenance = new Pool({
      host: source.socket,
      user: 'postgres',
      database: 'native_answer',
    });
    try {
      const updated = await maintenance.query(
        'UPDATE native_agents.requests SET mcp_pins=$1 WHERE run_id=$2',
        [JSON.stringify([pin]), answer.handle.runId],
      );
      assert.equal(updated.rowCount, 1);
    } finally {
      await maintenance.end();
    }
    imagePhase('previous-reader', source);
  }
  imageCodeMode();

  // Every writer has stopped with its fixture container. Snapshot, dump, recheck.
  const out = mkdir(path.join(root, 'backup'));
  const before = await snapshot(source.socket);
  fs.writeFileSync(path.join(out, 'source-before.json'), JSON.stringify(before, null, 2));
  const archive = path.join(out, 'native-answer.dump');
  const fd = fs.openSync(archive, 'wx', 0o600);
  try {
    run(
      'docker',
      [
        'exec',
        sourcePg,
        'pg_dump',
        '-h',
        '/socket',
        '-U',
        'postgres',
        '--dbname=native_answer',
        '--format=custom',
      ],
      { stdout: fd },
    );
  } finally {
    fs.closeSync(fd);
  }
  fs.writeFileSync(
    `${archive}.toc`,
    run('docker', ['exec', '-i', sourcePg, 'pg_restore', '--list'], {
      input: fs.readFileSync(archive),
    }),
  );
  assert.deepEqual(await snapshot(source.socket), before, 'source changed while dumping');
  docker('stop', sourcePg);

  // Fresh destination: new cluster, a new runtime login with a fresh secret, then restore.
  const restore = {
    socket: socketDir('pg-restore'),
    password: path.join(root, 'restore-runtime-secret'),
  };
  const restorePg = `${prefix}-restore-pg`;
  await startPg(restorePg, { socket: restore.socket, hba });
  const cluster = new Pool({
    host: restore.socket,
    user: 'postgres',
    database: 'postgres',
    max: 1,
  });
  try {
    assert.equal(
      (await cluster.query("SELECT 1 FROM pg_database WHERE datname='native_answer'")).rowCount,
      0,
    );
    const sql = (
      await cluster.query(
        "SELECT format('CREATE ROLE native_answer LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION PASSWORD %L',$1::text) AS sql",
        [fs.readFileSync(restore.password, 'utf8').trim()],
      )
    ).rows[0].sql;
    await cluster.query(sql);
  } finally {
    await cluster.end();
  }
  run(
    'docker',
    [
      'exec',
      '-i',
      restorePg,
      'pg_restore',
      '-h',
      '/socket',
      '-U',
      'postgres',
      '--dbname=postgres',
      '--create',
      '--exit-on-error',
      '--verbose',
    ],
    { input: fs.readFileSync(archive), log: 'pg-restore.log' },
  );
  const restored = await snapshot(restore.socket);
  fs.writeFileSync(
    path.join(out, 'restored-before-runtime.json'),
    JSON.stringify(restored, null, 2),
  );
  assert.deepEqual(restored, before, 'restored rows or catalog differ');
  const script = run('docker', ['exec', '-i', restorePg, 'pg_restore', '--file=-'], {
    input: fs.readFileSync(archive),
  });
  for (const file of ['runtime-secret', 'restore-runtime-secret'])
    assert(
      !script.includes(fs.readFileSync(path.join(root, file), 'utf8').trim()),
      'archive holds a credential',
    );
  assert(!/CREATE ROLE|ALTER ROLE|PASSWORD/.test(script), 'archive holds roles or passwords');

  imagePhase('backup-restore', restore);
  summary.backup = {
    archiveSha256: sha256(archive),
    tables: Object.keys(before.rows).length,
    rows: Object.values(before.rows).reduce((n, r) => n + r.count, 0),
    rowsAndCatalogEqual: true,
  };
}

// --- telemetry: maintenance entrypoint in the image, checks on the host -----

async function telemetrySuite() {
  const imageId = docker('image', 'inspect', image, '--format', '{{.Id}}').trim();
  summary.image = { name: image, id: imageId };
  const socket = socketDir('socket');
  mkdir(path.join(root, 'native'), 0o755);
  await bundle(
    { telemetry: 'apps/agent/src/bootstrap/telemetry.ts' },
    path.join(root, 'native'),
    true,
  );
  linkExternals(await bundle({ fixture: 'apps/agent/test/telemetry-postgres.ts' }, root, true), [
    'apps/agent',
    '',
  ]);
  const { host, port } = await startPg(`${prefix}-pg`, {
    tcp: true,
    socket,
    hba: path.join(repo, 'deploy/docker/native-answer-pg-hba.conf'),
  });
  const env = {
    PATH: process.env.PATH,
    NATIVE_TEST_ROOT: root,
    NATIVE_TEST_PG_SOCKET: socket,
    NATIVE_TEST_PG_HOST: host,
    NATIVE_TEST_PG_PORT: port,
  };
  const fixture = (phase) =>
    run(process.execPath, [path.join(root, 'fixture.mjs'), phase], { env, log: `${phase}.log` });
  fixture('setup');
  // The image's telemetry maintenance entrypoint over the Unix socket only.
  const maintenance = `${prefix}-maintenance`;
  docker(
    'run',
    '-d',
    '--pull=never',
    '--name',
    maintenance,
    '--label',
    label,
    '--user',
    `${process.getuid()}:${process.getgid()}`,
    '--network',
    'none',
    '--read-only',
    '--tmpfs',
    '/tmp:rw,size=4m',
    '--cap-drop',
    'ALL',
    '--security-opt',
    'no-new-privileges:true',
    '--memory',
    '192m',
    '--mount',
    `type=bind,src=${root}/native,dst=/app/apps/agent/dist/native,readonly`,
    '--mount',
    `type=bind,src=${socket},dst=/socket`,
    '--mount',
    `type=bind,src=${root}/telemetry-password,dst=/run/secrets/telemetry-password,readonly`,
    '-e',
    'NATIVE_PG_SOCKET=/socket',
    '-e',
    'NATIVE_OBSERVABILITY_PASSWORD_FILE=/run/secrets/telemetry-password',
    image,
    'telemetry',
  );
  pgs.push(maintenance);
  for (let attempt = 0; ; attempt++) {
    const state = JSON.parse(docker('inspect', '--format', '{{json .State}}', maintenance));
    if (!state.Running) throw new Error('telemetry maintenance exited; see its log');
    if (
      spawnSync('docker', ['exec', maintenance, 'test', '-f', '/tmp/telemetry-ready']).status === 0
    )
      break;
    if (attempt > 300) throw new Error('telemetry maintenance readiness timed out');
    await new Promise((r) => setTimeout(r, 100));
  }
  fixture('qualify');
  const result = JSON.parse(fs.readFileSync(path.join(root, 'result.json'), 'utf8'));
  assert.equal(result.outcome, 'pass');
  summary.telemetry = result.counts;
  records = result.checks.length;
}

// --- tools: real cli-runtime and egress images against a fake HTTPS upstream --

/** The fake upstream's host names (its network aliases and certificate names). */
const TOOLS_UPSTREAM_HOSTS = [
  'gitlab.example.com',
  'gitlab-unapproved.example.com',
  'api.atlassian.com',
  'mcp.datadoghq.eu',
  'api.cloudflare.com',
  'slack.com',
  'api.optimizely.com',
  'api.opsgenie.com',
];
/** Synthetic tool credentials of one run: random, shaped like no real token. */
let toolCredentials = null;

/** A per-run CA and a leaf certificate for `hosts` (keys in `privateDir`, certificates in `tls/`). */
function issueTls(privateDir, hosts, label) {
  const tls = mkdir(path.join(root, 'tls'), 0o755);
  const caKey = path.join(privateDir, 'ca.key');
  const ca = path.join(tls, 'ca.pem');
  const key = path.join(privateDir, 'upstream.key');
  const cert = path.join(tls, 'upstream.pem');
  run(
    'openssl',
    [
      'req',
      '-x509',
      '-newkey',
      'rsa:2048',
      '-nodes',
      '-keyout',
      caKey,
      '-out',
      ca,
      '-days',
      '2',
      '-subj',
      `/CN=Support Agent ${label} CA`,
      '-addext',
      'basicConstraints=critical,CA:TRUE',
      '-addext',
      'keyUsage=critical,keyCertSign',
    ],
    { log: 'tls-ca.log' },
  );
  run(
    'openssl',
    [
      'req',
      '-newkey',
      'rsa:2048',
      '-nodes',
      '-keyout',
      key,
      '-out',
      path.join(privateDir, 'upstream.csr'),
      '-subj',
      `/CN=Support Agent ${label} upstream`,
    ],
    { log: 'tls-csr.log' },
  );
  fs.writeFileSync(
    path.join(privateDir, 'upstream.ext'),
    `basicConstraints=CA:FALSE\nextendedKeyUsage=serverAuth\nsubjectAltName=${hosts.map((h) => `DNS:${h}`).join(',')}\n`,
  );
  run(
    'openssl',
    [
      'x509',
      '-req',
      '-in',
      path.join(privateDir, 'upstream.csr'),
      '-CA',
      ca,
      '-CAkey',
      caKey,
      '-set_serial',
      `0x${randomBytes(8).toString('hex')}`,
      '-days',
      '2',
      '-extfile',
      path.join(privateDir, 'upstream.ext'),
      '-out',
      cert,
    ],
    { log: 'tls-sign.log' },
  );
  fs.chmodSync(ca, 0o644);
  return { ca, key, cert };
}

/** Starts a container of the tools suite; secrets travel by `-e NAME` from `env`, never argv. */
function toolsContainer(name, image, { network, aliases = [], user, args = [], env = {}, opts }) {
  run(
    'docker',
    [
      'create',
      '--pull=never',
      '--name',
      name,
      '--label',
      label,
      '--network',
      network,
      ...aliases.flatMap((alias) => ['--network-alias', alias]),
      ...(user ? ['--user', user] : []),
      '--read-only',
      '--security-opt',
      'no-new-privileges:true',
      '--log-opt',
      'max-size=1m',
      ...opts,
      ...Object.keys(env).flatMap((key) => ['-e', key]),
      image,
      ...args,
    ],
    { env: { ...process.env, ...env } },
  );
  pgs.push(name);
}

async function toolsSuite() {
  const marks = [['setup', Date.now()]];
  const runtimeImage = `support-agent/cli-runtime:${tag}`;
  const egressImage = `support-agent/egress:${tag}`;
  summary.images = Object.fromEntries(
    [
      ['cliRuntime', runtimeImage],
      ['nativeAnswer', `support-agent/native-answer:${tag}`],
      ['egress', egressImage],
    ].map(([key, name]) => [
      key,
      { name, id: docker('image', 'inspect', name, '--format', '{{.Id}}').trim() },
    ]),
  );
  const user = `${process.getuid()}:${process.getgid()}`;
  const privateDir = mkdir(path.join(root, 'private'), 0o700);
  const random = () => randomBytes(18).toString('hex');
  toolCredentials = {
    gitlab: random(),
    gitlabUnapproved: random(),
    gitlabBlocked: random(),
    jira: random(),
    confluence: random(),
    datadog: random(),
    cloudflare: random(),
    // The Slack provider accepts only a bot-token shape.
    slack: `xoxb-${random()}`,
    slackAction: random(),
    optimizely: `2:${random()}`,
    opsgenie: random(),
  };
  const credentialFile = path.join(privateDir, 'credentials.json');
  fs.writeFileSync(credentialFile, JSON.stringify(toolCredentials), { mode: 0o600 });
  // The OAuth client of the MCP dummy is no tool credential: only the evidence scan knows it.
  const mcpCredentialFile = path.join(privateDir, 'mcp-client.json');
  const mcpClientCredentials = { clientId: 'example-reader', clientSecret: random() };
  Object.assign(toolCredentials, oauthClientCredentials('mcpClient', mcpClientCredentials));
  fs.writeFileSync(mcpCredentialFile, JSON.stringify(mcpClientCredentials), { mode: 0o600 });
  const runtimeToken = random();
  const adminToken = random();

  // A per-run CA and a leaf certificate for every upstream host name.
  const { ca, key, cert } = issueTls(
    privateDir,
    [...TOOLS_UPSTREAM_HOSTS, OAUTH_MCP_HOST],
    'tools suite',
  );

  mkdir(path.join(root, 'fixture'), 0o755);
  linkExternals(
    await bundle(
      {
        vertical: 'tests/integration/mastra/native-tools-vertical.ts',
        'mcp-vertical': 'tests/integration/mastra/native-mcp-vertical.ts',
        'oauth-mcp': 'tests/fixtures/oauth-mcp/main.ts',
      },
      path.join(root, 'fixture'),
      true,
    ),
    ['apps/agent', 'apps/admin', ''],
  );
  const mounts = [
    '--mount',
    `type=bind,src=${root},dst=${root}`,
    ...nodeModules.flatMap((dir) => ['--mount', `type=bind,src=${dir},dst=${dir},readonly`]),
  ];
  const fixtureEnv = { NATIVE_TEST_ROOT: root, NATIVE_TEST_CREDENTIALS: credentialFile };

  // Two internal networks: tools (agent side, CLI runtime, egress) and the
  // proxy's outbound side, where only the fake upstream answers.
  const toolsNet = `${prefix}-tools`;
  const outboundNet = `${prefix}-outbound`;
  for (const net of [toolsNet, outboundNet]) {
    docker('network', 'create', '--internal', '--label', label, net);
    networks.push(net);
  }
  const toolsSubnet = docker(
    'network',
    'inspect',
    toolsNet,
    '--format',
    '{{(index .IPAM.Config 0).Subnet}}',
  ).trim();
  summary.toolsSubnet = toolsSubnet;

  const upstream = `${prefix}-upstream`;
  toolsContainer(upstream, runtimeImage, {
    network: outboundNet,
    aliases: TOOLS_UPSTREAM_HOSTS,
    user,
    args: [`${root}/fixture/vertical.mjs`, 'upstream'],
    env: { ...fixtureEnv, NATIVE_TEST_TLS_KEY: key, NATIVE_TEST_TLS_CERT: cert },
    opts: [
      '--entrypoint',
      'node',
      '--cap-drop',
      'ALL',
      '--sysctl',
      'net.ipv4.ip_unprivileged_port_start=0',
      '--tmpfs',
      '/tmp:rw,size=8m',
      '--memory',
      '128m',
      ...mounts,
    ],
  });
  docker('start', upstream);

  // The egress proxy as Compose runs it: tools policy by source subnet.
  const egress = `${prefix}-egress`;
  toolsContainer(egress, egressImage, {
    network: toolsNet,
    aliases: ['egress-tools'],
    env: {
      SUPPORT_AGENT_TOOLS_SUBNET: toolsSubnet,
      GITLAB_HOSTS: 'gitlab.example.com',
      ATLASSIAN_SITES: 'example-test-space.atlassian.net',
      DATADOG_SITES: 'datadoghq.eu',
      CLOUDFLARE_HOSTS: 'api.cloudflare.com',
    },
    opts: ['--init', '--cap-drop', 'ALL', '--memory', '128m'],
  });
  docker('network', 'connect', outboundNet, egress);
  docker('start', egress);

  // The agent side and the synthetic settings service (alias `admin`).
  const client = `${prefix}-client`;
  toolsContainer(client, runtimeImage, {
    network: toolsNet,
    aliases: ['admin'],
    user,
    args: [`${root}/fixture/vertical.mjs`, 'client'],
    env: {
      ...fixtureEnv,
      NATIVE_TEST_RUNTIME_TOKEN: runtimeToken,
      NATIVE_TEST_ADMIN_TOKEN: adminToken,
    },
    opts: [
      '--entrypoint',
      'node',
      '--cap-drop',
      'ALL',
      '--tmpfs',
      '/tmp:rw,size=16m',
      '--memory',
      '384m',
      ...mounts,
    ],
  });

  // The CLI runtime as Compose runs it, plus the run's CA as a trusted root:
  // `cli-runtime` without CODING_PUBLISH (off), `cli-runtime-publish` with it
  // on, for the trusted GitLab writes (contract v7).
  const caInImage = '/etc/ssl/certs/support-agent-tools-suite-ca.pem';
  const runtimes = [
    [`${prefix}-cli-runtime`, 'cli-runtime', {}],
    [`${prefix}-cli-runtime-publish`, 'cli-runtime-publish', { CODING_PUBLISH: 'on' }],
  ];
  for (const [name, alias, extra] of runtimes)
    toolsContainer(name, runtimeImage, {
      network: toolsNet,
      aliases: [alias],
      env: {
        CLI_RUNTIME_PORT: '9877',
        CLI_RUNTIME_TOKEN: runtimeToken,
        ADMIN_URL: 'http://admin:9883',
        ADMIN_INTERNAL_TOKEN: adminToken,
        EGRESS_PROXY_URL: 'http://egress-tools:3128',
        // The runtime admits the unapproved host; only the proxy refuses it.
        GITLAB_HOSTS: 'gitlab.example.com,gitlab-unapproved.example.com',
        ATLASSIAN_SITES: 'example-test-space.atlassian.net',
        DATADOG_SITES: 'datadoghq.eu',
        CLOUDFLARE_HOSTS: 'api.cloudflare.com',
        NODE_EXTRA_CA_CERTS: caInImage,
        ...extra,
      },
      opts: [
        '--init',
        '--cap-drop',
        'ALL',
        '--tmpfs',
        '/tmp:rw,nosuid,nodev,size=64m',
        '--memory',
        '256m',
        '--pids-limit',
        '128',
        '--mount',
        `type=bind,src=${ca},dst=${caInImage},readonly`,
      ],
    });
  marks.push(['client', Date.now()]);
  docker('start', client);
  for (const [name] of runtimes) docker('start', name);
  const mcpClient = await startMcpDummy({
    root,
    prefix,
    label,
    tag,
    user,
    mounts,
    tls: { ca, key, cert },
    credentialFile: mcpCredentialFile,
    docker,
    toolsContainer,
    networks,
    random,
  });

  const finished = (name, log) => {
    const wait = spawnSync('docker', ['wait', name], { encoding: 'utf8', timeout: 180000 });
    fs.writeFileSync(path.join(root, log), run('docker', ['logs', name]));
    if (wait.status !== 0 || wait.stdout.trim() !== '0')
      throw new Error(`${name} exited ${wait.stdout?.trim() || wait.error || wait.stderr}`);
  };
  finished(client, 'client.out');
  marks.push(['client-credentials', Date.now()]);
  finished(mcpClient, 'mcp-client.out');

  // The proxy's own record of its decisions.
  const logOf = (container) =>
    run('docker', ['logs', container])
      .split('\n')
      .flatMap((line) => {
        try {
          return [JSON.parse(line)];
        } catch {
          return [];
        }
      });
  const decisions = logOf(egress);
  marks.push(['post', Date.now()]);
  const denied = (host) =>
    decisions.some((d) => d.event === 'denied' && d.reason === 'host' && d.host === host);
  const post = [];
  const record = (name, fn) => {
    try {
      post.push({ name, status: 'pass', detail: fn() });
    } catch (e) {
      post.push({ name, status: 'fail', detail: String(e) });
    }
  };
  record('compose-mcp-listener-and-admin-network-isolation', () =>
    verifyMcpIsolation({ repo, prefix, label, docker, toolsContainer, networks, tag, adminToken }),
  );
  record('egress-log-records-each-refused-host', () => {
    assert(denied('gitlab-unapproved.example.com'), 'no denial of the unapproved GitLab host');
    assert(denied('example.org'), 'no denial of example.org');
    assert(
      !decisions.some((d) => d.event === 'denied' && d.host === 'gitlab.example.com'),
      'the approved GitLab host was denied',
    );
    return { denied: decisions.filter((d) => d.event === 'denied').length };
  });
  fs.writeFileSync(
    path.join(root, 'post-checks.json'),
    JSON.stringify({ suite: 'tools', tests: post }, null, 2),
  );
  if (post.some((t) => t.status !== 'pass')) throw new Error('tools post-checks failed');
  marks.push(['end', Date.now()]);
  summary.timings = timingsBetween(marks);
}

// --- sandbox: the agent in sandbox mode against a sandbox container -----------

/** The pod template's 17 capabilities; nothing else. */
const SANDBOX_CAPABILITIES = [
  'AUDIT_WRITE',
  'CHOWN',
  'DAC_OVERRIDE',
  'FOWNER',
  'FSETID',
  'KILL',
  'MKNOD',
  'NET_BIND_SERVICE',
  'NET_ADMIN',
  'NET_RAW',
  'SETFCAP',
  'SETGID',
  'SETPCAP',
  'SETUID',
  'SYS_ADMIN',
  'SYS_CHROOT',
  'SYS_PTRACE',
];

/** The JSON lines of a container's log. */
function jsonLog(container) {
  return run('docker', ['logs', container])
    .split('\n')
    .flatMap((line) => {
      try {
        return [JSON.parse(line)];
      } catch {
        return [];
      }
    });
}

/** Polls a container's log until `pattern` shows up. */
async function waitForLog(container, pattern, timeoutMs) {
  const end = Date.now() + timeoutMs;
  for (;;) {
    const out = spawnSync('docker', ['logs', container], { encoding: 'utf8' });
    if (pattern.test(`${out.stdout}${out.stderr}`)) return;
    const state = docker('inspect', '--format', '{{.State.Running}}', container).trim();
    if (state !== 'true') throw new Error(`${container} stopped before it was ready`);
    if (Date.now() > end) throw new Error(`${container} not ready within ${timeoutMs} ms`);
    await new Promise((r) => setTimeout(r, 500));
  }
}

/**
 * Five containers on three internal networks: the agent (`client`: the
 * vertical in the runtime image) with PostgreSQL and the fake GitLab on
 * `agent`; the agent, the sandbox and its proxy on `sandbox`; the proxy and
 * the fake GitLab on `outbound`. The sandbox has no route but the proxy.
 * With `CODING_PUBLISH=on` the agent's own Git and API traffic leaves
 * through that proxy too, so the fake GitLab sees its pushes and writes
 * arrive from the proxy's address.
 */
async function sandboxSuite() {
  const runtimeImage = `support-agent/runtime:${tag}`;
  const sandboxImage = `support-agent/sandbox:${sandboxTag}`;
  summary.images = Object.fromEntries(
    [
      ['runtime', runtimeImage],
      ['sandbox', sandboxImage],
    ].map(([key, name]) => [
      key,
      { name, id: docker('image', 'inspect', name, '--format', '{{.Id}}').trim() },
    ]),
  );
  docker('image', 'inspect', pgImage);
  const user = `${process.getuid()}:${process.getgid()}`;
  const privateDir = mkdir(path.join(root, 'private'), 0o700);
  const random = () => randomBytes(24).toString('hex');
  // Synthetic only: the Git credential the fake GitLab admits and the daemon's token.
  toolCredentials = { git: random(), sandboxToken: random() };
  // The fake GitLab's control routes (the suite's switches); never the agent's.
  const controlToken = random();
  const { ca, key, cert } = issueTls(privateDir, ['gitlab.example.com'], 'sandbox suite');
  fs.cpSync(path.join(repo, 'tests/fixtures/repository'), path.join(root, 'fixture-repository'), {
    recursive: true,
  });
  mkdir(path.join(root, 'fixture'), 0o755);
  linkExternals(
    await bundle(
      {
        vertical: 'tests/integration/mastra/native-sandbox-vertical.ts',
        'publication-crash': 'tests/integration/mastra/publication-crash.ts',
      },
      path.join(root, 'fixture'),
      true,
    ),
    ['apps/agent', 'apps/admin', ''],
  );
  const mounts = [
    '--mount',
    `type=bind,src=${root},dst=${root}`,
    ...nodeModules.flatMap((dir) => ['--mount', `type=bind,src=${dir},dst=${dir},readonly`]),
  ];
  const net = Object.fromEntries(
    ['agent', 'sandbox', 'outbound'].map((name) => [name, `${prefix}-${name}`]),
  );
  for (const name of Object.values(net)) {
    docker('network', 'create', '--internal', '--label', label, name);
    networks.push(name);
  }
  const password = random();
  await startPg(`${prefix}-pg`, { password, network: net.agent });

  // The fake GitLab: the agent clones from it directly, the sandbox reaches it through the proxy.
  const upstream = `${prefix}-gitlab`;
  toolsContainer(upstream, runtimeImage, {
    network: net.outbound,
    aliases: ['gitlab.example.com'],
    user,
    args: [`${root}/fixture/vertical.mjs`, 'upstream'],
    env: {
      NATIVE_TEST_ROOT: root,
      NATIVE_TEST_GIT_CREDENTIAL: toolCredentials.git,
      NATIVE_TEST_TLS_KEY: key,
      NATIVE_TEST_TLS_CERT: cert,
      NATIVE_TEST_CA: ca,
      NATIVE_TEST_FIXTURE: path.join(root, 'fixture-repository'),
      NATIVE_TEST_CONTROL_TOKEN: controlToken,
    },
    opts: [
      '--entrypoint',
      'node',
      '--cap-drop',
      'ALL',
      '--sysctl',
      'net.ipv4.ip_unprivileged_port_start=0',
      '--tmpfs',
      '/tmp:rw,size=16m',
      '--memory',
      '256m',
      ...mounts,
    ],
  });
  docker('network', 'connect', '--alias', 'gitlab.example.com', net.agent, upstream);
  docker('start', upstream);

  // The sandbox's proxy: the runtime image's egress role in sandbox mode.
  const egress = `${prefix}-egress-sandbox`;
  toolsContainer(egress, runtimeImage, {
    network: net.sandbox,
    aliases: ['egress-sandbox'],
    args: ['egress'],
    env: { EGRESS_MODE: 'sandbox', EXECUTOR_EGRESS_HOSTS: 'gitlab.example.com' },
    opts: ['--init', '--cap-drop', 'ALL', '--memory', '128m'],
  });
  docker('network', 'connect', net.outbound, egress);
  docker('start', egress);

  // The sandbox as the contract test runs it under runc: the 17 capabilities,
  // not privileged, a named volume at /workspace and its .tmp at /tmp.
  const sandbox = `${prefix}-sandbox`;
  const volume = `${prefix}-workspace`;
  docker('volume', 'create', '--label', label, volume);
  volumes.push(volume);
  docker(
    'run',
    '--rm',
    '--pull=never',
    '--network',
    'none',
    '--mount',
    `type=volume,src=${volume},dst=/w`,
    '--entrypoint',
    'mkdir',
    sandboxImage,
    '-p',
    '/w/.tmp',
  );
  const appArmor = docker('info', '--format', '{{json .SecurityOptions}}').includes('apparmor');
  const proxy = 'http://egress-sandbox:3128';
  const noProxy = 'localhost,127.0.0.1,.svc,.cluster.local';
  const sandboxEnv = {
    SANDBOX_RUNC_COMPAT: '1',
    SANDBOX_TOKEN: toolCredentials.sandboxToken,
    HTTPS_PROXY: proxy,
    HTTP_PROXY: proxy,
    NO_PROXY: noProxy,
    https_proxy: proxy,
    http_proxy: proxy,
    no_proxy: noProxy,
  };
  run(
    'docker',
    [
      'create',
      '--pull=never',
      '--name',
      sandbox,
      '--label',
      label,
      '--runtime',
      'runc',
      '--cap-drop',
      'ALL',
      ...SANDBOX_CAPABILITIES.flatMap((capability) => ['--cap-add', capability]),
      ...(appArmor ? ['--security-opt', 'apparmor=unconfined'] : []),
      '--network',
      net.sandbox,
      '--network-alias',
      'sandbox',
      '--log-opt',
      'max-size=8m',
      '--mount',
      `type=volume,src=${volume},dst=/workspace`,
      '--mount',
      `type=volume,src=${volume},dst=/tmp,volume-subpath=.tmp`,
      ...Object.keys(sandboxEnv).flatMap((name) => ['-e', name]),
      sandboxImage,
    ],
    { env: { ...process.env, ...sandboxEnv } },
  );
  pgs.push(sandbox);
  docker('start', sandbox);

  // The agent: the vertical in the runtime image, trusting the run's CA for Git.
  const client = `${prefix}-client`;
  toolsContainer(client, runtimeImage, {
    network: net.agent,
    user,
    args: [`${root}/fixture/vertical.mjs`, 'client'],
    env: {
      NATIVE_TEST_ROOT: root,
      NATIVE_TEST_REPO: repo,
      NATIVE_TEST_PG_HOST: 'postgres',
      NATIVE_TEST_PG_PASSWORD: password,
      NATIVE_TEST_GIT_CREDENTIAL: toolCredentials.git,
      NATIVE_TEST_CONTROL_TOKEN: controlToken,
      // Node's fetch (the CLI runtime's REST calls) trusts the run's CA as Git does.
      NODE_EXTRA_CA_CERTS: '/etc/ssl/certs/ca-certificates.crt',
      SUPPORT_AGENT_INSTANCE: 't3-sandbox',
      SANDBOX_PROVIDER: 'static',
      SANDBOX_STATIC_URL: 'http://sandbox:8080',
      SANDBOX_STATIC_TOKEN: toolCredentials.sandboxToken,
    },
    opts: [
      '--entrypoint',
      'node',
      '--cap-drop',
      'ALL',
      '--tmpfs',
      '/tmp:rw,size=64m',
      '--memory',
      '1g',
      '--mount',
      `type=bind,src=${ca},dst=/etc/ssl/certs/ca-certificates.crt,readonly`,
      ...mounts,
    ],
  });
  docker('network', 'connect', net.sandbox, client);
  await waitForLog(upstream, /fake GitLab listening on 443/, 60000);
  docker('start', client);
  const wait = spawnSync('docker', ['wait', client], { encoding: 'utf8', timeout: 1_200_000 });
  const code = Number(wait.stdout?.trim());
  fs.writeFileSync(path.join(root, 'client.out'), run('docker', ['logs', client]));
  if (code !== 0) throw new Error(`sandbox client exited ${wait.stdout?.trim() || wait.error}`);

  // The daemon's, the proxy's and the fake GitLab's own records.
  const daemonLog = jsonLog(sandbox);
  const decisions = jsonLog(egress);
  const served = fs
    .readFileSync(path.join(root, 'gitlab-requests.jsonl'), 'utf8')
    .trim()
    .split('\n')
    .map((line) => JSON.parse(line));
  const post = [];
  const record = (name, fn) => {
    try {
      post.push({ name, status: 'pass', detail: fn() });
    } catch (e) {
      post.push({ name, status: 'fail', detail: String(e) });
    }
  };
  const evidence = JSON.parse(
    fs.readFileSync(path.join(root, 'sandbox-client-evidence.json'), 'utf8'),
  );
  // The requests with CODING_PUBLISH=off, then the publication's.
  const b2 = served.slice(0, evidence.b2Requests);
  const publication = served.slice(evidence.b2Requests);
  const addressOn = (container, network) =>
    JSON.parse(docker('inspect', '--format', '{{json .NetworkSettings.Networks}}', container))[
      network
    ]?.IPAddress;
  record('sandbox-uploaded-the-checkout-once-and-never-after-the-suspend', () => {
    const uploads = daemonLog.filter(
      (line) => line.event === 'checkout-uploaded' && line.slug === 't3__sandbox-fixture',
    );
    const firstThread = uploads.filter((line) => Date.parse(line.time) < evidence.babysitStartedAt);
    assert.equal(firstThread.length, 1, JSON.stringify(uploads));
    assert.equal(uploads.length - firstThread.length, 1, 'one upload for the second thread');
    return { firstThread: firstThread.length, totalUploads: uploads.length };
  });
  record('egress-sandbox-admitted-the-build-host-and-refused-another', () => {
    const line = (event, host) =>
      decisions.find((d) => d.event === event && d.host === host && d.port === 443);
    assert.equal(line('allowed', 'gitlab.example.com')?.list, 'build');
    assert.equal(line('denied', 'example.org')?.reason, 'host');
    return {
      allowed: decisions.filter((d) => d.event === 'allowed').length,
      denied: decisions.filter((d) => d.event === 'denied').length,
    };
  });
  record('fake-gitlab-served-authorized-reads-only-while-coding-publish-was-off', () => {
    const reads = b2.filter((entry) => entry.route === 'git');
    assert(reads.length > 0, 'no clone reached the fake GitLab');
    for (const entry of b2) {
      if (entry.route === 'git')
        assert(entry.authorized && entry.service === 'upload-pack', JSON.stringify(entry));
      if (entry.route === 'api')
        assert(entry.authorized && entry.method === 'GET', JSON.stringify(entry));
    }
    assert.equal(b2.filter((entry) => entry.route === 'push').length, 0);
    assert.equal(served.filter((entry) => entry.route === 'probe').length, 1);
    return { reads: reads.length, api: b2.filter((entry) => entry.route === 'api').length };
  });
  record(
    'publication-pushed-and-wrote-through-the-egress-proxy-with-the-credential-in-headers',
    () => {
      const proxy = addressOn(egress, net.outbound);
      assert(proxy, 'no proxy address on the outbound network');
      const pushes = publication.filter(
        (entry) => entry.service === 'receive-pack' && entry.method === 'POST',
      );
      const writes = publication.filter((entry) => entry.route === 'api' && entry.method !== 'GET');
      assert(pushes.length >= 3, JSON.stringify(pushes));
      assert(writes.length >= 3, JSON.stringify(writes));
      for (const entry of [...pushes, ...writes]) {
        assert.equal(entry.remote, proxy, JSON.stringify(entry));
        assert.equal(entry.authorized, true, JSON.stringify(entry));
        assert.equal(entry.credentialInUrl, false, JSON.stringify(entry));
      }
      // The proxy admitted the agent's own tunnels to the fake GitLab.
      const fromAgent = decisions.filter(
        (d) =>
          d.event === 'allowed' &&
          d.host === 'gitlab.example.com' &&
          evidence.addresses.includes(String(d.client)),
      );
      assert(fromAgent.length > 0, JSON.stringify(evidence.addresses));
      return { pushes: pushes.length, writes: writes.length, tunnels: fromAgent.length, proxy };
    },
  );
  record('the-gitlab-credential-never-reached-the-sandbox', () => {
    // Every file the sandbox holds outside the kernel's views; the needle
    // travels in the exec's environment, never in a file or an argument.
    const hits = run(
      'docker',
      [
        'exec',
        '-e',
        'T3_NEEDLE',
        sandbox,
        'sh',
        '-c',
        'grep -rlsF -D skip --exclude-dir=proc --exclude-dir=sys --exclude-dir=dev -e "$T3_NEEDLE" / 2>/dev/null | head -20; true',
      ],
      { env: { ...process.env, T3_NEEDLE: toolCredentials.git }, timeout: 600000 },
    ).trim();
    assert.equal(hits, '', 'files in the sandbox hold the GitLab credential');
    assert(
      !JSON.stringify(daemonLog).includes(toolCredentials.git),
      "the daemon's log holds the GitLab credential",
    );
    return { daemonLogLines: daemonLog.length };
  });
  fs.writeFileSync(
    path.join(root, 'post-checks.json'),
    JSON.stringify({ suite: 'sandbox', tests: post }, null, 2),
  );
  if (post.some((t) => t.status !== 'pass')) throw new Error('sandbox post-checks failed');
}

async function settingsSuite() {
  const password = randomBytes(32).toString('hex');
  const owner = randomBytes(32).toString('hex');
  const runtime = randomBytes(32).toString('hex');
  const { host, port } = await startPg(`${prefix}-pg`, { tcp: true, password });
  run('docker', ['exec', '-i', `${prefix}-pg`, 'psql', '-U', 'postgres', '-v', 'ON_ERROR_STOP=1'], {
    input: `CREATE ROLE settings_test_owner LOGIN PASSWORD '${owner}';
      CREATE ROLE settings_test_runtime LOGIN PASSWORD '${runtime}';`,
  });
  psql('postgres', 'CREATE DATABASE support_agent_settings_test OWNER settings_test_owner');
  psql('support_agent_settings_test', 'REVOKE CREATE ON SCHEMA public FROM PUBLIC');
  const url = (user, secret) =>
    `postgresql://${user}:${secret}@${host}:${port}/support_agent_settings_test`;
  const report = path.join(root, 'settings-vitest.json');
  let failure;
  try {
    run(
      process.execPath,
      [
        path.join(repo, 'node_modules/vitest/vitest.mjs'),
        'run',
        '--root',
        path.join(repo, 'apps/admin'),
        'test/postgres.test.ts',
        '--reporter=json',
        `--outputFile=${report}`,
      ],
      {
        env: {
          ...process.env,
          ADMIN_TEST_POSTGRES_OWNER_URL: url('settings_test_owner', owner),
          ADMIN_TEST_POSTGRES_RUNTIME_URL: url('settings_test_runtime', runtime),
        },
        log: 'settings-vitest.log',
      },
    );
  } catch (error) {
    failure = error;
  }
  const results = fs.existsSync(report) ? JSON.parse(fs.readFileSync(report, 'utf8')) : null;
  const tests = (results?.testResults ?? []).flatMap((file) =>
    file.assertionResults.map((test) => ({
      name: test.title,
      status: test.status === 'passed' ? 'pass' : test.status,
    })),
  );
  fs.writeFileSync(path.join(root, 'settings.json'), JSON.stringify({ suite, tests }, null, 2));
  if (failure) throw failure;
  if (tests.length === 0 || tests.some((test) => test.status !== 'pass'))
    throw new Error('settings suite needs every PostgreSQL test to run and pass');
}

try {
  reserve();
  if (suite === 'application') await inProcessSuite();
  else if (suite === 'backup') await backupSuite();
  else if (suite === 'tools') await toolsSuite();
  else if (suite === 'sandbox') await sandboxSuite();
  else if (suite === 'settings') await settingsSuite();
  else await telemetrySuite();
  if (suite !== 'telemetry') records = countRecords();
} catch (e) {
  failed = true;
  fs.writeFileSync(path.join(root, 'failure.txt'), String(e?.stack ?? e));
  console.error(String(e));
} finally {
  const teardownStarted = Date.now();
  // Reverse start order: clients stop before their database.
  for (const name of pgs.toReversed()) {
    try {
      const state = JSON.parse(docker('inspect', '--format', '{{json .State}}', name));
      if (state.Running && name.endsWith('-pg')) {
        const dump = run('docker', [
          'exec',
          name,
          'pg_dumpall',
          '--no-role-passwords',
          '-U',
          'postgres',
        ]);
        const compressed = gzipSync(dump);
        fs.writeFileSync(path.join(root, `${name}.sql.gz`), compressed, { mode: 0o600 });
        fs.writeFileSync(
          path.join(root, `${name}.sha256`),
          createHash('sha256').update(compressed).digest('hex') + '\n',
        );
      }
      fs.writeFileSync(path.join(root, `${name}.log`), run('docker', ['logs', name]));
      if (state.Running) docker('stop', ...(name.endsWith('-pg') ? [] : ['--time', '0']), name);
      const c = JSON.parse(docker('inspect', '--size', name))[0];
      fs.writeFileSync(
        path.join(root, `${name}.container.json`),
        JSON.stringify(
          { id: c.Id, image: c.Image, state: c.State, mounts: c.Mounts, sizeRw: c.SizeRw },
          null,
          2,
        ),
      );
    } catch (e) {
      failed = true;
      fs.appendFileSync(path.join(root, 'retention-failure.txt'), `${name}: ${e}\n`);
    }
  }
  // Networks are a scarce address pool: the stopped containers leave them,
  // and their configuration stays in each *.container.json.
  for (const net of networks)
    try {
      const attached = docker(
        'network',
        'inspect',
        net,
        '--format',
        '{{range .Containers}}{{.Name}} {{end}}',
      )
        .trim()
        .split(/\s+/)
        .filter(Boolean);
      for (const name of attached) docker('network', 'disconnect', '--force', net, name);
      docker('network', 'rm', net);
    } catch (e) {
      fs.appendFileSync(path.join(root, 'retention-failure.txt'), `network ${net}: ${e}\n`);
    }
  if (networks.length) summary.networksRemoved = networks;
  // No retained file may hold a tool credential; then the synthetic
  // credentials, the CA key and the upstream key are deleted.
  if (toolCredentials !== null) {
    const privateDir = path.join(root, 'private');
    // The MCP dummy writes the secret that its client rotates; read it also after a failure.
    const mcpClientFile = path.join(privateDir, 'mcp-client.json');
    if (fs.existsSync(mcpClientFile))
      try {
        const rotated = JSON.parse(fs.readFileSync(mcpClientFile, 'utf8'));
        Object.assign(toolCredentials, oauthClientCredentials('mcpClientRotated', rotated));
      } catch {
        failed = true;
        fs.appendFileSync(path.join(root, 'retention-failure.txt'), 'mcp-client.json unreadable\n');
      }
    const scan = credentialHits(root, toolCredentials, [privateDir]);
    const pass = scan.hits.length === 0;
    fs.writeFileSync(
      path.join(root, 'credential-scan.json'),
      JSON.stringify(
        {
          suite,
          tests: [
            {
              name: 'no-credential-in-retained-evidence',
              status: pass ? 'pass' : 'fail',
              detail: scan,
            },
          ],
        },
        null,
        2,
      ),
    );
    summary.credentialScan = { files: scan.files, hits: scan.hits.length };
    if (pass) records += failed ? 0 : 1;
    else failed = true;
    fs.rmSync(privateDir, { recursive: true, force: true });
  }
  // Root-run containers leave root-owned files; return them to the caller.
  if (image && fs.existsSync(root))
    try {
      run('docker', [
        'run',
        '--rm',
        '--pull=never',
        '--network',
        'none',
        '--mount',
        `type=bind,src=${root},dst=/run-folder`,
        '--entrypoint',
        'chown',
        image,
        '-R',
        '--no-dereference',
        `${process.getuid()}:${process.getgid()}`,
        '/run-folder',
      ]);
    } catch (e) {
      fs.appendFileSync(path.join(root, 'retention-failure.txt'), `chown: ${e}\n`);
    }
  summary.teardown = Math.round((Date.now() - teardownStarted) / 100) / 10;
  const seconds = Math.round((Date.now() - started) / 1000);
  fs.writeFileSync(
    path.join(root, 'summary.json.tmp'),
    JSON.stringify(
      {
        passed: !failed,
        suite,
        seconds,
        records,
        containers: pgs,
        volumes,
        pgImage,
        ...summary,
        retention: 'No cleanup. Containers and volumes stay stopped.',
      },
      null,
      2,
    ),
  );
  fs.renameSync(path.join(root, 'summary.json.tmp'), path.join(root, 'summary.json'));
  const parts = [...Object.entries(summary.timings ?? {}), ['teardown', summary.teardown]]
    .map(([name, value]) => `${name} ${value}`)
    .join(', ');
  console.log(
    `Native ${suite} suite ${failed ? 'FAILED' : 'passed'}: ${records} test records, ${seconds} s. Evidence: ${root}`,
  );
  console.log(`Parts in s: ${parts}`);
}
process.exitCode = failed ? 1 : 0;
