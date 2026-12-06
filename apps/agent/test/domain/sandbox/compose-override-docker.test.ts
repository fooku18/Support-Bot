/**
 * The generated override against the real `docker compose`: `config` merges
 * the fixture's files with the override and must show host networking, no
 * published ports, the extra hosts and the environment, with the proxy
 * variables set and unset. The override is stored outside the fixture's
 * directory, as the daemon stores it outside the checkout, and relative
 * paths still resolve against the first compose file's directory. `config` needs only the Compose CLI plugin, no
 * daemon; without the plugin the suite is skipped and says why.
 */
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, describe, expect, it } from 'vitest';
import {
  generateComposeOverride,
  type ComposeOverride,
} from '../../../src/domain/sandbox/compose-override.js';

const FIXTURES = path.join(path.dirname(fileURLToPath(import.meta.url)), 'fixtures', 'compose');

function composeVersion(): string | null {
  try {
    return execFileSync('docker', ['compose', 'version', '--short'], {
      encoding: 'utf8',
      timeout: 20_000,
      stdio: ['ignore', 'pipe', 'ignore'],
    }).trim();
  } catch {
    return null;
  }
}

const version = composeVersion();
const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'compose-override-'));
afterAll(() => fs.rmSync(scratch, { recursive: true, force: true }));

type Json = Record<string, unknown>;
interface Merged {
  services: Record<string, Json>;
}

const PROXY: Record<string, string> = {
  HTTPS_PROXY: 'http://proxy.example.com:3128',
  HTTP_PROXY: 'http://proxy.example.com:3128',
  https_proxy: 'http://proxy.example.com:3128',
  http_proxy: 'http://proxy.example.com:3128',
  NO_PROXY: '.svc,.cluster.local',
  no_proxy: '.svc,.cluster.local',
};

