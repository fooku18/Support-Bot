import fs from 'node:fs';
import path from 'node:path';
import http from 'node:http';
import { randomUUID } from 'node:crypto';
import { execFile } from 'node:child_process';
import { build } from 'esbuild';
import { beforeAll, describe, expect, it } from 'vitest';

const repo = path.resolve(import.meta.dirname, '..');
const root = path.join(
  process.env.SUPPORT_AGENT_TEST_ARTIFACT_ROOT ?? path.join(repo, 'artifacts', 'native-startup'),
  randomUUID(),
);
let bundle: string;

beforeAll(async () => {
  fs.mkdirSync(root, { recursive: true });
  fs.symlinkSync(fs.realpathSync(path.join(repo, 'node_modules')), path.join(root, 'node_modules'));
  bundle = path.join(root, 'index.mjs');
  await build({
    absWorkingDir: repo,
    entryPoints: ['src/index.ts'],
    bundle: true,
    packages: 'external',
    platform: 'node',
    format: 'esm',
    target: 'node26',
    outfile: bundle,
  });
});

function start(env: NodeJS.ProcessEnv) {
  return new Promise<{ code: number | string | undefined; stderr: string }>((resolve) => {
    execFile(
      process.execPath,
      [bundle, '--process-env'],
      { env, timeout: 5000 },
      (error, stdout, stderr) => {
        const result = { code: error?.code, stderr };
        fs.writeFileSync(
          path.join(root, `${randomUUID()}.json`),
          JSON.stringify({ ...result, stdout }),
        );
        resolve(result);
      },
    );
  });
}

describe('native-only adapter startup', () => {
  it('refuses incomplete configuration without calling the agent or Socket Mode', async () => {
    let requests = 0;
    const server = http.createServer((_request, response) => {
      requests++;
      response.end('{}');
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    try {
      const url = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
      const result = await start({
        SERVICE_TOKEN: 'synthetic-legacy-token',
        ADMIN_URL: url,
        ADMIN_INTERNAL_TOKEN: 'synthetic-admin-token',
        ADMIN_ADAPTER_TOKEN: 'a'.repeat(32),
        SLACK_APP_TOKEN: 'xapp-synthetic',
        SLACK_API_URL: `${url}/api/`,
      });
      expect(result.code).toBe(1);
      expect(result.stderr).toContain('Native adapter startup refused');
      expect(result.stderr).not.toContain('synthetic-legacy-token');
      expect(requests).toBe(0);
      expect((await start({})).code).toBe(1);
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });
});
