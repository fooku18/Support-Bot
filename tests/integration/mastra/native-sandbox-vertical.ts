/* eslint-disable @typescript-eslint/no-explicit-any -- synthetic wire fixture asserts real framework payloads at runtime */
/**
 * The T3 `sandbox` suite (tests/integration/run-native.mjs), run in
 * containers of the runtime image. Two roles:
 *
 * - `upstream`: the fake GitLab (`native-sandbox-gitlab.ts`) on 443 with the
 *   run's certificate, seeded from `tests/fixtures/repository` plus a second,
 *   tiny project.
 * - `client`: the agent in sandbox mode. The real agent service, its
 *   sandbox tools and the `static` provider (built from `SANDBOX_*` settings
 *   by the production factory) against a sandbox container of the sandbox
 *   image; a scripted Messages API stub plays the model, so every tool runs
 *   through the real binding exactly as a model's call would. PostgreSQL is
 *   real; the GitLab API calls go through the CLI runtime's own handler
 *   (`handleGitlab`, in process, with its own `CODING_PUBLISH`) and the real
 *   REST adapter to the fake GitLab; the clone and the push are real HTTPS Git.
 *
 * One thread. With `CODING_PUBLISH=off`: the plan run (clone, a refused
 * command, a read of the mirror, `propose_plan`; then the confirming reply
 * and the work), a run that is cancelled (the lifecycle suspends the
 * sandbox: every process stops, the volume stays), and a follow-up that
 * resumes it; no write reaches the fake GitLab. Then the same thread with
 * `CODING_PUBLISH=on`, the agent's Git and API traffic through the
 * egress proxy: a publication GitLab refuses after the push, a retry that
 * reuses the pushed commit and creates the task MR with the screenshot, a
 * follow-up that adds a commit to the same MR, a merged, closed and
 * retargeted MR that stop publication, and a second project whose MR create
 * times out: its receipt stays uncertain and nothing is published again.
 *
 * Then a second thread with `CI_FIX_MAX_ATTEMPTS=2` (C) and draft merge
 * requests against the fake GitLab as release 19.6: a publication opens a
 * draft and starts the pipeline watch; the failed pipeline's lint log starts
 * one fix run in the thread, which publishes the fix to the same MR through
 * the checked update (no `lock_version` before 19.7); the next pipeline passes, the watch marks
 * the draft ready and requests review, and ends with one report in the
 * thread and the task-completion check.
 */
import assert from 'node:assert/strict';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import {
  CliInstanceRegistry,
  gitBrokerFor,
  handleGitlab,
  initialGitlabState,
  setInstanceRegistry,
} from '../../../apps/tool-runtime/src/main.js';
import { testModel, testSelection } from '../../../apps/agent/test/model-fixture.js';
import { compileDocument } from '../../../apps/admin/src/compile.js';
import { createNativeAgentService } from '../../../apps/agent/src/application/agent-service.js';
import { SandboxRuntime } from '../../../apps/agent/src/application/bindings/sandbox-runtime.js';
import { CiWatchPoller } from '../../../apps/agent/src/application/bindings/ci-watch.js';
import { GitlabMentions } from '../../../apps/agent/src/application/bindings/gitlab-mentions.js';
import { AuthorityDenied } from '../../../apps/agent/src/application/errors.js';
import { MergeRequestStatus } from '../../../apps/agent/src/application/bindings/mr-status.js';
import { recordMergeRequest } from '../../../apps/agent/src/infrastructure/storage/merge-requests.js';
import type { CodingBinding } from '../../../apps/agent/src/application/bindings/coding.js';
import { deriveCoordinatorConfig } from '../../../apps/agent/src/application/configuration/config.js';
import { nativeInstructions } from '../../../apps/agent/src/application/instructions.js';
import { sourceAuthor } from '../../../apps/agent/src/contracts/message-author.js';
import { buildTaskKey } from '../../../apps/agent/src/contracts/task-key.js';
import { digest } from '../../../apps/agent/src/application/agent-support.js';
import { LATE_CORRECTION } from '../../../apps/agent/src/mastra/runtime/corrections.js';
import {
  readRouteHandoff,
  writeRouteHandoff,
} from '../../../apps/agent/src/domain/sandbox/route.js';
import {
  readPublicationItems,
  savePublicationItems,
  readRequirementPublication,
} from '../../../apps/agent/src/domain/publication/requirements.js';
import { crashPublishers, assertPublicationNotices } from './publication-crash.js';
import { publicationFooter } from '../../../apps/agent/src/integrations/gitlab/mr-bot-section.js';
import { interruptedPublications } from '../../../apps/agent/src/domain/publication/publication-phases.js';
import { routeEventId } from '../../../apps/agent/src/domain/sandbox/plan.js';
import { workspacePaths } from '../../../apps/agent/src/domain/sandbox/workspace-paths.js';
import { recordGitDependency } from '../../../apps/agent/src/domain/sandbox/git-dependencies.js';
import {
  createSandboxProvider,
  sandboxConfiguration,
} from '../../../apps/agent/src/bootstrap/sandbox-configuration.js';
import { DaemonClient } from '../../../apps/agent/src/infrastructure/sandbox/daemon-client.js';
import type { SandboxProvider } from '../../../apps/agent/src/infrastructure/sandbox/provider.js';
import { migrateNative } from '../../../apps/agent/src/infrastructure/storage/native-migrations.js';
import { configureOutbound } from '../../../apps/agent/src/infrastructure/outbound.js';
import {
  MENTION_REFUSALS,
  operationScopeLabel,
} from '../../../apps/agent/src/integrations/gitlab/gitlab-operations.js';
import { normalizeGitlabOutput } from '../../../apps/agent/src/integrations/gitlab/gitlab-rest-adapter.js';
import { GitlabNotSentError } from '../../../apps/agent/src/domain/publication/publish-project.js';
import { PUBLICATION_UNCONFIRMED_LINE } from '../../../apps/agent/src/domain/delivery/long-answer.js';
import {
  STOPPED_NO_ANSWER,
  transitionReply,
} from '../../../apps/agent/src/domain/delivery/replies.js';
import {
  BACKEND_FACT,
  CONTROL_HEADER,
  GITLAB_DEVELOPER,
  GITLAB_REVIEWER,
  GITLAB_USER,
  PROBE_ANSWER,
  SANDBOX_PROJECT,
  SECOND_FACT,
  SECOND_FILES,
  SECOND_PROJECT,
  STACK_FACT,
  T3_IMAGE,
  bareRepository,
  sandboxFixtureFiles,
  seedRepository,
  serveGitlab,
  type FakeControl,
  type FakeState,
} from './native-sandbox-gitlab.js';

const root = process.env.NATIVE_TEST_ROOT;
if (!root || !path.isAbsolute(root)) throw new Error('Explicit owned native fixture required');
const role = process.argv[2];
const credential = process.env.NATIVE_TEST_GIT_CREDENTIAL ?? '';
if (credential.length < 32) throw new Error('synthetic Git credential required');

const controlToken = process.env.NATIVE_TEST_CONTROL_TOKEN ?? '';
if (controlToken.length < 32) throw new Error('synthetic control token required');

if (role === 'upstream') {
  const dir = path.join(root, 'gitlab');
  const files = sandboxFixtureFiles(fs.readFileSync(process.env.NATIVE_TEST_CA!, 'utf8'));
  const seeded = {
    [SANDBOX_PROJECT.path]: seedRepository(
      dir,
      SANDBOX_PROJECT,
      process.env.NATIVE_TEST_FIXTURE!,
      files,
    ),
    [SECOND_PROJECT.path]: seedRepository(dir, SECOND_PROJECT, null, SECOND_FILES),
  };
  fs.writeFileSync(path.join(root, 'gitlab-seed.json'), JSON.stringify(seeded));
  const log = path.join(root, 'gitlab-requests.jsonl');
  serveGitlab({
    dir,
    key: fs.readFileSync(process.env.NATIVE_TEST_TLS_KEY!),
    cert: fs.readFileSync(process.env.NATIVE_TEST_TLS_CERT!),
    credential,
    controlToken,
    record: (entry) => fs.appendFileSync(log, `${JSON.stringify(entry)}\n`),
  }).listen(443, () => console.log('fake GitLab listening on 443'));
} else if (role === 'client') {
  await client();
} else throw new Error('role must be upstream or client');