/** Copies the fixture, writes the override and returns `docker compose … config` as JSON. */
async function mergedConfig(
  name: string,
  files: string[],
  proxy: Record<string, string> | null,
): Promise<{ result: ComposeOverride; merged: Merged; dir: string }> {
  const dir = fs.mkdtempSync(path.join(scratch, `${name}-`));
  fs.cpSync(path.join(FIXTURES, name), dir, { recursive: true });
  const result = generateComposeOverride(
    files.map((file) => ({ path: file, content: fs.readFileSync(path.join(dir, file), 'utf8') })),
    { projectName: 'override-test' },
  );
  // Elsewhere, as the daemon's `.sandbox/compose-overrides` is.
  const storedDir = fs.mkdtempSync(path.join(scratch, 'stored-'));
  const { upArgv } = await result.store(async (id, yaml) => {
    const file = path.join(storedDir, id + '.yml');
    await fs.promises.writeFile(file, yaml);
    return file;
  });
  // Only the variables under test: no proxy or COMPOSE_* setting from the host.
  const env: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(process.env))
    if (key !== 'GOPRIVATE' && !/^(https?|no|all)_proxy$/i.test(key) && !key.startsWith('COMPOSE_'))
      env[key] = value;
  // The gaps fixture's own variables, as a repository's `.env` would set them.
  Object.assign(env, { PREFIX: 'demo', SIDECAR_PORT: '9100', SIDECAR_TARGET: '9000' }, proxy ?? {});
  const [binary, ...args] = upArgv.slice(0, -4);
  const output = execFileSync(binary!, [...args, 'config', '--format', 'json'], {
    cwd: path.join(dir, result.cwd),
    env,
    encoding: 'utf8',
    timeout: 30_000,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  return { result, merged: JSON.parse(output) as Merged, dir };
}

/** `extra_hosts` as Compose prints it (a list of `name=ip` or a mapping), as `name=ip` strings. */
function hostEntries(value: unknown): string[] {
  if (Array.isArray(value)) return value.map((entry) => String(entry).replace(':', '='));
  if (value && typeof value === 'object')
    return Object.entries(value).flatMap(([host, ips]) =>
      (Array.isArray(ips) ? ips : [ips]).map((ip) => `${host}=${String(ip)}`),
    );
  return [];
}

const FIXTURE_FILES: Record<string, string[]> = {
  'two-service': ['compose.yaml'],
  build: ['compose.yaml'],
  names: ['compose.yaml'],
  'port-conflicts': ['compose.yaml'],
  'env-merge': ['compose.yaml'],
  multi: ['compose.yaml', 'compose.dev.yaml'],
  gaps: ['compose.yaml'],
};

describe.skipIf(version === null)(
  `generated override with docker compose ${version ?? '(skipped: `docker compose version` failed)'}`,
  () => {
    for (const [name, files] of Object.entries(FIXTURE_FILES))
      for (const proxy of [PROXY, null])
        it(`${name}, proxy ${proxy ? 'set' : 'unset'}: host network, no ports, extra hosts, environment`, async () => {
          const { result, merged } = await mergedConfig(name, files, proxy);
          const report = Object.fromEntries(result.report.services.map((s) => [s.name, s]));
          for (const [service, config] of Object.entries(merged.services)) {
            const label = `${name}/${service}`;
            expect(config.network_mode, label).toBe('host');
            expect(config, label).not.toHaveProperty('ports');
            expect(config, label).not.toHaveProperty('networks');
            expect(config, label).not.toHaveProperty('links');
            const others = result.report.services.filter((s) => s.name !== service);
            const hosts = hostEntries(config.extra_hosts);
            for (const other of others)
              for (const host of other.hostnames)
                expect(
                  hosts.some((entry) => entry.startsWith(`${host}=`)),
                  `${label} → ${host}`,
                ).toBe(true);

            const environment = config.environment as Json;
            expect(environment, label).toMatchObject({
              NODE_USE_ENV_PROXY: '1',
              NX_NATIVE_COMMAND_RUNNER: 'false',
              NX_TUI: 'false',
            });
            const names = [...new Set(result.report.services.flatMap((s) => s.hostnames))];
            for (const variable of ['NO_PROXY', 'no_proxy']) {
              const entries = String(environment[variable]).split(',');
              // An unset variable adds no empty entry.
              expect(entries, label).not.toContain('');
              expect(entries, label).toEqual(
                expect.arrayContaining(['localhost', '127.0.0.1', ...names]),
              );
              if (proxy) expect(entries.slice(0, 2), label).toEqual(['.svc', '.cluster.local']);
              else expect(entries[0], label).not.toBe('.svc');
            }
            for (const variable of ['HTTPS_PROXY', 'HTTP_PROXY', 'https_proxy', 'http_proxy']) {
              if (proxy) expect(environment[variable], label).toBe(proxy[variable]);
              else expect(environment[variable] ?? null, label).toBeNull();
            }

            const build = config.build as Json | undefined;
            if (build) {
              expect(build.network, label).toBe('host');
              const args = (build.args ?? {}) as Json;
              expect(args, label).toMatchObject({
                NX_NATIVE_COMMAND_RUNNER: 'false',
                NX_TUI: 'false',
              });
              if (proxy) expect(args.HTTPS_PROXY, label).toBe(proxy.HTTPS_PROXY);
              else expect(args.HTTPS_PROXY ?? null, label).toBeNull();
            }
            expect(report[service], label).toBeDefined();
          }
        });

    it.each(['deployment.test', undefined])(
      'preserves service env_file precedence with GOPRIVATE %s',
      async (value) => {
        const { merged } = await mergedConfig(
          'private-modules',
          ['compose.yaml', 'override.yaml'],
          value ? { GOPRIVATE: value } : null,
        );
        expect(merged.services.child!.build).toHaveProperty('args.GOPRIVATE', 'repo-build.test');
        expect(merged.services.keys!.build).toHaveProperty('args.GOPRIVATE', '');
        expect(merged.services.keys!.environment).toHaveProperty('GOPRIVATE', 'repo-env.test');
        if (value) expect(merged.services.repo!.build).toHaveProperty('args.GOPRIVATE', value);
        for (const name of ['external', 'inherited']) {
          expect(merged.services[name]!.environment).toMatchObject({
            GOPRIVATE: 'repo.test',
            OTHER: 'example',
          });
        }
        expect(merged.services.repo!.environment).toHaveProperty('LATE_SETTING', 'parent-only');
        expect(merged.services.child!.environment).toMatchObject({
          GOPRIVATE: 'repo.test',
          OTHER: 'example',
        });
        expect(merged.services.child!.environment).not.toHaveProperty('LATE_SETTING');
        expect(merged.services.repo!.environment).toHaveProperty('GOPRIVATE', 'repo.test');
        expect(merged.services.empty!.environment).toHaveProperty('GOPRIVATE', '');
        expect((merged.services.fallback!.environment as Json).GOPRIVATE).toBe(value);
      },
    );

    it('can load a stack on a sandbox image without the default env file', async () => {
      const { merged } = await mergedConfig(
        'private-modules',
        ['compose.yaml', 'override.yaml'],
        null,
      );
      expect(merged.services.repo!.environment).toHaveProperty('GOPRIVATE', 'repo.test');
      expect(merged.services.fallback!.environment).not.toHaveProperty('GOPRIVATE');
    });

    it("keeps the repository's own environment values and build args", async () => {
      const { merged } = await mergedConfig('env-merge', ['compose.yaml'], PROXY);
      const app = merged.services.app!.environment as Json;
      expect(app.DATABASE_URL).toBe('postgres://db:5432/app');
      expect(app).toHaveProperty('FEATURE_FLAG');
      expect(app.NO_PROXY).toBe(
        '.svc,.cluster.local,internal.example.com,localhost,127.0.0.1,app,db',
      );
      expect((merged.services.db!.environment as Json).POSTGRES_PASSWORD).toBe('example');

      const built = await mergedConfig('build', ['compose.yaml'], PROXY);
      const build = built.merged.services;
      expect(build.api!.build).toMatchObject({
        dockerfile: 'Dockerfile',
        args: { NODE_ENV: 'production', HTTP_PROXY: PROXY.HTTP_PROXY },
      });
      // The build contexts resolve against the checkout, not the override's directory.
      expect((build.api!.build as Json).context).toBe(path.join(built.dir, 'api'));
      expect((build.worker!.build as Json).context).toBe(path.join(built.dir, 'worker'));
      expect(build.worker!.environment).toMatchObject({ QUEUE: 'jobs' });

      const multi = (await mergedConfig('multi', ['compose.yaml', 'compose.dev.yaml'], null)).merged
        .services;
      expect(multi.web!.environment).toMatchObject({ LOG_LEVEL: 'debug', PORT: '5173' });
      expect(multi.cache!.image).toBe('valkey/valkey:8');
    });
  },
);
