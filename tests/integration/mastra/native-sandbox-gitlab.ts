/**
 * The T3 `sandbox` suite's fake GitLab: two projects served over HTTPS Git
 * (`git http-backend`, smart HTTP) and the part of GitLab's REST API the
 * agent reads and publication writes, adapted from `79f4c4a`'s
 * `native-coding-deployment-fixture.ts`. Adaptations: it serves a project
 * seeded from `tests/fixtures/repository` plus the suite's own files (two
 * apps that default to one port, a tiny Compose stack, an image script, a
 * probe and the run's CA) and a second, tiny project; no CONNECT proxy and
 * no Slack file routes (the agent reaches it directly or through the egress
 * proxy, the sandbox through the proxy); one unauthenticated route,
 * `GET /-/t3-probe`, that a plain `docker run` in the sandbox calls through
 * the proxy; and two control routes (`/-/t3-control`, `/-/t3-state`) for the
 * suite's client only, behind their own synthetic token.
 *
 * Publication: `git-receive-pack` into the bare repositories (authorized
 * like the reads, each push recorded with the branch heads after it), and
 * `get_current_user`, `list_merge_requests`, `get_merge_request`,
 * `create_merge_request`, `update_merge_request`, `set_merge_request_state`,
 * `mark_merge_request_ready` (with `GET /users?username=`) and `POST
 * /projects/:id/uploads` in GitLab's REST shapes, which the real adapter
 * (`gitlab-rest-adapter.ts`) normalizes. The control route makes the next
 * call of one operation time out (GitLab applies it, the answer never comes)
 * or be refused with 403 (nothing applied), and marks a merge request merged,
 * closed or retargeted.
 *
 * The pipeline watch: a merge request's pipelines, a pipeline, its
 * jobs, a job and its log (`get_merge_request_pipelines`, `get_pipeline`,
 * `get_pipeline_jobs`, `get_job`, `get_job_trace`), the reads GitLab 19.6
 * already has. The control route adds or changes a merge request's pipeline
 * (for its current head unless it names a commit), as CI would.
 */
import { execFileSync, spawn } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import fs from 'node:fs';
import https from 'node:https';
import type { IncomingMessage, ServerResponse } from 'node:http';
import path from 'node:path';
import { DEVELOP_IMAGE_SCRIPT } from '../../../apps/agent/src/infrastructure/sandbox/develop-check.js';

/** The project's path and numeric ID. */
export const SANDBOX_PROJECT = { id: 4242, path: 't3/sandbox-fixture', branch: 'main' } as const;
/** A second project, cloned late in the thread for the uncertain create. */
export const SECOND_PROJECT = { id: 4243, path: 't3/second-fixture', branch: 'main' } as const;
const PROJECTS = [SANDBOX_PROJECT, SECOND_PROJECT] as const;
type Project = (typeof PROJECTS)[number];
/** The GitLab token's own user: it authors every publication. */
export const GITLAB_REVIEWER = { id: 78, username: 't3-reviewer', name: 'T3 Reviewer' } as const;

export const GITLAB_USER = {
  id: 77,
  username: 't3-bot',
  name: 'T3 Bot',
  email: 't3-bot@example.com',
} as const;
/** What `GET /-/t3-probe` answers. */
export const PROBE_ANSWER = 'PROBE_FACT_t3_upstream';
/** What the backend answers, and the Compose stack's api. */
export const BACKEND_FACT = 'BACKEND_FACT_t3';
export const STACK_FACT = 'STACK_FACT_t3';
/** What the second project's check looks for. */
export const SECOND_FACT = 'SECOND_FACT_t3';
/** The image `t3/image.sh` builds in the sandbox from its own node, git and sh. */
export const T3_IMAGE = 't3/node:1';
/** The header of the control routes. */
export const CONTROL_HEADER = 'x-t3-control';

/** Two apps on the same default port: the env moves one and points the other at it. */
const BACKEND = `const http = require('node:http');
const port = Number(process.env.PORT || 3100);
http
  .createServer((_req, res) => {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ service: 'backend', port, fact: '${BACKEND_FACT}' }));
  })
  .listen(port, '127.0.0.1', () => console.log('backend listening on ' + port));
`;

const CALLER = `const http = require('node:http');
const port = Number(process.env.PORT || 3100);
const backend = process.env.BACKEND_URL || 'http://127.0.0.1:3100/';
http
  .createServer(async (_req, res) => {
    let body;
    try {
      body = await (await fetch(backend, { signal: AbortSignal.timeout(5000) })).text();
    } catch (error) {
      body = 'backend unreachable: ' + (error.cause?.code || error.message);
    }
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
    res.end('<!doctype html><title>caller</title><h1>caller on ' + port + '</h1><pre id="backend">' + body.replace(/[<&]/g, '') + '</pre>');
  })
  .listen(port, '127.0.0.1', () => console.log('caller listening on ' + port + ', backend ' + backend));
`;