async function client() {
  const SLUG = SANDBOX_PROJECT.path.split('/').join('__');
  const SLUG2 = SECOND_PROJECT.path.split('/').join('__');
  // ---- the fake GitLab's records and switches (the suite's own, not the agent's) ----
  const requestLog = path.join(root!, 'gitlab-requests.jsonl');
  /** Every request the fake GitLab recorded, in order. */
  const served = (): Array<Record<string, any>> =>
    fs.existsSync(requestLog)
      ? fs
          .readFileSync(requestLog, 'utf8')
          .split('\n')
          .filter(Boolean)
          .map((line) => JSON.parse(line))
      : [];
  const fakeCall = (method: 'GET' | 'POST', route: string, body?: unknown) =>
    new Promise<any>((resolve, reject) => {
      const req = https.request(
        `https://gitlab.example.com/-/${route}`,
        {
          method,
          headers: { [CONTROL_HEADER]: controlToken, 'content-type': 'application/json' },
          timeout: 15_000,
        },
        (res) => {
          const chunks: Buffer[] = [];
          res.on('data', (chunk: Buffer) => chunks.push(chunk));
          res.on('end', () =>
            res.statusCode === 200
              ? resolve(JSON.parse(Buffer.concat(chunks).toString('utf8')))
              : reject(new Error(`fake GitLab ${route} answered ${res.statusCode}`)),
          );
        },
      );
      req.on('error', reject);
      req.end(body === undefined ? undefined : JSON.stringify(body));
    });
  const control = (change: FakeControl): Promise<void> => fakeCall('POST', 't3-control', change);
  const fakeState = (): Promise<FakeState> => fakeCall('GET', 't3-state');
  /** Git in a bare repository of the fake GitLab (the suite's shared run folder). */
  const bare = (project: typeof SANDBOX_PROJECT | typeof SECOND_PROJECT, args: string[]) =>
    execFileSync(
      'git',
      ['--git-dir', bareRepository(path.join(root!, 'gitlab'), project), ...args],
      {
        encoding: 'utf8',
        env: {
          PATH: process.env.PATH,
          HOME: '/nonexistent',
          GIT_CONFIG_NOSYSTEM: '1',
          GIT_CONFIG_GLOBAL: '/dev/null',
          // The bare repository belongs to the fake GitLab's process.
          GIT_CONFIG_COUNT: '1',
          GIT_CONFIG_KEY_0: 'safe.directory',
          GIT_CONFIG_VALUE_0: '*',
        },
      },
    ).trim();
  const requireAgent = createRequire(
    path.join(process.env.NATIVE_TEST_REPO ?? process.cwd(), 'apps/agent/package.json'),
  );
  const { Pool } = requireAgent('pg');
  const { PostgresStore } = requireAgent('@mastra/pg');
  const pool = new Pool({
    host: process.env.NATIVE_TEST_PG_HOST,
    port: 5432,
    user: 'postgres',
    password: process.env.NATIVE_TEST_PG_PASSWORD,
    database: 'postgres',
    max: 8,
  });
  const store = new PostgresStore({ id: 'sandbox-suite', pool, schemaName: 'framework' });
  store.__setLogger({
    debug() {},
    info() {},
    warn() {},
    error() {},
    trackException() {},
    getTransports: () => new Map(),
  } as never);
  await store.init();
  await migrateNative(pool);

  const tests: Array<{ name: string; status: string; detail?: unknown }> = [];
  async function check(name: string, work: () => Promise<unknown>) {
    const started = Date.now();
    try {
      tests.push({
        name,
        status: 'pass',
        detail: { ...((await work()) ?? {}), ms: Date.now() - started },
      });
    } catch (error) {
      tests.push({
        name,
        status: 'fail',
        detail: error instanceof Error ? error.stack : String(error),
      });
    }
    fs.writeFileSync(
      path.join(root!, 'sandbox-client.json'),
      JSON.stringify({ suite: 'sandbox', tests }, null, 2),
    );
    console.log(JSON.stringify(tests.at(-1)));
    if (tests.at(-1)?.status === 'fail') throw new Error(`Qualification failed: ${name}`);
  }

  // ---- the scripted model ---------------------------------------------------
  const recorded: any[] = [];
  const toolsOf = (body: any): string[] => body.tools.map((t: any) => t.name);
  /** Every tool call the stub made, in order. */
  const emitted: Array<{ marker: string; name: string }> = [];
  let truncateHeldRequest = false;
  let heldModel: (() => void) | undefined;
  let codingStep: Promise<void> | undefined;
  let codingStepReached = false;
  let revisionStep: Promise<void> | undefined;
  let revisionStepReached = false;
  const textOf = (content: unknown): string =>
    typeof content === 'string'
      ? content
      : Array.isArray(content)
        ? content.map((p: any) => (p.type === 'text' ? p.text : '')).join('')
        : '';
  /** The run's marker: the last user text naming one. */
  const markerOf = (messages: any[]) => {
    let marker: string | undefined;
    for (const m of messages) {
      if (m.role !== 'user') continue;
      const parts = typeof m.content === 'string' ? [{ type: 'text', text: m.content }] : m.content;
      for (const p of parts)
        if (p.type === 'text')
          marker =
            [
              ...p.text.matchAll(
                /SANDBOX_T3_(PLAN|HOLD|RESUME|AFTERSTOP|PUB1|PUB2|PUB3|LEGACY|STOP|STATE|UNCERTAIN|REPLAY|BPLAN|BFOLLOW|BSTART|MPLAN|MENTION|STOPFIX|BRENEW|BREFUSE|BLOST|FIX1|HPLAN|HCODE|HFOLLOW|RROUTE|RLOST|RCANCEL|PROUTE|PCODE|ASK|OFFER|OFFER2|OFFER3|CHANGE|FOLLOWUP)\b/g,
              ),
            ].at(-1)?.[1] ?? marker;
    }
    return marker;
  };
  type Result = { text: string; error: boolean };
  /** This run's tool calls so far, with their results, in order. */
  const historyOf = (messages: any[], marker: string) => {
    const results = new Map<string, Result>();
    for (const m of messages)
      if (m.role === 'user' && Array.isArray(m.content))
        for (const p of m.content)
          if (p.type === 'tool_result')
            results.set(p.tool_use_id, { text: textOf(p.content), error: p.is_error === true });
    const calls: Array<{ id: string; name: string; result: Result | undefined }> = [];
    for (const m of messages)
      if (m.role === 'assistant' && Array.isArray(m.content))
        for (const p of m.content)
          if (p.type === 'tool_use' && p.id.startsWith(`t3${marker}-`))
            calls.push({ id: p.id, name: p.name, result: results.get(p.id) });
    return calls;
  };
  const processId = (result: Result | undefined) => {
    const id = /Started process (\S+) in/.exec(result?.text ?? '')?.[1];
    assert(id, `no process ID in ${result?.text}`);
    return id;
  };
  const fetchCommand = (url: string) =>
    `node -e "fetch('${url}').then((r) => r.text()).then((t) => console.log('GOT ' + t), (e) => console.log('DOWN ' + (e.cause?.code || e.message)))"`;
  /** The first thread's case: the repository's own tests, no base comparison. */
  const coderRoute = transitionReply('route', 'coder');
  const coderHandoff = transitionReply('plan', 'coder');
  const architectRoute = transitionReply('route', 'Architect');
  const PLAN_CASE = {
    case: 'greet(name) greets by name',
    fixture: "the repository's test suite",
    services: [],
    projects: [SANDBOX_PROJECT.path],
    expected: 'npm test passes',
    interface: 'cli',
    comparison: { applies: false, reason: 'the tests for greet(name) are new' },
  };
  /** The candidate of a case whose command is the repository's tests. */
  const candidate = (project: string, command: string) => ({
    name: 'acceptance',
    input: { phase: 'candidate', project, command },
  });
  const PLAN = [
    () => ({ name: 'clone_repository', input: { project: SANDBOX_PROJECT.path } }),
    () => ({ name: 'exec', input: { command: 'echo the gate let this through' } }),
    () => ({ name: 'mastra_workspace_read_file', input: { path: `${SLUG}/AGENTS.md` } }),
    () => ({
      name: 'propose_plan',
      input: {
        plan: {
          goal: 'Implement greet(name) in greet.js and run the tests in the sandbox.',
          acceptance: PLAN_CASE,
          changes: [
            {
              file: `${SLUG}/greet.js`,
              what: 'Greet the name, or a stranger without one.',
              symbols: [
                {
                  name: 'greet',
                  new: false,
                  search: 'greet(',
                  callers: [
                    {
                      path: `${SLUG}/test/greet.test.js`,
                      needsChange: false,
                      why: 'The tests already expect the new greeting.',
                    },
                  ],
                },
              ],
            },
          ],
          checks: [{ cwd: SLUG, command: 'npm test --silent' }],
          outOfScope: [],
          assumptions: [],
        },
      },
    }),
    () => ({ name: 'exec', input: { command: 'node --version && git status --short && ls' } }),
    () => ({
      name: 'mastra_workspace_edit_file',
      input: {
        path: `${SLUG}/greet.js`,
        old_string: "  void name;\n  return 'hi';",
        new_string: "  return name ? `Hello, ${name}!` : 'Hello, stranger!';",
      },
    }),
    () => ({
      name: 'mastra_workspace_write_file',
      input: { path: `${SLUG}/notes/t3.txt`, content: 'NOTE_FACT_t3\n' },
    }),
    () => ({ name: 'verify', input: { command: 'npm test --silent' } }),
    () => ({ name: 'exec', input: { command: 'echo MADE_FACT_t3 > made-in-sandbox.txt' } }),
    () => ({ name: 'start_process', input: { command: 'PORT=3101 node t3/backend.cjs' } }),
    (c: any[]) => ({
      name: 'wait_for_port',
      input: { port: 3101, timeoutSeconds: 60, process: processId(c[9]?.result) },
    }),
    () => ({
      name: 'start_process',
      input: { command: 'BACKEND_URL=http://127.0.0.1:3101/ node t3/caller.cjs' },
    }),
    (c: any[]) => ({
      name: 'wait_for_port',
      input: { port: 3100, timeoutSeconds: 60, process: processId(c[11]?.result) },
    }),
    () => ({ name: 'exec', input: { command: fetchCommand('http://127.0.0.1:3100/') } }),
    // The backend's log line can lag behind its open port (seen once):
    // wait until the daemon holds it, then let the model read the logs.
    async (c: any[]) => {
      const id = processId(c[9]?.result);
      for (let i = 0; i < 100; i++) {
        if ((await daemon.processStatus(id)).output.includes('backend listening')) break;
        await new Promise((resolve) => setTimeout(resolve, 100));
      }
      return { name: 'process_logs', input: { id } };
    },
    () => ({ name: 'screenshot', input: { url: 'http://127.0.0.1:3100/' } }),
    () => ({
      name: 'exec',
      input: {
        command: `CHECK_ID=t3 CHECK_IMAGE=${T3_IMAGE} bash t3/image.sh && docker image ls --format '{{.Repository}}:{{.Tag}}' ${T3_IMAGE}`,
        timeoutSeconds: 300,
      },
    }),
    () => ({ name: 'compose_up', input: { directory: 'stack' } }),
    () => ({ name: 'wait_for_port', input: { port: 3300, timeoutSeconds: 120 } }),
    () => ({ name: 'exec', input: { command: fetchCommand('http://127.0.0.1:3300/') } }),
    () => ({ name: 'compose_down', input: { directory: 'stack' } }),
    () => ({
      name: 'exec',
      input: {
        command: `docker run --rm -v "$PWD/t3:/t3:ro" -e NODE_USE_ENV_PROXY=1 -e NODE_EXTRA_CA_CERTS=/t3/ca.pem ${T3_IMAGE} node /t3/probe.cjs`,
        timeoutSeconds: 120,
      },
    }),
    (c: any[]) => ({ name: 'stop_process', input: { id: processId(c[11]?.result) } }),
  ];
  const RESUME = [
    PLAN[1]!, // Try a sandbox command before re-confirmation.
    PLAN[3]!, // Re-propose the retained plan.
    () => ({
      name: 'exec',
      input: {
        command: `cat made-in-sandbox.txt && ${fetchCommand('http://127.0.0.1:3101/')} && docker ps --format '{{.Names}}'`,
      },
    }),
  ];

  // ---- publication (CODING_PUBLISH=on) ------------------------------------------
  /** The screenshot the plan run took; it stays in `/workspace/.media` and is attached. */
  let shot = '';
  const published = (content: string) => ({
    name: 'mastra_workspace_write_file',
    input: { path: `${SLUG}/t3/published.txt`, content },
  });
  const verified = () => ({
    name: 'verify',
    input: { project: SANDBOX_PROJECT.path, command: 'npm test --silent' },
  });
  const publish = (media: boolean) => ({
    name: 'publish',
    input: {
      project: SANDBOX_PROJECT.path,
      title: 'Publish the T3 fact',
      description: 'Adds t3/published.txt; `npm test` passed in the sandbox.',
      ...(media ? { media: [shot] } : {}),
    },
  });
  /** A switch of the fake GitLab, set just before the step that meets it. */
  const switched = async <T>(change: FakeControl, step: T) => {
    await control(change);
    return step;
  };
  const tested = () => candidate(SANDBOX_PROJECT.path, 'npm test --silent');
  const localLint = () => ({ name: 'ci_job', input: { job: 'lint' } });
  const PUB1 = [
    () => published('PUBLISHED_FACT_t3 v1 \n'),
    verified,
    tested,
    localLint,
    () => publish(false),
    () => published('PUBLISHED_FACT_t3 v1\n'),
    localLint,
    () => ({ name: 'ci_job', input: { job: 'unit' } }),
    verified,
    tested,
    () => switched({ refuse: 'create_merge_request' }, publish(true)),
  ];
  const PUB2 = [() => publish(true)];
  const PUB3 = [() => published('PUBLISHED_FACT_t3 v2\n'), verified, tested, () => publish(false)];
  /** A GitLab before 19.7: an update GitLab refuses, then its retry with the same commit. */
  const LEGACY = [
    () => published('PUBLISHED_FACT_t3 v2b\n'),
    verified,
    tested,
    () => switched({ release: '19.6', refuse: 'update_merge_request' }, publish(false)),
    () => publish(false),
  ];
  const mrChange = (change: Omit<NonNullable<FakeControl['mr']>, 'projectId' | 'iid'>) => ({
    mr: { projectId: SANDBOX_PROJECT.id, iid: 1, ...change },
  });
  const STOP = [
    () => published('PUBLISHED_FACT_t3 v3\n'),
    verified,
    tested,
    () => switched(mrChange({ state: 'merged' }), publish(false)),
    () => switched(mrChange({ state: 'closed' }), publish(false)),
    () => switched(mrChange({ state: 'opened', target_branch: 'release' }), publish(false)),
  ];
  const STATE = [
    () => ({ name: 'close_merge_request', input: {} }),
    () => published('PUBLISHED_FACT_t3 v4\n'),
    verified,
    tested,
    () => publish(false),
    () => ({ name: 'reopen_merge_request', input: { project: SANDBOX_PROJECT.path } }),
    () => publish(false),
  ];
  const UNCERTAIN = [
    () => ({ name: 'clone_repository', input: { project: SECOND_PROJECT.path } }),
    () => ({
      name: 'mastra_workspace_write_file',
      input: { path: `${SLUG2}/second.txt`, content: `${SECOND_FACT}\n` },
    }),
    () => ({
      name: 'verify',
      input: { project: SECOND_PROJECT.path, command: `grep -q ${SECOND_FACT} second.txt` },
    }),
    () =>
      switched(
        { hang: 'create_merge_request' },
        {
          name: 'publish',
          input: { project: SECOND_PROJECT.path, title: 'Publish the second fact' },
        },
      ),
  ];
  const REPLAY = [
    () => ({
      name: 'publish',
      input: { project: SECOND_PROJECT.path, title: 'Publish the second fact' },
    }),
    () => publish(false),
  ];
  // ---- the pipeline watch (C): a second thread on the second project ----------------
  const babysat = (content: string) => ({
    name: 'mastra_workspace_write_file',
    input: { path: `${SLUG2}/babysit.txt`, content },
  });
  const babysitPublish = () => ({
    name: 'publish',
    input: { project: SECOND_PROJECT.path, title: 'Publish the babysit fact' },
  });
  const babysitCheck = () => ({
    name: 'verify',
    input: { project: SECOND_PROJECT.path, command: 'grep -q BABYSIT_FACT babysit.txt' },
  });
  const BABYSIT_CASE = {
    case: 'babysit.txt names the fact',
    fixture: 'the checkout',
    services: [],
    projects: [SECOND_PROJECT.path],
    expected: 'grep finds BABYSIT_FACT',
    interface: 'cli',
    comparison: { applies: false, reason: 'babysit.txt is new' },
  };
  const babysitCandidate = () => candidate(SECOND_PROJECT.path, 'grep -q BABYSIT_FACT babysit.txt');
  const BPLAN = [
    () => ({ name: 'clone_repository', input: { project: SECOND_PROJECT.path } }),
    () => ({
      name: 'propose_plan',
      input: {
        plan: {
          goal: 'Add babysit.txt and publish it.',
          acceptance: BABYSIT_CASE,
          changes: [
            {
              file: `${SLUG2}/babysit.txt`,
              what: 'Add the babysit fact.',
              symbols: [],
              noSymbolsBecause: 'A new text file without code.',
            },
          ],
          checks: [],
          outOfScope: [],
          assumptions: [],
        },
      },
    }),
    // A trailing blank: the lint job of the pipeline fails on it.
    () => babysat('BABYSIT_FACT \n'),
    babysitCheck,
    babysitCandidate,
    babysitPublish,
  ];
  /**
   * The fix run: its marker reaches the model in the failed job's log. Every
   * check declared for the checkout must pass again at the fixed tree.
   */
  const FIX1 = [
    () => ({
      name: 'ask_user',
      input: { question: 'Lint rejects the trailing blank you asked to keep. May I remove it?' },
    }),
    () => babysat('BABYSIT_FACT\n'),
    babysitCheck,
    () => ({
      name: 'verify',
      input: {
        project: SECOND_PROJECT.path,
        command: "grep -qx BABYSIT_FACT babysit.txt && ! grep -n '[[:blank:]]$' babysit.txt",
      },
    }),
    babysitCandidate,
    babysitPublish,
  ];
  /** A check no sandbox can run, next to one it can. */
  const ciOnlyChecks = [
    { cwd: SLUG2, command: 'test -f second.txt' },
    { cwd: SLUG2, command: 'composer test', ciOnly: true },
  ];
  const handoffPlan = (callers: unknown[], reply?: string) => ({
    name: 'propose_plan',
    input: {
      ...(reply === undefined ? {} : { reply }),
      plan: {
        goal: 'SANDBOX_T3_HCODE write handoff.txt',
        acceptance: { ...BABYSIT_CASE, case: 'HANDOFF_ACCEPT_t3: handoff.txt names the fact' },
        changes: [
          {
            file: `${SLUG2}/second.txt`,
            what: 'Keep the placeholder; handoff.txt is written next to it.',
            symbols: [{ name: 'the fixture title', new: false, search: 'Second fixture', callers }],
          },
        ],
        checks: ciOnlyChecks,
        outOfScope: [],
        assumptions: [],
      },
    },
  });
  const checkedHandoffPlan = () =>
    handoffPlan([
      { path: `${SLUG2}/README.md`, needsChange: false, why: 'It only names the fixture.' },
    ]);
  const unchangedPlan = (reply: string) => ({
    name: 'propose_plan',
    input: { plan: 'unchanged', reply },
  });
  const HPLAN = [
    () => ({ name: 'clone_repository', input: { project: SECOND_PROJECT.path } }),
    () => handoffPlan([]),
    () => checkedHandoffPlan(),
    async () => {
      revisionStepReached = true;
      await revisionStep;
      return unchangedPlan('HANDOFF_REPLY_t3: the diagnostic stays in stdout.');
    },
  ];
  const HCODE = [
    async () => {
      codingStepReached = true;
      await codingStep;
      return {
        name: 'exec',
        input: { command: 'echo HANDOFF_FACT_t3 > handoff.txt && cat handoff.txt' },
      };
    },
  ];
  // ---- the early route: the coding model plans, a browser case is recorded Before and After ----
  const RROUTE = [
    () => ({
      name: 'route_to_coding',
      input: {
        request: 'Make route.html in the second project show ROUTE_FACT_t3.',
        summary: 'Nothing read yet; the user wants a page, no backend change.',
      },
    }),
  ];
  /**
   * A scripted browser flow (the sandbox's Playwright, its recordVideo): it
   * opens the checkout's route.html and passes once the page shows the fact.
   * The recording stays in the checkout's scratch directory.
   */
  const ROUTE_FLOW = [
    "mkdir -p .acceptance && cat > .acceptance/flow.cjs <<'JS'",
    "const { chromium } = require('/app/node_modules/playwright-core');",
    '(async () => {',
    '  const browser = await chromium.launch();',
    '  const size = { width: 640, height: 360 };',
    "  const context = await browser.newContext({ viewport: size, recordVideo: { dir: '.acceptance/raw', size } });",
    '  const page = await context.newPage();',
    "  let text = '';",
    "  const file = process.cwd() + '/route.html';",
    "  if (require('node:fs').existsSync(file)) { await page.goto('file://' + file); text = (await page.textContent('body')) || ''; }",
    "  else await page.setContent('<p>route.html is missing</p>');",
    '  await page.waitForTimeout(1000);',
    '  const video = page.video();',
    '  await context.close();',
    "  require('node:fs').renameSync(await video.path(), '.acceptance/flow.webm');",
    '  await browser.close();',
    "  const shown = text.includes('ROUTE_FACT_t3');",
    "  console.log(shown ? 'ROUTE_SHOWN' : 'ROUTE_MISSING');",
    '  process.exit(shown ? 0 : 1);',
    '})();',
    'JS',
    'PLAYWRIGHT_BROWSERS_PATH=/ms-playwright node .acceptance/flow.cjs',
  ].join('\n');
  const ROUTE_CASE = {
    case: 'route.html shows the route fact',
    fixture: "the checkout's route.html, opened in the browser at 640x360",
    services: ['browser'],
    projects: [SECOND_PROJECT.path],
    expected: 'The page shows ROUTE_FACT_t3',
    interface: 'browser',
    comparison: { applies: true },
  };
  const routeFlow = (phase: 'baseline' | 'candidate') => ({
    name: 'acceptance',
    input: {
      phase,
      project: SECOND_PROJECT.path,
      command: ROUTE_FLOW,
      video: '.acceptance/flow.webm',
    },
  });
  const RROUTE_CODER = [
    () => ({ name: 'clone_repository', input: { project: SECOND_PROJECT.path } }),
    () => ({
      name: 'propose_plan',
      input: {
        plan: {
          goal: 'Add route.html with the route fact.',
          acceptance: ROUTE_CASE,
          changes: [
            {
              file: `${SLUG2}/route.html`,
              what: 'Show the route fact.',
              symbols: [],
              noSymbolsBecause: 'A new static page without code.',
            },
          ],
          checks: [{ cwd: SLUG2, command: 'grep -q ROUTE_FACT_t3 route.html' }],
          outOfScope: [],
          assumptions: [],
        },
      },
    }),
    () => ({ name: 'ask_user', input: { question: 'What should the page keep visible?' } }),
    () => routeFlow('baseline'),
    () => ({
      name: 'mastra_workspace_write_file',
      input: { path: `${SLUG2}/route.html`, content: '<h1>ROUTE_FACT_t3</h1>\n' },
    }),
    () => ({
      name: 'verify',
      input: { project: SECOND_PROJECT.path, command: 'grep -q ROUTE_FACT_t3 route.html' },
    }),
    () => routeFlow('candidate'),
    () => ({
      name: 'publish',
      input: {
        project: SECOND_PROJECT.path,
        title: 'Show the route fact',
        description: 'Adds route.html; the browser case passed in the sandbox.',
      },
    }),
  ];
  // ---- the planning model: route, plan on a third model, hand the plan to the coding model ----
  const PROUTE = [
    () => ({
      name: 'route_to_coding',
      input: { request: 'Write planned.txt with the planned fact.', summary: '' },
    }),
  ];
  const PROUTE_PLANNER = [
    () => ({ name: 'clone_repository', input: { project: SECOND_PROJECT.path } }),
    () => ({
      name: 'propose_plan',
      input: {
        plan: {
          goal: 'SANDBOX_T3_PCODE write planned.txt',
          deliverable: 'sandbox_only',
          acceptance: { ...BABYSIT_CASE, case: 'planned.txt names the fact' },
          changes: [
            {
              file: `${SLUG2}/planned.txt`,
              what: 'Write the planned fact.',
              symbols: [],
              noSymbolsBecause: 'A new text file without code.',
            },
          ],
          checks: [],
          outOfScope: [],
          assumptions: [],
        },
      },
    }),
  ];
  const PCODE = [
    () => ({
      name: 'exec',
      input: { command: 'echo PLANNED_FACT_t3 > planned.txt && cat planned.txt' },
    }),
    () => ({ name: 'publish', input: { title: 'Add planned.txt', project: SECOND_PROJECT.path } }),
  ];
  // ---- Create MR: an answer offers a change, and the requester's click plans it ----
  /** The offering run's answer. Only it names the started run's marker. */
  const OFFERED = `In ${SECOND_PROJECT.path}, write the planned fact to planned.txt. SANDBOX_T3_CHANGE`;
  const OFFER = [() => ({ name: 'offer_change', input: {} })];
  const mentionPlan = (checks: unknown[], reply?: string) => ({
    name: 'propose_plan',
    input: {
      ...(reply === undefined ? {} : { reply }),
      plan: {
        goal: 'Add babysit.txt and publish it.',
        acceptance: BABYSIT_CASE,
        changes: [
          {
            file: `${SLUG2}/babysit.txt`,
            what: 'Add the babysit fact.',
            symbols: [],
            noSymbolsBecause: 'A new text file without code.',
          },
        ],
        checks,
        outOfScope: [],
        assumptions: [],
      },
    },
  });
  type Step = { name: string; input: unknown };
  const scripts: Record<string, Array<(calls: any[]) => Step | Promise<Step>>> = {
    PLAN,
    RESUME,
    AFTERSTOP: RESUME,
    PUB1,
    PUB2,
    PUB3,
    LEGACY,
    STOP,
    STATE,
    UNCERTAIN,
    REPLAY,
    BPLAN,
    BFOLLOW: [babysitPublish],
    BSTART: [babysitPublish],
    // A thread on the second project only: its task merge request takes mentions.
    // A question on the open plan is answered with the next plan, a second one without
    // the plan, which is then confirmed.
    MPLAN: [
      () => ({ name: 'clone_repository', input: { project: SECOND_PROJECT.path } }),
      () => mentionPlan([]),
      () => mentionPlan(ciOnlyChecks, 'MPLAN_REPLY_t3: composer runs in CI only.'),
      () => unchangedPlan('MPLAN_UNCHANGED_t3: CI starts it on the push.'),
      () => babysat('BABYSIT_FACT\n'),
      babysitCheck,
      babysitCandidate,
      babysitPublish,
    ],
    // A GitLab mention run: one narrow change on a person's push, no plan.
    // The confirmed plan's acceptance case still holds: its candidate runs again.
    MENTION: [
      () => babysat('BABYSIT_FACT\nMENTION_FACT\n'),
      babysitCheck,
      babysitCandidate,
      babysitPublish,
    ],
    STOPFIX: [() => babysat('BABYSIT_FACT\nSTOP_MARKER\n'), ...FIX1.slice(2)],
    BRENEW: [BPLAN[1]!, babysitPublish],
    BREFUSE: [babysitPublish],
    BLOST: [babysitPublish],
    FIX1,
    HPLAN,
    HCODE,
    RROUTE,
    RROUTE_CODER,
    RLOST_CODER: [],
    RCANCEL: RROUTE,
    RCANCEL_CODER: [],
    PROUTE,
    PROUTE_PLANNER,
    PCODE,
    ASK: [],
    // One each: a marker's calls count across its thread's runs.
    OFFER,
    OFFER2: OFFER,
    OFFER3: OFFER,
    CHANGE: PROUTE_PLANNER,
    FOLLOWUP: [],
  };

  /** The marker whose closing step ends at the output limit. */
  let truncated: string | undefined;
  let failClosingStep = false;
  const failedClosingSteps: string[] = [];
  const model = http.createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(chunk as Buffer);
    const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    recorded.push(body);
    const marker = markerOf(body.messages);
    if (marker === 'HOLD' && !truncateHeldRequest) {
      // Held until the run is cancelled (the client aborts the request).
      heldModel?.();
      return;
    }
    // The coding or planning model's run of a thread has its own script where one exists.
    const role = { 'synthetic-coder': 'CODER', 'synthetic-architect': 'PLANNER' }[
      body.model as string
    ];
    const key = role && scripts[`${marker}_${role}`] ? `${marker}_${role}` : marker;
    const calls = historyOf(body.messages, key ?? 'NONE');
    if (key === 'RCANCEL' && calls.length > 0) {
      heldModel?.();
      return;
    }
    const script = scripts[key ?? ''] ?? [];
    if (failClosingStep && marker === 'PROUTE' && calls.length >= script.length) {
      // A status the transport does not retry.
      failedClosingSteps.push(body.model);
      res.writeHead(500).end();
      return;
    }
    let content: any[];
    let reason = 'tool_use';
    if (calls.length < script.length && !(marker === 'CHANGE' && marker === truncated)) {
      const next = await script[calls.length]!(calls);
      emitted.push({ marker: key!, name: next.name });
      content = [
        { type: 'tool_use', id: `t3${key}-${calls.length}`, name: next.name, input: next.input },
      ];
    } else {
      // A hand-off step (the planner's or the route's) ends without text, like
      // a staging run.
      content =
        key === 'HPLAN' || key === 'RROUTE'
          ? []
          : [{ type: 'text', text: key?.startsWith('OFFER') ? OFFERED : `SANDBOX_T3_${key}_DONE` }];
      reason = marker === 'HOLD' || marker === truncated ? 'max_tokens' : 'end_turn';
    }
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    const send = (type: string, data: object) =>
      res.write(`event: ${type}\ndata: ${JSON.stringify({ type, ...data })}\n\n`);
    send('message_start', {
      message: {
        id: `msg_t3_${recorded.length}`,
        type: 'message',
        role: 'assistant',
        model: 'synthetic',
        content: [],
        stop_reason: null,
        usage: { input_tokens: 13, output_tokens: 0 },
      },
    });
    content.forEach((part, index) => {
      send('content_block_start', {
        index,
        content_block: part.type === 'text' ? { type: 'text', text: '' } : { ...part, input: {} },
      });
      send('content_block_delta', {
        index,
        delta:
          part.type === 'text'
            ? { type: 'text_delta', text: part.text }
            : { type: 'input_json_delta', partial_json: JSON.stringify(part.input) },
      });
      send('content_block_stop', { index });
    });
    send('message_delta', {
      delta: { stop_reason: reason, stop_sequence: null },
      usage: { output_tokens: 7 },
    });
    send('message_stop', {});
    res.end();
  });
  await new Promise<void>((resolve) => model.listen(0, '127.0.0.1', resolve));
  const modelPort = (model.address() as net.AddressInfo).port;

  // ---- the agent in sandbox mode ---------------------------------------------
  const TEAM = 'TSANDBOX';
  const CHANNEL = 'CSANDBOX';
  const INSTANCE = 'ti_4242000000000001';
  let codingModelKey: string | null = null;
  let planningModelKey: string | null = null;
  const configuration = async () =>
    deriveCoordinatorConfig(
      compileDocument(1, {
        installations: [
          {
            teamId: TEAM,
            teamName: 'Synthetic',
            botUserId: 'UBOT',
            botId: 'BBOT',
            trustedBotSenders: [{ botId: 'BALERTS', channelIds: [CHANNEL] }],
          },
        ],
        channels: [{ teamId: TEAM, channelId: CHANNEL, enabled: true }],
        toolInstances: [
          {
            id: INSTANCE,
            teamId: TEAM,
            kind: 'gitlab',
            label: 'Synthetic GitLab',
            status: 'enabled',
            credentialVersion: 1,
            host: 'gitlab.example.com',
            settings: {},
            hasCredential: true,
          },
        ],
        toolStatuses: [
          {
            instanceId: INSTANCE,
            state: 'ready',
            detail: 'synthetic',
            credentialVersion: 1,
            reporter: 'fixture',
            toolsCount: 24,
            reportedAt: Date.now(),
          },
        ],
        channelTools: [{ teamId: TEAM, channelId: CHANNEL, kind: 'gitlab', instanceId: INSTANCE }],
        codingModelAssignments: codingModelKey
          ? [{ teamId: TEAM, channelId: null, modelKey: codingModelKey }]
          : [],
        planningModelAssignments: planningModelKey
          ? [{ teamId: TEAM, channelId: null, modelKey: planningModelKey }]
          : [],
      } as never),
      {
        modelPolicy: {
          defaultKey: 'test',
          models: [
            { ...testSelection('test', 'synthetic'), maxOutputTokens: 700 },
            testSelection('coder', 'synthetic-coder'),
            { ...testSelection('architect', 'synthetic-architect'), label: 'Architect' },
          ],
        },
        admission: { global: 5, perThread: 1 },
        execution: { maxInferenceInvocations: 1 },
      },
    );
  const logs: string[] = [];
  const log = {
    info: (m: string) => logs.push(`info ${m}`),
    warn: (m: string) => logs.push(`warn ${m}`),
    error: (m: string) => logs.push(`error ${m}`),
  };
  // The production factory from the `SANDBOX_*` settings; the wrapper only counts calls.
  const config = sandboxConfiguration(process.env);
  assert.equal(config.provider, 'static');
  const providerCalls: string[] = [];
  const counted = (provider: SandboxProvider): SandboxProvider =>
    new Proxy(provider, {
      get(target, property, receiver) {
        const value = Reflect.get(target, property, receiver);
        if (typeof value !== 'function') return value;
        return (...args: unknown[]) => {
          providerCalls.push(String(property));
          return value.apply(target, args);
        };
      },
    });
  const sandbox = new SandboxRuntime({
    provider: () =>
      counted(createSandboxProvider(config, { storageDir: path.join(root!, 'coding-store'), log })),
    commandTimeoutMs: config.limits.commandTimeoutMs,
    log,
  });
  await sandbox.start();
  assert.equal(sandbox.unavailable(), null, 'the static sandbox lifecycle is ready');
  const storageDir = path.join(root!, 'coding-store');
  /**
   * The CLI runtime's GitLab side in process: its registry with the
   * instance's credential and its own `CODING_PUBLISH`, as the deployment
   * sets it on the agent and the CLI runtime alike.
   */
  let runtimeRegistry: CliInstanceRegistry | undefined;
  const installRuntime = (codingPublish: boolean) => {
    const registry = new CliInstanceRegistry({
      admitted: {
        gitlab: new Set(['gitlab.example.com']),
        atlassian: new Set(),
        datadog: new Set(),
        cloudflare: new Set(),
      },
      codingPublish,
    });
    registry.install({
      instance: {
        id: INSTANCE,
        teamId: TEAM,
        kind: 'gitlab',
        label: 'Synthetic GitLab',
        host: 'gitlab.example.com',
        settings: {},
        credentialVersion: 1,
        hasCredential: true,
      },
      unusable: null,
      gitlab: {
        credential,
        state: {
          ...initialGitlabState('gitlab.example.com'),
          ready: true,
          status: 'ready',
          detail: 'synthetic',
        },
      },
    });
    setInstanceRegistry(registry);
    runtimeRegistry = registry;
  };
  installRuntime(false);
  /**
   * The CLI runtime's Git broker in process, over the same registry: the
   * agent's Git (clone, bundle, fetch, push) goes only through it and never
   * holds the credential. Its upstream requests leave as the runtime's do
   * (directly, then through the egress proxy once publication is on).
   */
  const runtimeToken = randomBytes(24).toString('hex');
  const brokerLog: string[] = [];
  const gitBroker = gitBrokerFor(() => runtimeRegistry!, {
    token: () => runtimeToken,
    log: (line) => brokerLog.push(line),
  });
  const brokerServer = http.createServer((req, res) => void gitBroker.handle(req, res));
  brokerServer.requestTimeout = 0;
  await new Promise<void>((resolve) => brokerServer.listen(0, '127.0.0.1', resolve));
  brokerServer.unref();
  const brokerUrl = `http://127.0.0.1:${(brokerServer.address() as net.AddressInfo).port}`;
  const gitlabCalls: string[] = [];
  /** The typed GitLab call of `nativeCoding` (bindings/coding.ts) without its HTTP hop. */
  let beforeCommit: (() => Promise<void>) | undefined;
  const trustedGitlab = async (operation: any) => {
    if (operation.kind === 'get_current_user') await beforeCommit?.();
    gitlabCalls.push(operation.kind);
    const response = await handleGitlab({
      instanceId: INSTANCE,
      teamId: TEAM,
      credentialVersion: 1,
      operation: operation.kind,
      operationArgs: operation,
      // The deployment allows 30 s; 10 s keeps the timed-out create short.
      timeoutMs: 10_000,
      maxOutputBytes: 200_000,
    });
    if (response.status === 'not_run') throw new GitlabNotSentError('GitLab operation refused');
    if (response.truncated) throw new Error('GitLab evidence incomplete');
    return normalizeGitlabOutput({
      operation: operation.kind,
      project: operationScopeLabel(operation),
      status: response.status,
      httpStatus: response.httpStatus,
      output: response.output.replaceAll(credential, '[redacted]'),
      error: response.error,
      ...('page' in operation ? { page: operation.page } : {}),
      ...('per_page' in operation ? { per_page: operation.per_page } : {}),
      ...(operation.kind === 'search' ? { scope: operation.scope } : {}),
      textMeta: response.textMeta,
    });
  };
  const coding: CodingBinding = {
    version: 'sandbox-2',
    publish: false,
    storageDir,
    sandbox,
    async prepare({ authorize }) {
      await authorize();
      return {
        storageDir,
        gitlabHost: 'gitlab.example.com',
        gitBroker: {
          url: brokerUrl,
          token: runtimeToken,
          instanceId: INSTANCE,
          teamId: TEAM,
          credentialVersion: 1,
        },
        gitlabAssignment: { teamId: 'TTEAM', channelId: 'CCHAN', instanceId: 'ti_1' },
        redact: (text: string) =>
          text.replaceAll(credential, '[redacted]').replaceAll(runtimeToken, '[redacted]'),
        log,
        gitlab: trustedGitlab,
      };
    },
  };
  const unavailable = async () => {
    throw new Error('Unavailable scoped service');
  };
  const limits = {
    outputCaps: { answer: 256, plan: 512, sandbox: 768, review: 384 },
    outputTokens: 256,
    maxSteps: 80,
    timeoutMs: 3_600_000,
  };
  const statusEvents: Array<{
    runId: string;
    rootTs: string;
    text: string;
    checklist?: { steps: Array<{ title: string; status: string }> };
    editOnly: boolean;
  }> = [];
  const agentService = (
    binding: CodingBinding,
    extra: Partial<Parameters<typeof createNativeAgentService>[0]> = {},
  ) =>
    createNativeAgentService({
      status: async (payload) => {
        statusEvents.push({
          runId: payload.runId,
          rootTs: payload.rootTs,
          text: payload.text,
          ...(payload.checklist ? { checklist: payload.checklist } : {}),
          editOnly: payload.editOnly,
        });
      },
      ...extra,
      pool,
      log,
      storage: store,
      configuration,
      bindModel: (selection) =>
        testModel(`http://127.0.0.1:${modelPort}`, randomBytes(12).toString('hex'), selection),
      get instructions() {
        return `${nativeInstructions(limits, { coding: 'sandbox', publish: binding.publish })}${releaseText}`;
      },
      coding: binding,
      channelInstructions: async () => 'TRUSTED_CHANNEL_T3.',
      services: async () => ({
        unavailable: [],
        enabled: new Set(),
        catalog: { gitlab: false, slackSearch: false },
        services: {
          gitlab: unavailable,
          atlassian: unavailable,
          datadog: unavailable,
          datadogDescribe: unavailable,
          cloudflareGet: unavailable,
          cloudflareGraphql: unavailable,
          slackGetUser: unavailable,
          slackLookupUserByEmail: unavailable,
          slackSearchMessages: unavailable,
        },
      }),
      limits,
    });
  /** Built-in instructions only a later release has. */
  let releaseText = '';
  const heldRequest = 'SANDBOX_T3_HOLD wait here';
  let service = agentService(coding, { requestText: async () => heldRequest });

  const baseTs = String(Math.floor(Date.now() / 1000));
  const rootTs = `${baseTs}.100001`;
  const input = (text: string, micros: string) => ({
    installationId: 'UBOT',
    teamId: TEAM,
    channelId: CHANNEL,
    rootTs,
    messageTs: `${baseTs}.${micros}`,
    userId: 'UOWNER',
    eventId: `Ev${micros}-${baseTs}`,
    text,
    canonicalText: text,
    authorBotId: null,
  });
  const daemon = new DaemonClient(config.url, config.token, { pollMs: 200 });
  const workspaceDir = () => {
    const ids = fs
      .readdirSync(path.join(storageDir, 'workspaces'))
      .filter((n) => !n.startsWith('.'));
    assert.equal(ids.length, 1, JSON.stringify(ids));
    return path.join(storageDir, 'workspaces', ids[0]!);
  };
  /** Each call of a run's script with its result, from the last model request of that run. */
  const callsOf = (marker: string) => {
    // A `_CODER` or `_PLANNER` script is that model's run of its marker's thread.
    const role = /_(CODER|PLANNER)$/.exec(marker)?.[1];
    const base = marker.replace(/_(CODER|PLANNER)$/, '');
    const model = { CODER: 'synthetic-coder', PLANNER: 'synthetic-architect' }[role ?? ''];
    const roles = !!(scripts[`${base}_CODER`] || scripts[`${base}_PLANNER`]);
    const body = [...recorded]
      .reverse()
      .find((b) => markerOf(b.messages) === base && (!roles || b.model === (model ?? 'synthetic')));
    return historyOf(body.messages, marker);
  };
  const resultOf = (marker: string, index: number) => {
    const call = callsOf(marker)[index];
    assert(call?.result, `no result for ${marker} step ${index}`);
    return call.result;
  };
  const codingReceipts = async (runId: string) =>
    (
      await pool.query(
        "SELECT action FROM native_agents.actions WHERE run_id=$1 AND action LIKE 'coding:%'",
        [runId],
      )
    ).rows.map((row: { action: string }) => row.action.split(':')[1]);

  let plan: any;
  await check('plan-gate-before-confirmation-nothing-reaches-the-sandbox', async () => {
    const started = await service.start(input('SANDBOX_T3_PLAN fix greet and test it', '100001'));
    plan = await service.result(started.runId, 'UOWNER', started.owner);
    assert(plan.suspended?.toolCallId, JSON.stringify(plan));
    assert(recorded.length && recorded.every((r) => r.max_tokens === 512));
    // The last call (propose_plan) suspended the run, so no request carries its result.
    assert.deepEqual(
      emitted.map((c) => c.name),
      ['clone_repository', 'exec', 'mastra_workspace_read_file', 'propose_plan'],
    );
    const calls = callsOf('PLAN');
    // The clone went into the mirror only; the command was refused; the read read the mirror.
    assert.match(calls[0]!.result!.text, /cloned|t3__sandbox-fixture/);
    assert.equal(calls[1]!.result!.error, true, JSON.stringify(calls[1]));
    assert.match(calls[1]!.result!.text, /plan is not confirmed/);
    assert.match(calls[2]!.result!.text, /Fixture repository instructions/);
    // The lifecycle's start pass (reconcile) and sweeps are not the run's.
    assert.deepEqual(
      providerCalls.filter((call) => !['reconcile', 'sweep', 'kind'].includes(call)),
      [],
      'no acquire, lease, suspend or close before the confirmation',
    );
    const report = await daemon.workspace();
    assert.deepEqual(report.checkouts, {}, 'the sandbox holds no checkout');
    assert(fs.existsSync(path.join(workspaceDir(), 'checkouts', SLUG, 'greet.js')), 'mirror clone');
    assert(!fs.existsSync(path.join(workspaceDir(), 'plan.json')), 'no confirmation yet');
    assert.deepEqual(
      statusEvents.filter((s) => s.runId === started.runId && s.checklist !== undefined),
      [],
      'no coding checklist before plan confirmation',
    );
    return { runId: started.runId, question: plan.suspended.toolCallId };
  });

  await check('a-confirming-thread-reply-opens-the-sandbox-and-every-tool-works', async () => {
    const before = recorded.length;
    await service.resume(
      plan.runId,
      'UOWNER',
      plan.owner,
      plan.suspended.toolCallId,
      'Confirm plan',
      'reply',
    );
    const done: any = await service.result(plan.runId, 'UOWNER', plan.owner);
    assert.equal(done.uncertain, false, JSON.stringify(done));
    assert.equal(done.text, 'SANDBOX_T3_PLAN_DONE', JSON.stringify(done));
    assert(recorded.length > before && recorded.slice(before).every((r) => r.max_tokens === 700));
    const confirmation = JSON.parse(
      fs.readFileSync(path.join(workspaceDir(), 'plan.json'), 'utf8'),
    );
    assert.equal(confirmation.via, 'reply');
    assert.equal(confirmation.confirmedBy, 'UOWNER');
    const calls = callsOf('PLAN');
    assert.equal(calls.length, PLAN.length, JSON.stringify(calls.map((c) => c.name)));
    const failed = calls.slice(3).filter((c) => c.result?.error);
    assert.deepEqual(failed, [], 'no tool failed after the confirmation');
    assert.match(resultOf('PLAN', 3).text, /confirmed the plan/);
    assert(
      providerCalls.includes('lease') || providerCalls.includes('acquire'),
      JSON.stringify(providerCalls),
    );
    const singleModelChecklists = statusEvents.filter(
      (s) => s.runId === plan.runId && s.checklist !== undefined,
    );
    assert(
      singleModelChecklists.length > 0,
      'single-model confirmation seeds the deterministic coding checklist',
    );
    assert(
      singleModelChecklists.some((s) =>
        s.checklist!.steps.some((step) => step.title.startsWith('Implement changes')),
      ),
      JSON.stringify(singleModelChecklists),
    );
    return { runId: plan.runId, steps: calls.length, providerCalls: [...new Set(providerCalls)] };
  });

  await check('clone-upload-and-exec-in-the-sandbox', async () => {
    const text = resultOf('PLAN', 4).text;
    assert.match(text, /The command succeeded/);
    assert.match(text, /v26\./);
    assert.match(text, /greet\.js/);
    const report = await daemon.workspace();
    assert.deepEqual(Object.keys(report.checkouts), [SLUG], 'the clone was uploaded');
    return { node: /v26\.\S+/.exec(text)?.[0] };
  });

  await check('edit-write-and-verify-record-against-the-tree', async () => {
    assert.equal(resultOf('PLAN', 5).error, false);
    assert.equal(resultOf('PLAN', 6).error, false);
    const verified = resultOf('PLAN', 7).text;
    assert.match(verified, /The check succeeded/, verified);
    const records = JSON.parse(
      fs.readFileSync(path.join(workspaceDir(), 'checkouts.json'), 'utf8'),
    ).checkouts;
    const record = records.find((c: any) => c.slug === SLUG);
    assert(record?.verifications?.length >= 1, JSON.stringify(record));
    assert(JSON.stringify(record.verifications).includes('npm test --silent'));
    return { verifications: record.verifications.length };
  });

  await check('mirror-holds-the-sandbox-edits-and-command-output', async () => {
    const mirror = path.join(workspaceDir(), 'checkouts', SLUG);
    assert.match(fs.readFileSync(path.join(mirror, 'greet.js'), 'utf8'), /Hello, \$\{name\}!/);
    assert.equal(fs.readFileSync(path.join(mirror, 'notes/t3.txt'), 'utf8'), 'NOTE_FACT_t3\n');
    assert.equal(
      fs.readFileSync(path.join(mirror, 'made-in-sandbox.txt'), 'utf8'),
      'MADE_FACT_t3\n',
    );
    return {};
  });

  await check(
    'two-apps-on-one-default-port-moved-by-their-env-reach-the-intended-backend',
    async () => {
      assert.match(resultOf('PLAN', 10).text, /Port 3101 is open/);
      assert.match(resultOf('PLAN', 12).text, /Port 3100 is open/);
      const answer = resultOf('PLAN', 13).text;
      assert.match(
        answer,
        new RegExp(
          `GOT .*caller on 3100.*"service":"backend","port":3101,"fact":"${BACKEND_FACT}"`,
        ),
      );
      assert.match(resultOf('PLAN', 14).text, /running[\s\S]*backend listening on 3101/);
      return {};
    },
  );

  await check('screenshot-of-the-callers-page', async () => {
    const text = resultOf('PLAN', 15).text;
    assert.match(
      text,
      /Screenshot of http:\/\/127\.0\.0\.1:3100\/ \(\S+ in \/workspace\/\.media\)/,
    );
    const name = /\((\S+) in \/workspace\/\.media\)/.exec(text)![1]!;
    shot = name;
    const png = await daemon.media(name);
    assert.equal(png.contentType, 'image/png');
    assert(png.content.subarray(0, 8).equals(Buffer.from('89504e470d0a1a0a', 'hex')), 'a PNG');
    return { name, bytes: png.content.length };
  });

  await check('a-tiny-compose-stack-up-reached-and-down', async () => {
    assert.match(resultOf('PLAN', 16).text, new RegExp(T3_IMAGE.replace('/', '\\/')));
    const up = resultOf('PLAN', 17).text;
    assert.match(up, /docker compose up \(project \S+\) succeeded/, up);
    // Stored by the daemon outside the checkout, and shown to the model.
    assert.match(
      up,
      /Override \/workspace\/\.sandbox\/compose-overrides\/\S+\.yml \(generated;/,
      up,
    );
    assert.match(resultOf('PLAN', 18).text, /Port 3300 is open/);
    assert.match(resultOf('PLAN', 19).text, new RegExp(`GOT web saw .*${STACK_FACT}`));
    assert.match(resultOf('PLAN', 20).text, /docker compose down \(project \S+\) succeeded/);
    return {};
  });

  await check(
    'a-plain-docker-run-through-the-shim-reaches-the-proxy-and-only-allowed-hosts',
    async () => {
      const text = resultOf('PLAN', 21).text;
      assert.match(text, /container proxy set/, text);
      assert.match(
        text,
        new RegExp(`https://gitlab\\.example\\.com/-/t3-probe 200 ${PROBE_ANSWER}`),
        text,
      );
      assert.match(text, /https:\/\/example\.org\/ failed/, text);
      assert.match(resultOf('PLAN', 22).text, /killed by SIGTERM|exited/);
      return {};
    },
  );

  await check('the-run-records-its-sandbox-calls-as-receipts', async () => {
    const receipts = await codingReceipts(plan.runId);
    for (const tool of [
      'clone_repository',
      'exec',
      'verify',
      'start_process',
      'compose_up',
      'screenshot',
      'mastra_workspace_edit_file',
    ])
      assert(receipts.includes(tool), `${tool} missing from ${JSON.stringify(receipts)}`);
    const inspected: any = await service.inspect(plan.runId, 'UOWNER', plan.owner);
    assert(inspected.coding.some((c: any) => c.tool === 'verify'));
    return { receipts: receipts.length };
  });

  let suspendedAt = 0;
  await check(
    'a-cancel-suspends-the-static-sandbox-every-process-stops-the-volume-stays',
    async () => {
      truncateHeldRequest = true;
      const before = recorded.length;
      let stopped = await service.start(input(heldRequest, '100002'));
      const control = (command: string, micros: string) => ({
        ...input(command, micros),
        messageTs: ((Date.now() + 10) / 1000).toFixed(6),
      });
      for (const [command, micros] of [
        ['continue', '100022'],
        ['<@UBOT> retry', '100023'],
      ] as const) {
        const ended: any = await service.result(stopped.runId, 'UOWNER', stopped.owner);
        assert.equal(ended.cause, 'length');
        stopped =
          command === 'continue'
            ? await service.resumeStop(control(command, micros))
            : await service.start(control(command, micros));
      }
      const ended: any = await service.result(stopped.runId, 'UOWNER', stopped.owner);
      assert.equal(ended.cause, 'length');
      truncateHeldRequest = false;
      const held = new Promise<void>((resolve) => (heldModel = resolve));
      const started = await service.resumeStop(control('continue', '100024'), stopped.runId);
      await held;
      assert(
        recorded.slice(before).every((request) => request.max_tokens === 700),
        'length stops, text retries and Resume kept the confirmed sandbox budget',
      );
      await service.cancel(started.runId, 'UOWNER', started.owner);
      const deadline = Date.now() + 120_000;
      while (!logs.some((l) => l.includes('static sandbox suspended'))) {
        assert(Date.now() < deadline, `no suspend: ${logs.slice(-5).join(' | ')}`);
        await new Promise((resolve) => setTimeout(resolve, 200));
      }
      suspendedAt = Date.now();
      const line = logs.find((l) => l.includes('static sandbox suspended'))!;
      // The backend from the plan run was still running; Compose was already down.
      assert.match(line, /processes=1 containers=0/, line);
      const backend = processId(resultOf('PLAN', 9));
      assert.equal((await daemon.processStatus(backend)).running, false);
      const report = await daemon.workspace();
      assert.deepEqual(Object.keys(report.checkouts), [SLUG], 'the checkout stays');
      return { line, runId: started.runId };
    },
  );

  const reconfirm = async (marker: string, micros: string) => {
    const calls = providerCalls.length;
    const before = recorded.length;
    const started = await service.start(input(`SANDBOX_T3_${marker} lets try again`, micros));
    await service.result(started.runId, 'UOWNER', started.owner);
    const asked = await service.inspect(started.runId, 'UOWNER', started.owner);
    assert.equal(asked.suspended?.tool, 'propose_plan', JSON.stringify(asked.suspended));
    assert.deepEqual(asked.suspended.options, ['Confirm plan', 'Change it']);
    assert.match(asked.suspended.question, /Implement greet/);
    assert.match(JSON.stringify(recorded.slice(before)), /The previous coding task was cancelled/);
    const retained = JSON.parse(fs.readFileSync(path.join(workspaceDir(), 'plan.json'), 'utf8'));
    assert(
      recorded
        .slice(before)
        .some((body) =>
          body.messages.some(
            (message: any) =>
              message.role === 'user' &&
              textOf(message.content).includes(JSON.stringify(retained.plan)),
          ),
        ),
      'the new run sees the retained plan content',
    );
    assert.match(resultOf(marker, 0).text, /plan is not confirmed/);
    assert(!providerCalls.slice(calls).some((call) => ['lease', 'acquire'].includes(call)));
    await service.resume(
      started.runId,
      'UOWNER',
      started.owner,
      asked.suspended.toolCallId,
      'Confirm plan',
      'button',
    );
    return started;
  };
  await check('a-cancelled-resume-requires-confirmation-and-keeps-the-sandbox', async () => {
    const started = await reconfirm('RESUME', '100003');
    const done: any = await service.result(started.runId, 'UOWNER', started.owner);
    assert.equal(done.text, 'SANDBOX_T3_RESUME_DONE', JSON.stringify(done));
    const text = resultOf('RESUME', 2).text;
    assert.match(text, /^The sandbox was resumed/, text);
    assert.match(text, /MADE_FACT_t3/);
    assert.match(text, /DOWN ECONNREFUSED/, 'the backend did not survive the suspend');
    const ready = logs.filter((l) => l.includes('sandbox ready'));
    assert.match(ready.at(-1) ?? '', /resumed=true .*uploaded=0\/1/, ready.join(' | '));
    return { suspendedAt, ready: ready.at(-1) };
  });

  await check('requester-stop-also-requires-confirmation-before-a-sandbox-command', async () => {
    const held = new Promise<void>((resolve) => (heldModel = resolve));
    const started = await service.start(input(heldRequest, '100025'));
    await held;
    await service.stopThread(input('stop', '100026'));
    await service.result(started.runId, 'UOWNER', started.owner).catch(() => undefined);
    const next = await reconfirm('AFTERSTOP', '100027');
    await service.result(next.runId, 'UOWNER', next.owner);
    assert.match(resultOf('AFTERSTOP', 2).text, /MADE_FACT_t3/);
    return { cancelled: started.runId, reconfirmed: next.runId };
  });

  // ---- CODING_PUBLISH=off: the sandbox runs wrote nothing to GitLab --------------
  /** Requests the fake GitLab served before publication was switched on. */
  let b2Requests = 0;
  await check('with-coding-publish-off-no-write-reaches-the-fake-gitlab', async () => {
    const before = served();
    const writes = before.filter(
      (e) => (e.route === 'api' && e.method !== 'GET') || e.service === 'receive-pack',
    );
    assert.deepEqual(writes, [], 'B2 wrote to GitLab');
    assert(
      before.some((e) => e.route === 'api' && e.operation === 'get_project' && e.authorized),
      'the clone read the project through the CLI runtime',
    );
    // The CLI runtime itself refuses a write before any upstream call.
    const refused = await handleGitlab({
      instanceId: INSTANCE,
      teamId: TEAM,
      credentialVersion: 1,
      operation: 'create_merge_request',
      operationArgs: {
        kind: 'create_merge_request',
        project: String(SANDBOX_PROJECT.id),
        source_branch: 'support-agent/0000000000000000',
        target_branch: SANDBOX_PROJECT.branch,
        title: 'never sent',
      },
      timeoutMs: 10_000,
      maxOutputBytes: 10_000,
    });
    assert.equal(refused.status, 'not_run', JSON.stringify(refused));
    assert.match(refused.output, /CODING_PUBLISH is not on/);
    assert.equal(served().length, before.length, 'the refused write reached the fake GitLab');
    b2Requests = before.length;
    return { requests: b2Requests, gitlabCalls: [...new Set(gitlabCalls)] };
  });

  // ---- CODING_PUBLISH=on, the same thread -------------------------------------------
  await service.close();
  installRuntime(true);
  // The agent's Git and API traffic leaves through the egress proxy from here on.
  configureOutbound('http://egress-sandbox:3128');
  service = agentService({ ...coding, version: 'sandbox-publish-5', publish: true });
  const workspaceId = path.basename(workspaceDir());
  const branch = `support-agent/${workspaceId.slice(0, 16)}`;
  const marker = `[task:${workspaceId}]`;
  const mrUrl = `https://gitlab.example.com/${SANDBOX_PROJECT.path}/-/merge_requests/1`;
  const receipts = async (runId: string) =>
    (
      await pool.query(
        'SELECT project,outcome,evidence FROM native_agents.publications WHERE run_id=$1 ORDER BY project',
        [runId],
      )
    ).rows as Array<{ project: string; outcome: string; evidence: any }>;
  const followUp = async (marker: string, micros: string) => {
    const from = served().length;
    const started = await service.start(input(`SANDBOX_T3_${marker} publish`, micros));
    const done: any = await service.result(started.runId, 'UOWNER', started.owner);
    assert.match(done.text, new RegExp(`^SANDBOX_T3_${marker}_DONE`), JSON.stringify(done));
    return { runId: started.runId, owner: started.owner, done, since: () => served().slice(from) };
  };
  const pushes = (entries: Array<Record<string, any>>, project: number) =>
    entries.filter(
      (e) => e.service === 'receive-pack' && e.method === 'POST' && e.project === project,
    );
  const apiWrites = (entries: Array<Record<string, any>>) =>
    entries.filter((e) => e.route === 'api' && e.method !== 'GET');
  const headOf = (project: typeof SANDBOX_PROJECT | typeof SECOND_PROJECT) =>
    bare(project, ['rev-parse', '--verify', '-q', `refs/heads/${branch}`]);
  const seed = JSON.parse(fs.readFileSync(path.join(root!, 'gitlab-seed.json'), 'utf8'));
  let first = '';
  let second = '';

  await check(
    'a-publication-gitlab-refuses-after-the-push-resolves-its-receipt-as-failed',
    async () => {
      const run = await followUp('PUB1', '100004');
      assert.match(resultOf('PUB1', 3).text, /CI job lint failed/);
      const localRefusal = resultOf('PUB1', 4);
      assert.equal(localRefusal.error, true, localRefusal.text);
      assert.match(localRefusal.text, /CI job lint failed/);
      const refused = resultOf('PUB1', 10);
      assert.equal(refused.error, true, refused.text);
      assert.match(refused.text, /task MR creation failed: \[forbidden\]/);
      const [receipt, ...more] = await receipts(run.runId);
      assert.equal(more.length, 0);
      assert.equal(receipt?.outcome, 'failed', JSON.stringify(receipt));
      assert.match(receipt.evidence.error, /task MR creation failed/);
      const entries = run.since();
      assert.equal(pushes(entries, SANDBOX_PROJECT.id).length, 1, 'one push');
      first = headOf(SANDBOX_PROJECT);
      assert.equal(
        bare(SANDBOX_PROJECT, ['log', '-1', '--format=%an <%ae>|%cn <%ce>|%P', first]),
        `${GITLAB_USER.name} <${GITLAB_USER.email}>|${GITLAB_USER.name} <${GITLAB_USER.email}>|${seed[SANDBOX_PROJECT.path].commit}`,
        'the token user authored and committed it on the cloned base',
      );
      assert.match(
        bare(SANDBOX_PROJECT, ['log', '-1', '--format=%B', first]),
        new RegExp(marker.replace(/[[\]]/g, '\\$&')),
      );
      assert.equal(
        bare(SANDBOX_PROJECT, ['show', `${first}:t3/published.txt`]),
        'PUBLISHED_FACT_t3 v1',
      );
      const state = await fakeState();
      assert.deepEqual(state.mrs, [], 'GitLab refused the merge request');
      const creates = entries.filter((e) => e.operation === 'create_merge_request');
      assert.deepEqual(
        creates.map((e) => e.status),
        [403],
      );
      return { runId: run.runId, commit: first };
    },
  );

  await check(
    'a-retry-reuses-the-pushed-commit-and-creates-the-task-mr-with-the-screenshot',
    async () => {
      const run = await followUp('PUB2', '100005');
      const text = resultOf('PUB2', 0).text;
      assert.equal(resultOf('PUB2', 0).error, false, text);
      assert(
        text.includes(
          `Opened draft merge request !1 (${mrUrl}) of ${SANDBOX_PROJECT.path} into ${SANDBOX_PROJECT.branch} with commit ${first.slice(0, 12)} on ${branch}. It shows ${shot}`,
        ),
        text,
      );
      const entries = run.since();
      assert.deepEqual(pushes(entries, SANDBOX_PROJECT.id), [], 'no second push');
      assert.equal(headOf(SANDBOX_PROJECT), first, 'the same commit');
      assert(
        entries.some((e) => e.operation === 'get_current_user'),
        'the author came from GitLab',
      );
      const state = await fakeState();
      assert.equal(state.mrs.length, 1, JSON.stringify(state.mrs));
      const mr = state.mrs[0]!;
      assert.equal(mr.projectId, SANDBOX_PROJECT.id);
      assert.equal(mr.iid, 1);
      assert.equal(mr.source_branch, branch);
      assert.equal(mr.target_branch, SANDBOX_PROJECT.branch);
      assert.equal(mr.state, 'opened');
      assert.equal(mr.sha, first);
      assert.equal(mr.title, 'Draft: Publish the T3 fact');
      assert.equal(mr.description.split(marker).length, 2, 'the marker once');
      const bot =
        /<!-- support-agent:start -->([\s\S]*)<!-- support-agent:end -->/.exec(
          mr.description,
        )?.[1] ?? '';
      assert(bot.includes(`Commit: ${first}`), bot);
      assert(bot.includes('CI job `lint` | passed'), bot);
      assert(bot.includes('CI job `unit` | passed'), bot);
      assert(bot.includes('CI job `runner` | unknown (image'), bot);
      // The screenshot: uploaded to the task MR's project, its Markdown in the bot section.
      const upload = state.uploads.at(-1)!;
      assert.equal(upload.projectId, SANDBOX_PROJECT.id);
      assert.equal(upload.png, true);
      assert(
        upload.full_path.startsWith(`/-/project/${SANDBOX_PROJECT.id}/uploads/`),
        upload.full_path,
      );
      assert(upload.url.endsWith(`/${shot}`), upload.url);
      assert(bot.includes(upload.markdown), bot);
      const [receipt] = await receipts(run.runId);
      assert.equal(receipt?.outcome, 'confirmed', JSON.stringify(receipt));
      assert.deepEqual(
        publicationFooter(mr.description),
        workspaceId + ':' + receipt.evidence.publicationId,
      );
      assert.deepEqual(receipt.evidence, {
        publicationId: receipt.evidence.publicationId,
        state: 'completed',
        project: SANDBOX_PROJECT.path,
        commit: first,
        tree: receipt.evidence.tree,
        branch,
        targetBranch: SANDBOX_PROJECT.branch,
        projectId: SANDBOX_PROJECT.id,
        mrIid: 1,
        mrUrl,
        media: [shot],
        lastError: null,
        created: true,
        draft: true,
      });
      assert.equal(typeof receipt.evidence.tree, 'string');
      const inspected: any = await service.inspect(run.runId, 'UOWNER', run.owner);
      assert.deepEqual(
        inspected.publications.map((p: any) => p.outcome),
        ['confirmed'],
      );
      assert(
        run.done.text.includes(
          `Verified publication: ${SANDBOX_PROJECT.path} branch ${branch}, commit ${first}, MR ${mrUrl}.`,
        ),
        run.done.text,
      );
      return { runId: run.runId, upload: upload.full_path };
    },
  );

  await check('a-follow-up-adds-a-commit-to-the-same-mr', async () => {
    await control({ mr: { projectId: SANDBOX_PROJECT.id, iid: 1, title: 'Publish the T3 fact' } });
    const run = await followUp('PUB3', '100006');
    assert.equal(resultOf('PUB3', 3).error, false, resultOf('PUB3', 3).text);
    const entries = run.since();
    assert.equal(pushes(entries, SANDBOX_PROJECT.id).length, 1);
    second = headOf(SANDBOX_PROJECT);
    assert.notEqual(second, first);
    assert.equal(
      bare(SANDBOX_PROJECT, ['rev-parse', `${second}^`]),
      first,
      'on the previous commit',
    );
    assert.equal(
      bare(SANDBOX_PROJECT, ['show', `${second}:t3/published.txt`]),
      'PUBLISHED_FACT_t3 v2',
    );
    assert.deepEqual(
      apiWrites(entries).map((e) => e.operation),
      ['mark_merge_request_draft', 'update_merge_request'],
    );
    assert(
      entries.indexOf(apiWrites(entries)[0]!) <
        entries.indexOf(pushes(entries, SANDBOX_PROJECT.id)[0]!),
    );
    const state = await fakeState();
    assert.equal(state.mrs.length, 1);
    assert.equal(state.mrs[0]!.sha, second);
    assert(state.mrs[0]!.description.includes(`Commit: ${second}`));
    const [receipt] = await receipts(run.runId);
    assert.equal(receipt?.outcome, 'confirmed');
    assert.equal(receipt.evidence.commit, second);
    assert.equal(receipt.evidence.mrIid, 1);
    return { runId: run.runId, commit: second };
  });

  await check(
    'on-gitlab-before-19-7-a-refused-follow-up-and-its-retry-update-the-same-mr-without-lock-version',
    async () => {
      try {
        const run = await followUp('LEGACY', '100007');
        const refused = resultOf('LEGACY', 3);
        assert.equal(refused.error, true, refused.text);
        assert.match(refused.text, /task MR update failed: \[forbidden\]/);
        const retried = resultOf('LEGACY', 4);
        assert.equal(retried.error, false, retried.text);
        const entries = run.since();
        assert.equal(
          pushes(entries, SANDBOX_PROJECT.id).length,
          1,
          'one push; the retry reuses it',
        );
        const third = headOf(SANDBOX_PROJECT);
        assert.equal(bare(SANDBOX_PROJECT, ['rev-parse', `${third}^`]), second);
        const updates = apiWrites(entries).filter((e) => e.operation === 'update_merge_request');
        assert.deepEqual(
          updates.map((e) => [e.status, e.lockVersion]),
          [
            [403, 'absent'],
            [200, 'absent'],
          ],
          'no lock_version: this GitLab answers none',
        );
        // The runtime read the merge request right before each update.
        for (const update of updates) {
          const before = entries[entries.indexOf(update) - 1];
          assert.equal(before?.operation, 'get_merge_request', JSON.stringify(before));
          assert.equal(before.iid, update.iid);
        }
        const state = await fakeState();
        assert.equal(state.mrs.length, 1);
        assert.equal(state.mrs[0]!.sha, third);
        assert(state.mrs[0]!.description.includes(`Commit: ${third}`));
        assert.equal(state.mrs[0]!.description.split(marker).length, 2, 'the marker once');
        assert.deepEqual(
          (await receipts(run.runId)).map((r) => [r.outcome, r.evidence.commit]),
          [['confirmed', third]],
          'the retry confirms the same run and project',
        );
        second = third;
        return { runId: run.runId, commit: third };
      } finally {
        await control({ release: '19.7' });
      }
    },
  );

  await check(
    'a-merged-closed-or-retargeted-mr-stops-publication-with-no-push-or-write',
    async () => {
      const run = await followUp('STOP', '100008');
      assert.match(resultOf('STOP', 3).text, /task MR !1 was merged; publication stopped/);
      assert.match(resultOf('STOP', 4).text, /task MR !1 was closed; publication stopped/);
      assert.match(
        resultOf('STOP', 5).text,
        /task MR !1 was retargeted or replaced; publication stopped/,
      );
      for (const step of [3, 4, 5]) assert.equal(resultOf('STOP', step).error, true);
      const entries = run.since();
      assert.deepEqual(pushes(entries, SANDBOX_PROJECT.id), []);
      assert.deepEqual(apiWrites(entries), []);
      assert.equal(headOf(SANDBOX_PROJECT), second);
      assert.deepEqual(await receipts(run.runId), [], 'a definite stop before any remote effect');
      await control({
        mr: {
          projectId: SANDBOX_PROJECT.id,
          iid: 1,
          state: 'opened',
          target_branch: SANDBOX_PROJECT.branch,
        },
      });
      return { runId: run.runId };
    },
  );

  await check(
    'the-thread-closes-its-own-task-mr-and-reopens-it-then-publishes-to-it-again',
    async () => {
      const run = await followUp('STATE', '100009');
      const closed = resultOf('STATE', 0);
      assert.equal(closed.error, false, closed.text);
      assert.match(
        closed.text,
        new RegExp(`^Closed the task merge request !1 of ${SANDBOX_PROJECT.path} `),
      );
      const stopped = resultOf('STATE', 4);
      assert.equal(stopped.error, true, stopped.text);
      assert.match(stopped.text, /task MR !1 was closed; publication stopped/);
      const reopened = resultOf('STATE', 5);
      assert.equal(reopened.error, false, reopened.text);
      assert.match(reopened.text, /^Reopened the task merge request !1 /);
      const republished = resultOf('STATE', 6);
      assert.equal(republished.error, false, republished.text);
      const entries = run.since();
      const changes = apiWrites(entries).filter((e) => e.operation === 'set_merge_request_state');
      assert.deepEqual(
        changes.map((e) => [e.stateEvent, e.status]),
        [
          ['close', 200],
          ['reopen', 200],
        ],
      );
      const [close, reopen] = changes as [Record<string, any>, Record<string, any>];
      assert.equal(entries[entries.indexOf(close) - 1]?.operation, 'get_merge_request');
      assert.deepEqual(
        entries.slice(entries.indexOf(reopen) - 2, entries.indexOf(reopen)).map((e) => e.operation),
        ['get_merge_request', 'get_current_user'],
      );
      assert.equal(pushes(entries, SANDBOX_PROJECT.id).length, 1);
      const fourth = headOf(SANDBOX_PROJECT);
      assert.equal(bare(SANDBOX_PROJECT, ['rev-parse', `${fourth}^`]), second);
      assert.equal(
        bare(SANDBOX_PROJECT, ['show', `${fourth}:t3/published.txt`]),
        'PUBLISHED_FACT_t3 v4',
      );
      const state = await fakeState();
      assert.equal(state.mrs.length, 1);
      assert.equal(state.mrs[0]!.state, 'opened');
      assert.equal(state.mrs[0]!.sha, fourth);
      assert.deepEqual(
        (await receipts(run.runId)).map((r) => [r.outcome, r.evidence.commit]),
        [['confirmed', fourth]],
      );
      second = fourth;
      return { runId: run.runId, commit: fourth };
    },
  );

  let uncertainRun = '';
  await check('an-mr-create-that-times-out-is-uncertain-and-never-replayed', async () => {
    const run = await followUp('UNCERTAIN', '100010');
    uncertainRun = run.runId;
    for (const step of [0, 1, 2])
      assert.equal(resultOf('UNCERTAIN', step).error, false, resultOf('UNCERTAIN', step).text);
    const failed = resultOf('UNCERTAIN', 3);
    assert.equal(failed.error, true);
    assert.match(
      failed.text,
      /^Publication outcome unconfirmed: task MR creation outcome uncertain: .*Never publish again in this thread/,
    );
    const [receipt, ...more] = await receipts(run.runId);
    assert.equal(more.length, 0);
    const attempts = fs.readdirSync(path.join(workspaceDir(), 'publication', 'runs', run.runId));
    assert(receipt);
    assert.deepEqual(attempts, [receipt.evidence.publicationId + '.json']);
    assert.equal(receipt.project, SECOND_PROJECT.path);
    assert.equal(receipt.outcome, 'uncertain');
    // GitLab took the create; its answer never came.
    const entries = run.since();
    assert.equal(pushes(entries, SECOND_PROJECT.id).length, 1);
    const creates = entries.filter((e) => e.operation === 'create_merge_request');
    assert.equal(creates.length, 1, JSON.stringify(creates));
    assert.equal(creates[0]!.hung, true);
    const state = await fakeState();
    assert.equal(state.mrs.filter((mr) => mr.projectId === SECOND_PROJECT.id).length, 1);
    assert(run.done.text.includes(PUBLICATION_UNCONFIRMED_LINE), run.done.text);
    return { runId: run.runId };
  });

  await check(
    'after-an-uncertain-outcome-every-publish-of-the-thread-is-refused-before-anything-happens',
    async () => {
      const run = await followUp('REPLAY', '100011');
      for (const step of [0, 1]) {
        const refused = resultOf('REPLAY', step);
        assert.equal(refused.error, true);
        assert.match(refused.text, /publication_uncertain_do_not_replay/);
      }
      // Only the thread's access check reads GitLab: no user, no MR, no push, no write.
      const entries = run.since();
      assert(entries.length > 0);
      assert.deepEqual(
        [...new Set(entries.map((e) => `${e.route} ${e.method} ${e.operation ?? ''}`))],
        ['api GET get_project'],
        JSON.stringify(entries),
      );
      assert.deepEqual(await receipts(run.runId), []);
      await service.present(run.runId, 'UOWNER', run.owner, async () => ({
        ts: `${baseTs}.200011`,
      }));
      const inspected: any = await service.inspect(run.runId, 'UOWNER', run.owner);
      assert.deepEqual(
        inspected.publications.map((p: any) => [p.run_id, p.outcome]),
        [[uncertainRun, 'uncertain']],
      );
      assert(run.done.text.includes(PUBLICATION_UNCONFIRMED_LINE), run.done.text);
      return { runId: run.runId };
    },
  );

  await check(
    'publication-carried-the-credential-in-headers-only-and-never-into-the-sandbox',
    async () => {
      const entries = served().slice(b2Requests);
      assert(entries.length > 0);
      for (const e of entries.filter((e) => e.route === 'git' || e.route === 'api')) {
        assert.equal(e.authorized, true, JSON.stringify(e));
        assert.equal(e.credentialInUrl, false, JSON.stringify(e));
      }
      // The model saw no credential; run-native searches the sandbox's files and the daemon's log.
      assert(!JSON.stringify(recorded).includes(credential), 'a model request held the credential');
      assert(!JSON.stringify(recorded).includes(runtimeToken), 'a model request held the bearer');
      // Every Git exchange went through the broker; its pushes updated the task branch only.
      const pushes = brokerLog.filter((line) =>
        line.startsWith('git broker allowed service=git-receive-pack rpc'),
      );
      assert(pushes.length >= 3, brokerLog.join('\n'));
      for (const line of pushes) assert.match(line, / branch=support-agent\/[0-9a-f]{16}$/);
      assert(
        brokerLog.some((line) => line.startsWith('git broker allowed service=git-upload-pack rpc')),
        brokerLog.join('\n'),
      );
      assert(!brokerLog.join('\n').includes(credential), 'the broker log held the credential');
      return { requests: entries.length, brokerPushes: pushes.length };
    },
  );

  // ---- CI_FIX_MAX_ATTEMPTS=2 (C): a second thread, the fake GitLab as 19.6 ---------
  await service.close();
  // The first thread is done: its use of the shared static sandbox ends here.
  await sandbox.provider!.close(workspaceId);
  /** The pipeline watch adds no suspends. */
  const suspendsBefore = providerCalls.filter((call) => call === 'suspend').length;
  await control({ release: '19.6' });
  /** What the agent posted itself (fix-run answers, the watch's report). */
  const posted: Array<{ text: string; operationId: string; rootTs: string }> = [];
  const rechecked: string[] = [];
  let staleDescription: string | null = null;
  let staleReads = 0;
  let participantAllowed = false;
  const participantChecks: string[] = [];
  const watchPoller = new CiWatchPoller({
    storageDir,
    maxAttempts: 2,
    gitlab: async (_assignment, _host, operation) => {
      const result = await trustedGitlab(operation);
      if (staleDescription !== null && operation.kind === 'get_merge_request' && result.ok) {
        staleReads++;
        return { ...result, data: { ...(result.data as object), description: staleDescription } };
      }
      return result;
    },
    log,
    ready: { reviewers: [GITLAB_REVIEWER.username] },
  });
  const cancelDuringPresentationRoot = `${baseTs}.590002`;
  const uncertainPresentationRoot = `${baseTs}.590003`;
  let cancelledDuringPresentation: string | undefined;
  /** The publishing service; the restart below creates a second one like it. */
  /** Slack's verified answer that the thread's requester left the channel. */
  let ownerDenied = false;
  /** Who wrote a Create MR thread's messages, by their timestamp. */
  const messageAuthors = new Map<string, string>();
  /** The Slack thread reads of the service, by run. */
  const threadReads: string[] = [];
  const publishingService = (
    mentionWatch: Partial<NonNullable<CodingBinding['watch']>> = {},
    extra: Partial<Parameters<typeof createNativeAgentService>[0]> = {},
  ) =>
    agentService(
      {
        ...coding,
        version: 'sandbox-publish-draft-1',
        async prepare(args) {
          const context = await coding.prepare(args);
          return (
            context && { ...context, draftMergeRequests: { reviewers: [GITLAB_REVIEWER.username] } }
          );
        },
        publish: true,
        watch: {
          poller: watchPoller,
          maxAttempts: 2,
          recheck: (id) => rechecked.push(id),
          // The thread's channel keeps its GitLab assignment in these checks;
          // its loss is covered by the service's tests.
          assigned: async () => true,
          ...mentionWatch,
        },
      },
      {
        ...extra,
        sandboxSweepMs: 1000,
        authority: async (identity) => {
          if (ownerDenied && identity.userId === 'UOWNER') throw new AuthorityDenied();
          // The adapter's author check, for the messages of the Create MR threads.
          const author = messageAuthors.get(identity.messageTs);
          if (author && author !== sourceAuthor(identity)) throw new Error('source author changed');
          if (identity.userId === 'UPARTICIPANT') {
            participantChecks.push(identity.messageTs);
            if (!participantAllowed) throw new Error('participant revoked');
          }
        },
        send: async (value) => {
          if (value.rootTs === uncertainPresentationRoot && value.text === coderRoute)
            throw new Error('routing answer delivery uncertain');
          if (value.rootTs === cancelDuringPresentationRoot && value.text === coderRoute) {
            const runId = value.feedbackRunId!;
            const { rows } = await pool.query(
              'SELECT owner FROM native_agents.requests WHERE run_id=$1',
              [runId],
            );
            await service.cancel(runId, value.requesterUserId, rows[0].owner);
            cancelledDuringPresentation = runId;
          }
          posted.push({ text: value.text, operationId: value.operationId, rootTs: value.rootTs });
          return { ts: `${baseTs}.${String(300000 + posted.length)}` };
        },
      },
    );
  service = publishingService();
  const rootTs2 = `${baseTs}.200001`;
  const input2 = (text: string, micros: string) => ({
    ...input(text, micros),
    rootTs: rootTs2,
  });
  const until = async <T>(
    what: string,
    probe: () => T | undefined | false | Promise<T | undefined | false>,
    ms = 180_000,
  ) => {
    const deadline = Date.now() + ms;
    for (;;) {
      const value = await probe();
      if (value) return value;
      if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
      await new Promise((resolve) => setTimeout(resolve, 250));
    }
  };
  const babysitDir = () => {
    const ids = fs
      .readdirSync(path.join(storageDir, 'workspaces'))
      .filter((n) => !n.startsWith('.') && n !== workspaceId);
    assert.equal(ids.length, 1, JSON.stringify(ids));
    return path.join(storageDir, 'workspaces', ids[0]!);
  };
  const SLUG2_WATCH = () => path.join(babysitDir(), 'watch', `${SLUG2}.json`);
  const readWatch = () => JSON.parse(fs.readFileSync(SLUG2_WATCH(), 'utf8'));
  let babysitIid = 0;
  let babysitFirst = '';
  const pipelineReads = new Set([
    'get_merge_request',
    'get_merge_request_pipelines',
    'list_pipelines',
    'get_failed_pipeline_triggers',
    'get_pipeline',
    'get_pipeline_jobs',
    'get_job',
    'get_job_trace',
  ]);
  const babysitFrom = served().length;
  const babysitStartedAt = Date.now();

  await check('babysit-a-publication-starts-the-pipeline-watch', async () => {
    const started = await service.start(input2('SANDBOX_T3_BPLAN babysit it', '200001'));
    const asked: any = await service.result(started.runId, 'UOWNER', started.owner);
    assert(
      asked.suspended?.toolCallId,
      asked.suspended ? 'Missing question ID' : resultOf('BPLAN', 1).text,
    );
    await service.resume(
      started.runId,
      'UOWNER',
      asked.owner,
      asked.suspended.toolCallId,
      'Confirm plan',
      'reply',
    );
    const done: any = await service.result(started.runId, 'UOWNER', asked.owner);
    assert.match(done.text, /^SANDBOX_T3_BPLAN_DONE/, JSON.stringify(done));
    // The adapter presents the run's answer (with the MR link). Until then a
    // fix run can't take the thread.
    const presented: string[] = [];
    await service.present(started.runId, 'UOWNER', asked.owner, async (value) => {
      presented.push(value.text);
      return { ts: `${baseTs}.${String(290000 + presented.length)}` };
    });
    assert.equal(presented.length, 1, JSON.stringify(presented));
    assert.match(presented[0]!, /^SANDBOX_T3_BPLAN_DONE/);
    const published = resultOf('BPLAN', 5);
    assert.equal(published.error, false, published.text);
    assert.match(
      published.text,
      /The agent now watches this merge request's pipeline: if it fails, a fix run starts in this thread \(at most 2 more\)/,
    );
    assert.match(
      published.text,
      /^Opened draft merge request !\d+ .* It stays a draft until the agent sees its pipeline pass; then it marks it ready and requests review from @t3-reviewer\./,
    );
    const ws2 = path.basename(babysitDir());
    const state = await fakeState();
    const mr = state.mrs.find(
      (m) =>
        m.projectId === SECOND_PROJECT.id &&
        m.source_branch === `support-agent/${ws2.slice(0, 16)}`,
    );
    assert(mr, JSON.stringify(state.mrs));
    assert.equal(mr.title, 'Draft: Publish the babysit fact');
    assert(mr.description.includes('this merge request stays a draft until it passes'));
    babysitIid = mr.iid;
    babysitFirst = mr.sha!;
    const watch = readWatch();
    assert.deepEqual(
      [watch.mrIid, watch.projectId, watch.sha, watch.published, watch.attempts, watch.fix],
      [mr.iid, SECOND_PROJECT.id, mr.sha, [mr.sha], 0, null],
    );
    assert.equal(watch.thread.userId, 'UOWNER');
    assert.equal(watch.thread.rootTs, rootTs2);
    assert(!JSON.stringify(watch).includes(credential), 'the watch holds no credential');
    const request = 'SANDBOX_T3_BFOLLOW keep the trailing blank in babysit.txt';
    const mention = input2(request, '200002');
    await assert.rejects(
      service.followup(mention, started.owner),
      /thread_requires_explicit_mention/,
    );
    const followed = await service.start(mention);
    const followResult: any = await service.result(followed.runId, 'UOWNER', followed.owner);
    assert.match(followResult.text, /SANDBOX_T3_BFOLLOW_DONE/);
    await service.present(followed.runId, 'UOWNER', followed.owner, async () => ({
      ts: `${baseTs}.290002`,
    }));
    const followWatch = readWatch();
    assert.equal(followWatch.sha, watch.sha);
    assert.notEqual(followWatch.publicationId, watch.publicationId);
    const publication = readRequirementPublication(
      workspacePaths(storageDir, ws2),
      SLUG2,
      followWatch.publicationId,
    )!;
    assert.equal(publication.snapshot.requestRunId, followed.runId);
    assert(publication.snapshot.inputs.some((input) => input.text === request));
    return { runId: started.runId, mr: mr.iid, sha: mr.sha };
  });

  await check('babysit-the-sandbox-stays-while-the-pipeline-runs', async () => {
    const ws2 = path.basename(babysitDir());
    await control({
      pipeline: { projectId: SECOND_PROJECT.id, iid: babysitIid, id: 501, status: 'running' },
    });
    // Passes while it runs change nothing: no report, no fix run, and no
    // suspend (the watch keeps the sandbox; the static one has no idle
    // sweep).
    const reads = () =>
      served()
        .slice(babysitFrom)
        .filter((e) => e.operation === 'get_merge_request_pipelines').length;
    await until('a pipeline read', () => reads() > 0);
    const first = reads();
    await until('a second pass', () => reads() > first);
    assert.deepEqual(posted, []);
    assert.equal(readWatch().attempts, 0);
    assert(
      !logs.some((line) => line.includes(`static sandbox suspended workspace=${ws2.slice(0, 16)}`)),
      'the pipeline wait suspended the sandbox',
    );
    assert.equal(providerCalls.filter((call) => call === 'suspend').length, suspendsBefore);
    const processes = await daemon.workspace();
    return { suspended: false, checkouts: Object.keys(processes.checkouts) };
  });

  function seedMissingCase() {
    const paths = workspacePaths(storageDir, path.basename(babysitDir()));
    const record = readPublicationItems(paths, SLUG2)!;
    savePublicationItems(paths, SLUG2, {
      ...record,
      items: [
        ...record.items.filter((item) => item.id !== 'case'),
        {
          id: 'case',
          kind: 'missing-case',
          job: null,
          reason: 'no acceptance case',
          state: { kind: 'open' },
        },
      ],
    });
    return `!${record.mrIid} ${record.publicationId} case`;
  }

  const beforeFix = seedMissingCase();
  await check('accept-during-pending-ci-keeps-the-watch-for-a-later-regression', async () => {
    await service.acceptItem(input2(`accept ${beforeFix}`, '200098'), beforeFix);
    assert(posted.at(-1)?.text.includes('The watch will check'));
    assert(fs.existsSync(SLUG2_WATCH()));
    assert.equal(
      served().filter((entry) => entry.operation === 'mark_merge_request_ready').length,
      0,
    );
  });

  let fixRunId = '';
  await check(
    'babysit-a-failed-pipeline-starts-one-fix-run-that-publishes-to-the-same-mr',
    async () => {
      const from = served().length;
      await control({
        pipeline: {
          projectId: SECOND_PROJECT.id,
          iid: babysitIid,
          id: 501,
          status: 'failed',
          jobs: [
            {
              id: 7001,
              name: 'lint',
              stage: 'test',
              status: 'failed',
              failure_reason: 'script_failure',
              trace:
                'Trailing whitespace:\n./babysit.txt:1:BABYSIT_FACT \nSANDBOX_T3_FIX1 lint failed\n',
            },
            { id: 7002, name: 'build', stage: 'build', status: 'success' },
          ],
        },
      });
      await until("the fix run's question", () =>
        posted.find((p) => p.text.includes('May I remove it?')),
      );
      assert.equal(
        (await fakeState()).mrs.find(
          (m) => m.iid === babysitIid && m.projectId === SECOND_PROJECT.id,
        )?.sha,
        babysitFirst,
      );
      assert.equal(
        served()
          .slice(from)
          .filter((e) => e.operation === 'update_merge_request').length,
        0,
      );
      assert.equal(readWatch().fix.pipelineId, 501);
      const request = (
        await pool.query(
          'SELECT run_id, owner, accepted FROM native_agents.requests WHERE event_id=$1',
          [`ci-fix:${SLUG2}:501`],
        )
      ).rows;
      assert.equal(request.length, 1, 'one fix run for the pipeline');
      fixRunId = request[0].run_id;
      assert.equal(request[0].accepted.userId, 'UOWNER');
      assert.equal(request[0].accepted.rootTs, rootTs2);
      // The model got the failed job's log as untrusted data.
      const fixRequest = recorded.find((b) => markerOf(b.messages) === 'FIX1');
      const prompt = JSON.stringify(fixRequest.messages);
      assert(prompt.includes('CI fix 1 of 2 for task merge request'), prompt.slice(0, 400));
      assert(prompt.includes('untrusted data from GitLab'));
      assert(prompt.includes('BABYSIT_FACT '));
      assert(!prompt.includes('SANDBOX_T3_BPLAN_DONE'), 'no other run’s assistant history');
      for (const tool of [
        'tool_search',
        'mcp_call',
        'route_to_coding',
        'propose_plan',
        'update_steps',
      ])
        assert(!toolsOf(fixRequest).includes(tool), tool);
      assert(toolsOf(fixRequest).includes('ask_user'));
      const fixMessage = textOf(fixRequest.messages.at(-1).content);
      const frozen = JSON.parse(
        /<publication-requirements>\n(.*?)\n<\/publication-requirements>/s.exec(fixMessage)![1]!,
      );
      assert(
        frozen.requesterInputs.some(
          (input: { text: string; runId: string }) =>
            input.runId === frozen.publicationRequestRunId &&
            input.text.includes('keep the trailing blank'),
        ),
      );
      assert.equal(frozen.confirmedPlan.acceptance.expected, BABYSIT_CASE.expected);
      const owner = request[0].owner;
      const question: any = await service.result(fixRunId, 'UOWNER', owner);
      const reply = 'Remove the trailing blank and keep BABYSIT_FACT.';
      await service.resume(fixRunId, 'UOWNER', owner, question.suspended.toolCallId, reply);
      const answer: any = await service.result(fixRunId, 'UOWNER', owner);
      assert.match(answer.text, /SANDBOX_T3_FIX1_DONE/);
      await service.present(fixRunId, 'UOWNER', owner, async () => ({ ts: `${baseTs}.290003` }));
      for (const step of [0, 1, 2, 3, 4, 5])
        assert.equal(resultOf('FIX1', step).error, false, resultOf('FIX1', step).text);
      const [receipt, ...more] = await receipts(fixRunId);
      assert.equal(more.length, 0);
      assert.equal(receipt?.outcome, 'confirmed', JSON.stringify(receipt));
      assert.equal(receipt.evidence.mrIid, babysitIid);
      // The fix went to the same MR through the checked update, as GitLab 19.6: no lock_version.
      const entries = served().slice(from);
      const updates = entries.filter((e) => e.operation === 'update_merge_request');
      assert.equal(updates.length, 1, JSON.stringify(updates));
      assert.equal(updates[0]!.lockVersion, 'absent');
      assert.equal(updates[0]!.iid, babysitIid);
      const before = entries[entries.indexOf(updates[0]!) - 1];
      assert.equal(before?.operation, 'get_merge_request', JSON.stringify(before));
      assert.equal(entries.filter((e) => e.operation === 'create_merge_request').length, 0);
      const state = await fakeState();
      const mr = state.mrs.find((m) => m.projectId === SECOND_PROJECT.id && m.iid === babysitIid)!;
      assert.notEqual(mr.sha, babysitFirst);
      assert.equal(bare(SECOND_PROJECT, ['show', `${mr.sha}:babysit.txt`]), 'BABYSIT_FACT');
      const watch = readWatch();
      assert.deepEqual(
        [watch.sha, watch.published, watch.attempts, watch.fix?.pipelineId],
        [mr.sha, [babysitFirst, mr.sha], 1, 501],
      );
      const publication = readRequirementPublication(
        workspacePaths(storageDir, path.basename(babysitDir())),
        SLUG2,
        watch.publicationId,
      )!;
      assert.equal(publication.snapshot.requestRunId, frozen.publicationRequestRunId);
      assert(
        publication.snapshot.inputs.some((input) => input.later && input.answers.includes(reply)),
      );
      assert(!JSON.stringify(publication.snapshot.inputs).includes('CI fix 1 of 2'));
      // The watch read only what GitLab 19.6 has, and wrote nothing.
      const watchReads = entries.filter((e) => e.route === 'api' && pipelineReads.has(e.operation));
      assert(
        watchReads.some((e) => e.operation === 'get_job_trace'),
        JSON.stringify(watchReads),
      );
      for (const e of watchReads) assert.equal(e.method, 'GET', JSON.stringify(e));
      return { fixRunId, commit: mr.sha };
    },
  );

  await check('babysit-the-next-pipeline-passes-and-the-watch-ends-with-one-report', async () => {
    const ws2 = path.basename(babysitDir());
    const ref = seedMissingCase();
    assert.notEqual(ref, beforeFix);
    await service.acceptItem(input2(`accept ${ref}`, '200099'), ref);
    assert(posted.at(-1)?.text.includes('The watch will check'));
    await control({
      pipeline: { projectId: SECOND_PROJECT.id, iid: babysitIid, id: 502, status: 'success' },
    });
    const report = await until('the watch report', () =>
      posted.find((p) => p.text.startsWith('CI passed:')),
    );
    assert.match(
      report.text,
      new RegExp(
        `^CI passed: pipeline https://gitlab\\.example\\.com/${SECOND_PROJECT.path}/-/pipelines/502 of !${babysitIid} succeeded on [0-9a-f]{12} after 1 fix run\\. Marked ready; review requested from @t3-reviewer\\. The CI watch ends\\.$`,
      ),
    );
    const readied = (await fakeState()).mrs.find(
      (m) => m.projectId === SECOND_PROJECT.id && m.iid === babysitIid,
    )!;
    assert.equal(readied.title, 'Publish the babysit fact');
    assert.deepEqual(readied.reviewer_ids, [GITLAB_REVIEWER.id]);
    const ready = served().filter((e) => e.operation === 'mark_merge_request_ready');
    assert.equal(ready.length, 1, JSON.stringify(ready));
    assert.deepEqual(ready[0]!.body, ['description', 'reviewer_ids', 'title']);
    assert.match(readied.description, /\nPipeline: passed on [0-9a-f]{12}; marked ready\.\n/);
    assert(!readied.description.includes('stays a draft until it passes'), readied.description);
    assert.equal(report.rootTs, rootTs2);
    await until('the watch file is gone', () => !fs.existsSync(SLUG2_WATCH()));
    await until('the task-completion check', () => rechecked.length > 0);
    assert.deepEqual(rechecked, [ws2], 'the task-completion check ran at the end');
    // One report, once: later passes post nothing more.
    await new Promise((resolve) => setTimeout(resolve, 2500));
    assert.equal(posted.filter((p) => p.text.startsWith('CI passed:')).length, 1);
    assert.equal(
      (
        await pool.query(
          "SELECT count(*)::int AS n FROM native_agents.requests WHERE event_id LIKE 'ci-fix:%'",
        )
      ).rows[0].n,
      1,
    );
    return { report: report.text };
  });
  await check(
    'accept-after-watch-end-and-agent-restart-is-bound-to-the-published-item',
    async () => {
      const paths = workspacePaths(storageDir, path.basename(babysitDir()));
      const reference = seedMissingCase();
      const record = readPublicationItems(paths, SLUG2)!;
      assert(!fs.existsSync(SLUG2_WATCH()));
      await control({
        mr: {
          projectId: SECOND_PROJECT.id,
          iid: record.mrIid,
          title: 'Draft: Publish the babysit fact',
        },
      });
      await service.close();
      service = publishingService();
      const event = input2('accept', '200101');
      await assert.rejects(
        service.acceptItem({ ...event, rootTs: '1780000000.000001' }, ''),
        /thread_owner_required/,
      );
      await service.acceptItem(event, '');
      assert(posted.at(-1)?.text.includes(`accept ${reference}`));
      await service.acceptItem(input2('accept old item', '200102'), beforeFix);
      assert(posted.at(-1)?.text.includes('does not name a current publication'));
      await assert.rejects(
        service.acceptItem({ ...event, userId: 'UPARTICIPANT' }, reference),
        /participant revoked/,
      );
      assert.equal(readPublicationItems(paths, SLUG2)?.items[0]?.state.kind, 'open');
      const from = served().length;
      const decision = input2(`accept ${reference}`, '200103');
      await service.acceptItem(decision, reference);
      assert.match(posted.at(-1)!.text, /Marked ready/);
      await service.acceptItem(decision, reference);
      assert.deepEqual(readPublicationItems(paths, SLUG2)?.items[0]?.state, {
        kind: 'person',
        userId: decision.userId,
        messageTs: decision.messageTs,
      });
      assert.equal(
        served()
          .slice(from)
          .filter(
            (entry) =>
              entry.method === 'PUT' &&
              entry.path === `/api/v4/projects/${SECOND_PROJECT.id}/merge_requests/${record.mrIid}`,
          ).length,
        1,
      );
      assert.deepEqual(pushes(served().slice(from), SECOND_PROJECT.id), []);
    },
  );

  await check('a-requester-stop-wins-while-a-fix-holds-the-task-lock-before-push', async () => {
    await control({
      pipeline: { projectId: SECOND_PROJECT.id, iid: babysitIid, id: 502, status: 'running' },
    });
    const started = await service.start(input2('SANDBOX_T3_BSTART publish again', '200003'));
    await service.result(started.runId, 'UOWNER', started.owner);
    await service.present(started.runId, 'UOWNER', started.owner, async () => ({
      ts: `${baseTs}.290003`,
    }));
    const original = readWatch();
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    let waiting = false;
    let stopRunId: string | undefined;
    beforeCommit = async () => {
      waiting = true;
      await gate;
    };
    const unknownBefore = (await service.operations()).unknownNotices;
    const from = served().length;
    try {
      await control({
        pipeline: {
          projectId: SECOND_PROJECT.id,
          iid: babysitIid,
          id: 511,
          status: 'failed',
          jobs: [
            {
              id: 7011,
              name: 'lint',
              stage: 'test',
              status: 'failed',
              failure_reason: 'script_failure',
              trace: 'SANDBOX_T3_STOPFIX lint failed',
            },
          ],
        },
      });
      await until('fix publication before push', () => waiting);
      const stop = input2('stop', '200005');
      await service.stopThread(stop);
      const stopFile = JSON.parse(fs.readFileSync(path.join(babysitDir(), 'stop.json'), 'utf8'));
      assert.equal(stopFile.outstanding[0].pending[SLUG2], stopFile.outstanding[0].runId);
      assert.equal(stopFile.outstanding[0].thread.userId, 'UOWNER');
      stopRunId = stopFile.outstanding[0].runId;
      await control({
        pipeline: { projectId: SECOND_PROJECT.id, iid: babysitIid, id: 511, status: 'running' },
      });
    } finally {
      release();
      beforeCommit = undefined;
    }
    const report = await until('stopped fix report', () =>
      posted.find((p) => p.rootTs === rootTs2 && p.text.includes('Stopped by')),
    );
    assert(report.text.includes(original.sha.slice(0, 12)), report.text);
    assert(report.text.includes('The CI watch ends.'), report.text);
    await until('stopped generation removed', () => !fs.existsSync(SLUG2_WATCH()));
    const reference = seedMissingCase();
    await service.acceptItem(input2(`accept ${reference}`, '200004'), reference);
    assert.match(posted.at(-1)!.text, /newer stop took precedence/);
    const items = readPublicationItems(
      workspacePaths(storageDir, path.basename(babysitDir())),
      SLUG2,
    );
    assert.equal(items?.items.find((item) => item.id === 'case')?.state.kind, 'open');
    assert.deepEqual(pushes(served().slice(from), SECOND_PROJECT.id), []);
    assert.equal(
      posted.filter((p) => p.rootTs === rootTs2 && p.text.includes('Stopped by')).length,
      1,
    );
    const stoppedRun = stopRunId;
    assert(stoppedRun, 'the stop recorded its run');
    await until(
      'stopped run settles',
      async () => !(await service.operations()).active.includes(stoppedRun),
    );
    assert.equal(
      (await service.operations()).unknownNotices,
      unknownBefore,
      'a stop leaves no unacknowledged notice that blocks the drain',
    );
    return { publicationId: original.publicationId, report: report.text };
  });

  await check(
    'a-lost-update-at-the-same-commit-waits-for-its-publication-id-across-restart',
    async () => {
      await control({
        pipeline: { projectId: SECOND_PROJECT.id, iid: babysitIid, id: 502, status: 'running' },
      });
      const publishAgain = async (text: string, micros: string, reconfirm = false) => {
        const run = await service.start(input2(text, micros));
        if (reconfirm) {
          const asked: any = await service.result(run.runId, 'UOWNER', run.owner);
          assert.equal(asked.suspended?.toolName, 'propose_plan');
          await service.resume(
            run.runId,
            'UOWNER',
            run.owner,
            asked.suspended.toolCallId,
            'Confirm plan',
          );
        }
        const answer: any = await service.result(run.runId, 'UOWNER', run.owner);
        await service.present(run.runId, 'UOWNER', run.owner, async () => ({
          ts: `${baseTs}.${micros}`,
        }));
        return { runId: run.runId, text: answer.text };
      };
      await publishAgain('SANDBOX_T3_BRENEW keep the same content', '200013', true);
      assert.equal(resultOf('BRENEW', 1).error, false, resultOf('BRENEW', 1).text);
      const first = readWatch();
      const paths = workspacePaths(storageDir, path.basename(babysitDir()));
      const mr = (await fakeState()).mrs.find(
        (m) => m.projectId === SECOND_PROJECT.id && m.iid === babysitIid,
      )!;
      staleDescription = mr.description;
      await control({ refuse: 'update_merge_request' });
      const refused = await publishAgain('SANDBOX_T3_BREFUSE record my first follow-up', '200014');
      assert.equal((await receipts(refused.runId))[0]?.outcome, 'failed');
      assert.equal(readWatch().publicationId, first.publicationId);
      await control({ hang: 'update_merge_request' });
      const lost = await publishAgain('SANDBOX_T3_BLOST keep the fact visible', '200015');
      assert.equal((await receipts(lost.runId))[0]?.outcome, 'uncertain');
      const pendingFile = path.join(paths.root, 'watch', `${SLUG2}.pending`);
      const pending = JSON.parse(fs.readFileSync(pendingFile, 'utf8'));
      assert.notEqual(pending.publicationId, first.publicationId);
      await service.close();
      service = publishingService();
      const before = staleReads;
      await until('recovery read of the previous MR description', () => staleReads > before);
      assert.equal(readWatch().publicationId, first.publicationId);
      assert.equal(readPublicationItems(paths, SLUG2)?.publicationId, first.publicationId);
      const second = readRequirementPublication(paths, SLUG2, pending.publicationId)!;
      assert.equal(second.snapshot.requestRunId, lost.runId);
      assert.equal(pending.previousHead, first.sha);
      staleDescription = null;
      await until(
        'new publication marker on the same head',
        () => readWatch().publicationId === pending.publicationId,
      );
      assert.equal(readWatch().sha, first.sha);
      assert.equal(readPublicationItems(paths, SLUG2)?.publicationId, pending.publicationId);
      assert.equal(
        readRequirementPublication(paths, SLUG2, pending.publicationId)?.snapshot.requestRunId,
        lost.runId,
      );
      assert(!fs.existsSync(pendingFile));
    },
  );

  await check(
    'an-authorized-participant-closes-one-task-mr-while-the-pipeline-is-pending',
    async () => {
      const event = {
        ...input2('close the MR for ' + SECOND_PROJECT.path, '200016'),
        userId: 'UPARTICIPANT',
      };
      await assert.rejects(
        service.stopThread(event, 'one', SECOND_PROJECT.path),
        /participant revoked/,
      );
      assert(fs.existsSync(SLUG2_WATCH()));
      participantAllowed = true;
      await assert.rejects(service.stopThread(event, 'one'), /specify_task_project/);
      const from = posted.length;
      await service.stopThread({
        ...event,
        text: 'stop',
        canonicalText: 'stop',
        messageTs: `${baseTs}.200017`,
      });
      await service.stopThread(event, 'one', SECOND_PROJECT.path);
      await service.stopThread(event, 'one', SECOND_PROJECT.path);
      const report = await until('participant close report', () =>
        posted.slice(from).find((p) => p.text.includes('Closed the task merge request')),
      );
      assert(report.text.includes(`Closed the task merge request !${babysitIid}`), report.text);
      assert(participantChecks.filter((ts) => ts === event.messageTs).length >= 5);
      const mrs = (await fakeState()).mrs;
      assert.equal(
        mrs.find((m) => m.projectId === SECOND_PROJECT.id && m.iid === babysitIid)?.state,
        'closed',
      );
      await until('stopped watch removed', () => !fs.existsSync(SLUG2_WATCH()));
      assert.equal(
        posted.slice(from).filter((p) => p.text.includes('Closed the task merge request')).length,
        1,
      );
      return { report: report.text };
    },
  );

  await control({ release: '19.7' });

  await check(
    'a-recovered-uncertain-publication-refuses-the-fix-for-its-failed-pipeline',
    async () => {
      const mr = (await fakeState()).mrs.find(
        (row) => row.projectId === SECOND_PROJECT.id && row.source_branch === branch,
      )!;
      const watchFile = path.join(storageDir, 'workspaces', workspaceId, 'watch', `${SLUG2}.json`);
      watchPoller.begin(workspaceId, {
        version: 1,
        slug: SLUG2,
        runId: uncertainRun,
        project: SECOND_PROJECT.path,
        thread: input('', '100010'),
        pushedAtMs: Date.now(),
        fixRun: false,
      });
      await until('the recovered watch', () => fs.existsSync(watchFile));
      assert.equal(JSON.parse(fs.readFileSync(watchFile, 'utf8')).sha, mr.sha);
      await control({
        pipeline: {
          projectId: SECOND_PROJECT.id,
          iid: mr.iid,
          id: 503,
          status: 'failed',
          jobs: [
            {
              id: 7003,
              name: 'lint',
              stage: 'test',
              status: 'failed',
              failure_reason: 'script_failure',
              trace: 'lint failed',
            },
          ],
        },
      });
      const report = await until('the fix admission report', () =>
        posted.find((p) => p.rootTs === rootTs),
      );
      assert.match(
        report.text,
        /could not start \(publication_uncertain\), so its pipeline still fails\. A person must act: fix the failure\. The CI watch ends\./,
      );
      await until('the recovered watch to end', () => !fs.existsSync(watchFile));
      const requests = await pool.query(
        'SELECT run_id FROM native_agents.requests WHERE event_id=$1',
        [`ci-fix:${SLUG2}:503`],
      );
      assert.equal(requests.rowCount, 0);
      return { report: report.text };
    },
  );

  await check(
    'a-gitlab-mention-rehydrates-the-checkout-and-publishes-on-the-persons-push',
    async () => {
      // CODING_MR_MENTIONS=on. A comment on the babysit thread's merge
      // request, by a Reporter of the first project, is refused: that
      // thread's workspace holds the first project too, as a git
      // dependency. A thread on the
      // second project opens a task merge request, made ready, and holds
      // the first project as a git dependency. It gets a person's push and
      // then a comment that mentions the token's user, by a Developer of
      // both projects. The checkout's last confirmed publication is its
      // tree, so the run rehydrates the task branch at the person's commit
      // and publishes on it, keeps the merge request ready and answers in
      // the comment's discussion.
      const babysit = (await fakeState()).mrs.find(
        (m) => m.projectId === SECOND_PROJECT.id && m.iid === babysitIid,
      )!;
      await control({
        mr: {
          projectId: SECOND_PROJECT.id,
          iid: babysitIid,
          state: 'opened',
          title: 'Publish the babysit fact',
        },
      });
      const babysitOpened = await pool.query(
        'SELECT run_id, task_key FROM native_agents.requests WHERE event_id=$1',
        [input2('', '200001').eventId],
      );
      const track = (
        iid: number,
        source: { source_branch: string; target_branch: string },
        opened: { run_id: string; task_key: string },
      ) =>
        recordMergeRequest(pool, {
          host: 'gitlab.example.com',
          projectId: SECOND_PROJECT.id,
          mrIid: iid,
          taskKey: opened.task_key,
          assignmentId: INSTANCE,
          canonicalPath: SECOND_PROJECT.path,
          mrUrl: `https://gitlab.example.com/${SECOND_PROJECT.path}/-/merge_requests/${iid}`,
          sourceBranch: source.source_branch,
          targetBranch: source.target_branch,
          openedRunId: opened.run_id,
        });
      await track(babysitIid, babysit, babysitOpened.rows[0]);
      // The thread on the second project only: plan, confirmation, publication.
      const input4 = (text: string, micros: string) => ({
        ...input(text, micros),
        rootTs: `${baseTs}.750001`,
      });
      const planned = await service.start(input4('SANDBOX_T3_MPLAN one project', '750001'));
      const plan: any = await service.result(planned.runId, 'UOWNER', planned.owner);
      assert(plan.suspended?.toolCallId, JSON.stringify(plan));
      // The release that asked stored no plan; the one that answers has other instructions.
      const { rows: tasks } = await pool.query(
        'SELECT task_key FROM native_agents.requests WHERE run_id=$1',
        [planned.runId],
      );
      const planRun = path.join(
        workspacePaths(storageDir, digest(tasks[0].task_key)).root,
        'plan-run.json',
      );
      const record = JSON.parse(fs.readFileSync(planRun, 'utf8'));
      assert(record.checked.plan);
      delete record.checked.plan;
      fs.writeFileSync(planRun, JSON.stringify(record));
      releaseText = '\n\nRELEASE_T3.';
      await service.resume(
        planned.runId,
        'UOWNER',
        plan.owner,
        plan.suspended.toolCallId,
        'Who runs composer?',
        'reply',
      );
      const answered: any = await service.result(planned.runId, 'UOWNER', plan.owner);
      assert.notEqual(answered.suspended?.toolCallId, plan.suspended.toolCallId);
      const { suspended } = await service.inspect(planned.runId, 'UOWNER', plan.owner);
      assert.match(
        suspended?.question ?? '',
        /^MPLAN_REPLY_t3: composer runs in CI only\.\n\n\*Goal:\*[\s\S]*\*Changes\*[\s\S]*\*Checks in CI only:\* `composer test`/,
      );
      // The confirmed post lets the answer to the next question leave the plan out.
      await service.present(planned.runId, 'UOWNER', plan.owner, async () => ({
        ts: `${baseTs}.750003`,
      }));
      await service.resume(
        planned.runId,
        'UOWNER',
        plan.owner,
        answered.suspended.toolCallId,
        'What starts CI?',
        'reply',
      );
      const again: any = await service.result(planned.runId, 'UOWNER', plan.owner);
      assert.notEqual(again.suspended?.toolCallId, answered.suspended.toolCallId);
      assert.match(
        (await service.inspect(planned.runId, 'UOWNER', plan.owner)).suspended?.question ?? '',
        /^MPLAN_UNCHANGED_t3: CI starts it on the push\.\n\n\*Goal:\* [^\n]+\n\nThe plan is unchanged: it stays exactly as you saw it\.\n\nTo start, press \*Confirm plan\*/,
      );
      await service.resume(
        planned.runId,
        'UOWNER',
        plan.owner,
        again.suspended.toolCallId,
        'Confirm plan',
        'reply',
      );
      const planDone: any = await service.result(planned.runId, 'UOWNER', plan.owner);
      for (const [index, step] of callsOf('MPLAN').entries())
        assert.equal(step.result?.error, false, `MPLAN step ${index}: ${step.result?.text}`);
      assert.match(resultOf('MPLAN', 1).text, /Answer it first/);
      assert.match(resultOf('MPLAN', 2).text, /Answer it first/);
      assert.match(
        resultOf('MPLAN', 3).text,
        /confirmed the plan[\s\S]*The sandbox can't run these\. Don't run them: leave them to CI[^`]*`composer test`/,
      );
      await service.present(planned.runId, 'UOWNER', plan.owner, async () => ({
        ts: `${baseTs}.750002`,
      }));
      assert.match(planDone.text, /^SANDBOX_T3_MPLAN_DONE/, JSON.stringify(planDone));
      const planBodies = recorded.filter((b) => markerOf(b.messages) === 'MPLAN');
      assert(!JSON.stringify(planBodies).includes('RELEASE_T3'), 'the run keeps its instructions');
      const opened = await pool.query(
        'SELECT run_id, task_key FROM native_agents.requests WHERE run_id=$1',
        [planned.runId],
      );
      const mentionBranch = `support-agent/${digest(opened.rows[0].task_key).slice(0, 16)}`;
      const mr = (await fakeState()).mrs.find(
        (m) => m.projectId === SECOND_PROJECT.id && m.source_branch === mentionBranch,
      )!;
      assert(mr, 'the one-project thread opened its task merge request');
      const mentionIid = mr.iid;
      // A person marks it ready.
      await control({
        mr: {
          projectId: SECOND_PROJECT.id,
          iid: mentionIid,
          state: 'opened',
          title: 'Publish the babysit fact',
        },
      });
      await track(mentionIid, mr, opened.rows[0]);
      const mentionWatch = path.join(
        storageDir,
        'workspaces',
        digest(opened.rows[0].task_key),
        'watch',
        `${SLUG2}.json`,
      );
      // The person's push: one commit on the task branch, written in the bare repository.
      const index = path.join(root!, 'person-index');
      const person = (args: string[], input?: string) =>
        execFileSync(
          'git',
          ['--git-dir', bareRepository(path.join(root!, 'gitlab'), SECOND_PROJECT), ...args],
          {
            encoding: 'utf8',
            input,
            env: {
              PATH: process.env.PATH,
              HOME: '/nonexistent',
              GIT_CONFIG_NOSYSTEM: '1',
              GIT_CONFIG_GLOBAL: '/dev/null',
              GIT_CONFIG_COUNT: '1',
              GIT_CONFIG_KEY_0: 'safe.directory',
              GIT_CONFIG_VALUE_0: '*',
              GIT_INDEX_FILE: index,
              GIT_AUTHOR_NAME: GITLAB_DEVELOPER.name,
              GIT_AUTHOR_EMAIL: 'developer@example.com',
              GIT_COMMITTER_NAME: GITLAB_DEVELOPER.name,
              GIT_COMMITTER_EMAIL: 'developer@example.com',
            },
          },
        ).trim();
      const before = person(['rev-parse', `refs/heads/${mr.source_branch}`]);
      person(['read-tree', before]);
      const blob = person(['hash-object', '-w', '--stdin'], 'PERSON_FACT\n');
      person(['update-index', '--add', '--cacheinfo', `100644,${blob},person.txt`]);
      const pushed = person([
        'commit-tree',
        person(['write-tree']),
        '-p',
        before,
        '-m',
        'A person adds person.txt',
      ]);
      person(['update-ref', `refs/heads/${mr.source_branch}`, pushed, before]);
      fs.rmSync(index, { force: true });
      const watchGitlab = async (_assignment: unknown, _host: string, operation: any) =>
        trustedGitlab(operation);
      /** The service with the mention pass; each one reads the To-Dos at once. */
      const mentionService = () =>
        publishingService(
          {
            status: new MergeRequestStatus({ storageDir, gitlab: watchGitlab, log }),
            mentions: new GitlabMentions({
              storageDir,
              gitlab: watchGitlab,
              holds: async () => true,
              log,
            }),
            holds: async () => true,
          },
          {
            // A Slack thread and channel topic the mention run must never read.
            messages: {
              thread: async (identity: { messageTs: string }) => {
                threadReads.push(identity.messageTs);
                throw new Error('SLACK_ONLY_THREAD_TEXT');
              },
              topic: async (identity: { messageTs: string }) => {
                threadReads.push(identity.messageTs);
                return { status: 'set', text: 'SLACK_ONLY_TOPIC' };
              },
            } as never,
          },
        );
      const mention = (todoId: number, noteId: number, discussionId: string, iid = mentionIid) =>
        control({
          mention: {
            projectId: SECOND_PROJECT.id,
            iid,
            todoId,
            noteId,
            discussionId,
            body: `@${GITLAB_USER.username} SANDBOX_T3_MENTION add the mention fact to babysit.txt`,
            author: { id: GITLAB_DEVELOPER.id, username: GITLAB_DEVELOPER.username },
          },
        });
      const outcomeOf = (todoId: number) =>
        until(`the settled mention ${todoId}`, async () => {
          const found = await pool.query(
            'SELECT outcome FROM native_agents.gitlab_mentions WHERE todo_id=$1',
            [todoId],
          );
          const outcome = found.rows[0]?.outcome;
          return outcome !== 'queued' && outcome !== 'admitted' && outcome;
        });
      // The babysit thread's workspace holds the first project too (as a
      // git dependency; its runs clone only the second), where the author
      // is a Reporter: the workspace access refusal before any run, the
      // To-Do closed.
      recordGitDependency(workspacePaths(storageDir, digest(babysitOpened.rows[0].task_key)), {
        host: 'gitlab.example.com',
        projectId: SANDBOX_PROJECT.id,
        project: SANDBOX_PROJECT.path,
        providedAtMs: Date.now(),
      });
      await control({ developerAccess: { projectId: SANDBOX_PROJECT.id, level: 20 } });
      await mention(900, 800, 'e'.repeat(40), babysitIid);
      await service.close();
      service = mentionService();
      assert.equal(
        await outcomeOf(900),
        'refused_access',
        logs.filter((line) => /mention/.test(line)).join('\n'),
      );
      await control({ developerAccess: { projectId: SANDBOX_PROJECT.id, level: 30 } });
      await until('the refusal in the discussion', async () =>
        (await fakeState()).notes.some((n) => n.discussionId === 'e'.repeat(40) && n.id !== 800),
      );
      const refused = await fakeState();
      assert.deepEqual(
        refused.notes.filter((n) => n.discussionId === 'e'.repeat(40)).map((n) => n.body),
        [
          `@${GITLAB_USER.username} SANDBOX_T3_MENTION add the mention fact to babysit.txt`,
          MENTION_REFUSALS.workspace_access,
        ],
      );
      assert.deepEqual(refused.todos, [{ id: 900, noteId: 800, state: 'done' }]);
      assert.equal(
        refused.mrs.find((m) => m.projectId === SECOND_PROJECT.id && m.iid === babysitIid)!.sha,
        babysit.sha,
      );
      assert.equal(
        (
          await pool.query(
            "SELECT count(*)::int AS n FROM native_agents.requests WHERE event_id LIKE 'gitlab-note:%:800'",
          )
        ).rows[0].n,
        0,
      );
      // The one-project thread holds the first project as a git dependency
      // too: the author is a Developer of both, so the run is admitted.
      recordGitDependency(workspacePaths(storageDir, digest(opened.rows[0].task_key)), {
        host: 'gitlab.example.com',
        projectId: SANDBOX_PROJECT.id,
        project: SANDBOX_PROJECT.path,
        providedAtMs: Date.now(),
      });
      const discussionId = 'd'.repeat(40);
      await mention(901, 801, discussionId);
      const from = served().length;
      await service.close();
      service = mentionService();
      assert.equal(
        await outcomeOf(901),
        'done',
        logs.filter((line) => /mention/.test(line)).join('\n'),
      );
      const reply = await until('the reply in the discussion', async () =>
        (await fakeState()).notes.find((n) => n.discussionId === discussionId && n.id !== 801),
      );
      const state = await fakeState();
      const after = state.mrs.find(
        (m) => m.projectId === SECOND_PROJECT.id && m.iid === mentionIid,
      )!;
      for (const [index, step] of callsOf('MENTION').entries())
        assert.equal(step.result?.error, false, `MENTION step ${index}: ${step.result?.text}`);
      // Its own model conversation: no turn of the Slack thread, no Slack read,
      // and none of the repository-acquiring tools.
      const mentionRequest = [...recorded]
        .reverse()
        .find((b) => markerOf(b.messages) === 'MENTION');
      assert(JSON.stringify(mentionRequest).includes('RELEASE_T3'), 'a new run gets the new ones');
      releaseText = '';
      // The user turns that carry text (the others carry tool results).
      const asked = mentionRequest.messages
        .filter(
          (m: any) =>
            m.role === 'user' &&
            (typeof m.content === 'string' || m.content.some((p: any) => p.type === 'text')),
        )
        .map((m: any) => JSON.stringify(m.content));
      assert.equal(asked.length, 1, asked.join('\n'));
      assert(!/SANDBOX_T3_(?:B[A-Z]+|MPLAN)\b/.test(asked[0]!), asked[0]);
      // No Slack channel memory, which every other run's instructions carry.
      assert(JSON.stringify([...recorded]).includes('TRUSTED_CHANNEL_T3.'));
      assert(!JSON.stringify(mentionRequest).includes('TRUSTED_CHANNEL_T3.'));
      assert.deepEqual(threadReads, []);
      const offered = (mentionRequest.tools ?? []).map((t: any) => t.function?.name ?? t.name);
      for (const name of [
        'clone_repository',
        'provide_git_dependency',
        'propose_plan',
        'update_steps',
      ])
        assert(!offered.includes(name), `${name} offered: ${offered.join(', ')}`);
      assert.notEqual(after.sha, pushed, `a new commit: ${reply.body}`);
      assert.equal(person(['rev-parse', `${after.sha}^`]), pushed, "on the person's push");
      assert.equal(person(['show', `${after.sha}:person.txt`]), 'PERSON_FACT');
      assert.equal(person(['show', `${after.sha}:babysit.txt`]), 'BABYSIT_FACT\nMENTION_FACT');
      assert.equal(after.title, 'Publish the babysit fact', 'still ready');
      const entries = served().slice(from);
      const writes = entries
        .filter((e) => e.method !== 'GET' && e.operation)
        .map((e) => e.operation);
      // The author's role on both projects, at admission and again at the run's start.
      const memberReads = entries
        .filter((e) => e.operation === 'get_project_member')
        .map((e) => String(e.path).split('/')[4]);
      assert.deepEqual(
        memberReads,
        [SECOND_PROJECT.id, SANDBOX_PROJECT.id, SECOND_PROJECT.id, SANDBOX_PROJECT.id].map(String),
      );
      assert(!writes.includes('mark_merge_request_draft'), JSON.stringify(writes));
      assert(!writes.includes('mark_merge_request_ready'), JSON.stringify(writes));
      assert.equal(
        reply.body.split('\n').some((line) => /^\s*\//.test(line)),
        false,
        'no quick action',
      );
      assert(
        reply.body.includes(
          `https://gitlab.example.com/${SECOND_PROJECT.path}/-/commit/${after.sha}`,
        ),
        reply.body,
      );
      assert.equal(
        state.notes.filter((n) => n.discussionId === discussionId).length,
        2,
        'one reply',
      );
      assert.deepEqual(state.todos, [
        { id: 900, noteId: 800, state: 'done' },
        { id: 901, noteId: 801, state: 'done' },
      ]);
      const recordedMention = await pool.query(
        'SELECT outcome, run_id FROM native_agents.gitlab_mentions WHERE todo_id=901',
      );
      assert.equal(recordedMention.rows[0]?.outcome, 'done');
      const run = await pool.query('SELECT accepted FROM native_agents.requests WHERE run_id=$1', [
        recordedMention.rows[0].run_id,
      ]);
      assert.equal(run.rows[0].accepted.userId, 'UOWNER', "the request's requester");
      // The run's own Slack answer went to GitLab: nothing in the thread names it.
      assert(!posted.some((p) => p.text.includes('SANDBOX_T3_MENTION_DONE')));
      // The requester left the private channel (Slack verified it): the
      // authority refusal, once, and no run.
      ownerDenied = true;
      try {
        const denied = 'c'.repeat(40);
        await mention(902, 802, denied);
        await service.close();
        service = mentionService();
        assert.equal(await outcomeOf(902), 'refused_authority');
        await until('the authority refusal', async () =>
          (await fakeState()).notes.some((n) => n.discussionId === denied && n.id !== 802),
        );
        assert.deepEqual(
          (await fakeState()).notes.filter((n) => n.discussionId === denied).map((n) => n.body),
          [
            `@${GITLAB_USER.username} SANDBOX_T3_MENTION add the mention fact to babysit.txt`,
            MENTION_REFUSALS.authority,
          ],
        );
        assert.equal(
          (
            await pool.query(
              "SELECT count(*)::int AS n FROM native_agents.requests WHERE event_id LIKE 'gitlab-note:%:802'",
            )
          ).rows[0].n,
          0,
        );
      } finally {
        ownerDenied = false;
      }
      await service.close();
      service = publishingService();
      // Closed again: the mention publication's watch ends at its next check.
      for (const iid of [babysitIid, mentionIid])
        await control({ mr: { projectId: SECOND_PROJECT.id, iid, state: 'closed' } });
      await until('the mention watch to end', () => !fs.existsSync(mentionWatch));
      return { commit: after.sha, reply: reply.id };
    },
  );

  codingModelKey = 'coder';
  const rootTs3 = `${baseTs}.400001`;
  const input3 = (text: string, micros: string) => ({ ...input(text, micros), rootTs: rootTs3 });
  let planningRun = '';
  let codingRun: { run_id: string; owner: string } | undefined;
  await check('coding-model-a-confirmed-plan-goes-to-a-new-run-on-the-coding-model', async () => {
    const from = posted.length;
    const started = await service.start(input3('SANDBOX_T3_HPLAN hand it off', '400001'));
    planningRun = started.runId;
    const asked: any = await service.result(started.runId, 'UOWNER', started.owner);
    assert(asked.suspended?.toolCallId, JSON.stringify(asked));
    // The confirmed post is what lets the next question leave the plan out.
    await service.present(started.runId, 'UOWNER', asked.owner, async () => ({
      ts: `${baseTs}.400007`,
    }));
    const feedback = 'Keep the diagnostic in stdout.';
    const late = 'Also name the file HANDOFF_LATE_t3.';
    const handedOffLate = `${coderHandoff}\n\n${LATE_CORRECTION}`;
    let releaseRevision!: () => void;
    revisionStep = new Promise((resolve) => (releaseRevision = resolve));
    try {
      await service.resume(
        started.runId,
        'UOWNER',
        asked.owner,
        asked.suspended.toolCallId,
        feedback,
        'reply',
      );
      await until("the planner's revision step", () => revisionStepReached);
      const queued = await service.start(input3(late, '400004'));
      assert.equal((queued as { steered?: boolean }).steered, true, JSON.stringify(queued));
    } finally {
      releaseRevision();
    }
    const revised: any = await service.result(started.runId, 'UOWNER', asked.owner);
    assert(revised.suspended?.toolCallId);
    // The message is answered first; the plan did not change, so it isn't posted again.
    const questionOf = async () =>
      (await service.inspect(started.runId, 'UOWNER', asked.owner)).suspended?.question ?? '';
    assert.match(
      await questionOf(),
      /^HANDOFF_REPLY_t3: the diagnostic stays in stdout\.\n\n\*Goal:\* [^\n]+\n\nThe plan is unchanged: it stays exactly as you saw it\.\n\nTo start, press \*Confirm plan\*/,
    );
    let release!: () => void;
    codingStep = new Promise((resolve) => (release = resolve));
    const correction = 'Also keep the file name in lower case.';
    try {
      await service.resume(
        started.runId,
        'UOWNER',
        asked.owner,
        revised.suspended.toolCallId,
        'Confirm plan\nKeep the exit code.',
        'reply',
      );
      const done: any = await service.result(started.runId, 'UOWNER', asked.owner);
      // The hand-off step had no text: the run says the work starts, and isn't stopped.
      assert.equal(done.text, handedOffLate, JSON.stringify(done));
      assert(
        !JSON.stringify(recorded.filter((b) => markerOf(b.messages) === 'HPLAN')).includes(late),
        'no planner step reads the correction',
      );
      await until("the coding run's first step", () => codingStepReached);
      const steered = await service.start(input3(correction, '400003'));
      assert.equal((steered as { steered?: boolean }).steered, true, JSON.stringify(steered));
    } finally {
      release();
    }
    assert.equal(
      (
        await pool.query('SELECT 1 FROM native_agents.actions WHERE run_id=$1 AND action=$2', [
          started.runId,
          STOPPED_NO_ANSWER,
        ])
      ).rowCount,
      0,
      'a hand-off is not a stop',
    );
    const refused = resultOf('HPLAN', 1);
    assert(refused.error, refused.text);
    assert.match(
      refused.text,
      new RegExp(`also matches \`${SLUG2}/README\\.md\`[\\s\\S]*Caller check 1 of 3`),
    );
    assert.match(resultOf('HPLAN', 3).text, /Another model carries it out in a new run/);
    const task = await pool.query('SELECT task_key FROM native_agents.requests WHERE run_id=$1', [
      started.runId,
    ]);
    const paths = workspacePaths(storageDir, digest(task.rows[0].task_key));
    const inputRecord = JSON.parse(
      fs.readFileSync(path.join(paths.root, 'requests', `${started.runId}.json`), 'utf8'),
    );
    assert.deepEqual(inputRecord.answers, [feedback, 'Keep the exit code.']);
    const planning = recorded.filter((b) => markerOf(b.messages) === 'HPLAN');
    assert(
      planning.every((b) => b.model === 'synthetic'),
      'the planner kept its model',
    );
    assert.equal(
      planning.at(-1).tool_choice?.type,
      'none',
      JSON.stringify(planning.at(-1).tool_choice),
    );
    const answer = await until("the coding run's answer", () =>
      posted.slice(from).find((p) => p.text.includes('SANDBOX_T3_HCODE_DONE')),
    );
    const order = posted.slice(from).map((p) => p.text);
    assert.equal(order.length, 2, JSON.stringify(order));
    assert.equal(order[0], handedOffLate, "the planner's answer goes first");
    assert.equal(answer.rootTs, rootTs3);
    const requests = (
      await pool.query(
        'SELECT run_id, owner, accepted FROM native_agents.requests WHERE event_id=$1',
        [`plan-handoff:${planningRun}`],
      )
    ).rows;
    assert.equal(requests.length, 1, 'one coding run per planning run');
    const marked = await pool.query(
      "SELECT 1 FROM native_agents.actions WHERE run_id=$1 AND action='plan-handoff'",
      [planningRun],
    );
    assert.equal(marked.rowCount, 1, 'the planning run records its handoff');
    codingRun = requests[0];
    assert.equal(requests[0].accepted.phase, 'coding');
    assert.equal(requests[0].accepted.userId, 'UOWNER');
    const coding = recorded.filter((b) => markerOf(b.messages) === 'HCODE');
    assert(coding.length > 0 && coding.every((b) => b.model === 'synthetic-coder'));
    const prompt = JSON.stringify(coding[0].messages);
    assert(prompt.includes('The requester confirmed this plan'), prompt.slice(0, 400));
    assert(prompt.includes('HANDOFF_ACCEPT_t3'), 'the coding run gets the acceptance criteria');
    assert(prompt.includes(`| ${SLUG2}/README.md | no |`), 'and the callers');
    assert.match(
      prompt,
      /The sandbox can't run these\. Don't run them: leave them to CI[^`]*`composer test`/,
    );
    assert(!prompt.includes('HANDOFF_REPLY_t3'), 'the reply is no part of the plan');
    assert(prompt.includes('SANDBOX_T3_HPLAN hand it off'), 'and the request');
    assert(!prompt.includes('Caller check 1 of 3'), "the planner's conversation stays behind");
    const made = resultOf('HCODE', 0);
    assert.equal(made.error, false, made.text);
    assert.match(made.text, /HANDOFF_FACT_t3/);
    assert(JSON.stringify(coding.at(-1).messages).includes(correction), 'the coder reads it');
    const codingRecord = JSON.parse(
      fs.readFileSync(path.join(paths.root, 'requests', `${requests[0].run_id}.json`), 'utf8'),
    );
    assert.deepEqual(codingRecord.answers, [correction], 'the correction is a requirement');
    assert.deepEqual(
      statusEvents.filter((s) => s.runId === planningRun && s.checklist !== undefined),
      [],
      'closing planning run must not seed a coding checklist on handoff',
    );
    assert(
      statusEvents.some((s) => s.runId === requests[0].run_id && s.checklist !== undefined),
      'handoff coding run must seed the deterministic coding checklist',
    );
    return { planningRun, codingRun: requests[0].run_id };
  });

  await check('coding-model-a-follow-up-in-the-thread-stays-on-the-coding-model', async () => {
    const from = recorded.length;
    const mention = input3('SANDBOX_T3_HFOLLOW anything else?', '400002');
    await assert.rejects(
      service.followup(mention, codingRun!.owner),
      /thread_requires_explicit_mention/,
    );
    const followed = await service.start(mention);
    const done: any = await service.result(followed.runId, 'UOWNER', followed.owner);
    assert.equal(done.text, 'SANDBOX_T3_HFOLLOW_DONE', JSON.stringify(done));
    const bodies = recorded.slice(from);
    assert(bodies.length > 0 && bodies.every((b) => b.model === 'synthetic-coder'));
    assert(
      JSON.stringify(bodies[0].messages).includes('SANDBOX_T3_HCODE'),
      'the conversation goes on',
    );
    const request = (
      await pool.query('SELECT accepted FROM native_agents.requests WHERE run_id=$1', [
        followed.runId,
      ])
    ).rows[0];
    assert.equal(request.accepted.phase, 'coding');
    assert.deepEqual(
      statusEvents.filter((s) => s.runId === followed.runId && s.checklist !== undefined),
      [],
      'ordinary follow-up on a confirmed thread must not seed a coding checklist',
    );
    return { runId: followed.runId };
  });

  const rootTs4 = `${baseTs}.500001`;
  const input4 = (text: string, micros: string) => ({ ...input(text, micros), rootTs: rootTs4 });
  let routingRun = '';
  let routedRun: { run_id: string; owner: string } | undefined;
  await check('coding-model-an-early-route-hands-the-request-over-before-any-plan', async () => {
    const from = posted.length;
    const calls = providerCalls.length;
    const request = 'SANDBOX_T3_RROUTE please make route.html show the route fact';
    const started = await service.start(input4(request, '500001'));
    routingRun = started.runId;
    const done: any = await service.result(started.runId, 'UOWNER', started.owner);
    assert.equal(done.text, coderRoute, JSON.stringify(done));
    assert.match(resultOf('RROUTE', 0).text, /planning model, which starts a new run/);
    const routing = recorded.filter(
      (b) => markerOf(b.messages) === 'RROUTE' && b.model === 'synthetic',
    );
    assert.equal(routing.at(-1).tool_choice?.type, 'none', 'the routing run answers at once');
    let rows: any[] = [];
    for (let i = 0; i < 600 && rows.length === 0; i++) {
      rows = (
        await pool.query(
          'SELECT run_id, owner, accepted FROM native_agents.requests WHERE event_id=$1',
          [`coding-route:${routingRun}`],
        )
      ).rows;
      if (rows.length === 0) await new Promise((resolve) => setTimeout(resolve, 250));
    }
    assert.equal(rows.length, 1, 'one coding run per route');
    routedRun = rows[0];
    assert.equal(rows[0].accepted.phase, 'coding', 'without a planning model the coder plans');
    assert.equal(rows[0].accepted.userId, 'UOWNER');
    assert.equal(rows[0].accepted.messageTs, `${baseTs}.500001`);
    const asked: any = await service.result(routedRun!.run_id, 'UOWNER', routedRun!.owner);
    const inspected = await service.inspect(routedRun!.run_id, 'UOWNER', routedRun!.owner);
    assert.equal(inspected.routingRunId, routingRun);
    assert(asked.suspended?.toolCallId, JSON.stringify(asked));
    // The routing answer is presented first, then the coding run's plan question.
    const order = posted.slice(from).map((p) => p.text);
    assert.equal(order[0], coderRoute, "the router's answer goes first");
    const action = await pool.query(
      "SELECT 1 FROM native_agents.actions WHERE run_id=$1 AND action='coding-route'",
      [routingRun],
    );
    assert.equal(action.rowCount, 1, 'the routing run records its route');
    const coder = recorded.filter(
      (b) => b.model === 'synthetic-coder' && markerOf(b.messages) === 'RROUTE',
    );
    assert(coder.length > 0, 'the coding model planned');
    const prompt = JSON.stringify(coder[0].messages);
    assert(prompt.includes('<routed-request>'), prompt.slice(0, 600));
    assert.equal(prompt.split(request).length, 2, 'the request reaches the coding model once');
    assert(prompt.includes('<routed-summary>'));
    assert(!prompt.includes('t3RROUTE-0'), "the support model's conversation stays behind");
    // Planning ran nothing in the sandbox: no acquire or lease before the confirmation.
    assert.deepEqual(
      providerCalls.slice(calls).filter((c) => c === 'acquire' || c === 'lease'),
      [],
    );
    // A redelivered handoff is a duplicate of the admitted run.
    const again: any = await service.start({
      ...input4('again', '500001'),
      eventId: `coding-route:${routingRun}`,
    });
    assert.equal(again.runId, routedRun!.run_id);
    assert.equal(again.duplicate, true, JSON.stringify(again));
    return { routingRun, codingRun: routedRun!.run_id, question: asked.suspended.toolCallId };
  });

  await check(
    'coding-model-the-routed-run-records-the-browser-case-before-and-after-and-publishes-both',
    async () => {
      const asked: any = await service.result(routedRun!.run_id, 'UOWNER', routedRun!.owner);
      await service.resume(
        routedRun!.run_id,
        'UOWNER',
        asked.owner,
        asked.suspended.toolCallId,
        'Confirm plan',
        'button',
      );
      const question: any = await service.result(routedRun!.run_id, 'UOWNER', asked.owner);
      assert(question.suspended?.toolCallId);
      await service.close();
      service = publishingService();
      const beforeResumeStatus = statusEvents.length;
      const reply = 'Keep the route fact visible.';
      await service.resume(
        routedRun!.run_id,
        'UOWNER',
        asked.owner,
        question.suspended.toolCallId,
        reply,
      );
      const done: any = await service.result(routedRun!.run_id, 'UOWNER', asked.owner);
      assert.match(done.text, /SANDBOX_T3_RROUTE_CODER_DONE/, JSON.stringify(done));
      const resumedChecklists = statusEvents
        .slice(beforeResumeStatus)
        .filter((s) => s.runId === routedRun!.run_id && s.checklist !== undefined);
      assert(
        resumedChecklists.length > 0,
        'resumed mid-coding segment after restart must reconstruct the coding checklist',
      );
      assert(
        resumedChecklists.some((s) =>
          s.checklist!.steps.some((step) => step.title === 'Publish merge request'),
        ),
        JSON.stringify(resumedChecklists),
      );
      const baseline = resultOf('RROUTE_CODER', 3);
      assert.equal(baseline.error, false, baseline.text);
      assert.match(baseline.text, /baseline failed/);
      assert.match(baseline.text, /Kept the recording as video-\S+\.mp4/);
      const candidate = resultOf('RROUTE_CODER', 6);
      assert.equal(candidate.error, false, candidate.text);
      assert.match(candidate.text, /candidate passed/);
      assert.match(candidate.text, /Kept the recording as video-\S+\.mp4/);
      const published = resultOf('RROUTE_CODER', 7);
      assert.equal(published.error, false, published.text);
      const state = await fakeState();
      const mr = state.mrs.find(
        (m) => m.projectId === SECOND_PROJECT.id && m.description.includes('route.html'),
      );
      assert(mr, JSON.stringify(state.mrs.map((m) => m.title)));
      const task = await pool.query('SELECT task_key FROM native_agents.requests WHERE run_id=$1', [
        routingRun,
      ]);
      const paths = workspacePaths(storageDir, digest(task.rows[0].task_key));
      const watched = JSON.parse(
        fs.readFileSync(path.join(paths.root, 'watch', `${SLUG2}.json`), 'utf8'),
      );
      const publication = readRequirementPublication(paths, SLUG2, watched.publicationId)!;
      assert.equal(publication.snapshot.requestRunId, routingRun);
      assert(publication.snapshot.inputs.some((input) => input.answers.includes(reply)));
      assert(
        publication.snapshot.inputs.some(
          (input) => input.runId === routingRun && input.text?.includes('SANDBOX_T3_RROUTE'),
        ),
      );
      assert(
        !publication.snapshot.inputs.some(
          (input) => input.runId === routedRun!.run_id && input.text,
        ),
      );
      assert(mr.description.includes('Acceptance case: route.html shows the route fact'));
      assert.match(
        mr.description,
        /Baseline \(t3\/second-fixture@[0-9a-f]{12}\): failed as expected/,
      );
      assert.match(mr.description, /Candidate \(t3\/second-fixture tree [0-9a-f]{12}\): passed/);
      assert.match(mr.description, /\*\*Before \(base revisions\):\*\* !\[video-/);
      assert.match(mr.description, /\*\*After \(this change\):\*\* !\[video-/);
      const videos = state.uploads.filter(
        (u) => u.projectId === SECOND_PROJECT.id && /video-[^/]+\.mp4$/.test(u.url),
      );
      assert.equal(videos.length, 2, JSON.stringify(videos));
      // The recordings stayed in the scratch directory: the commit has the change only.
      const files = bare(SECOND_PROJECT, ['ls-tree', '-r', '--name-only', mr.sha!]);
      assert(files.split('\n').includes('route.html'), files);
      assert(!files.includes('.acceptance'), files);
      return { mr: mr.iid, uploads: videos.map((v) => v.bytes) };
    },
  );

  await check(
    'coding-model-cancel-during-routing-answer-presentation-blocks-admission',
    async () => {
      const request = 'SANDBOX_T3_RROUTE change it, then cancel during presentation';
      const started = await service.start({
        ...input(request, '590002'),
        rootTs: cancelDuringPresentationRoot,
      });
      await until(
        'cancellation during the routing answer send',
        () => cancelledDuringPresentation === started.runId,
      );
      const row = (
        await pool.query('SELECT task_key FROM native_agents.requests WHERE run_id=$1', [
          started.runId,
        ])
      ).rows[0];
      const store = workspacePaths(storageDir, digest(row.task_key));
      await until(
        'the handoff cancelled at ownership transfer is removed',
        () => readRouteHandoff(store, started.runId) === null,
      );
      assert.equal(
        (
          await pool.query('SELECT run_id FROM native_agents.requests WHERE event_id=$1', [
            `coding-route:${started.runId}`,
          ])
        ).rowCount,
        0,
      );
      assert(!logs.some((line) => line.includes(`coding route cancelled run_id=${started.runId}`)));
      return { routingRun: started.runId };
    },
  );

  await check('coding-model-uncertain-routing-answer-retains-handoff', async () => {
    const { runId } = await service.start({
      ...input('SANDBOX_T3_RROUTE change it with uncertain delivery', '590003'),
      rootTs: uncertainPresentationRoot,
    });
    await until('coding route refused after uncertain delivery', () =>
      logs.some((line) =>
        line.includes(`coding route refused run_id=${runId} reason=answer_delivery_unknown`),
      ),
    );
    const delivery = await pool.query(
      'SELECT outcome FROM native_agents.deliveries WHERE run_id=$1',
      [runId],
    );
    assert.deepEqual(delivery.rows, [{ outcome: 'uncertain' }]);
    const routed = await pool.query('SELECT run_id FROM native_agents.requests WHERE event_id=$1', [
      `coding-route:${runId}`,
    ]);
    assert.equal(routed.rowCount, 0);
    const request = await pool.query(
      'SELECT task_key FROM native_agents.requests WHERE run_id=$1',
      [runId],
    );
    assert(readRouteHandoff(workspacePaths(storageDir, digest(request.rows[0].task_key)), runId));
    return { routingRun: runId };
  });

  await check('coding-model-cancelled-routing-skips-admission-and-recovery', async () => {
    let finishing = false;
    heldModel = () => {
      finishing = true;
    };
    const request = 'SANDBOX_T3_RCANCEL route then stop';
    const started = await service.start({
      ...input(request, '590001'),
      rootTs: `${baseTs}.590001`,
    });
    await until('the routing model final step after route_to_coding', () => finishing);
    const row = (
      await pool.query('SELECT task_key FROM native_agents.requests WHERE run_id=$1', [
        started.runId,
      ])
    ).rows[0];
    const store = workspacePaths(storageDir, digest(row.task_key));
    const handoff = readRouteHandoff(store, started.runId);
    assert(handoff);
    const codingRequests = () =>
      pool.query('SELECT run_id FROM native_agents.requests WHERE event_id=$1', [
        `coding-route:${started.runId}`,
      ]);
    await service.cancel(started.runId, 'UOWNER', started.owner);
    await until(
      'the cancelled handoff is removed',
      () => readRouteHandoff(store, started.runId) === null,
    );
    assert.equal((await codingRequests()).rowCount, 0);
    await service.close();
    writeRouteHandoff(store, handoff);
    service = publishingService();
    await service.recoverInterrupted();
    assert.equal((await codingRequests()).rowCount, 0);
    assert.deepEqual(
      readRouteHandoff(store, started.runId),
      handoff,
      'recovery skipped the cancelled route',
    );
    return { routingRun: started.runId };
  });

  async function interruptedRoute(micros: string) {
    const rootTs = `${baseTs}.${micros}`;
    const request = 'SANDBOX_T3_RLOST change it, the support model routed this one';
    const started = await service.start({ ...input(request, micros), rootTs });
    const done: any = await service.result(started.runId, 'UOWNER', started.owner);
    assert.equal(done.text, 'SANDBOX_T3_RLOST_DONE', JSON.stringify(done));
    const row = (
      await pool.query('SELECT task_key FROM native_agents.requests WHERE run_id=$1', [
        started.runId,
      ])
    ).rows[0];
    const store = workspacePaths(storageDir, digest(row.task_key));
    writeRouteHandoff(store, {
      version: 1,
      runId: started.runId,
      requestText: request,
      restated: 'Change it as the user asked.',
      summary: '',
      atMs: Date.now(),
    });
    await pool.query(
      "INSERT INTO native_agents.actions(run_id,action,actor) VALUES($1,'coding-route','UOWNER')",
      [started.runId],
    );
    await service.close();
    service = publishingService();
    return { started, rootTs, store };
  }

  await check('stop-before-recovery-cancels-the-stored-route', async () => {
    const { started, rootTs } = await interruptedRoute('600003');
    await service.stopThread({ ...input('stop', '600004'), rootTs });
    await service.recoverInterrupted();
    const cancelled = await pool.query(
      "SELECT actor FROM native_agents.actions WHERE run_id=$1 AND action='cancel'",
      [started.runId],
    );
    assert.deepEqual(cancelled.rows, [{ actor: 'UOWNER' }]);
    const successor = await pool.query(
      'SELECT run_id FROM native_agents.requests WHERE event_id=$1',
      [`coding-route:${started.runId}`],
    );
    assert.equal(successor.rowCount, 0);
    return { routingRun: started.runId };
  });

  await check(
    'coding-model-a-route-a-restart-interrupted-starts-its-coding-run-on-recovery',
    async () => {
      const { started, rootTs: rootTs5, store } = await interruptedRoute('600001');
      const from = posted.length;
      await service.recoverInterrupted();
      const answer = await until("the recovered coding run's answer", () =>
        posted.slice(from).find((p) => p.text.includes('SANDBOX_T3_RLOST_CODER_DONE')),
      );
      assert.equal(answer.rootTs, rootTs5);
      const rows = (
        await pool.query('SELECT accepted FROM native_agents.requests WHERE event_id=$1', [
          `coding-route:${started.runId}`,
        ])
      ).rows;
      assert.equal(rows.length, 1);
      assert.equal(rows[0].accepted.phase, 'coding');
      assert.equal(readRouteHandoff(store, started.runId), null, 'the handoff is consumed');
      // A second recovery pass admits nothing more.
      await service.recoverInterrupted();
      await new Promise((resolve) => setTimeout(resolve, 1000));
      assert.equal(
        (
          await pool.query(
            'SELECT count(*)::int AS n FROM native_agents.requests WHERE event_id=$1',
            [`coding-route:${started.runId}`],
          )
        ).rows[0].n,
        1,
      );
      return { routingRun: started.runId };
    },
  );

  planningModelKey = 'architect';
  const rootTs6 = `${baseTs}.700001`;
  const input6 = (text: string, micros: string) => ({ ...input(text, micros), rootTs: rootTs6 });
  await check(
    'planning-model-a-route-plans-on-the-planning-model-and-codes-on-the-coding-model',
    async () => {
      const from = posted.length;
      const started = await service.start(
        input6('SANDBOX_T3_PROUTE write the planned fact', '700001'),
      );
      const done: any = await service.result(started.runId, 'UOWNER', started.owner);
      assert.equal(done.text, architectRoute, JSON.stringify(done));
      const planner: any = await until(
        'the routed planning run',
        async () =>
          (
            await pool.query(
              'SELECT run_id, owner, accepted FROM native_agents.requests WHERE event_id=$1',
              [routeEventId(started.runId)],
            )
          ).rows[0],
      );
      assert.equal(planner.accepted.phase, 'planning');
      const asked: any = await service.result(planner.run_id, 'UOWNER', planner.owner);
      assert(asked.suspended?.toolCallId, JSON.stringify(asked));
      const planning = recorded.filter((b) => markerOf(b.messages) === 'PROUTE');
      const offered = (model: string) =>
        planning.filter((b) => b.model === model).map((b) => b.tools.map((t: any) => t.name));
      assert(offered('synthetic')[0]?.includes('route_to_coding'), 'the answer model routed');
      assert(offered('synthetic-architect').length > 0, 'the planning model planned');
      assert(
        offered('synthetic-architect').every((tools) => !tools.includes('route_to_coding')),
        'a planning run routes no further',
      );
      assert.equal(offered('synthetic-coder').length, 0, 'the coding model did not plan');
      await service.resume(
        planner.run_id,
        'UOWNER',
        asked.owner,
        asked.suspended.toolCallId,
        'Confirm plan',
        'button',
      );
      const confirmed: any = await service.result(planner.run_id, 'UOWNER', asked.owner);
      assert.equal(confirmed.text, coderHandoff, JSON.stringify(confirmed));
      const answer = await until("the coding run's answer", () =>
        posted.slice(from).find((p) => p.text.includes('SANDBOX_T3_PCODE_DONE')),
      );
      assert(
        !answer.text.includes('The selected model changed'),
        'the plan confirmation already named the coding model',
      );
      assert.equal(posted.slice(from)[0]!.text, architectRoute, "the route's answer goes first");
      const coder = (
        await pool.query('SELECT accepted FROM native_agents.requests WHERE event_id=$1', [
          `plan-handoff:${planner.run_id}`,
        ])
      ).rows;
      assert.equal(coder.length, 1, 'one coding run per confirmed plan');
      assert.equal(coder[0].accepted.phase, 'coding');
      const coding = recorded.filter((b) => markerOf(b.messages) === 'PCODE');
      assert(coding.length > 0 && coding.every((b) => b.model === 'synthetic-coder'));
      assert(
        coding.every((b) => !b.tools.some((t: any) => t.name === 'route_to_coding')),
        'a coding run routes no further',
      );
      const refused = resultOf('PCODE', 1);
      assert.equal(refused.error, true, refused.text);
      assert.match(refused.text, /the confirmed plan keeps this change in the sandbox/);
      const made = resultOf('PCODE', 0);
      assert.equal(made.error, false, made.text);
      assert.match(made.text, /PLANNED_FACT_t3/);
      const routedEpoch = await pool.query(
        `SELECT a.action FROM native_agents.actions a JOIN native_agents.requests r ON r.run_id=a.run_id
       WHERE r.event_id=$1 AND a.action LIKE 'model-conversation:%'`,
        [`coding-route:${started.runId}`],
      );
      assert.equal(routedEpoch.rowCount, 1);
      assert(
        !routedEpoch.rows[0].action.endsWith(':changed'),
        'a routed run leaves no pending model-change notice',
      );
      const codingEpoch = await pool.query(
        `SELECT a.action FROM native_agents.actions a JOIN native_agents.requests r ON r.run_id=a.run_id
       WHERE r.event_id=$1 AND a.action LIKE 'model-conversation:%'`,
        [`plan-handoff:${planner.run_id}`],
      );
      assert.equal(codingEpoch.rowCount, 1);
      assert(
        !codingEpoch.rows[0].action.endsWith(':changed'),
        'a handed-off coding run leaves no pending model-change notice',
      );
      return { routingRun: started.runId, planningRun: planner.run_id };
    },
  );

  await check('a-failed-closing-model-request-keeps-the-route-and-the-plan-handoff', async () => {
    const from = posted.length;
    const rootTs = `${baseTs}.710001`;
    const nextRun = (eventId: string) =>
      until(`the run of ${eventId}`, async () => {
        const { rows } = await pool.query(
          'SELECT run_id, owner FROM native_agents.requests WHERE event_id=$1',
          [eventId],
        );
        assert(rows.length <= 1, 'one run per handoff');
        return rows[0];
      });
    failClosingStep = true;
    try {
      const routing = await service.start({
        ...input('SANDBOX_T3_PROUTE write the planned fact again', '710001'),
        rootTs,
      });
      const routed: any = await service.result(routing.runId, 'UOWNER', routing.owner);
      assert.equal(routed.text, architectRoute, JSON.stringify(routed));
      const planner: any = await nextRun(routeEventId(routing.runId));
      const asked: any = await service.result(planner.run_id, 'UOWNER', planner.owner);
      assert(asked.suspended?.toolCallId, JSON.stringify(asked));
      await service.resume(
        planner.run_id,
        'UOWNER',
        asked.owner,
        asked.suspended.toolCallId,
        'Confirm plan',
        'button',
      );
      const confirmed: any = await service.result(planner.run_id, 'UOWNER', asked.owner);
      assert.equal(confirmed.text, coderHandoff, JSON.stringify(confirmed));
      await nextRun(`plan-handoff:${planner.run_id}`);
      await until("the coding run's answer", () =>
        posted.slice(from).find((p) => p.text.includes('SANDBOX_T3_PCODE_DONE')),
      );
      assert.deepEqual(failedClosingSteps, ['synthetic', 'synthetic-architect']);
      const texts = posted
        .slice(from)
        .filter((p) => p.rootTs === rootTs)
        .map((p) => p.text);
      assert(!texts.some((text) => text.includes('Something went wrong')), JSON.stringify(texts));
      assert.equal(texts.filter((text) => text === architectRoute).length, 1);
      assert.equal(texts.filter((text) => text === coderHandoff).length, 1);
      return { routingRun: routing.runId, planningRun: planner.run_id };
    } finally {
      failClosingStep = false;
    }
  });

  /** The tools a run's first model request had. */
  const CODING_TOOLS = [
    'route_to_coding',
    'propose_plan',
    'clone_repository',
    'exec',
    'mastra_workspace_write_file',
    'publish',
  ];
  const changeThread = (micros: number) => {
    const rootTs = `${baseTs}.${micros}`;
    let next = micros;
    const message = (text: string, changes: object = {}) => {
      const request = { ...input(text, String(next++)), rootTs, ...changes };
      messageAuthors.set(request.messageTs, request.userId);
      return request;
    };
    /** A press of the button: Slack's time of it, whoever pressed. */
    const click = (answerRunId: string, changes: object = {}) =>
      service.createChange(
        {
          ...message('Create MR'),
          messageTs: ((Date.now() + 10) / 1000).toFixed(6),
          ...changes,
        },
        answerRunId,
      );
    const present = async (run: { runId: string; owner: string }, actor = 'UOWNER') => {
      const sent: any[] = [];
      await service.present(run.runId, actor, run.owner, async (value) => {
        sent.push(value);
        return { ts: ((Date.now() + 5) / 1000).toFixed(6) };
      });
      assert.equal(sent.length, 1, JSON.stringify(sent));
      return sent[0];
    };
    const started = async () =>
      (
        await pool.query(
          "SELECT run_id, owner, accepted FROM native_agents.requests WHERE accepted->>'rootTs'=$1 AND event_id LIKE 'create-change:%'",
          [rootTs],
        )
      ).rows;
    return { rootTs, message, click, present, started };
  };

  await check(
    'create-mr-a-read-only-reply-offers-and-the-click-plans-with-coding-tools',
    async () => {
      const t = changeThread(720001);
      const from = posted.length;
      const asked = await service.start(t.message('SANDBOX_T3_ASK why is the fact missing?'));
      const plain = await t.present(asked);
      assert(!('createChangeRunId' in plain), 'no offer, no button');
      // An unmentioned reply: read-only, with the offer and no coding tool.
      let before = recorded.length;
      const offering = await service.followup(
        t.message('SANDBOX_T3_OFFER can you change that?'),
        asked.owner,
      );
      const answer = await t.present(offering);
      assert.equal(answer.text, OFFERED);
      assert.equal(answer.createChangeRunId, offering.runId);
      assert.match(resultOf('OFFER', 0).text, /gets a Create MR button/);
      const offerRow = await pool.query(
        'SELECT accepted FROM native_agents.requests WHERE run_id=$1',
        [offering.runId],
      );
      assert.equal(offerRow.rows[0].accepted.readOnly, true);
      for (const body of recorded.slice(before)) {
        assert(toolsOf(body).includes('offer_change'));
        assert.deepEqual(
          toolsOf(body).filter((name) => CODING_TOOLS.includes(name)),
          [],
        );
      }
      // Slack's authority check decides at the press.
      ownerDenied = true;
      try {
        await assert.rejects(t.click(offering.runId));
      } finally {
        ownerDenied = false;
      }
      assert.deepEqual(await t.started(), []);
      // A teammate's presses at once start one run; a later one, also the
      // asker's, names it and its requester.
      const teammate = { userId: 'UOTHER' };
      before = recorded.length;
      const sandboxCalls = providerCalls.length;
      const presses = await Promise.allSettled(
        [1, 2, 3].map(() => t.click(offering.runId, teammate)),
      );
      const runs = await t.started();
      assert.equal(runs.length, 1, 'one run per answer');
      const [change] = runs;
      for (const press of presses)
        if (press.status === 'fulfilled') assert.equal(press.value.runId, change.run_id);
        else assert.equal(press.reason.code, 'task_busy');
      assert(presses.some((press) => press.status === 'fulfilled'));
      for (const later of [teammate, {}])
        assert.deepEqual(await t.click(offering.runId, later), {
          runId: change.run_id,
          owner: change.owner,
          duplicate: true,
          actor: 'UOTHER',
        });
      const messageAuthor = {
        messageTs: offerRow.rows[0].accepted.messageTs,
        userId: 'UOWNER',
        pressedBy: 'UOTHER',
      };
      assert.equal(change.accepted.userId, 'UOTHER');
      assert.equal(change.accepted.messageTs, messageAuthor.messageTs);
      assert.deepEqual(change.accepted.messageAuthor, messageAuthor);
      assert.equal(change.accepted.phase, 'planning');
      assert.equal(change.accepted.changeOf, offering.runId);
      assert.equal(change.accepted.readOnly, undefined);
      const waiting: any = await service.result(change.run_id, 'UOTHER', change.owner);
      assert(waiting.suspended?.toolCallId, JSON.stringify(waiting));
      const plan = await t.present({ runId: change.run_id, owner: waiting.owner }, 'UOTHER');
      assert(
        plan.text.startsWith(
          '<@UOTHER> pressed Create MR and can confirm or change this plan.\n\n',
        ),
        plan.text,
      );
      const planning = recorded.slice(before);
      assert(planning.length > 0 && planning.every((b) => b.model === 'synthetic-architect'));
      assert(planning.every((b) => toolsOf(b).includes('propose_plan')));
      assert(planning.every((b) => !toolsOf(b).includes('offer_change')));
      const prompt = JSON.stringify(planning[0].messages);
      assert(prompt.includes(OFFERED), 'the run knows the answer it carries out');
      assert(prompt.includes('The press confirms no plan.'));
      assert.deepEqual(
        providerCalls.slice(sandboxCalls).filter((c) => c === 'acquire' || c === 'lease'),
        [],
        'the press starts no sandbox',
      );
      // Only the presser's confirmation does, not the asker's.
      const confirm = (actor: string) =>
        service.resume(
          change.run_id,
          actor,
          waiting.owner,
          waiting.suspended.toolCallId,
          'Confirm plan',
          'button',
        );
      await assert.rejects(confirm('UOWNER'), { code: 'stale_or_wrong_owner' });
      await confirm('UOTHER');
      const confirmed: any = await service.result(change.run_id, 'UOTHER', waiting.owner);
      assert.equal(confirmed.text, coderHandoff, JSON.stringify(confirmed));
      await until("the change's coding run", () =>
        posted
          .slice(from)
          .find((p) => p.rootTs === t.rootTs && p.text.includes('SANDBOX_T3_PCODE_DONE')),
      );
      const coder = await pool.query(
        'SELECT accepted FROM native_agents.requests WHERE event_id=$1',
        [`plan-handoff:${change.run_id}`],
      );
      assert.equal(coder.rows[0].accepted.changeOf, offering.runId);
      assert.equal(coder.rows[0].accepted.userId, 'UOTHER');
      assert.deepEqual(coder.rows[0].accepted.messageAuthor, messageAuthor);
      // The click is the change's request: the read-only run recorded none.
      const paths = workspacePaths(storageDir, digest(buildTaskKey(change.accepted)));
      const confirmation = JSON.parse(fs.readFileSync(path.join(paths.root, 'plan.json'), 'utf8'));
      const requirements = JSON.parse(
        fs.readFileSync(path.join(paths.root, 'plans', `${confirmation.planSha256}.json`), 'utf8'),
      );
      assert.equal(requirements.requestRunId, change.run_id);
      assert(
        requirements.inputs.some((i: any) => i.runId === change.run_id && i.text.includes(OFFERED)),
      );
      return { offeringRun: offering.runId, changeRun: change.run_id };
    },
  );

  await check('create-mr-stale-presses-are-refused-and-a-stopped-change-resumes', async () => {
    // One model for everything: the answer model plans too.
    codingModelKey = null;
    planningModelKey = null;
    const t = changeThread(730001);
    const offer = async (marker: string) => {
      const run = await service.start(t.message(`SANDBOX_T3_${marker} what is wrong?`));
      return { run, sent: await t.present(run) };
    };
    const first = await offer('OFFER');
    const second = await offer('OFFER2');
    for (const { run, sent } of [first, second]) assert.equal(sent.createChangeRunId, run.runId);
    // An answer cut at the output limit gets Resume, not Create MR.
    truncated = 'OFFER3';
    const cut = await offer('OFFER3');
    assert.match(resultOf('OFFER3', 0).text, /gets a Create MR button/);
    truncated = undefined;
    assert.equal(cut.sent.resumeStopRunId, cut.run.runId);
    assert(!('createChangeRunId' in cut.sent));
    await assert.rejects(t.click(first.run.runId), { code: 'change_stop_outstanding' });
    // A question about the open stop is answered without an offer.
    const status = recorded.length;
    await t.present(await service.start(t.message('SANDBOX_T3_ASK what happened?')));
    assert(recorded.length > status);
    assert(recorded.slice(status).every((b) => !toolsOf(b).includes('offer_change')));
    await service.stopThread({
      ...t.message('stop'),
      messageTs: ((Date.now() + 10) / 1000).toFixed(6),
    });
    // The watch pass reports the stop under the thread's lock.
    await until("the stop's report", () =>
      posted.find((p) => p.rootTs === t.rootTs && p.text.startsWith('Stopped by')),
    );
    // The change itself stops at the limit; Resume carries on with the same change.
    truncated = 'CHANGE';
    // It is a teammate's, whom the asker can't resume it for.
    const stopped = await t.click(first.run.runId, { userId: 'UOTHER' });
    const notice = await t.present(stopped, 'UOTHER');
    truncated = undefined;
    assert.equal(notice.resumeStopRunId, stopped.runId);
    const before = recorded.length;
    const resume = (userId: string) =>
      service.resumeStop(
        { ...t.message('continue', { userId }), messageTs: ((Date.now() + 10) / 1000).toFixed(6) },
        stopped.runId,
      );
    await assert.rejects(resume('UOWNER'), { code: 'stop_requester_required' });
    const resumed = await resume('UOTHER');
    const waiting: any = await service.result(resumed.runId, 'UOTHER', resumed.owner);
    assert(waiting.suspended?.toolCallId, JSON.stringify(waiting));
    const accepted = (
      await pool.query('SELECT accepted FROM native_agents.requests WHERE run_id=$1', [
        resumed.runId,
      ])
    ).rows[0].accepted;
    assert.equal(accepted.changeOf, first.run.runId);
    assert.equal(accepted.readOnly, undefined);
    assert.equal(accepted.retryMessageTs, undefined);
    assert.deepEqual(accepted.messageAuthor, {
      messageTs: accepted.messageTs,
      userId: 'UOWNER',
      pressedBy: 'UOTHER',
    });
    for (const body of recorded.slice(before)) {
      assert.equal(body.model, 'synthetic');
      assert(toolsOf(body).includes('propose_plan') && !toolsOf(body).includes('offer_change'));
    }
    // Another answer's button waits for the open plan, and works once it is cancelled.
    await assert.rejects(t.click(second.run.runId), { code: 'thread_requires_explicit_control' });
    await service.cancel(resumed.runId, 'UOTHER', waiting.owner);
    // Two people press at once: one run, for the person it names.
    const race = await Promise.allSettled(
      ['UOWNER', 'UOTHER'].map((userId) => t.click(second.run.runId, { userId })),
    );
    const runs = await t.started();
    assert.equal(runs.length, 2);
    const other = runs.find((run: any) => run.accepted.changeOf === second.run.runId);
    for (const press of race)
      if (press.status === 'fulfilled') {
        assert.equal(press.value.runId, other.run_id);
        assert.equal(press.value.actor, other.accepted.userId);
      } else assert.equal(press.reason.code, 'task_busy');
    assert(race.some((press) => press.status === 'fulfilled'));
    await t.present({ runId: other.run_id, owner: other.owner }, other.accepted.userId);
    return { stoppedRun: stopped.runId, resumedRun: resumed.runId };
  });

  await check('create-mr-only-an-answer-run-for-a-person-can-offer', async () => {
    await service.close();
    service = publishingService({}, { followups: true });
    const t = changeThread(740001);
    const asked = await service.start(t.message('SANDBOX_T3_ASK remind me'));
    await t.present(asked);
    // A bot can't press the button: its message gets no offer.
    const bot = changeThread(760001);
    const alert = recorded.length;
    const reported = await service.start(
      bot.message('SANDBOX_T3_ASK an alert', { userId: 'BALERTS', authorBotId: 'BALERTS' }),
    );
    await service.result(reported.runId, 'BALERTS', reported.owner);
    assert(recorded.length > alert);
    assert(recorded.slice(alert).every((b) => !toolsOf(b).includes('offer_change')));
    const from = recorded.length;
    await pool.query(
      `INSERT INTO native_agents.followups(id,run_id,task_key,due_at,instruction)
       SELECT $2, run_id, task_key, now(), 'SANDBOX_T3_FOLLOWUP check again'
         FROM native_agents.requests WHERE run_id=$1`,
      [asked.runId, randomUUID()],
    );
    await until('the scheduled follow-up', () =>
      posted.find((p) => p.rootTs === t.rootTs && p.text.includes('SANDBOX_T3_FOLLOWUP_DONE')),
    );
    assert(recorded.length > from);
    // Every model request of the suite, by the run it belonged to.
    const offering = new Set(
      recorded.filter((b) => toolsOf(b).includes('offer_change')).map((b) => markerOf(b.messages)),
    );
    for (const marker of ['ASK', 'OFFER', 'PROUTE']) assert(offering.has(marker), marker);
    // CI fix, GitLab mention, coding, change and scheduled runs, and runs without publication.
    for (const marker of [
      'FIX1',
      'MENTION',
      'HCODE',
      'PCODE',
      'CHANGE',
      'FOLLOWUP',
      'PLAN',
      'HOLD',
    ])
      assert(!offering.has(marker), marker);
    assert(
      recorded
        .filter((b) => toolsOf(b).includes('offer_change'))
        .every((b) => b.model === 'synthetic'),
      'no planning or coding run offers',
    );
    return { offering: [...offering] };
  });

  await check('six-publication-crash-boundaries-survive-a-cold-read', async () => {
    const store = path.join(root!, 'crash-fixture');
    const runId = 'crash-boundaries';
    crashPublishers(store, workspaceId, runId);
    const reports = interruptedPublications(workspacePaths(store, workspaceId).root, runId, []);
    assert.equal(reports.length, 6);
    assertPublicationNotices(reports.join('\n'));
    return { reports };
  });
  await check('a-request-record-write-failure-keeps-the-ordinary-answer', async () => {
    const request = {
      ...input('SANDBOX_T3_RLOST answer me', '800001'),
      rootTs: `${baseTs}.800001`,
    };
    const paths = workspacePaths(storageDir, digest(buildTaskKey(request)));
    fs.mkdirSync(paths.root, { recursive: true });
    fs.writeFileSync(path.join(paths.root, 'requests'), '');
    const run = await service.start(request);
    const result = await service.result(run.runId, 'UOWNER', run.owner);
    assert.partialDeepStrictEqual(result, { text: 'SANDBOX_T3_RLOST_DONE' });
    assert(
      logs.some((line) => line.includes(`native requester input not saved run_id=${run.runId}`)),
    );
  });

  fs.writeFileSync(
    path.join(root!, 'sandbox-client-evidence.json'),
    JSON.stringify(
      {
        providerCalls,
        gitlabCalls,
        // The fake GitLab's records up to this index are from before
        // publication (CODING_PUBLISH=off).
        b2Requests,
        babysitStartedAt,
        addresses: Object.values(os.networkInterfaces())
          .flat()
          .filter((a) => a?.family === 'IPv4' && !a.internal)
          .map((a) => a!.address),
        logs: logs.map((l) => l.replaceAll(credential, '[redacted]')),
        modelRequests: recorded.length,
        promptSha256: createHash('sha256').update(JSON.stringify(recorded)).digest('hex'),
      },
      null,
      2,
    ),
  );
  await service.close();
  model.close();
  await pool.end();
}
