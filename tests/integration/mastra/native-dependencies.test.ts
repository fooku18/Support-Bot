import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { spawnSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';
import { isBuiltin } from 'node:module';
import { build, type Metafile } from 'esbuild';
import { beforeAll, describe, expect, it, vi } from 'vitest';

const repo = path.resolve(import.meta.dirname, '../../..');
const read = (file: string) => JSON.parse(fs.readFileSync(path.join(repo, file), 'utf8'));
const manifest = read('apps/agent/package.json');
const locked = read('package-lock.json').packages;
function lockedPackage(workspace: string, name: string) {
  return locked[`apps/${workspace}/node_modules/${name}`] ?? locked[`node_modules/${name}`];
}

async function graph(entryPoints: string[]) {
  return (
    await build({
      absWorkingDir: repo,
      entryPoints,
      bundle: true,
      packages: 'external',
      platform: 'node',
      format: 'esm',
      target: 'node26',
      outdir: 'artifacts/dependency-probe',
      metafile: true,
      write: false,
    })
  ).metafile!;
}
function packages(meta: Metafile) {
  return [
    ...new Set(
      Object.values(meta.outputs)
        .flatMap((o) => o.imports)
        .filter((i) => i.external && !isBuiltin(i.path))
        .map((i) =>
          i.path
            .split('/')
            .slice(0, i.path.startsWith('@') ? 2 : 1)
            .join('/'),
        ),
    ),
  ].sort();
}
// Only the code-mode worker runs Code Mode scripts, in Mastra's isolated-vm transport.
function assertNoIsolate(meta: Metafile) {
  for (const output of Object.values(meta.outputs))
    expect(output.imports.filter((i) => /isolated-vm/.test(i.path))).toEqual([]);
}

describe('native package ownership', () => {
  it('owns the production graph and every external dependency at an exact locked version', async () => {
    const meta = await graph([
      'apps/agent/src/bootstrap/main.ts',
      'apps/agent/src/bootstrap/provision.ts',
      'apps/agent/src/bootstrap/upgrade.ts',
      // admin-cli sandbox-check: the providers (with yaml for the templates).
      'apps/agent/src/bootstrap/sandbox-check.ts',
    ]);
    for (const file of [
      'mastra/agents/coding.ts',
      'mastra/agents/shared.ts',
      'mastra/runtime/agent.ts',
      'mastra/runtime/segment.ts',
      'mastra/tools/code-mode.ts',
      'mastra/tools/read-services.ts',
      'application/agent-service.ts',
      'domain/authorization/policy.ts',
      'integrations/gitlab/gitlab-operations.ts',
      'integrations/tools/runtime-client.ts',
    ])
      expect(Object.keys(meta.inputs), file).toContain(`apps/agent/src/${file}`);
    // Shared by relative import: the daemon's and the Code Mode worker's wire
    // contracts and the tree transfer module.
    expect(
      Object.keys(meta.inputs)
        .filter((f) => !f.startsWith('apps/agent/src/'))
        .sort(),
    ).toEqual([
      'apps/code-mode/src/protocol.ts',
      'apps/sandbox/src/protocol.ts',
      'apps/tree-transfer/src/transfer.ts',
    ]);
    // The agent runs no model-written script: isolated-vm is not in its graph.
    assertNoIsolate(meta);
    expect(Object.keys(meta.inputs)).toContain(
      'apps/agent/src/infrastructure/sandbox/self-check.ts',
    );
    const workerPackages = ['unpdf'];
    const names = [...packages(meta), ...workerPackages].sort();
    expect(names).toEqual(Object.keys(manifest.dependencies).sort());
    expect(
      fs.readFileSync(path.join(repo, 'apps/agent/src/mastra/runtime/native-inputs.ts'), 'utf8'),
    ).toContain("import.meta.resolve('unpdf')");
    for (const name of names) {
      const entry = lockedPackage('agent', name);
      expect(entry.dev).not.toBe(true);
      expect(manifest.dependencies[name]).toBe(entry.version);
      expect(entry.integrity).toMatch(/^sha512-/);
    }
    expect(names).not.toContain('@mastra/isolated-vm');
    expect(Object.keys(locked).filter((name) => /claude-agent-sdk|quickjs/.test(name))).toEqual([]);
    // The V8 isolate addon is a production dependency of the code-mode
    // worker only. Node 26 needs isolated-vm 7, pinned by the root override.
    const isolate = lockedPackage('code-mode', 'isolated-vm');
    expect(isolate.dev).not.toBe(true);
    expect(isolate.version).toBe(read('package.json').overrides['isolated-vm']);
    expect(
      Object.keys(locked)
        .filter((n) => /(?:^|\/)isolated-vm$/.test(n))
        .sort(),
    ).toEqual(['node_modules/@mastra/isolated-vm', 'node_modules/isolated-vm']);
  });

  it('packages the Code Mode worker alone with isolated-vm and only the model catalog of the agent', async () => {
    const meta = await graph(['apps/code-mode/src/main.ts', 'apps/code-mode/src/config-check.ts']);
    const owner = read('apps/code-mode/package.json');
    // @mastra/core is the transport's peer dependency, installed with it.
    expect([...packages(meta), '@mastra/core'].sort()).toEqual(
      Object.keys(owner.dependencies).sort(),
    );
    expect(packages(meta)).toEqual(['@mastra/isolated-vm', 'ws']);
    for (const name of Object.keys(owner.dependencies)) {
      expect(owner.dependencies[name]).toBe(lockedPackage('code-mode', name).version);
      expect(lockedPackage('code-mode', name).dev).not.toBe(true);
    }
    // Only its own sources and the credential names it refuses.
    expect(
      Object.keys(meta.inputs)
        .filter((f) => !f.startsWith('apps/code-mode/src/'))
        .sort(),
    ).toEqual([
      'apps/agent/src/contracts/model-catalog.ts',
      'apps/tool-runtime/src/forbidden-env.ts',
    ]);
  });

  it('uses the deployed agent definition in the Studio entrypoint', async () => {
    const meta = await graph(['apps/agent/src/mastra/index.ts']);
    expect(Object.keys(meta.inputs)).toContain('apps/agent/src/mastra/agents/coding.ts');
  });

  it('packages the credential-owning CLI service independently without framework dependencies', async () => {
    const meta = await graph(['apps/tool-runtime/src/main.ts']);
    assertNoIsolate(meta);
    const manifest = read('apps/tool-runtime/package.json');

    expect(packages(meta)).toEqual(Object.keys(manifest.dependencies).sort());
    expect(packages(meta).some((name) => /@mastra|claude-agent-sdk|isolated-vm/.test(name))).toBe(
      false,
    );
    expect(
      Object.keys(meta.inputs).filter((f) =>
        /apps\/agent\/src\/(?:mastra|application|bootstrap)\//.test(f),
      ),
    ).toEqual([]);
    for (const name of packages(meta)) {
      expect(manifest.dependencies[name]).toBe(lockedPackage('tool-runtime', name).version);
      for (const field of ['version', 'integrity', 'resolved'])
        expect(lockedPackage('tool-runtime', name)[field]).toEqual(
          lockedPackage('agent', name)[field],
        );
    }
  });

  it('packages the Slack receiver without a second agent execution authority', async () => {
    const meta = await graph(['apps/slack/src/index.ts']);
    assertNoIsolate(meta);
    expect(
      Object.keys(meta.inputs).filter((f) =>
        /apps\/agent\/src\/(?:mastra|application|bootstrap)\//.test(f),
      ),
    ).toEqual([]);
  });
});

it.each([
  ['slack', 'src/index.ts'],
  ['admin', 'src/index.ts'],
  ['egress', 'src/index.ts'],
])('declares the complete %s production graph in its workspace', async (workspace, entry) => {
  const owner = read(`apps/${workspace}/package.json`);
  const meta = await graph([`apps/${workspace}/${entry}`]);
  expect(packages(meta)).toEqual(Object.keys(owner.dependencies ?? {}).sort());
  for (const name of packages(meta)) {
    const dependency = lockedPackage(workspace, name);
    expect(owner.dependencies[name]).toBe(dependency.version);
    expect(dependency.dev).not.toBe(true);
  }
});

it('installs every executable workspace from one lock without root production dependencies', () => {
  const root = read('package.json');
  expect(root.dependencies).toBeUndefined();
  expect(root.workspaces).toEqual(['apps/*']);
  for (const workspace of ['agent', 'slack', 'admin', 'tool-runtime', 'egress', 'code-mode']) {
    const manifest = read(`apps/${workspace}/package.json`);
    expect(manifest.name).toBe(`@support-agent/${workspace}`);
    expect(locked[`apps/${workspace}`].name).toBe(manifest.name);
    expect(fs.existsSync(path.join(repo, `apps/${workspace}/package-lock.json`))).toBe(false);
  }
});

/** Runs `scripts/studio.mjs start` against a mocked Docker until it creates
 * the Studio container; `codeMode` says whether the stack's worker runs. */
async function launchStudio(state: string, codeMode: boolean) {
  let create: string[] = [];
  let maintenance: string[] = [];
  let upgrade: string[] | undefined;
  const warnings: string[] = [];
  fs.writeFileSync(path.join(state, 'password'), 'synthetic');
  fs.writeFileSync(
    path.join(state, 'resources.json'),
    JSON.stringify({
      pg: 'synthetic-pg',
      network: 'synthetic-db',
      uiNetwork: 'synthetic-ui',
      socket: 'synthetic-socket',
      provisioned: true,
      history: [],
    }),
  );
  const env = Object.fromEntries(
    [
      'NATIVE_IMAGE_TAG',
      'SUPPORT_AGENT_SERVICE_TOKEN',
      'ADMIN_INTERNAL_TOKEN',
      'CLI_RUNTIME_TOKEN',
      'MODEL_CATALOG',
      'MODEL_DEFAULT_KEY',
      'SUPPORT_AGENT_INSTANCE',
      'NATIVE_ANTHROPIC_API_KEY_FILE',
    ].map((key) => [key, 'synthetic']),
  );
  vi.doMock('../../../deploy/lib/native-deployment.mjs', () => ({
    repo,
    readModelMode: () => 'stub',
    deployment: (_file: string, { modelMode }: { modelMode: string }) => {
      expect(modelMode).toBe('stub');
      return {
        env,
        project: 'synthetic',
        connections: [],
        overrides: { NATIVE_MODEL_STUB: '1' },
      };
    },
    docker: (args: string[]) => {
      if (args[0] === 'run' && args.at(-1) === 'upgrade') upgrade = args;
      if (args[0] === 'run' && args.includes('STUDIO_OBSERVABILITY_READY=/ready/ready.json')) {
        maintenance = args;
        fs.writeFileSync(
          path.join(state, 'observability/ready.json'),
          JSON.stringify({ ready: true }),
        );
      }
      if (args[0] === 'create') {
        create = args;
        throw new Error('captured Studio create; no containers started');
      }
      if (args[0] === 'ps')
        return !codeMode && args.includes('label=com.docker.compose.service=code-mode')
          ? ''
          : 'synthetic';
      if (args[0] === 'inspect') return args.includes('{{.Name}}') ? '/synthetic' : 'true';
      return '';
    },
  }));
  vi.doMock('../../../deploy/lib/env-contract.mjs', () => ({
    readEnvFile: () => ({ E2E_SLACK_TEAM_ID: 'TTEST', E2E_SLACK_CHANNEL_ID: 'CTEST' }),
  }));
  const argv = process.argv;
  const exitCode = process.exitCode;
  const error = vi.spyOn(console, 'error').mockImplementation(() => {});
  const warn = vi.spyOn(console, 'warn').mockImplementation((line) => warnings.push(String(line)));
  try {
    process.argv = [
      process.execPath,
      'studio.mjs',
      'start',
      '--instance-dir',
      state,
      '--state-dir',
      state,
    ];
    vi.resetModules();
    // @ts-expect-error operational entrypoint is JavaScript
    await import('../../../scripts/studio.mjs');
    expect(error).toHaveBeenCalledWith('captured Studio create; no containers started');
  } finally {
    process.argv = argv;
    process.exitCode = exitCode;
    error.mockRestore();
    warn.mockRestore();
    vi.doUnmock('../../../deploy/lib/native-deployment.mjs');
    vi.doUnmock('../../../deploy/lib/env-contract.mjs');
  }
  return { create, maintenance, upgrade, warnings };
}

describe('Studio workspace deployment', () => {
  const state = fs.mkdtempSync(path.join(os.tmpdir(), 'support-agent-studio-workspaces-'));
  let create: string[];
  let maintenance: string[];
  let upgrade: string[] | undefined;
  beforeAll(async () => {
    ({ create, maintenance, upgrade } = await launchStudio(state, true));
    // Model only the driver's dependency bind mounts. Preserve symlink paths in
    // the Node probes so host realpaths cannot hide missing container ancestors.
    for (let i = 0; i < create.length; i++) {
      if (create[i] !== '-v') continue;
      const [, source, target] = create[i + 1]!.match(/^(.+):(\/[^:]*)(?::[\w,]+)?$/) ?? [];
      if (!target?.endsWith('/node_modules')) continue;
      const destination = path.join(state, path.relative('/studio', target));
      fs.mkdirSync(path.dirname(destination), { recursive: true });
      fs.symlinkSync(source!, destination);
    }
  });

  const probe = (source: string) =>
    spawnSync(
      process.execPath,
      [
        '--max-old-space-size=48',
        '--preserve-symlinks',
        '--preserve-symlinks-main',
        '--experimental-import-meta-resolve',
        '--input-type=module',
        '-e',
        source,
      ],
      { cwd: state, encoding: 'utf8' },
    );

  it('uses the recorded synthetic connection without binding model credentials', () => {
    const runtime = fs.readFileSync(path.join(state, 'runtime.env'), 'utf8');
    expect(runtime.split('\n')).toContain('NATIVE_MODEL_STUB=1');
    expect(runtime).not.toMatch(/NATIVE_(ANTHROPIC|OPENAI|VERTEX)_/);
    expect(create.some((arg) => /native_(anthropic|openai|vertex)/.test(arg))).toBe(false);
  });

  it("points Studio at the stack's Code Mode worker when it runs", () => {
    const runtime = fs.readFileSync(path.join(state, 'runtime.env'), 'utf8');
    expect(runtime.split('\n')).toContain('CODE_MODE_URL=http://synthetic:9885');
  });

  it('launches the Studio entrypoint with dependencies at their locked identities', () => {
    const runtime = create[create.indexOf('--entrypoint') + 3]!;
    expect(runtime).toBe('/studio/apps/agent/src/mastra/runtime.mjs');
    const entry = path.join(state, path.relative('/studio', runtime));
    const checks = [
      ['mastra/package.json', entry, 'node_modules/mastra'],
      ['@mastra/core', entry, 'node_modules/@mastra/core'],
      ['@ai-sdk/anthropic', entry, 'node_modules/@ai-sdk/anthropic'],
      ['@hono/node-server', entry, 'node_modules/@hono/node-server'],
      ['@mastra/deployer/server', entry, 'node_modules/@mastra/deployer'],
    ];
    const result = probe(`
      import fs from 'node:fs';
      import path from 'node:path';
      import { fileURLToPath, pathToFileURL } from 'node:url';
      const checks = ${JSON.stringify(checks)};
      console.log(JSON.stringify(checks.map(([name, parent]) => {
        const resolved = import.meta.resolve(name, pathToFileURL(parent));
        let dir = path.dirname(fileURLToPath(resolved));
        while (dir !== path.dirname(dir)) {
          const manifest = path.join(dir, 'package.json');
          if (fs.existsSync(manifest)) {
            const pkg = JSON.parse(fs.readFileSync(manifest, 'utf8'));
            if (name === pkg.name || name.startsWith(pkg.name + "/")) return { name: pkg.name, version: pkg.version, dir };
          }
          dir = path.dirname(dir);
        }
        throw new Error('missing package identity: ' + name);
      })));
    `);
    expect(result.status, result.stderr).toBe(0);
    expect(JSON.parse(result.stdout)).toEqual(
      checks.map(([, , location]) => ({
        name: locked[location!].name ?? location!.slice('node_modules/'.length),
        version: locked[location!].version,
        dir: path.join(state, location!),
      })),
    );
  });

  it('isolates partition maintenance from runtime credentials and network', () => {
    expect(maintenance[maintenance.indexOf('--network') + 1]).toBe('none');
    expect(maintenance).toContain('synthetic-socket:/run/native-postgres');
    expect(create.join(' ')).not.toContain('/run/native-postgres');
    expect(maintenance).not.toContain('--env-file');
    expect(maintenance.join(' ')).not.toMatch(/runtime_password|gateway_keys|runtime\.env/);
    expect(maintenance).not.toContain(`${state}:/studio`);
    expect(maintenance).toContain(`${repo}/node_modules:/studio/node_modules:ro`);
  });

  it('upgrades a provisioned store over its maintenance socket alone', () => {
    expect(upgrade).toEqual([
      'run',
      '--rm',
      '--network',
      'none',
      '-v',
      'synthetic-socket:/run/native-postgres',
      '-e',
      'NATIVE_PG_SOCKET=/run/native-postgres',
      'support-agent/native-answer:synthetic',
      'upgrade',
    ]);
  });

  it('executes the generated ESM banner with a bound CommonJS require', () => {
    const cwd = create[create.indexOf('-w') + 1]!;
    const runtime = path.join(state, path.relative('/studio', cwd), 'src/mastra/runtime.mjs');
    const banner = fs.readFileSync(runtime, 'utf8').split('\n')[0];
    const file = path.join(path.dirname(runtime), 'banner-probe.mjs');
    fs.writeFileSync(
      file,
      `${banner}\nif (require('node:path') !== process.getBuiltinModule('node:path')) process.exit(1);\n`,
    );
    const result = probe(`await import(${JSON.stringify(pathToFileURL(file).href)});`);
    expect(result.status, result.stderr).toBe(0);
  });

  it('keeps root and application manifests in their npm workspace locations', () => {
    expect(create).toContain(`${repo}/node_modules:/studio/node_modules:ro`);
    expect(create).toContain(`${repo}/apps/agent/node_modules:/studio/apps/agent/node_modules:ro`);
    expect(create[create.indexOf('-w') + 1]).toBe('/studio/apps/agent');
    expect(JSON.parse(fs.readFileSync(path.join(state, 'package.json'), 'utf8'))).toEqual(
      read('package.json'),
    );
    expect(
      JSON.parse(fs.readFileSync(path.join(state, 'apps/agent/package.json'), 'utf8')),
    ).toEqual(manifest);
  });
});

it('starts Studio without a code-mode worker, with Code Mode unavailable', async () => {
  const state = fs.mkdtempSync(path.join(os.tmpdir(), 'support-agent-studio-no-worker-'));
  const { create, warnings } = await launchStudio(state, false);
  expect(create[0]).toBe('create');
  const runtime = fs.readFileSync(path.join(state, 'runtime.env'), 'utf8');
  expect(runtime).not.toContain('CODE_MODE_URL');
  expect(warnings).toEqual([expect.stringContaining('No running code-mode worker')]);
});
