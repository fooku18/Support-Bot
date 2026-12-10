/**
 * Sandbox mode's tools after the plan is confirmed: repository rule files,
 * the run's hold on the lifecycle lock, resumes, commands, processes,
 * Compose, media, git dependencies and the workspace's record files.
 */
import fs from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanupHarnesses } from '../../../sandbox/test/helpers.js';
import { SandboxRuntime } from '../../src/application/bindings/sandbox-runtime.js';
import { readGitDependencies } from '../../src/domain/sandbox/git-dependencies.js';
import { DaemonClient } from '../../src/infrastructure/sandbox/daemon-client.js';
import { ContextBudgetProcessor } from '../../src/mastra/runtime/context-budget.js';
import { composeProjectName, type SandboxToolsContext } from '../../src/mastra/tools/sandbox.js';
import {
  cleanupSessionFixtures,
  PROJECT,
  SLUG,
  WORKSPACE_ID,
} from '../infrastructure/sandbox/session-fixtures.js';
import { GITLAB_TOKEN, tree, toolsFixture } from './sandbox-tools-fixtures.js';

afterEach(async () => {
  vi.restoreAllMocks();
  await cleanupHarnesses();
  cleanupSessionFixtures();
});

describe('repository rule files', () => {
  const RULES = {
    id: 78,
    path: 'group/rules',
    files: {
      'AGENTS.md': 'ROOT_RULES\n',
      'web/AGENTS.md': 'WEB_RULES\n',
      'web/src/app.ts': 'export {};\n',
      '.claude/rules/sql.md': '---\npaths: ["**/*.sql"]\n---\nSQL_RULES\n',
    },
  };
  const rules = async (t: Awaited<ReturnType<typeof toolsFixture>>) =>
    (await t.binding().rules(32 * 1024)) ?? '';

  it('the clone and each read add rule files with a note; a later run shows the root files in its first request and refuses writes until their rules were shown', async () => {
    const t = await toolsFixture({ projects: [RULES] });
    const cloned = await t.text('clone_repository', { project: 'group/rules' });
    expect(cloned).toContain('Repository rules updated: group__rules/AGENTS.md.');
    expect(cloned).not.toContain('ROOT_RULES');
    expect(await rules(t)).toContain('ROOT_RULES');
    expect(await rules(t)).not.toContain('WEB_RULES');
    const read = await t.text('mastra_workspace_read_file', {
      path: 'group__rules/web/src/app.ts',
    });
    expect(read).toContain('Repository rules updated: group__rules/web/AGENTS.md.');
    expect(read).not.toContain('WEB_RULES');
    expect(await rules(t)).toContain('WEB_RULES');
    expect(await rules(t)).not.toContain('SQL_RULES');
    expect(
      await t.text('mastra_workspace_read_file', { path: 'group__rules/web/src/app.ts' }),
    ).not.toContain('Repository rules updated');
    expect(t.acquires()).toBe(0);

    t.confirm();
    await t.nextRun();
    const first = await rules(t);
    expect(first).toContain('ROOT_RULES');
    expect(first).not.toContain('WEB_RULES');
    const write = { path: 'group__rules/web/db/q.sql', content: 'select 1;\n' };
    const other = { path: 'group__rules/web/db/r.sql', content: 'select 2;\n' };
    const step = await Promise.all(
      [write, other].map((args) =>
        t.call('mastra_workspace_write_file', args).catch((error: unknown) => error),
      ),
    );
    expect(step[0]).toMatchObject({
      message: expect.stringContaining(
        'Repository rules updated: group__rules/.claude/rules/sql.md, group__rules/web/AGENTS.md; they apply to group__rules/web/db/q.sql; check them in the Repository rules message, read any it does not show with read_file, and repeat the write.',
      ),
    });
    expect(step[1]).toMatchObject({
      message: expect.stringContaining(
        'Repository rules updated: group__rules/.claude/rules/sql.md, group__rules/web/AGENTS.md; they apply to group__rules/web/db/r.sql',
      ),
    });
    expect(await rules(t)).toContain('SQL_RULES');
    expect(await t.text('mastra_workspace_write_file', write)).toContain('Wrote 10 bytes');
    expect(await t.text('mastra_workspace_write_file', other)).toContain('Wrote 10 bytes');
    await t.call('mastra_workspace_write_file', {
      path: 'group__rules/web/AGENTS.md',
      content: 'CHANGED\n',
    });
    await t.nextRun();
    await expect(
      t.call('mastra_workspace_edit_file', {
        path: 'group__rules/web/db/q.sql',
        old_string: 'select 1;',
        new_string: 'select 2;',
      }),
    ).rejects.toThrow('read any it does not show with read_file, and repeat the write');
    expect(await rules(t)).toContain('WEB_RULES');
    expect(await rules(t)).not.toContain('CHANGED');
  });

  it('drives two model requests through the context budget: a write waits for the request that shows its rules', async () => {
    const t = await toolsFixture({ projects: [RULES] });
    await t.call('clone_repository', { project: 'group/rules' });
    t.confirm();
    await t.nextRun();
    const processor = new ContextBudgetProcessor(100_000, (maxChars) =>
      t.binding().rules(maxChars),
    );
    const request = async () =>
      JSON.stringify(
        await processor.processLLMRequest({
          prompt: [
            { role: 'system', content: 'instructions' },
            { role: 'user', content: [{ type: 'text', text: 'carry out the plan' }] },
          ],
        } as never),
      );
    const first = await request();
    expect(first).toContain('ROOT_RULES');
    expect(first).not.toContain('WEB_RULES');
    expect(
      await t.text('mastra_workspace_read_file', { path: 'group__rules/web/src/app.ts' }),
    ).toContain('Repository rules updated: group__rules/web/AGENTS.md.');
    const write = { path: 'group__rules/web/src/app.ts', content: 'export const a = 1;\n' };
    await expect(t.call('mastra_workspace_write_file', write)).rejects.toThrow(
      'Repository rules updated: group__rules/web/AGENTS.md; they apply to group__rules/web/src/app.ts; check them in the Repository rules message, read any it does not show with read_file, and repeat the write.',
    );
    expect(await request()).toContain('WEB_RULES');
    expect(await t.text('mastra_workspace_write_file', write)).toContain('Wrote');
  });

  it('a revoked GitLab binding stops the rules message from the next request on', async () => {
    const t = await toolsFixture({ projects: [RULES] });
    await t.call('clone_repository', { project: 'group/rules' });
    let revoked = false;
    await t.nextRun({
      authorize: async () => {
        if (revoked) throw new Error('service_binding_revoked');
      },
    });
    expect(await rules(t)).toContain('ROOT_RULES');
    revoked = true;
    expect(await rules(t)).toBe('');
    revoked = false;
    expect(await rules(t)).toContain('ROOT_RULES');
  });

  it('a write under a revoked binding discovers no rules', async () => {
    const t = await toolsFixture({ projects: [RULES] });
    await t.call('clone_repository', { project: 'group/rules' });
    t.confirm();
    let revoked = false;
    await t.nextRun({
      authorize: async () => {
        if (revoked) throw new Error('service_binding_revoked');
      },
    });
    expect(await rules(t)).toContain('ROOT_RULES');
    revoked = true;
    await expect(
      t.call('mastra_workspace_write_file', { path: 'group__rules/web/db/q.sql', content: 'x' }),
    ).rejects.toThrow('service_binding_revoked');
    revoked = false;
    const after = await rules(t);
    expect(after).not.toContain('WEB_RULES');
    expect(after).not.toContain('SQL_RULES');
  });

  it('a binding revoked while the rules are collected shows nothing and marks nothing shown', async () => {
    const t = await toolsFixture({ projects: [RULES] });
    await t.call('clone_repository', { project: 'group/rules' });
    t.confirm();
    let revoked = false;
    await t.nextRun({
      authorize: async () => {
        if (revoked) throw new Error('service_binding_revoked');
      },
      gitlab: async (operation) => {
        const result = await t.gitlab(operation);
        if (operation.kind === 'get_project') revoked = true;
        return result;
      },
    });
    expect(await rules(t)).toBe('');
    revoked = false;
    await expect(
      t.call('mastra_workspace_write_file', { path: 'group__rules/top.txt', content: 'x' }),
    ).rejects.toThrow(
      'Repository rules updated: group__rules/AGENTS.md; they apply to group__rules/top.txt; check them in the Repository rules message, read any it does not show with read_file, and repeat the write.',
    );
  });

  it('retries an access check GitLab did not answer, and keeps a refusal for the run', async () => {
    const t = await toolsFixture({ projects: [RULES] });
    await t.call('clone_repository', { project: 'group/rules' });
    const unidentified: Record<string, unknown> = {
      partial: { id: 78 },
      null: { id: null, path_with_namespace: null },
      typed: { id: '78', path_with_namespace: 'group/rules' },
      empty: { id: 78, path_with_namespace: '' },
    };
    let answers: string[] = ['throw', 'timeout', ...Object.keys(unidentified)];
    let checks = 0;
    const gitlab: SandboxToolsContext['gitlab'] = async (operation) => {
      if (operation.kind !== 'get_project') return t.gitlab(operation);
      checks++;
      const answer = answers.shift() ?? 'ok';
      if (answer === 'throw') throw new Error('socket hang up');
      if (answer === 'ok') return t.gitlab(operation);
      if (answer in unidentified) {
        const full = await t.gitlab(operation);
        return { ...full, data: unidentified[answer] };
      }
      return {
        ok: false,
        operation: operation.kind,
        project: '78',
        data: null,
        pagination: {},
        truncated: false,
        warnings: [],
        errorCategory: answer === 'timeout' ? 'timeout' : 'not_found',
        error: answer,
      };
    };
    const read = () =>
      t.call('mastra_workspace_read_file', { path: 'group__rules/web/src/app.ts' });
    await t.nextRun({ gitlab });
    expect(await rules(t)).toBe('');
    for (let refused = 0; refused < 5; refused++)
      await expect(read()).rejects.toThrow(/Refused for now: GitLab did not answer/);
    expect(await rules(t)).toContain('ROOT_RULES');
    expect(JSON.stringify(await read())).toContain('export');
    expect(checks).toBe(7);

    answers = ['not_found'];
    await t.nextRun({ gitlab });
    await expect(read()).rejects.toThrow(/is not readable/);
    expect(await rules(t)).toBe('');
    await expect(read()).rejects.toThrow(/is not readable/);
    expect(checks).toBe(8);
  });

  it('lets a cancellation through the rules callback', async () => {
    const t = await toolsFixture({ projects: [RULES] });
    await t.call('clone_repository', { project: 'group/rules' });
    await t.nextRun();
    t.controller().abort();
    await expect(t.binding().rules(32 * 1024)).rejects.toThrow();
    await t.nextRun({
      gitlab: async () => {
        t.controller().abort();
        throw new DOMException('This operation was aborted', 'AbortError');
      },
    });
    await expect(t.binding().rules(32 * 1024)).rejects.toThrow(/aborted/);
    await t.nextRun({
      gitlab: async (operation) => {
        t.controller().abort();
        return {
          ok: false,
          operation: operation.kind,
          project: '78',
          data: null,
          pagination: {},
          truncated: false,
          warnings: [],
          errorCategory: 'timeout',
          error: 'timeout',
        };
      },
    });
    await expect(t.binding().rules(32 * 1024)).rejects.toThrow(/aborted/);
  });

  it('a run whose workspace access is gone shows none of its rules', async () => {
    const t = await toolsFixture({ projects: [RULES] });
    await t.call('clone_repository', { project: 'group/rules' });
    t.confirm();
    await t.nextRun({
      gitlab: async (operation) => ({
        ok: false,
        operation: operation.kind,
        project: '78',
        data: null,
        pagination: {},
        truncated: false,
        warnings: [],
        error: '404 Project Not Found',
      }),
    });
    expect(await rules(t)).toBe('');
    for (const [name, args] of [
      ['mastra_workspace_read_file', { path: 'group__rules/web/src/app.ts' }],
      ['mastra_workspace_write_file', { path: 'group__rules/web/x.ts', content: 'x' }],
      ['exec', { command: 'true' }],
    ] as Array<[string, unknown]>)
      await expect(t.call(name, args), name).rejects.toThrow(/is not readable/);
    expect(await rules(t)).toBe('');
    await t.nextRun({ gitlabHost: 'gitlab.example.org' });
    expect(await rules(t)).toBe('');
    await expect(
      t.call('mastra_workspace_read_file', { path: 'group__rules/web/src/app.ts' }),
    ).rejects.toThrow(/another GitLab instance/);
    expect(await rules(t)).toBe('');
  });
});

