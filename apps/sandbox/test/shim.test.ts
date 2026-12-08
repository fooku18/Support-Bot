import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { CONTAINER_GIT_SSH_COMMAND, writeDockerShim } from '../src/docker/shim.js';
import { cleanupHarnesses, harness, run, writeTree } from './helpers.js';

afterEach(cleanupHarnesses);

let dir: string;
let shim: string;
const DEPS = '/workspace/.git-deps';
const GITCONFIG = '/workspace/.git-deps/gitconfig';

beforeAll(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sbx-shim-'));
  // A "real" docker that prints its arguments, one per line, and exits 7.
  const real = path.join(dir, "real docker's");
  fs.writeFileSync(real, '#!/bin/sh\nfor a in "$@"; do printf "%s\\n" "$a"; done\nexit 7\n', {
    mode: 0o755,
  });
  writeDockerShim({
    dir: path.join(dir, 'bin'),
    realDocker: real,
    gitDeps: DEPS,
    gitConfig: GITCONFIG,
  });
  shim = path.join(dir, 'bin', 'docker');
});
afterAll(() => fs.rmSync(dir, { recursive: true, force: true }));

/** The arguments the real CLI gets for `docker <args>`. */
function forwarded(...args: string[]): string[] {
  const result = spawnSync(shim, args, { encoding: 'utf8', env: {} });
  expect(result.status).toBe(7);
  return result.stdout.split('\n').slice(0, -1);
}

const NETWORK = ['--network', 'host'];
const DEPENDENCIES = [
  '--mount',
  `type=bind,source=${DEPS},target=${DEPS},readonly`,
  '-e',
  `GIT_CONFIG_GLOBAL=${GITCONFIG}`,
  '-e',
  `GIT_SSH_COMMAND=${CONTAINER_GIT_SSH_COMMAND}`,
];

describe('docker shim', () => {
  it('run and create get --network host, the read-only git dependencies and GIT_SSH_COMMAND', () => {
    expect(CONTAINER_GIT_SSH_COMMAND).toMatch(/^ssh /);
    expect(CONTAINER_GIT_SSH_COMMAND).toMatch(/\bBatchMode=yes\b/);
    expect(CONTAINER_GIT_SSH_COMMAND).toMatch(/ConnectTimeout=[1-9]\d*\b/);
    expect(forwarded('run', '--rm', 'alpine', 'true')).toEqual([
      'run',
      ...NETWORK,
      ...DEPENDENCIES,
      '--rm',
      'alpine',
      'true',
    ]);
    expect(forwarded('create', '--name', 'x', 'alpine')).toEqual([
      'create',
      ...NETWORK,
      ...DEPENDENCIES,
      '--name',
      'x',
      'alpine',
    ]);
    expect(forwarded('container', 'run', 'alpine')).toEqual([
      'container',
      'run',
      ...NETWORK,
      ...DEPENDENCIES,
      'alpine',
    ]);
    expect(forwarded('container', 'create', 'alpine')).toEqual([
      'container',
      'create',
      ...NETWORK,
      ...DEPENDENCIES,
      'alpine',
    ]);
  });

  it('writes the GOPRIVATE env file beside the shim', () => {
    expect(fs.readFileSync(path.join(dir, 'bin', 'goprivate.env'), 'utf8')).toBe('GOPRIVATE\n');
  });

  it.each(['run', 'create'])('passes GOPRIVATE by name to docker %s', (command) => {
    const result = spawnSync(shim, [command, '--env-file', 'repo.env', 'alpine'], {
      encoding: 'utf8',
      env: { GOPRIVATE: '*.example.test' },
    });
    expect(result.status).toBe(7);
    expect(result.stdout.trimEnd().split('\n')).toEqual([
      command,
      ...NETWORK,
      ...DEPENDENCIES,
      '--env-file',
      path.join(path.dirname(shim), 'goprivate.env'),
      '--env-file',
      'repo.env',
      'alpine',
    ]);
  });

  it('passes GOPRIVATE by name as a build argument', () => {
    const result = spawnSync(shim, ['build', '.'], {
      encoding: 'utf8',
      env: { GOPRIVATE: 'example.test' },
    });
    expect(result.status).toBe(7);
    expect(result.stdout.trimEnd().split('\n')).toEqual([
      'build',
      ...NETWORK,
      '--build-arg',
      'GOPRIVATE',
      '.',
    ]);
  });

  it('build gets --network host, and nothing else', () => {
    expect(forwarded('build', '-t', 'app', '.')).toEqual(['build', ...NETWORK, '-t', 'app', '.']);
    for (const group of ['image', 'builder', 'buildx']) {
      expect(forwarded(group, 'build', '.')).toEqual([group, 'build', ...NETWORK, '.']);
    }
  });

  it('respects an explicit --network or --net, and still adds the git dependencies', () => {
    for (const option of [
      ['--network', 'none'],
      ['--network=bridge'],
      ['--net', 'app_default'],
      ['--net=host'],
    ]) {
      expect(forwarded('run', '-d', ...option, 'alpine')).toEqual([
        'run',
        ...DEPENDENCIES,
        '-d',
        ...option,
        'alpine',
      ]);
    }
    expect(forwarded('build', '--network=none', '.')).toEqual(['build', '--network=none', '.']);
    expect(forwarded('build', '.', '--network', 'none')).toEqual([
      'build',
      '.',
      '--network',
      'none',
    ]);
  });

  it('counts only the options before the image: the container command is its own', () => {
    // Value options (-e, -v, --name, -w) and boolean clusters (-it) are skipped correctly.
    expect(
      forwarded(
        'run',
        '-it',
        '-e',
        'A=1',
        '-v',
        '/x:/y',
        '--name',
        'n',
        '-w',
        '/src',
        'alpine',
        'tool',
        '--network',
        'z',
      ),
    ).toEqual([
      'run',
      ...NETWORK,
      ...DEPENDENCIES,
      '-it',
      '-e',
      'A=1',
      '-v',
      '/x:/y',
      '--name',
      'n',
      '-w',
      '/src',
      'alpine',
      'tool',
      '--network',
      'z',
    ]);
  });

  it('finds the command after the global options', () => {
    expect(forwarded('--context', 'default', '-D', 'run', 'alpine')).toEqual([
      '--context',
      'default',
      '-D',
      'run',
      ...NETWORK,
      ...DEPENDENCIES,
      'alpine',
    ]);
    expect(forwarded('-H', 'unix:///var/run/docker.sock', 'build', '.')).toEqual([
      '-H',
      'unix:///var/run/docker.sock',
      'build',
      ...NETWORK,
      '.',
    ]);
  });

  it('passes every other call through unchanged', () => {
    for (const args of [
      ['ps', '-a'],
      ['compose', 'up', '-d'],
      ['exec', 'app', 'run'],
      ['image', 'ls'],
      ['container', 'ls'],
      ['buildx', 'ls'],
      ['pull', 'alpine'],
      [],
    ]) {
      expect(forwarded(...args)).toEqual(args);
    }
  });
});