const COMPOSE = `# T3: web calls api by its service name (the generated override maps it to 127.0.0.1).
services:
  api:
    image: ${T3_IMAGE}
    pull_policy: never
    working_dir: /app
    volumes:
      - .:/app:ro
    command: [node, api.cjs]
    environment:
      PORT: "3301"
  web:
    image: ${T3_IMAGE}
    pull_policy: never
    working_dir: /app
    volumes:
      - .:/app:ro
    command: [node, web.cjs]
    environment:
      PORT: "3300"
      API_URL: http://api:3301/
`;

const STACK_API = `require('node:http')
  .createServer((_req, res) => res.end(JSON.stringify({ service: 'api', fact: '${STACK_FACT}' })))
  .listen(Number(process.env.PORT), '127.0.0.1');
`;

const STACK_WEB = `require('node:http')
  .createServer(async (_req, res) => {
    try {
      res.end('web saw ' + (await (await fetch(process.env.API_URL)).text()));
    } catch (error) {
      res.end('web: api unreachable ' + (error.cause?.code || error.message));
    }
  })
  .listen(Number(process.env.PORT), '127.0.0.1');
`;

/** A plain \`docker run\` calls the upstream through the proxy the CLI injects. */
const PROBE = `const proxy = process.env.HTTPS_PROXY || process.env.https_proxy || '';
console.log('container proxy ' + (proxy ? 'set' : 'unset'));
(async () => {
  for (const url of ['https://gitlab.example.com/-/t3-probe', 'https://example.org/']) {
    try {
      const answer = await fetch(url, { signal: AbortSignal.timeout(20000) });
      console.log(url + ' ' + answer.status + ' ' + (await answer.text()).trim().slice(0, 80));
    } catch (error) {
      console.log(url + ' failed ' + (error.cause?.code || error.cause?.message || error.message));
    }
  }
})();
`;

/** The suite's files on top of `tests/fixtures/repository`. */
export function sandboxFixtureFiles(caPem: string): Record<string, string> {
  return {
    '.gitlab-ci.yml':
      "lint: { script: \"! grep -nE '[[:blank:]]+$' t3/published.txt\" }\nunit: { script: 'npm test --silent' }\nrunner: { image: php, script: 'php -v' }\n",
    't3/backend.cjs': BACKEND,
    't3/caller.cjs': CALLER,
    't3/image.sh': `${DEVELOP_IMAGE_SCRIPT}\n`,
    't3/probe.cjs': PROBE,
    't3/ca.pem': caPem,
    'stack/compose.yaml': COMPOSE,
    'stack/api.cjs': STACK_API,
    'stack/web.cjs': STACK_WEB,
  };
}

/** The second project's files. */
export const SECOND_FILES: Record<string, string> = {
  'README.md': '# Second fixture\n\nA second project of the T3 sandbox suite.\n',
  'second.txt': 'placeholder\n',
};

const gitEnv = {
  PATH: process.env.PATH,
  HOME: '/nonexistent',
  GIT_CONFIG_NOSYSTEM: '1',
  GIT_CONFIG_GLOBAL: '/dev/null',
};
const git = (args: string[], cwd: string) =>
  execFileSync('git', args, { cwd, encoding: 'utf8', env: gitEnv }).trim();

/** The bare repository of a project under `<dir>/repos`. */
export const bareRepository = (dir: string, project: Project) =>
  path.join(dir, 'repos', `${project.path}.git`);

/** Seeds `<dir>/repos/<project>.git` from an optional fixture tree plus files. */
export function seedRepository(
  dir: string,
  project: Project,
  fixture: string | null,
  files: Record<string, string>,
) {
  const seed = path.join(dir, 'seed', String(project.id));
  if (fixture !== null) fs.cpSync(fixture, seed, { recursive: true });
  for (const [file, content] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(seed, file)), { recursive: true });
    fs.writeFileSync(path.join(seed, file), content);
  }
  git(['init', '-q', '-b', project.branch], seed);
  git(['add', '.'], seed);
  git(
    ['-c', 'user.name=Synthetic', '-c', 'user.email=test@example.invalid', 'commit', '-qm', 'seed'],
    seed,
  );
  const remote = bareRepository(dir, project);
  fs.mkdirSync(path.dirname(remote), { recursive: true });
  git(['clone', '-q', '--bare', seed, remote], dir);
  return { remote, commit: git(['rev-parse', 'HEAD'], seed) };
}

/** One merge request as the fake keeps it. */
interface FakeMr {
  projectId: number;
  iid: number;
  title: string;
  description: string;
  state: 'opened' | 'merged' | 'closed';
  source_branch: string;
  target_branch: string;
  /** GitLab's revision of the title and description. */
  lock_version: number;
  closed_by: number | null;
  reviewer_ids: number[];
  created_at: string;
  updated_at: string;
}

