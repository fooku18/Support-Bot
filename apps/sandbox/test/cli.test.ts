import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { DockerCli } from '../src/docker/cli.js';

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

/** A DockerCli whose binary is the given shell script. */
function cli(script: string): DockerCli {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sbx-cli-'));
  dirs.push(dir);
  const binary = path.join(dir, 'docker');
  fs.writeFileSync(binary, `#!/bin/sh\n${script}\n`, { mode: 0o755 });
  return new DockerCli({
    binary,
    socketPath: path.join(dir, 'docker.sock'),
    env: { PATH: process.env.PATH ?? '/usr/bin:/bin' },
    timeoutMs: 10_000,
  });
}

describe('docker cli', () => {
  it('decodes a character split across chunks as one', async () => {
    // "é" is C3 A9; the two bytes arrive in separate writes.
    const result = await cli(`printf 'a\\303'; sleep 0.1; printf '\\251b'`).run(['version']);
    expect(result).toMatchObject({ code: 0, stdout: 'aéb' });
  });

  it('keeps a trailing partial character of stdout and stderr', async () => {
    // The output ends inside a character: the decoders are flushed at the
    // end, so it shows as U+FFFD instead of vanishing.
    const result = await cli(`printf 'out\\303'; printf 'err\\342\\202' >&2; exit 3`).run([
      'version',
    ]);
    expect(result).toEqual({ code: 3, stdout: 'out�', stderr: 'err�' });
  });
});