describe('command PATH', () => {
  it('the shim stays first in PATH for every command: no profile is read', async () => {
    const h = harness();
    // A login shell would read these and drop the shim from PATH.
    writeTree(path.join(h.workspace, '.home'), {
      '.bash_profile': 'export PATH=/usr/bin:/bin\n',
      '.profile': 'export PATH=/usr/bin:/bin\n',
    });
    const daemon = await h.start();
    const shimDir = path.join(h.root, 'shim');
    const { output } = await run(daemon, {
      command: 'echo "$PATH"; type -P docker; shopt -q login_shell && echo login || echo plain',
    });
    const [pathLine, docker, shell] = output.split('\n');
    expect(pathLine?.split(':')[0]).toBe(shimDir);
    expect(docker).toBe(path.join(shimDir, 'docker'));
    expect(shell).toBe('plain');
  });

  it('a plain docker run from a command reaches dockerd with host network and the git dependencies', async () => {
    const h = harness();
    const daemon = await h.start();
    await run(daemon, { command: 'docker run --rm alpine true' });
    const calls = fs
      .readFileSync(path.join(h.record, 'cli-args.log'), 'utf8')
      .split('\n')
      .filter((line) => line !== '')
      .map((line) => JSON.parse(line) as { args: string[] })
      // The daemon's own calls (the sentinel's) interleave; the command's is the one with alpine.
      .filter((call) => call.args.includes('alpine'));
    const gitDeps = path.join(h.workspace, '.git-deps');
    expect(calls).toHaveLength(1);
    expect(calls[0]?.args).toEqual([
      'run',
      '--network',
      'host',
      '--mount',
      `type=bind,source=${gitDeps},target=${gitDeps},readonly`,
      '-e',
      `GIT_CONFIG_GLOBAL=${path.join(gitDeps, 'gitconfig')}`,
      '-e',
      `GIT_SSH_COMMAND=${CONTAINER_GIT_SSH_COMMAND}`,
      '--rm',
      'alpine',
      'true',
    ]);
    // The shim is the daemon's, not the command account's to change.
    expect(fs.statSync(path.join(h.root, 'shim', 'docker')).mode & 0o777).toBe(0o755);
  });
});