/** One upload as the fake keeps it (the bytes' hash and magic, never the bytes). */
interface FakeUpload {
  projectId: number;
  url: string;
  full_path: string;
  markdown: string;
  bytes: number;
  sha256: string;
  png: boolean;
}

/** The suite's switches: one-shot outcomes of the next call of an operation. */
export interface FakeControl {
  /** The next call of this operation is applied, but its answer never comes. */
  hang?: 'create_merge_request' | 'update_merge_request';
  /** The next call of this operation is refused with 403 and applies nothing. */
  refuse?: 'create_merge_request' | 'update_merge_request';
  /**
   * The GitLab release the fake behaves like until changed (default 19.7).
   * Before 19.7 a merge request has no `lock_version`, and an update's
   * `lock_version` is ignored.
   */
  release?: '19.6' | '19.7';
  /** Changes a merge request as a person on GitLab would. */
  mr?: {
    projectId: number;
    iid: number;
    state?: 'opened' | 'merged' | 'closed';
    title?: string;
    target_branch?: string;
  };
  /**
   * A person's comment that mentions the token's user: a new discussion on
   * the merge request with this note, and a pending `mentioned` To-Do of
   * the token's user for it.
   */
  mention?: {
    projectId: number;
    iid: number;
    todoId: number;
    noteId: number;
    discussionId: string;
    body: string;
    author: { id: number; username: string };
  };
  /**
   * The commenting developer's access level on one project from now on
   * (default 30, Developer, on each); 0: not a member (404).
   */
  developerAccess?: { projectId: number; level: number };
  /** Adds or changes a merge request's pipeline (CI); `sha` defaults to its current head. */
  pipeline?: {
    projectId: number;
    iid: number;
    id: number;
    status: string;
    sha?: string;
    jobs?: FakeJob[];
  };
}

/** A pipeline's job, with the log its trace answers. */
export interface FakeJob {
  id: number;
  name: string;
  stage: string;
  status: string;
  failure_reason?: string;
  allow_failure?: boolean;
  trace?: string;
}

/** A merge request pipeline of the fake. */
export interface FakePipeline {
  projectId: number;
  iid: number;
  id: number;
  sha: string;
  status: string;
  jobs: FakeJob[];
  created_at: string;
}

/** A discussion note of the fake: a person's comment or a reply of the token's user. */
export interface FakeNote {
  projectId: number;
  iid: number;
  discussionId: string;
  id: number;
  body: string;
  author: { id: number; username: string };
}

/** What `GET /-/t3-state` answers. */
export interface FakeState {
  mrs: Array<FakeMr & { sha: string | null }>;
  uploads: FakeUpload[];
  pipelines: FakePipeline[];
  notes: FakeNote[];
  todos: Array<{ id: number; noteId: number; state: 'pending' | 'done' }>;
}

/**
 * Project members of the fake besides the token's user: the commenting
 * developer, a Developer on each project unless the control route says
 * otherwise.
 */
export const GITLAB_DEVELOPER = { id: 79, username: 't3-developer', name: 'T3 Developer' } as const;

const json = (res: ServerResponse, status: number, body: unknown): void => {
  res.writeHead(status, { 'content-type': 'application/json' }).end(JSON.stringify(body));
};

async function readBody(req: IncomingMessage, limit = 40 * 1024 ** 2): Promise<Buffer> {
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of req) {
    total += (chunk as Buffer).length;
    if (total > limit) throw new Error('request body too large');
    chunks.push(chunk as Buffer);
  }
  return Buffer.concat(chunks);
}

/**
 * Serves the seeded projects on 443. Git transfers need the synthetic
 * credential as GitLab's `oauth2` Basic auth, the REST API as
 * `PRIVATE-TOKEN`; every request is recorded with its source address.
 */