describe('the lifecycle in a run', () => {
  it('holds the lifecycle lock for the whole run (no acquire before its first step), and leaves the sandbox hot', async () => {
    const t = await toolsFixture();
    // Without a confirmed plan, a run takes no hold either.
    expect(t.provider.calls).toEqual([]);
    t.confirm();
    await t.nextRun();
    expect(t.provider.leased.has(WORKSPACE_ID)).toBe(true);
    expect(t.provider.calls).toEqual([`lease ${WORKSPACE_ID}`]);
    await t.call('clone_repository', { project: PROJECT });
    expect(t.status).toEqual(['Starting the sandbox (up to 2 min)…']);
    expect(t.provider.calls).toEqual([`lease ${WORKSPACE_ID}`, `acquire ${WORKSPACE_ID}`]);
    t.binding().close();
    expect(t.provider.leased.has(WORKSPACE_ID)).toBe(false);
    expect(t.provider.states.get(WORKSPACE_ID)).toBe('hot');
    expect(t.provider.calls.filter((c) => /^(suspend|close) /.test(c))).toEqual([]);
  });

  it('a follow-up run in the same thread resumes the suspended sandbox (no new claim)', async () => {
    const t = await toolsFixture();
    t.confirm();
    await t.nextRun();
    await t.call('clone_repository', { project: PROJECT });
    await t.text('exec', { command: 'printf kept > made.txt' });
    const uploads = t.uploads();
    await t.nextRun();
    // The idle sweep suspended it between the runs: pod gone, claim kept.
    await t.suspend();
    const result = await t.text('exec', { command: 'cat made.txt' });
    expect(result.startsWith('The sandbox was resumed')).toBe(true);
    expect(result).toContain('kept');
    expect(t.uploads()).toBe(uploads);
    const acquires = t.provider.calls.filter((c) => c.startsWith('acquire'));
    expect(acquires).toHaveLength(2);
    expect(result).not.toMatch(/new sandbox/);
  });

  it('after a cancel: the lifecycle suspends once the run stopped, and the next run resumes it', async () => {
    const t = await toolsFixture();
    t.confirm();
    await t.nextRun();
    await t.call('clone_repository', { project: PROJECT });
    const runtime = new SandboxRuntime({
      provider: () => t.provider,
      commandTimeoutMs: 10_000,
      log: t.log,
    });
    await runtime.start();
    // The user cancels: the run stops (its hold released), then the lifecycle suspends.
    t.controller().abort();
    t.binding().close();
    await runtime.afterCancel(WORKSPACE_ID);
    expect(t.provider.states.get(WORKSPACE_ID)).toBe('suspended');
    await t.suspend();
    await t.nextRun();
    const result = await t.text('exec', { command: 'echo back' });
    expect(result.startsWith('The sandbox was resumed')).toBe(true);
    expect(t.provider.calls.filter((c) => c.startsWith('suspend'))).toHaveLength(2);
  });
});