export function serveGitlab(options: {
  dir: string;
  key: Buffer;
  cert: Buffer;
  credential: string;
  controlToken: string;
  record(entry: Record<string, unknown>): void;
}) {
  const repos = path.join(options.dir, 'repos');
  const mrs: FakeMr[] = [];
  const uploads: FakeUpload[] = [];
  const pipelines: FakePipeline[] = [];
  const notes: FakeNote[] = [];
  const todos: Array<{
    id: number;
    noteId: number;
    projectId: number;
    iid: number;
    state: 'pending' | 'done';
  }> = [];
  const control: { hang?: string; refuse?: string; release: '19.6' | '19.7' } = {
    release: '19.7',
  };
  /** The commenting developer's access level per project (default 30). */
  const developerAccess = new Map<number, number>();
  const projectOf = (segment: string): Project | undefined => {
    const reference = decodeURIComponent(segment);
    return PROJECTS.find((p) => String(p.id) === reference || p.path === reference);
  };
  const head = (project: Project, branch: string): string | null => {
    try {
      return git(
        ['rev-parse', '--verify', '-q', `refs/heads/${branch}^{commit}`],
        bareRepository(options.dir, project),
      );
    } catch {
      return null;
    }
  };
  const projectJson = (project: Project) => ({
    id: project.id,
    name: project.path.split('/').at(-1),
    path_with_namespace: project.path,
    default_branch: project.branch,
    web_url: `https://gitlab.example.com/${project.path}`,
    visibility: 'private',
    archived: false,
  });
  const mrJson = (project: Project, mr: FakeMr) => ({
    id: project.id * 1000 + mr.iid,
    iid: mr.iid,
    project_id: project.id,
    source_project_id: project.id,
    target_project_id: project.id,
    ...(control.release === '19.7' ? { lock_version: mr.lock_version } : {}),
    title: mr.title,
    description: mr.description,
    state: mr.state,
    source_branch: mr.source_branch,
    target_branch: mr.target_branch,
    sha: head(project, mr.source_branch),
    web_url: `https://gitlab.example.com/${project.path}/-/merge_requests/${mr.iid}`,
    author: { id: GITLAB_USER.id, username: GITLAB_USER.username, name: GITLAB_USER.name },
    draft: /^Draft:/i.test(mr.title),
    reviewers: mr.reviewer_ids.map((id) =>
      id === GITLAB_REVIEWER.id
        ? { ...GITLAB_REVIEWER }
        : { id, username: `user-${id}`, name: `User ${id}` },
    ),
    created_at: mr.created_at,
    updated_at: mr.updated_at,
    merged_at: mr.state === 'merged' ? mr.updated_at : null,
    closed_at: mr.state === 'closed' ? mr.updated_at : null,
    closed_by:
      mr.state === 'closed' && mr.closed_by !== null
        ? {
            id: mr.closed_by,
            username: mr.closed_by === GITLAB_USER.id ? GITLAB_USER.username : 'a-person',
          }
        : null,
  });
  /** A one-shot switch for this operation, consumed by this call. */
  const take = (kind: 'hang' | 'refuse', operation: string) => {
    if (control[kind] !== operation) return false;
    delete control[kind];
    return true;
  };
  /** Holds the answer of an applied write until the client gives up. */
  const hold = (req: IncomingMessage) => {
    setTimeout(() => req.socket.destroy(), 60_000).unref();
  };

  async function api(
    req: IncomingMessage,
    res: ServerResponse,
    url: URL,
    entry: Record<string, unknown>,
  ): Promise<void> {
    const route = url.pathname.slice('/api/v4/'.length);
    const method = req.method ?? 'GET';
    if (method === 'GET' && route === 'user') {
      entry.operation = 'get_current_user';
      return json(res, 200, GITLAB_USER);
    }
    if (method === 'GET' && route === 'users') {
      entry.operation = 'find_user';
      const wanted = (url.searchParams.get('username') ?? '').toLowerCase();
      return json(
        res,
        200,
        [GITLAB_USER, GITLAB_REVIEWER]
          .filter((user) => user.username === wanted)
          .map((user) => ({ ...user, state: 'active' })),
      );
    }
    if (method === 'GET' && route === 'todos') {
      entry.operation = 'list_todos';
      const wanted = url.searchParams.get('action');
      return json(
        res,
        200,
        todos
          .filter((todo) => todo.state === 'pending' && wanted === 'mentioned')
          .map((todo) => {
            const project = PROJECTS.find((p) => p.id === todo.projectId)!;
            return {
              id: todo.id,
              action_name: 'mentioned',
              target_type: 'MergeRequest',
              target_url: `https://gitlab.example.com/${project.path}/-/merge_requests/${todo.iid}#note_${todo.noteId}`,
              state: 'pending',
              project: { id: project.id },
              target: { id: project.id * 1000 + todo.iid, iid: todo.iid, project_id: project.id },
            };
          }),
      );
    }
    const doneTodo = /^todos\/(\d+)\/mark_as_done$/.exec(route);
    if (method === 'POST' && doneTodo) {
      entry.operation = 'mark_todo_done';
      const todo = todos.find((t) => t.id === Number(doneTodo[1]));
      if (!todo) return json(res, 404, { message: '404 Not found' });
      todo.state = 'done';
      return json(res, 201, { id: todo.id, state: 'done' });
    }
    const match = /^projects\/([^/]+)(\/.*)?$/.exec(route);
    const project = match ? projectOf(match[1]!) : undefined;
    if (!match || !project) return json(res, 404, { message: '404 Project Not Found' });
    const rest = match[2] ?? '';
    const now = new Date().toISOString();
    if (method === 'GET' && rest === '') {
      entry.operation = 'get_project';
      return json(res, 200, projectJson(project));
    }
    if (method === 'GET' && rest === '/repository/branches') {
      entry.operation = 'list_branches';
      const name = url.searchParams.get('search')?.replace(/^\^/, '');
      const sha = name && head(project, name);
      return json(res, 200, sha ? [{ name, commit: { id: sha } }] : []);
    }
    if (rest === '/merge_requests') {
      if (method === 'GET') {
        entry.operation = 'list_merge_requests';
        const source = url.searchParams.get('source_branch');
        const state = url.searchParams.get('state');
        return json(
          res,
          200,
          mrs
            .filter(
              (mr) =>
                mr.projectId === project.id &&
                (source === null || mr.source_branch === source) &&
                (state === null || state === 'all' || mr.state === state),
            )
            .map((mr) => mrJson(project, mr)),
        );
      }
      if (method === 'POST') {
        entry.operation = 'create_merge_request';
        const body = JSON.parse((await readBody(req)).toString('utf8')) as Record<string, unknown>;
        if (take('refuse', 'create_merge_request'))
          return json(res, 403, { message: '403 Forbidden' });
        const source = String(body.source_branch ?? '');
        if (
          mrs.some(
            (mr) =>
              mr.projectId === project.id && mr.source_branch === source && mr.state === 'opened',
          )
        )
          return json(res, 409, {
            message: ['Another open merge request already exists for this source branch'],
          });
        if (head(project, source) === null)
          return json(res, 422, { message: ['Source branch does not exist'] });
        const mr: FakeMr = {
          projectId: project.id,
          iid: mrs.filter((m) => m.projectId === project.id).length + 1,
          title: String(body.title ?? ''),
          description: typeof body.description === 'string' ? body.description : '',
          state: 'opened',
          source_branch: source,
          target_branch: String(body.target_branch ?? ''),
          lock_version: 0,
          closed_by: null,
          reviewer_ids: [],
          created_at: now,
          updated_at: now,
        };
        mrs.push(mr);
        entry.iid = mr.iid;
        if (take('hang', 'create_merge_request')) {
          entry.hung = true;
          return hold(req);
        }
        return json(res, 201, mrJson(project, mr));
      }
    }
    const member = /^\/members\/all\/(\d+)$/.exec(rest);
    if (method === 'GET' && member) {
      entry.operation = 'get_project_member';
      const user = [GITLAB_USER, GITLAB_DEVELOPER].find((u) => u.id === Number(member[1]));
      const level =
        user === GITLAB_DEVELOPER ? (developerAccess.get(project.id) ?? 30) : user ? 30 : 0;
      return user && level > 0
        ? json(res, 200, {
            id: user.id,
            username: user.username,
            access_level: level,
            state: 'active',
          })
        : json(res, 404, { message: '404 Not found' });
    }
    const discussions = /^\/merge_requests\/(\d+)\/discussions(?:\/([0-9a-f]{40})\/notes)?$/.exec(
      rest,
    );
    if (discussions) {
      const iid = Number(discussions[1]);
      entry.iid = iid;
      const mine = notes.filter((n) => n.projectId === project.id && n.iid === iid);
      if (method === 'GET' && !discussions[2]) {
        entry.operation = 'get_merge_request_discussions';
        const ids = [...new Set(mine.map((n) => n.discussionId))];
        return json(
          res,
          200,
          ids.map((id) => ({
            id,
            individual_note: false,
            notes: mine
              .filter((n) => n.discussionId === id)
              .map((n) => ({ id: n.id, body: n.body, system: false, author: n.author })),
          })),
        );
      }
      if (method === 'POST' && discussions[2]) {
        entry.operation = 'reply_to_merge_request_discussion';
        const body = JSON.parse((await readBody(req)).toString('utf8')) as Record<string, unknown>;
        entry.body = Object.keys(body).sort();
        if (!mine.some((n) => n.discussionId === discussions[2]))
          return json(res, 404, { message: '404 Not found' });
        const note: FakeNote = {
          projectId: project.id,
          iid,
          discussionId: discussions[2],
          id: 9000 + notes.length,
          body: String(body.body),
          author: { id: GITLAB_USER.id, username: GITLAB_USER.username },
        };
        notes.push(note);
        return json(res, 201, { id: note.id, noteable_iid: iid, created_at: now });
      }
    }
    const one = /^\/merge_requests\/(\d+)$/.exec(rest);
    if (one) {
      const mr = mrs.find((m) => m.projectId === project.id && m.iid === Number(one[1]));
      entry.iid = Number(one[1]);
      if (method === 'GET') {
        entry.operation = 'get_merge_request';
        return mr
          ? json(res, 200, mrJson(project, mr))
          : json(res, 404, { message: '404 Not found' });
      }
      if (method === 'PUT') {
        entry.operation = 'update_merge_request';
        const body = JSON.parse((await readBody(req)).toString('utf8')) as Record<string, unknown>;
        if ('state_event' in body) {
          entry.operation = 'set_merge_request_state';
          entry.stateEvent = body.state_event;
          if (!mr) return json(res, 404, { message: '404 Not found' });
          if (Object.keys(body).some((key) => key !== 'state_event' && key !== 'lock_version'))
            return json(res, 400, { message: 'a state change carries only state_event' });
          if (
            control.release === '19.7' &&
            body.lock_version !== undefined &&
            body.lock_version !== mr.lock_version
          )
            return json(res, 409, { message: ['The merge request was changed by someone else'] });
          const from = body.state_event === 'close' ? 'opened' : 'closed';
          if (mr.state !== from)
            return json(res, 422, { message: `the merge request is ${mr.state}` });
          mr.state = body.state_event === 'close' ? 'closed' : 'opened';
          mr.closed_by = mr.state === 'closed' ? GITLAB_USER.id : null;
          mr.lock_version += 1;
          mr.updated_at = now;
          return json(res, 200, mrJson(project, mr));
        }
        entry.lockVersion = 'lock_version' in body ? body.lock_version : 'absent';
        if (!mr) return json(res, 404, { message: '404 Not found' });
        if (take('refuse', 'update_merge_request'))
          return json(res, 403, { message: '403 Forbidden' });
        // GitLab's version check (19.7+): a stale version changes nothing.
        if (
          control.release === '19.7' &&
          body.lock_version !== undefined &&
          body.lock_version !== mr.lock_version
        )
          return json(res, 409, { message: ['The merge request was changed by someone else'] });
        if (
          typeof body.title === 'string' &&
          body.title.startsWith('Draft: ') &&
          !('description' in body)
        )
          entry.operation = 'mark_merge_request_draft';
        if ('reviewer_ids' in body) {
          entry.operation = 'mark_merge_request_ready';
          entry.body = Object.keys(body).sort();
          if (!Array.isArray(body.reviewer_ids)) return json(res, 400, { message: 'reviewer_ids' });
          mr.reviewer_ids = (body.reviewer_ids as number[]).filter(
            (id) => id === GITLAB_REVIEWER.id || mr.reviewer_ids.includes(id),
          );
        }
        if (typeof body.title === 'string') mr.title = body.title;
        if (typeof body.description === 'string') mr.description = body.description;
        mr.lock_version += 1;
        mr.updated_at = now;
        if (take('hang', 'update_merge_request')) {
          entry.hung = true;
          return hold(req);
        }
        return json(res, 200, mrJson(project, mr));
      }
    }
    // The pipeline watch's reads: pipelines, jobs and logs (all in GitLab 19.6).
    const pipelinesOf = /^\/merge_requests\/(\d+)\/pipelines$/.exec(rest);
    const pipelineJson = (p: FakePipeline) => ({
      id: p.id,
      sha: p.sha,
      ref: `refs/merge-requests/${p.iid}/head`,
      status: p.status,
      source: 'merge_request_event',
      web_url: `https://gitlab.example.com/${project.path}/-/pipelines/${p.id}`,
      created_at: p.created_at,
      updated_at: p.created_at,
    });
    const jobJson = (job: FakeJob) => ({
      id: job.id,
      name: job.name,
      stage: job.stage,
      status: job.status,
      allow_failure: job.allow_failure ?? false,
      ...(job.failure_reason ? { failure_reason: job.failure_reason } : {}),
      web_url: `https://gitlab.example.com/${project.path}/-/jobs/${job.id}`,
      created_at: now,
    });
    const ofProject = pipelines.filter((p) => p.projectId === project.id);
    if (method === 'GET' && rest === '/pipelines') {
      entry.operation = 'list_pipelines';
      const rows = ofProject
        .map(pipelineJson)
        .filter(
          (p) =>
            p.ref === url.searchParams.get('ref') && p.status === url.searchParams.get('status'),
        );
      return json(res, 200, rows);
    }
    if (method === 'GET' && pipelinesOf) {
      entry.operation = 'get_merge_request_pipelines';
      entry.iid = Number(pipelinesOf[1]);
      return json(
        res,
        200,
        ofProject
          .filter((p) => p.iid === Number(pipelinesOf[1]))
          .sort((a, b) => b.id - a.id)
          .map(pipelineJson),
      );
    }
    if (method === 'GET' && /^\/pipelines\/\d+\/trigger_jobs$/.test(rest)) {
      entry.operation = 'get_failed_pipeline_triggers';
      return json(res, 200, []);
    }
    const onePipeline = /^\/pipelines\/(\d+)(\/jobs)?$/.exec(rest);
    if (method === 'GET' && onePipeline) {
      const p = ofProject.find((candidate) => candidate.id === Number(onePipeline[1]));
      entry.operation = onePipeline[2] ? 'get_pipeline_jobs' : 'get_pipeline';
      if (!p) return json(res, 404, { message: '404 Not found' });
      return json(res, 200, onePipeline[2] ? p.jobs.map(jobJson) : pipelineJson(p));
    }
    const oneJob = /^\/jobs\/(\d+)(\/trace)?$/.exec(rest);
    if (method === 'GET' && oneJob) {
      const job = ofProject.flatMap((p) => p.jobs).find((j) => j.id === Number(oneJob[1]));
      entry.operation = oneJob[2] ? 'get_job_trace' : 'get_job';
      if (!job) return json(res, 404, { message: '404 Not found' });
      if (oneJob[2]) {
        res.writeHead(200, { 'content-type': 'text/plain' }).end(job.trace ?? '');
        return;
      }
      return json(res, 200, jobJson(job));
    }
    if (method === 'POST' && rest === '/uploads') {
      entry.operation = 'upload_project_file';
      const form = await new Response(await readBody(req), {
        headers: { 'content-type': req.headers['content-type'] ?? '' },
      }).formData();
      const file = form.get('file');
      if (!(file instanceof File) || !/^[A-Za-z0-9._-]{1,255}$/.test(file.name))
        return json(res, 400, { message: 'file is invalid' });
      const bytes = Buffer.from(await file.arrayBuffer());
      const secret = randomBytes(16).toString('hex');
      const at = `/uploads/${secret}/${file.name}`;
      const upload: FakeUpload = {
        projectId: project.id,
        url: at,
        full_path: `/-/project/${project.id}${at}`,
        markdown: `![${file.name.replace(/\.[^.]+$/, '')}](${at})`,
        bytes: bytes.length,
        sha256: createHash('sha256').update(bytes).digest('hex'),
        png: bytes.subarray(0, 8).equals(Buffer.from('89504e470d0a1a0a', 'hex')),
      };
      uploads.push(upload);
      return json(res, 201, {
        id: uploads.length,
        alt: file.name.replace(/\.[^.]+$/, ''),
        url: upload.url,
        full_path: upload.full_path,
        markdown: upload.markdown,
      });
    }
    return json(res, 404, { message: '404 Not Found' });
  }

  function gitTransfer(
    req: IncomingMessage,
    res: ServerResponse,
    url: URL,
    entry: Record<string, unknown>,
  ) {
    const project = PROJECTS.find((p) => url.pathname.startsWith(`/${p.path}.git/`));
    if (!project) {
      res.writeHead(403).end();
      return;
    }
    const receive =
      url.searchParams.get('service') === 'git-receive-pack' ||
      url.pathname.endsWith('/git-receive-pack');
    entry.service = receive ? 'receive-pack' : 'upload-pack';
    entry.project = project.id;
    const headsBefore =
      receive && req.method === 'POST'
        ? new Map(
            mrs
              .filter((m) => m.projectId === project.id)
              .map((m) => [m, head(project, m.source_branch)]),
          )
        : null;
    const child = spawn('git', ['http-backend'], {
      env: {
        ...gitEnv,
        GIT_PROJECT_ROOT: repos,
        GIT_HTTP_EXPORT_ALL: '1',
        REQUEST_METHOD: req.method,
        PATH_INFO: url.pathname,
        QUERY_STRING: url.search.slice(1),
        CONTENT_TYPE: req.headers['content-type'] ?? '',
        HTTP_CONTENT_ENCODING: req.headers['content-encoding'] ?? '',
        ...(req.headers['content-length'] ? { CONTENT_LENGTH: req.headers['content-length'] } : {}),
        // http-backend enables receive-pack for an authenticated user.
        REMOTE_USER: 'synthetic',
      },
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    req.pipe(child.stdin);
    const chunks: Buffer[] = [];
    child.stdout.on('data', (chunk: Buffer) => chunks.push(chunk));
    child.stderr.resume();
    child.on('close', (code) => {
      const data = Buffer.concat(chunks);
      const boundary = data.indexOf('\r\n\r\n');
      if (code !== 0 || boundary < 0) {
        res.writeHead(502).end();
        return;
      }
      let status = 200;
      for (const line of data.subarray(0, boundary).toString().split('\r\n')) {
        const i = line.indexOf(':');
        const name = line.slice(0, i);
        const value = line.slice(i + 1).trim();
        if (name.toLowerCase() === 'status') status = Number(value.split(' ')[0]);
        else res.setHeader(name, value);
      }
      res.writeHead(status).end(data.subarray(boundary + 4));
      // As GitLab does: a push to a merge request's source branch resolves
      // the pusher's (the token user's) pending To-Dos on that merge request.
      for (const [mr, before] of headsBefore ?? [])
        if (head(project, mr.source_branch) !== before)
          for (const todo of todos)
            if (todo.projectId === project.id && todo.iid === mr.iid && todo.state === 'pending')
              todo.state = 'done';
      // Each push: the branch heads it left.
      if (receive && req.method === 'POST')
        options.record({
          route: 'push',
          project: project.id,
          heads: Object.fromEntries(
            git(
              ['for-each-ref', '--format=%(refname:short) %(objectname)', 'refs/heads'],
              bareRepository(options.dir, project),
            )
              .split('\n')
              .filter(Boolean)
              .map((line) => line.split(' ')),
          ),
        });
    });
  }

  const server = https.createServer({ key: options.key, cert: options.cert }, (req, res) => {
    const url = new URL(req.url ?? '/', 'https://gitlab.example.com');
    const remote = (req.socket.remoteAddress ?? '').replace(/^::ffff:/, '');
    if (req.method === 'GET' && url.pathname === '/-/t3-probe') {
      options.record({ route: 'probe', remote });
      res.writeHead(200, { 'content-type': 'text/plain' }).end(`${PROBE_ANSWER}\n`);
      return;
    }
    if (url.pathname === '/-/t3-control' || url.pathname === '/-/t3-state') {
      if (req.headers[CONTROL_HEADER] !== options.controlToken) {
        res.writeHead(403).end();
        return;
      }
      if (req.method === 'GET') {
        const state: FakeState = {
          mrs: mrs.map((mr) => ({
            ...mr,
            sha: head(
              PROJECTS.find((p) => p.id === mr.projectId)!,
              mr.source_branch,
            ),
          })),
          uploads,
          pipelines,
          notes,
          todos: todos.map(({ id, noteId, state }) => ({ id, noteId, state })),
        };
        json(res, 200, state);
        return;
      }
      void readBody(req).then((raw) => {
        const change = JSON.parse(raw.toString('utf8')) as FakeControl;
        options.record({ route: 'control', change });
        if (change.hang) control.hang = change.hang;
        if (change.refuse) control.refuse = change.refuse;
        if (change.release) control.release = change.release;
        if (change.developerAccess)
          developerAccess.set(change.developerAccess.projectId, change.developerAccess.level);
        if (change.mention) {
          const { projectId, iid, todoId, noteId, discussionId, body, author } = change.mention;
          notes.push({ projectId, iid, discussionId, id: noteId, body, author });
          todos.push({ id: todoId, noteId, projectId, iid, state: 'pending' });
        }
        if (change.mr) {
          const mr = mrs.find(
            (m) => m.projectId === change.mr!.projectId && m.iid === change.mr!.iid,
          );
          if (!mr) return json(res, 404, { message: 'no such merge request' });
          if (change.mr.state) {
            mr.state = change.mr.state;
            mr.closed_by = mr.state === 'closed' ? 1 : null;
          }
          if (change.mr.title) mr.title = change.mr.title;
          if (change.mr.target_branch) mr.target_branch = change.mr.target_branch;
          mr.updated_at = new Date().toISOString();
        }
        if (change.pipeline) {
          const { projectId, iid, id, status } = change.pipeline;
          const mr = mrs.find((m) => m.projectId === projectId && m.iid === iid);
          const project = PROJECTS.find((p) => p.id === projectId);
          const sha =
            change.pipeline.sha ?? (mr && project ? head(project, mr.source_branch) : null);
          if (!mr || !sha) return json(res, 404, { message: 'no such merge request' });
          const existing = pipelines.find((p) => p.projectId === projectId && p.id === id);
          if (existing) {
            existing.status = status;
            if (change.pipeline.jobs) existing.jobs = change.pipeline.jobs;
          } else
            pipelines.push({
              projectId,
              iid,
              id,
              sha,
              status,
              jobs: change.pipeline.jobs ?? [],
              created_at: new Date().toISOString(),
            });
        }
        json(res, 200, { ok: true });
      });
      return;
    }
    const basic = `Basic ${Buffer.from(`oauth2:${options.credential}`).toString('base64')}`;
    const isApi = url.pathname.startsWith('/api/v4/');
    const authorized = isApi
      ? req.headers['private-token'] === options.credential
      : req.headers.authorization === basic;
    const entry: Record<string, unknown> = {
      route: isApi ? 'api' : 'git',
      method: req.method,
      path: url.pathname,
      authorized,
      // A credential travels in a header only, never in the URL.
      credentialInUrl: (req.url ?? '').includes(options.credential),
      remote,
    };
    if (!authorized) {
      options.record(entry);
      if (isApi) json(res, 401, { message: '401 Unauthorized' });
      else res.writeHead(401, { 'www-authenticate': 'Basic realm="GitLab"' }).end();
      return;
    }
    if (!isApi) {
      gitTransfer(req, res, url, entry);
      options.record(entry);
      return;
    }
    // Recorded once the route is known; a held answer is recorded as such.
    res.on('finish', () => options.record({ ...entry, status: res.statusCode }));
    void api(req, res, url, entry)
      .then(() => {
        if (entry.hung) options.record({ ...entry, status: null });
      })
      .catch(() => {
        if (!res.headersSent) json(res, 500, { message: '500 Internal Server Error' });
      });
  });
  return server;
}