describe('commands and processes', () => {
  it('a gateway’s 503 to a command’s start is no daemon refusal: the step fails instead of reporting it not run', async () => {
    const t = await toolsFixture();
    t.confirm();
    await t.nextRun();
    await t.call('clone_repository', { project: PROJECT });
    const server = http.createServer((_req, res) => {
      res.writeHead(503, { 'content-type': 'text/plain' });
      res.end('no healthy upstream');
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/`;
    const exec = DaemonClient.prototype.exec;
    vi.spyOn(DaemonClient.prototype, 'exec').mockImplementationOnce((request, signal) =>
      exec.call(new DaemonClient(url, 'token'), request, signal),
    );
    try {
      const outcome = await t
        .text('exec', { command: 'true' })
        .catch((error: unknown) => `threw: ${(error as Error).message}`);
      // Whether the command started behind the gateway is unknown, so it is not reported as not run.
      expect(outcome).toMatch(/^threw: sandbox daemon answered 503 without its error body/);
    } finally {
      server.closeAllConnections();
      await new Promise((resolve) => server.close(resolve));
    }
  });

  it('a verify longer than SANDBOX_COMMAND_TIMEOUT_MS completes; exec stays capped', async () => {
    const t = await toolsFixture({ commandTimeoutMs: 1000 });
    t.confirm();
    await t.nextRun();
    await t.call('clone_repository', { project: PROJECT });
    const verified = await t.text('verify', { command: 'sleep 1.5 && echo checked' });
    expect(verified).toMatch(/^The check succeeded/);
    expect(verified).toContain('checked');
    expect(verified).toContain('[verification passed');
    expect(await t.text('exec', { command: 'sleep 1.5 && echo late' })).toMatch(
      /^The command timed out/,
    );
  });

  it('starts, follows, waits for and stops a background process, then mirrors its changes', async () => {
    const t = await toolsFixture();
    t.confirm();
    await t.nextRun();
    await t.call('clone_repository', { project: PROJECT });
    const port = 20_000 + Math.floor(Math.random() * 20_000);
    const started = await t.text('start_process', {
      command: `echo booting; printf served > served.txt; exec node -e "require('net').createServer().listen(${port}, '127.0.0.1')"`,
    });
    const id = /Started process (\S+) /.exec(started)?.[1];
    expect(id).toBeTruthy();
    expect(await t.text('wait_for_port', { port, timeoutSeconds: 10, process: id })).toBe(
      `Port ${port} is open.`,
    );
    expect(await t.text('process_logs', { id })).toMatch(/running/);
    const stopped = await t.text('stop_process', { id });
    expect(stopped).toMatch(/killed by SIG/);
    expect(fs.readFileSync(path.join(t.mirrorDir, 'served.txt'), 'utf8')).toBe('served');
    // A process that exits on its own reports its code.
    const quick = /Started process (\S+) /.exec(
      await t.text('start_process', { command: 'echo bye; exit 4' }),
    )?.[1];
    let logs = '';
    for (let i = 0; i < 100 && !/exited/.test(logs); i += 1) {
      logs = await t.text('process_logs', { id: quick });
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    expect(logs).toMatch(/exited with code 4/);
  });
});

/** Every `docker compose` argv the harness's fake Docker CLI was called with, in order. */
function composeCalls(t: { harness(): { record: string } }): string[][] {
  const log = path.join(t.harness().record, 'cli-args.log');
  return (fs.existsSync(log) ? fs.readFileSync(log, 'utf8') : '')
    .split('\n')
    .filter(Boolean)
    .map((line) => (JSON.parse(line) as { args: string[] }).args)
    .filter((args) => args[0] === 'compose');
}

/** The `-f` files of a `docker compose` argv. */
const composeFiles = (args: string[]) =>
  args.flatMap((arg, i) => (args[i - 1] === '-f' ? [arg] : []));

/** The YAML below the header (its comments name the run's port conflicts). */
const overrideBody = (yaml: string) => yaml.slice(yaml.indexOf('\nservices:'));

describe('Compose through the tool', () => {
  const COMPOSE = [
    'services:',
    '  web:',
    '    image: nginx:1.27',
    '    ports:',
    '      - "8080:80"',
    '  api:',
    '    build: .',
    '    environment:',
    '      PORT: "3000"',
    '',
  ].join('\n');
  const OVERRIDE = ['services:', '  api:', '    environment:', '      DEBUG: "1"', ''].join('\n');

  it('stores the override outside the checkout, runs it after the repository’s own files, shows it, and compose_down passes the same one', async () => {
    const t = await toolsFixture({
      projects: [
        {
          id: 88,
          path: 'group/stack',
          files: { 'compose.yaml': COMPOSE, 'compose.override.yaml': OVERRIDE, 'README.md': 'x\n' },
        },
        { id: 89, path: 'group/other', files: { 'compose.yaml': COMPOSE } },
      ],
    });
    t.confirm();
    await t.nextRun();
    await t.call('clone_repository', { project: 'group/stack' });
    await t.call('clone_repository', { project: 'group/other' });
    const up = await t.text('compose_up', { project: 'group/stack' });
    const name = composeProjectName('group__stack');
    const overrides = path.join(t.harness().workspace, '.sandbox', 'compose-overrides');
    const stored = path.join(overrides, `${name}.yml`);
    const written = fs.readFileSync(stored, 'utf8');
    expect(written).toContain('network_mode: host');
    expect(written).toContain('NX_NATIVE_COMMAND_RUNNER');
    // The result shows the YAML, where it is and the command that ran.
    expect(up).toContain(`Override ${stored} (generated;`);
    expect(up).toContain(written.slice(0, 2000));
    expect(up).toContain(
      `Command (in group__stack): 'docker' 'compose' '-p' '${name}' '-f' 'compose.yaml' '-f' 'compose.override.yaml' '-f' '${stored}' 'up'`,
    );
    expect(up).toContain('in $TMPDIR');
    expect(up).toContain(
      'run the command above with exec, adding -f <that file> after the override',
    );
    expect(up).toContain('set GOPRIVATE in your file for the services and build args that need it');
    expect(up).toMatch(/web: listens on 80\/tcp \(published 8080 → reach it on 80\/tcp\)/);
    expect(up).toMatch(/api: listens on 3000\/tcp/);
    expect(composeCalls(t)).toContainEqual([
      'compose',
      '-p',
      name,
      '-f',
      'compose.yaml',
      '-f',
      'compose.override.yaml',
      '-f',
      stored,
      'up',
      '-d',
      '--build',
      '--remove-orphans',
    ]);
    // Nothing in the checkout, nothing for git to ignore, nothing mirrored.
    const sandbox = path.join(t.harness().workspace, 'group__stack');
    expect(fs.readdirSync(sandbox).filter((entry) => entry.includes('support-agent'))).toEqual([]);
    const exclude = path.join(sandbox, '.git', 'info', 'exclude');
    expect(fs.existsSync(exclude) ? fs.readFileSync(exclude, 'utf8') : '').not.toContain(
      'support-agent',
    );
    // The other checkout's stack is its own project and override; the first stack's ports are reserved.
    const other = await t.text('compose_up', { project: 'group/other' });
    expect(other).toMatch(/PORT CONFLICT 80\/tcp: web, group__stack web/);
    expect(other).toMatch(/PORT CONFLICT 3000\/tcp: api, group__stack api/);
    expect(composeProjectName('group__other')).not.toBe(name);
    expect(composeFiles(composeCalls(t).at(-1)!).at(-1)).toBe(
      path.join(overrides, `${composeProjectName('group__other')}.yml`),
    );
    // compose_down passes the same stored override, with the same settings.
    const down = await t.text('compose_down', { project: 'group/stack' });
    expect(down).toMatch(/^docker compose down/);
    const last = composeCalls(t).at(-1)!;
    expect(last.slice(-2)).toEqual(['down', '--remove-orphans']);
    expect(last).not.toContain('-v');
    expect(composeFiles(last)).toEqual(['compose.yaml', 'compose.override.yaml', stored]);
    expect(overrideBody(fs.readFileSync(stored, 'utf8'))).toBe(overrideBody(written));
  });
});

describe('a command’s file named like the old checkout override', () => {
  const COMPOSE = ['services:', '  web:', '    image: nginx:1.27', ''].join('\n');
  /** Where 95de187 wrote the override; now a name like any other. */
  const FILE = 'docker-compose.support-agent.yml';
  const MINE = ['services:', '  web:', '    environment:', '      MINE: "1"', ''].join('\n');

  /**
   * Runs `meanwhile` once, right before compose_up sends its override to the
   * daemon, wherever it goes (95de187 wrote it into the checkout through the
   * file API): every daemon call goes through the client's `request`.
   */
  function beforeOverrideSent(meanwhile: () => void) {
    const proto = DaemonClient.prototype as unknown as {
      request(options: { method: string; path: string }, ...rest: unknown[]): Promise<unknown>;
    };
    const request = proto.request;
    let done = false;
    vi.spyOn(proto, 'request').mockImplementation(function (this: unknown, options, ...rest) {
      if (
        !done &&
        options.method === 'PUT' &&
        (options.path.startsWith('v1/compose-overrides/') || options.path.includes(FILE))
      ) {
        done = true;
        meanwhile();
      }
      return request.call(this, options, ...rest);
    });
  }

  async function stack(files: Record<string, string> = {}) {
    const t = await toolsFixture({
      projects: [{ id: 89, path: 'group/other', files: { 'compose.yaml': COMPOSE, ...files } }],
    });
    t.confirm();
    await t.nextRun();
    await t.call('clone_repository', { project: 'group/other' });
    const workspace = t.harness().workspace;
    const dir = path.join(workspace, '.sandbox', 'compose-overrides');
    return {
      t,
      file: path.join(workspace, 'group__other', FILE),
      dir,
      stored: path.join(dir, `${composeProjectName('group__other')}.yml`),
      /** A file outside everything: a link planted in the daemon's directory points here. */
      victim: path.join(t.harness().root, 'victim.yml'),
    };
  }

  /** The stack started with the stored override only, which holds the generated YAML. */
  function expectGeneratedOnly(
    t: Awaited<ReturnType<typeof stack>>['t'],
    stored: string,
    result: string,
  ) {
    const last = composeCalls(t).at(-1)!;
    expect(last.slice(-4)).toEqual(['up', '-d', '--build', '--remove-orphans']);
    expect(composeFiles(last)).toEqual(['compose.yaml', stored]);
    expect(fs.lstatSync(stored).isFile()).toBe(true);
    const yaml = fs.readFileSync(stored, 'utf8');
    expect(yaml).toMatch(/^# Generated by the support agent's compose_up/);
    expect(yaml).not.toContain('MINE');
    expect(result).toContain(yaml.slice(0, 2000));
  }

  it('a command’s file there before compose_up, and a link and a file it planted in the override directory: untouched, unused, the stack starts', async () => {
    const { t, file, dir, stored, victim } = await stack();
    fs.writeFileSync(victim, 'theirs\n');
    // A command, as the command account: its own file in the checkout, a link at the
    // stored override's name and a file of its own in the daemon's directory. (Under
    // the image the directory is root's and refuses both; the contract test checks that.)
    await t.text('exec', {
      project: 'group/other',
      command: [
        `printf '%b' ${JSON.stringify(MINE)} > ${FILE}`,
        `mkdir -p ${dir}`,
        `ln -s ${victim} ${stored}`,
        `printf 'services: {}' > ${dir}/planted.yml`,
      ].join(' && '),
    });
    const up = await t.text('compose_up', { project: 'group/other' });
    // Ran, not refused (the harness's Docker CLI only records the call).
    expect(up).toMatch(/^docker compose up \(project group__other-[0-9a-f]{8}\)/);
    expectGeneratedOnly(t, stored, up);
    expect(fs.readFileSync(file, 'utf8')).toBe(MINE);
    expect(fs.readFileSync(victim, 'utf8')).toBe('theirs\n');
    expect(composeCalls(t).flat().join(' ')).not.toMatch(/planted|support-agent\.yml/);
    // It is the command's file like any other: mirrored, never hidden from git.
    expect(fs.readFileSync(path.join(t.paths.checkouts, 'group__other', FILE), 'utf8')).toBe(MINE);
  });

  it('a file a command puts there while compose_up runs, also over the previous one keeping its time, keeps its bytes and is never used', async () => {
    const { t, file, stored, victim } = await stack();
    fs.writeFileSync(victim, 'theirs\n');
    await t.text('compose_up', { project: 'group/other' });
    // A background process installs its own file while the second compose_up runs,
    // with the time of the file it replaces (the case an mtime check can't tell), and
    // a link at the stored override's name.
    beforeOverrideSent(() => {
      const before = fs.existsSync(file) ? fs.statSync(file) : null;
      fs.writeFileSync(`${file}.new`, MINE);
      if (before !== null) fs.utimesSync(`${file}.new`, before.atime, before.mtime);
      fs.renameSync(`${file}.new`, file);
      fs.mkdirSync(path.dirname(stored), { recursive: true });
      fs.rmSync(stored, { force: true });
      fs.symlinkSync(victim, stored);
    });
    const up = await t.text('compose_up', { project: 'group/other' });
    expect(fs.readFileSync(file, 'utf8')).toBe(MINE);
    // Ran, not refused (the harness's Docker CLI only records the call).
    expect(up).toMatch(/^docker compose up \(project group__other-[0-9a-f]{8}\)/);
    expectGeneratedOnly(t, stored, up);
    expect(fs.readFileSync(victim, 'utf8')).toBe('theirs\n');
  });

  it('a file of that name the repository tracks is neither changed nor used', async () => {
    const { t, file, stored } = await stack({ [FILE]: MINE });
    const up = await t.text('compose_up', { project: 'group/other' });
    expectGeneratedOnly(t, stored, up);
    await t.text('compose_down', { project: 'group/other' });
    expect(composeFiles(composeCalls(t).at(-1)!)).toEqual(['compose.yaml', stored]);
    expect(fs.readFileSync(file, 'utf8')).toBe(MINE);
    expect(fs.readFileSync(path.join(t.paths.checkouts, 'group__other', FILE), 'utf8')).toBe(MINE);
  });
});

describe('screenshots and videos', () => {
  it('returns the PNG to the model with the console errors and keeps it in .media', async () => {
    const t = await toolsFixture();
    t.confirm();
    await t.nextRun();
    await t.call('clone_repository', { project: PROJECT });
    const shot = (await t.call('screenshot', { url: 'http://localhost:3000/' })) as {
      text: string;
      png: string;
    };
    expect(shot.text).toMatch(
      /^Screenshot of http:\/\/localhost:3000\/ \(screenshot-.*\.png in \/workspace\/\.media\)/,
    );
    expect(Buffer.from(shot.png, 'base64').toString()).toBe('png of http://localhost:3000/');
    const tool = t.binding().tools.screenshot as unknown as { toModelOutput(o: unknown): unknown };
    expect(tool.toModelOutput(shot)).toEqual({
      type: 'content',
      value: [
        { type: 'text', text: shot.text },
        { type: 'media', data: shot.png, mediaType: 'image/png' },
      ],
    });
  });

  it('record_video bounds: 1 to 30 seconds, a too large video refused, the file named and kept', async () => {
    const t = await toolsFixture();
    t.confirm();
    await t.nextRun();
    await t.call('clone_repository', { project: PROJECT });
    for (const seconds of [0, 31, 2.5])
      expect(
        await t.call('record_video', { url: 'http://localhost:3000/', seconds }),
        String(seconds),
      ).toMatchObject({ error: true });
    await expect(
      t.call('record_video', { url: 'http://localhost:3000/huge', seconds: 2 }),
    ).rejects.toThrow(/too-large/);
    const recorded = await t.text('record_video', { url: 'http://localhost:3000/', seconds: 2 });
    const name = /Recorded (video-\S+\.mp4) /.exec(recorded)?.[1];
    expect(name).toBeTruthy();
    expect(recorded).toMatch(/stays in \/workspace\/\.media/);
    expect(fs.existsSync(path.join(t.harness().workspace, '.media', name!))).toBe(true);
  });
});

describe('provide_git_dependency', () => {
  const API = { id: 90, path: 'group/api', files: { 'README.md': 'the api\n' } };

  it('refuses a project outside the read policy before any acquire or upload', async () => {
    const t = await toolsFixture({ projects: [API] });
    t.confirm();
    await t.nextRun();
    await expect(t.call('provide_git_dependency', { project: 'group/secret' })).rejects.toThrow(
      /group\/secret is not readable with this channel's GitLab access/,
    );
    expect(t.acquires()).toBe(0);
  });

  it('provides group/api without a credential in the sandbox; other repositories still go over the network', async () => {
    const t = await toolsFixture({ projects: [API] });
    t.confirm();
    await t.nextRun();
    await t.call('clone_repository', { project: PROJECT });
    const provided = await t.text('provide_git_dependency', { project: 'group/api' });
    expect(provided).toMatch(/^Provided group\/api \(main at [0-9a-f]{12}\)/);
    const deps = path.join(t.harness().workspace, '.git-deps');
    const files = tree(deps);
    expect(Object.keys(files).some((file) => file.startsWith('127.0.0.1/group/api.git/'))).toBe(
      true,
    );
    const basic = Buffer.from(`oauth2:${GITLAB_TOKEN}`).toString('base64');
    for (const [file, content] of Object.entries(tree(t.harness().workspace))) {
      expect(content.includes(GITLAB_TOKEN), file).toBe(false);
      expect(content.includes(basic), file).toBe(false);
    }
    // At the gitconfig level, through a command's GIT_CONFIG_GLOBAL.
    const url = async (target: string) =>
      (await t.text('exec', { command: `git ls-remote --get-url ${target}` })).split('\n').at(-2);
    expect(await url('git@127.0.0.1:group/api.git')).toBe(
      path.join(deps, '127.0.0.1', 'group', 'api.git'),
    );
    for (const target of [
      'git@127.0.0.1:group/api-client.git',
      'https://127.0.0.1/group/api-client.git',
      'ssh://git@127.0.0.1/other/repo.git',
      'https://127.0.0.1/group/apis.git',
    ])
      expect(await url(target), target).toBe(target);
    expect(files.gitconfig).not.toMatch(
      /insteadOf = (git@|ssh:\/\/git@|https:\/\/)127\.0\.0\.1[/:]?$/m,
    );
    expect(files.gitconfig).not.toMatch(/proxy/i);
  });
});

describe('the trusted origin of a thread’s checkouts and git dependencies', () => {
  const API = { id: 90, path: 'group/api', files: { 'README.md': 'the api\n' } };
  const notFound = (operation: { kind: 'get_project' }) => ({
    ok: false,
    operation: operation.kind,
    project: '90',
    data: null,
    pagination: {},
    truncated: false,
    warnings: [],
    error: '404 Project Not Found',
  });

  /** The dependency records as each daemon upload of a dependency found them, at its start. */
  function recordsAtUpload(t: Awaited<ReturnType<typeof toolsFixture>>) {
    const seen: unknown[] = [];
    const upload = DaemonClient.prototype.provideGitDependency;
    vi.spyOn(DaemonClient.prototype, 'provideGitDependency').mockImplementation(function (
      this: DaemonClient,
      ...args: Parameters<DaemonClient['provideGitDependency']>
    ) {
      seen.push(readGitDependencies(t.paths));
      return upload.apply(this, args);
    });
    return seen;
  }

  it('records each provided dependency’s host, project ID and path before the upload', async () => {
    const t = await toolsFixture({ projects: [API] });
    t.confirm();
    await t.nextRun();
    const seen = recordsAtUpload(t);
    await t.text('provide_git_dependency', { project: 'group/api' });
    // There before the daemon is asked to take the bundle.
    expect(seen).toEqual([
      [
        {
          host: '127.0.0.1',
          projectId: 90,
          project: 'group/api',
          providedAtMs: expect.any(Number),
        },
      ],
    ]);
    expect(
      JSON.parse(fs.readFileSync(path.join(t.paths.root, 'git-deps.json'), 'utf8')),
    ).toMatchObject({
      version: 1,
      dependencies: [{ host: '127.0.0.1', projectId: 90, project: 'group/api' }],
    });
  });

  it('a claim replaced during the very provide_git_dependency call keeps the provenance: a later run without access to the dependency is refused', async () => {
    const t = await toolsFixture({ projects: [API] });
    t.confirm();
    await t.nextRun();
    await t.call('clone_repository', { project: PROJECT });
    // Between runs the claim is lost; this run's first tool is the dependency.
    await t.nextRun();
    t.provider.loseClaim(WORKSPACE_ID, { cause: 'claimLost', dataLost: true });
    await t.replaceClaim();
    const seen = recordsAtUpload(t);
    const provided = await t.text('provide_git_dependency', { project: 'group/api' });
    // Its acquire found the replaced claim, and the upload still went to the new one.
    expect(provided).toMatch(/^This is a new sandbox: the previous one is gone \(claimLost\)/);
    expect(provided).toMatch(/Provided group\/api \(main at [0-9a-f]{12}\)/);
    expect(seen).toEqual([[expect.objectContaining({ projectId: 90, project: 'group/api' })]]);
    expect(readGitDependencies(t.paths)).toMatchObject([{ projectId: 90, project: 'group/api' }]);
    // The next run's access still reads the application, but no longer the dependency.
    await t.nextRun({
      gitlab: async (operation) =>
        operation.kind === 'get_project' &&
        String((operation as { project?: unknown }).project) === '90'
          ? notFound(operation)
          : t.gitlab(operation),
    });
    const before = t.acquires();
    for (const [name, args] of [
      ['exec', { command: 'ls /workspace/.git-deps' }],
      ['mastra_workspace_read_file', { path: `${SLUG}/README.md` }],
    ] as Array<[string, unknown]>)
      await expect(t.call(name, args), name).rejects.toThrow(
        /group\/api \(provided as a git dependency in this thread earlier\) is not readable with this channel's current GitLab access/,
      );
    expect(t.acquires()).toBe(before);
  });

  it('a dependency the current access no longer reads refuses the workspace before anything is exposed', async () => {
    const t = await toolsFixture({ projects: [API] });
    t.confirm();
    await t.nextRun();
    await t.call('clone_repository', { project: PROJECT });
    await t.text('provide_git_dependency', { project: 'group/api' });
    // The channel's access still reads the application, but no longer its dependency.
    await t.nextRun({
      gitlab: async (operation) =>
        operation.kind === 'get_project' &&
        String((operation as { project?: unknown }).project) === '90'
          ? notFound(operation)
          : t.gitlab(operation),
    });
    const before = t.acquires();
    for (const [name, args] of [
      ['exec', { command: 'ls /workspace/.git-deps' }],
      ['mastra_workspace_read_file', { path: `${SLUG}/README.md` }],
      ['provide_git_dependency', { project: 'group/api' }],
    ] as Array<[string, unknown]>)
      await expect(t.call(name, args), name).rejects.toThrow(
        /group\/api \(provided as a git dependency in this thread earlier\) is not readable with this channel's current GitLab access/,
      );
    expect(t.acquires()).toBe(before);
  });

  it('another GitLab instance with a matching project ID and path is another project: the workspace is refused', async () => {
    // A checkout.
    const t = await toolsFixture();
    t.confirm();
    await t.nextRun();
    await t.call('clone_repository', { project: PROJECT });
    await t.nextRun({ gitlabHost: 'gitlab.example.org' });
    await expect(t.call('exec', { command: 'true' })).rejects.toThrow(
      /example-group\/app \(cloned in this thread earlier\) comes from another GitLab instance than this channel's current one/,
    );
    // A dependency alone.
    const d = await toolsFixture({ projects: [API] });
    d.confirm();
    await d.nextRun();
    await d.text('provide_git_dependency', { project: 'group/api' });
    await d.nextRun({ gitlabHost: 'gitlab.example.org' });
    const before = d.acquires();
    await expect(d.call('provide_git_dependency', { project: 'group/api' })).rejects.toThrow(
      /group\/api \(provided as a git dependency in this thread earlier\) comes from another GitLab instance/,
    );
    expect(d.acquires()).toBe(before);
  });
});

describe('the record files of a workspace sandbox mode has used', () => {
  const API = { id: 90, path: 'group/api', files: { 'README.md': 'the api\n' } };
  const revoked = (t: Awaited<ReturnType<typeof toolsFixture>>, id: string) =>
    (async (operation) =>
      operation.kind === 'get_project' &&
      String((operation as { project?: unknown }).project) === id
        ? {
            ok: false,
            operation: operation.kind,
            project: id,
            data: null,
            pagination: {},
            truncated: false,
            warnings: [],
            error: '404 Project Not Found',
          }
        : t.gitlab(operation)) as SandboxToolsContext['gitlab'];
  const missing = (name: string) =>
    new RegExp(
      `^Refused: this thread's sandbox records \\(${name.replace('.', '\\.')}\\) are missing although its workspace was used, .*a new thread starts from scratch\\.$`,
    );
  const stored = (t: Awaited<ReturnType<typeof toolsFixture>>, file: string) =>
    JSON.parse(fs.readFileSync(path.join(t.paths.root, file), 'utf8')) as unknown;

  it('a fresh workspace: the first run creates the empty records before any tool, and they work', async () => {
    const t = await toolsFixture({ projects: [API] });
    // There once the run's tools exist: before a clone, a confirmation or a dependency.
    expect(stored(t, 'git-deps.json')).toEqual({ version: 1, dependencies: [] });
    expect(stored(t, 'checkouts.json')).toEqual({ version: 3, checkouts: [] });
    expect(stored(t, 'sandbox-session.json')).toMatchObject({ version: 1, runs: {} });
    expect(readGitDependencies(t.paths)).toEqual([]);
    expect(await t.text('clone_repository', { project: PROJECT })).toContain(`into ${SLUG}/`);
    t.confirm();
    await t.nextRun();
    expect(await t.text('exec', { command: 'cat README.md' })).toContain('readme');
    await t.text('provide_git_dependency', { project: 'group/api' });
    expect(readGitDependencies(t.paths)).toMatchObject([{ projectId: 90 }]);
    // A later run's initialization replaces nothing.
    await t.nextRun();
    expect(readGitDependencies(t.paths)).toMatchObject([{ projectId: 90 }]);
    expect(await t.text('exec', { command: 'true' })).toBeDefined();
  });

  it('a restart after git-deps.json was lost, on a workspace that had a provided dependency whose access is revoked: refused before anything is exposed', async () => {
    const t = await toolsFixture({ projects: [API] });
    t.confirm();
    await t.nextRun();
    await t.call('clone_repository', { project: PROJECT });
    await t.text('provide_git_dependency', { project: 'group/api' });
    const deps = tree(path.join(t.harness().workspace, '.git-deps'));
    // The inventory is lost; the claim keeps the dependency, and the access to it is revoked.
    fs.rmSync(path.join(t.paths.root, 'git-deps.json'));
    await t.nextRun({ gitlab: revoked(t, '90') });
    const before = t.acquires();
    for (const [name, args] of [
      ['exec', { command: 'ls /workspace/.git-deps' }],
      ['mastra_workspace_read_file', { path: `${SLUG}/README.md` }],
      ['mastra_workspace_list_files', { path: '/' }],
      ['clone_repository', { project: PROJECT }],
      ['provide_git_dependency', { project: PROJECT }],
    ] as Array<[string, unknown]>)
      await expect(t.call(name, args), name).rejects.toThrow(missing('git-deps.json'));
    // A new confirmation does not start the workspace over either.
    fs.rmSync(path.join(t.paths.root, 'plan.json'));
    await t.nextRun({ gitlab: revoked(t, '90') });
    await expect(
      t.call('mastra_workspace_read_file', { path: `${SLUG}/README.md` }),
    ).rejects.toThrow(missing('git-deps.json'));
    t.confirm();
    await t.nextRun({ gitlab: revoked(t, '90') });
    await expect(t.call('exec', { command: 'ls /workspace/.git-deps' })).rejects.toThrow(
      missing('git-deps.json'),
    );
    expect(t.acquires()).toBe(before);
    expect(fs.existsSync(path.join(t.paths.root, 'git-deps.json'))).toBe(false);
    expect(tree(path.join(t.harness().workspace, '.git-deps'))).toEqual(deps);
  });

  it('checkouts.json lost on a used workspace whose claim is gone too: refused, and the mirror keeps its unpublished edit', async () => {
    const t = await toolsFixture();
    t.confirm();
    await t.nextRun();
    await t.call('clone_repository', { project: PROJECT });
    await t.text('exec', { command: 'echo unpublished > EDITED.md' });
    expect(fs.readFileSync(path.join(t.mirrorDir, 'EDITED.md'), 'utf8')).toBe('unpublished\n');
    // The records are lost and the claim with them: the new sandbox reports no checkout.
    fs.rmSync(path.join(t.paths.root, 'checkouts.json'));
    t.provider.loseClaim(WORKSPACE_ID, { cause: 'claimLost', dataLost: true });
    await t.replaceClaim();
    await t.nextRun({ gitlab: revoked(t, '4242') });
    const before = t.acquires();
    for (const [name, args] of [
      ['clone_repository', { project: PROJECT }],
      ['mastra_workspace_read_file', { path: `${SLUG}/EDITED.md` }],
      ['exec', { command: 'true' }],
    ] as Array<[string, unknown]>)
      await expect(t.call(name, args), name).rejects.toThrow(missing('checkouts.json'));
    expect(t.acquires()).toBe(before);
    expect(fs.readFileSync(path.join(t.mirrorDir, 'EDITED.md'), 'utf8')).toBe('unpublished\n');
  });

  it('sandbox-session.json lost on a used workspace: refused, not started over', async () => {
    const t = await toolsFixture();
    t.confirm();
    await t.nextRun();
    await t.call('clone_repository', { project: PROJECT });
    fs.rmSync(path.join(t.paths.root, 'sandbox-session.json'));
    await t.nextRun();
    const before = t.acquires();
    await expect(t.call('exec', { command: 'true' })).rejects.toThrow(
      missing('sandbox-session.json'),
    );
    expect(t.acquires()).toBe(before);
    expect(fs.existsSync(path.join(t.paths.root, 'sandbox-session.json'))).toBe(false);
  });
});
