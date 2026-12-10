import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it, vi } from 'vitest';
import { parseDocument, type Node } from 'yaml';
import {
  ComposeOverrideError,
  generateComposeOverride,
  MAX_COMPOSE_FILE_BYTES,
  MAX_COMPOSE_FILES,
  MAX_COMPOSE_SERVICES,
  type ComposeFileInput,
  type ComposeOverride,
  type ComposeOverrideOptions,
} from '../../../src/domain/sandbox/compose-override.js';

/** Where the tests say the override is stored (the daemon answers the real path). */
const STORED = '/workspace/.sandbox/compose-overrides/demo.yml';

const FIXTURES = path.join(path.dirname(fileURLToPath(import.meta.url)), 'fixtures', 'compose');

/** The fixtures and the `-f` files of each, in order. */
const FIXTURE_FILES: Record<string, string[]> = {
  'two-service': ['compose.yaml'],
  build: ['compose.yaml'],
  names: ['compose.yaml'],
  'port-conflicts': ['compose.yaml'],
  'env-merge': ['compose.yaml'],
  multi: ['compose.yaml', 'compose.dev.yaml'],
  gaps: ['compose.yaml'],
};

const fixture = (name: string, prefix = ''): ComposeFileInput[] =>
  FIXTURE_FILES[name]!.map((file) => ({
    path: `${prefix}${file}`,
    content: fs.readFileSync(path.join(FIXTURES, name, file), 'utf8'),
  }));

const generate = (
  files: ComposeFileInput[],
  options: Partial<ComposeOverrideOptions> = {},
): ComposeOverride => generateComposeOverride(files, { projectName: 'demo', ...options });

type Json = Record<string, unknown>;

/** The override as plain data, plus the tag of `services.<name>.<key>`. */
function readOverride(yaml: string) {
  const doc = parseDocument(yaml);
  expect(doc.errors).toEqual([]);
  const services = (doc.toJS() as { services: Record<string, Json> }).services;
  const tagOf = (service: string, key: string): string | undefined => {
    const node = doc.getIn(['services', service, key], true) as Node | undefined;
    return node?.tag;
  };
  return { services, tagOf };
}

const PROXY_NULLS = { HTTPS_PROXY: null, HTTP_PROXY: null, https_proxy: null, http_proxy: null };
const FIXED = { NODE_USE_ENV_PROXY: '1', NX_NATIVE_COMMAND_RUNNER: 'false', NX_TUI: 'false' };

const noProxy = (entries: string) => ({
  NO_PROXY: `\${NO_PROXY:+\${NO_PROXY},}${entries}`,
  no_proxy: `\${no_proxy:+\${no_proxy},}${entries}`,
});

describe('compose override: host networking', () => {
  it('runs a two-service app with ports and a named network on the host network', () => {
    const result = generate(fixture('two-service', 'deploy/'));
    expect(result.cwd).toBe('deploy');
    const base = ['docker', 'compose', '-p', 'demo', '-f', 'compose.yaml'];
    const { upArgv, downArgv } = result.commands(STORED);
    // The stored override comes last, by its absolute path: nothing of it is in the checkout.
    expect(upArgv.slice(-base.length - 6)).toEqual([
      ...base,
      '-f',
      STORED,
      'up',
      '-d',
      '--build',
      '--remove-orphans',
    ]);
    expect(downArgv).toEqual([...base, '-f', STORED, 'down', '--remove-orphans']);
    expect(downArgv).not.toContain('-v');
    expect(downArgv).not.toContain('--volumes');
    expect(() => result.commands('demo.yml')).toThrow(/absolute path/);

    const { services, tagOf } = readOverride(result.yaml);
    expect(Object.keys(services)).toEqual(['redis', 'web']);
    expect(services.web).toEqual({
      network_mode: 'host',
      networks: {},
      ports: [],
      extra_hosts: ['redis=127.0.0.1'],
      environment: { ...PROXY_NULLS, ...FIXED, ...noProxy('localhost,127.0.0.1,redis,web') },
    });
    expect(tagOf('web', 'ports')).toBe('!reset');
    expect(tagOf('web', 'networks')).toBe('!reset');
    expect(services.redis!.extra_hosts).toEqual(['web=127.0.0.1']);
    // An image-only service gets no `build` (that would make Compose build it).
    expect(services.redis).not.toHaveProperty('build');

    expect(result.report.services).toEqual([
      {
        name: 'redis',
        active: true,
        replicas: 1,
        listens: [{ port: 6379, protocol: 'tcp', sources: ['ports'] }],
        moved: [],
        hostnames: ['redis'],
        changes: [
          'networks reset (front)',
          'ports reset: published mappings do not apply under host networking',
        ],
      },
      {
        name: 'web',
        active: true,
        replicas: 1,
        listens: [{ port: 3000, protocol: 'tcp', sources: ['ports'] }],
        moved: [{ published: '8080', port: 3000, protocol: 'tcp' }],
        hostnames: ['web'],
        changes: [
          'networks reset (front)',
          'ports reset: published mappings do not apply under host networking',
        ],
      },
    ]);
    expect(result.report.conflicts).toEqual([]);
    expect(result.report.unanalysed).toEqual([]);
  });

  it('runs in the checkout root when the compose file is there', () => {
    const result = generate(fixture('two-service'));
    expect(result.cwd).toBe('.');
  });

  it('builds on the host network with the proxy and Nx settings as build args', () => {
    const result = generate(fixture('build'));
    const { services } = readOverride(result.yaml);
    const args = { ...PROXY_NULLS, ...FIXED, ...noProxy('localhost,127.0.0.1,api,worker') };
    // Long (`context` + `args`) and short (`build: ./worker`) syntax alike.
    expect(services.api!.build).toEqual({ network: 'host', args });
    expect(services.worker!.build).toEqual({ network: 'host', args });
    // The repository's own args (NODE_ENV) are left to Compose's merge.
    expect(services.api!.build).not.toHaveProperty('args.NODE_ENV');
    const api = result.report.services.find((s) => s.name === 'api')!;
    expect(api.changes).toEqual(['build arg HTTP_PROXY replaced (the repository sets it)']);
    expect(api.listens).toEqual([{ port: 4000, protocol: 'tcp', sources: ['expose'] }]);
    // A service that builds is not given an image default port.
    expect(result.report.services.find((s) => s.name === 'worker')!.listens).toEqual([]);
  });

  it('maps every other service name, alias, container_name and hostname to 127.0.0.1', () => {
    const result = generate(fixture('names'));
    const { services } = readOverride(result.yaml);
    // `database` is app's own links alias for db.
    expect(services.app!.extra_hosts).toEqual([
      'app-postgres=127.0.0.1',
      'database=127.0.0.1',
      'db=127.0.0.1',
      'pg=127.0.0.1',
      'primary-db=127.0.0.1',
      'search=127.0.0.1',
      'search.local=127.0.0.1',
    ]);
    expect(services.db!.extra_hosts).toEqual([
      'app=127.0.0.1',
      'search=127.0.0.1',
      'search.local=127.0.0.1',
    ]);
    // search maps db itself (10.0.0.5); its own entry wins and is not duplicated.
    expect(services.search!.extra_hosts).toEqual([
      'app=127.0.0.1',
      'app-postgres=127.0.0.1',
      'pg=127.0.0.1',
      'primary-db=127.0.0.1',
    ]);
    const report = Object.fromEntries(result.report.services.map((s) => [s.name, s]));
    expect(report.db!.hostnames).toEqual(['app-postgres', 'db', 'pg', 'primary-db']);
    expect(report.search!.changes).toContain(
      'extra_hosts keeps the repository\'s own entry for "db"',
    );
    expect(report.app!.changes).toContain('links reset; their aliases are in extra_hosts');
    // links conflict with host networking; the alias lives on in extra_hosts.
    expect(readOverride(result.yaml).tagOf('app', 'links')).toBe('!reset');
    // Every name is exempt from the proxy.
    expect((services.app!.environment as Json).NO_PROXY).toBe(
      '${NO_PROXY:+${NO_PROXY},}localhost,127.0.0.1,app,app-postgres,database,db,pg,primary-db,search,search.local',
    );
  });
});

describe('compose override: port conflicts', () => {
  it('reports services that would listen on one host port', () => {
    const result = generate(fixture('port-conflicts'));
    expect(result.report.conflicts).toEqual([
      {
        port: 80,
        protocol: 'tcp',
        holders: [
          { name: 'admin', kind: 'service', sources: ['ports'], replicas: 1 },
          { name: 'web', kind: 'service', sources: ['ports'], replicas: 1 },
        ],
      },
      {
        // Two apps that both default to 3000 through their environment.
        port: 3000,
        protocol: 'tcp',
        holders: [
          { name: 'bff', kind: 'service', sources: ['env:APP_PORT'], replicas: 1 },
          { name: 'shop', kind: 'service', sources: ['env:PORT'], replicas: 1 },
        ],
      },
      {
        port: 5432,
        protocol: 'tcp',
        holders: [
          { name: 'db', kind: 'service', sources: ['image:postgres'], replicas: 1 },
          { name: 'test-db', kind: 'service', sources: ['image:postgres'], replicas: 1 },
        ],
      },
      {
        // Replicas of one service on one port.
        port: 9000,
        protocol: 'tcp',
        holders: [{ name: 'api', kind: 'service', sources: ['expose'], replicas: 2 }],
      },
    ]);
    // dns's 3000/udp does not clash with 3000/tcp.
    expect(result.report.services.find((s) => s.name === 'dns')!.listens).toEqual([
      { port: 53, protocol: 'udp', sources: ['expose'] },
      { port: 3000, protocol: 'udp', sources: ['expose'] },
      { port: 3001, protocol: 'udp', sources: ['expose'] },
    ]);
    const header = result.yaml.split('\nservices:')[0]!;
    expect(header).toContain('#   80/tcp: admin (ports), web (ports)');
    expect(header).toContain('#   3000/tcp: bff (env:APP_PORT), shop (env:PORT)');
    expect(header).toContain('#   9000/tcp: api (expose, 2 replicas)');
    expect(header).toContain('#   web: 8080 -> 80/tcp');
  });

  it('reports a clash with a port another stack in the sandbox already holds', () => {
    const result = generate(fixture('two-service'), {
      reservedPorts: [
        { port: 3000, owner: 'shop-frontend dev server' },
        { port: 6379, protocol: 'udp', owner: 'unrelated' },
      ],
    });
    expect(result.report.conflicts).toEqual([
      {
        port: 3000,
        protocol: 'tcp',
        holders: [
          { name: 'web', kind: 'service', sources: ['ports'], replicas: 1 },
          {
            name: 'shop-frontend dev server',
            kind: 'reserved',
            sources: ['reserved'],
            replicas: 1,
          },
        ],
      },
    ]);
  });

  it('reads the short and long port syntax and keeps unreadable specs in the report', () => {
    const compose = `
services:
  app:
    image: example/app:1
    ports:
      - "3000"
      - "127.0.0.1:5432:5432"
      - "[::1]:8443:443/tcp"
      - "9090-9091:8080-8081"
      - "\${WEB_PORT:-8080}:80"
      - "53:53/udp"
      - 8000
      - target: 9229
        published: "9230"
      - "\${ONLY_VAR}"
      - "1-2000"
    expose:
      - 7000/udp
    environment:
      PORT: \${PORT}
      HTTP_PORT: "\${HTTP_PORT:-4000}"
`;
    const result = generate([{ path: 'compose.yaml', content: compose }]);
    const app = result.report.services[0]!;
    expect(app.listens.map((l) => `${l.port}/${l.protocol}:${l.sources.join('+')}`)).toEqual([
      '53/udp:ports',
      '80/tcp:ports',
      '443/tcp:ports',
      '3000/tcp:ports',
      '4000/tcp:env:HTTP_PORT',
      '5432/tcp:ports',
      '7000/udp:expose',
      '8000/tcp:ports',
      '8080/tcp:ports',
      '8081/tcp:ports',
      '9229/tcp:ports',
    ]);
    expect(app.moved).toEqual([
      { published: '8443', port: 443, protocol: 'tcp' },
      { published: '9090-9091', port: 8080, protocol: 'tcp' },
      { published: '${WEB_PORT:-8080}', port: 80, protocol: 'tcp' },
      { published: '9230', port: 9229, protocol: 'tcp' },
    ]);
    expect(result.report.unanalysed).toEqual([
      { service: 'app', reason: 'port spec "${ONLY_VAR}" has a target that depends on variables' },
      { service: 'app', reason: 'ports "1-2000" would exceed 1024 ports for one service' },
      { service: 'app', reason: 'environment PORT="${PORT}" is not a literal port' },
    ]);
  });
  it('bounds the ports per service and the lists in the header', () => {
    // 50 services that all expose 20000-20999: each fits its own bound, and 1000 conflicts.
    const services = Array.from(
      { length: 50 },
      (_, i) => `  s${i}:\n    image: x\n    expose: ["20000-20999", "30000-30100"]`,
    ).join('\n');
    const result = generate([{ path: 'compose.yaml', content: `services:\n${services}\n` }]);
    expect(result.report.services[0]!.listens).toHaveLength(1000);
    expect(result.report.unanalysed[0]).toEqual({
      service: 's0',
      reason: 'expose "30000-30100" would exceed 1024 ports for one service',
    });
    expect(result.report.conflicts).toHaveLength(1000);
    const header = result.yaml.split('\nservices:')[0]!;
    expect(header).toContain('#   ... and 960 more');
    expect(header).toContain('#   ... and 10 more');
    expect(header.split('\n').length).toBeLessThan(150);
  });

  it('rejects whole ranges in every syntax when they exceed the remaining capacity', () => {
    const content = `
services:
  app:
    ports:
      - "1000-1999"
      - "3000-3024:2000-2024"
      - { target: "2000-2024", published: "3000-3024" }
    expose: ["2000-2024", "2000-2023"]
`;
    const { report } = generate([{ path: 'compose.yaml', content }]);
    const app = report.services[0]!;
    expect(app.listens).toHaveLength(1024);
    expect(app.listens.at(-1)).toEqual({ port: 2023, protocol: 'tcp', sources: ['expose'] });
    expect(app.moved).toEqual([]);
    expect(report.unanalysed.map(({ reason }) => reason)).toEqual([
      'ports "3000-3024:2000-2024" would exceed 1024 ports for one service',
      'ports {"target":"2000-2024","published":"3000-3024"} would exceed 1024 ports for one service',
      'expose "2000-2024" would exceed 1024 ports for one service',
    ]);
  });

  it('shares the work limit across ports and expose, including duplicate ranges', () => {
    const content = `
services:
  app:
    ports: [${Array<string>(6).fill('"1000-1511"').join(', ')}]
    expose: ["1000-1511", "2000-2511", "3000"]
    environment:
      PORT: 8080
`;
    const { report } = generate([{ path: 'compose.yaml', content }]);
    const app = report.services[0]!;
    expect(app.listens).toHaveLength(513);
    expect(app.listens[0]).toEqual({ port: 1000, protocol: 'tcp', sources: ['ports', 'expose'] });
    expect(app.listens.at(-1)).toEqual({ port: 8080, protocol: 'tcp', sources: ['env:PORT'] });
    expect(report.unanalysed).toEqual([
      {
        service: 'app',
        reason:
          'port analysis work limit reached; remaining ports and expose entries were not analysed',
      },
    ]);
  });
});

describe('compose override: environment', () => {
  it("keeps the repository's environment and replaces only what the sandbox needs", () => {
    const result = generate(fixture('env-merge'));
    const { services } = readOverride(result.yaml);
    // The override carries only its own keys; Compose merges them over the repo's by key,
    // so DATABASE_URL and FEATURE_FLAG stay as the repository has them.
    expect(services.app!.environment).toEqual({
      ...PROXY_NULLS,
      ...FIXED,
      ...noProxy('internal.example.com,localhost,127.0.0.1,app,db'),
    });
    expect(services.db!.environment).toEqual({
      ...PROXY_NULLS,
      ...FIXED,
      ...noProxy('localhost,127.0.0.1,app,db'),
    });
    expect(result.report.services.find((s) => s.name === 'app')!.changes).toEqual([
      'environment HTTP_PROXY replaced (the repository sets it)',
      'environment NX_TUI replaced (the repository sets it)',
    ]);
  });

  it('sets the proxy, NODE_USE_ENV_PROXY and the Nx switches in every service of every fixture', () => {
    for (const name of Object.keys(FIXTURE_FILES)) {
      const result = generate(fixture(name));
      const { services } = readOverride(result.yaml);
      expect(Object.keys(services).length).toBeGreaterThan(0);
      for (const [service, override] of Object.entries(services)) {
        const environment = override.environment as Json;
        expect(environment, `${name}/${service}`).toMatchObject({ ...PROXY_NULLS, ...FIXED });
        expect(environment.NO_PROXY).toMatch(
          /^\$\{NO_PROXY:\+\$\{NO_PROXY\},\}.*localhost,127\.0\.0\.1/,
        );
        expect(environment.no_proxy).toMatch(
          /^\$\{no_proxy:\+\$\{no_proxy\},\}.*localhost,127\.0\.0\.1/,
        );
        expect(override.network_mode, `${name}/${service}`).toBe('host');
      }
    }
  });

  it('never writes a proxy value: it comes from the environment of docker compose', () => {
    for (const name of Object.keys(FIXTURE_FILES)) {
      const { yaml } = generate(fixture(name));
      // Values without a value, or interpolated: no URL of any proxy in the file.
      expect(yaml).not.toMatch(/_proxy:\s*\S*:\/\//i);
      expect(yaml).not.toContain('repo-proxy.example.com');
    }
  });
});

describe('compose override: several -f files', () => {
  it('merges the files the way Compose does for the keys it reads', () => {
    const result = generate(fixture('multi', 'app/'));
    expect(result.commands(STORED).baseArgv).toEqual([
      'docker',
      'compose',
      '-p',
      'demo',
      '-f',
      'compose.yaml',
      '-f',
      'compose.dev.yaml',
      '-f',
      STORED,
    ]);
    const { services, tagOf } = readOverride(result.yaml);
    expect(Object.keys(services)).toEqual(['cache', 'mail', 'web']);
    // The dev file reset web's networks, so the override has none to reset; it added ports.
    expect(services.web).not.toHaveProperty('networks');
    expect(tagOf('web', 'ports')).toBe('!reset');
    // The dev file added `build: .`.
    expect(services.web!.build).toMatchObject({ network: 'host' });
    const report = Object.fromEntries(result.report.services.map((s) => [s.name, s]));
    expect(report.web!.listens).toEqual([
      { port: 5173, protocol: 'tcp', sources: ['ports', 'env:PORT'] },
    ]);
    // `!override` replaced the image.
    expect(report.cache!.listens).toEqual([
      { port: 6379, protocol: 'tcp', sources: ['image:valkey'] },
    ]);
    expect(report.mail!.listens.map((l) => l.port)).toEqual([1025, 8025]);
  });

  it('resolves files in different directories relative to the first one', () => {
    const files = [
      { path: 'deploy/compose.yaml', content: 'services:\n  a:\n    image: example/a:1\n' },
      { path: 'compose.ci.yaml', content: 'services:\n  b:\n    image: example/b:1\n' },
    ];
    const result = generate(files);
    expect(result.cwd).toBe('deploy');
    expect(result.commands(STORED).upArgv).toContain('../compose.ci.yaml');
  });
});

describe('compose override: what it cannot analyse', () => {
  it('reports extends from another file, profiles and interpolated names', () => {
    const result = generate(fixture('gaps'));
    expect(result.report.unanalysed).toEqual([
      {
        service: 'debug',
        reason: 'starts only with profile debug; left out of the conflict check',
      },
      {
        service: 'remote',
        reason:
          'extends "api" from other/compose.yaml, which is not read: inherited ports, names and environment are not analysed',
      },
      {
        service: 'sidecar',
        reason:
          'container_name "${PREFIX}-sidecar" is interpolated; it is not mapped in extra_hosts',
      },
      {
        service: 'sidecar',
        reason:
          'port spec "${SIDECAR_PORT}:${SIDECAR_TARGET}" has a target that depends on variables',
      },
    ]);
    const report = Object.fromEntries(result.report.services.map((s) => [s.name, s]));
    expect(report.debug!.active).toBe(false);
    // Same-file extends is resolved: child inherits base's expose and clashes with it.
    expect(result.report.conflicts).toEqual([
      {
        port: 7000,
        protocol: 'tcp',
        holders: [
          { name: 'base', kind: 'service', sources: ['expose'], replicas: 1 },
          { name: 'child', kind: 'service', sources: ['expose'], replicas: 1 },
        ],
      },
    ]);
    expect(report.sidecar!.changes).toContain('network_mode "service:base" replaced by host');
    // The profile-gated service still gets the override, for when it is enabled.
    expect(readOverride(result.yaml).services.debug!.network_mode).toBe('host');
    expect(result.yaml).toContain('#   remote: extends "api" from other/compose.yaml');
  });

  it('includes an enabled profile in the conflict check and the argv', () => {
    const result = generate(fixture('gaps'), { profiles: ['debug'] });
    expect(result.report.conflicts[0]!.holders.map((h) => h.name)).toEqual([
      'base',
      'child',
      'debug',
    ]);
    const { upArgv, downArgv } = result.commands(STORED);
    expect(upArgv).toEqual(expect.arrayContaining(['--profile', 'debug']));
    expect(downArgv.indexOf('--profile')).toBeLessThan(downArgv.indexOf('down'));
  });

  it('reports a top-level include', () => {
    const result = generate([
      {
        path: 'compose.yaml',
        content: 'include:\n  - other.yaml\nservices:\n  a:\n    image: example/a:1\n',
      },
    ]);
    expect(result.report.unanalysed).toEqual([
      {
        service: null,
        reason:
          'top-level `include` pulls in services from other files; the override does not cover them',
      },
    ]);
  });
});

describe('compose override: output', () => {
  it('is deterministic and independent of the order of services in the file', () => {
    const forward = 'services:\n  b:\n    image: redis:7\n  a:\n    image: nginx:1\n';
    const backward = 'services:\n  a:\n    image: nginx:1\n  b:\n    image: redis:7\n';
    const one = generate([{ path: 'compose.yaml', content: forward }]);
    const two = generate([{ path: 'compose.yaml', content: backward }]);
    expect(one.yaml).toBe(two.yaml);
    const again = generate([{ path: 'compose.yaml', content: forward }]);
    expect([again.yaml, again.cwd, again.report]).toEqual([one.yaml, one.cwd, one.report]);
    expect(again.commands(STORED)).toEqual(one.commands(STORED));
  });

  it('starts with a header saying it is generated and how to adjust it', () => {
    const { yaml } = generate(fixture('two-service', 'deploy/'));
    const header = yaml.split('\nservices:')[0]!;
    expect(header.split('\n').every((line) => line === '' || line.startsWith('#'))).toBe(true);
    expect(header).toContain("# Generated by the support agent's compose_up and compose_down");
    expect(header).toContain('outside the checkout');
    expect(header).toContain('# Port conflicts: none detected.');
    expect(header).toContain('#   web: 8080 -> 3000/tcp');
    expect(header).toContain('adding -f <that file> after this one');
    // No path at all: the YAML is the same wherever it is stored.
    expect(header).not.toContain('docker compose -p');
  });
});

describe('compose override: refusals', () => {
  const one = (content: string, file = 'compose.yaml') => [{ path: file, content }];
  const refuses = (run: () => unknown, code: string, message: RegExp) => {
    let error: unknown;
    try {
      run();
    } catch (caught) {
      error = caught;
    }
    expect(error).toBeInstanceOf(ComposeOverrideError);
    expect((error as ComposeOverrideError).code).toBe(code);
    expect((error as ComposeOverrideError).message).toMatch(message);
  };

  it('refuses files it cannot parse', () => {
    refuses(
      () => generate(one('services:\n  a: [\n')),
      'invalid-yaml',
      /compose.yaml is not valid YAML/,
    );
    refuses(
      () => generate(one('services:\n  a:\n    image: x\n  a:\n    image: y\n')),
      'invalid-yaml',
      /not valid YAML/,
    );
    refuses(
      () => generate(one('services:\n  a:\n    image: x\n---\nservices: {}\n')),
      'invalid-yaml',
      /not valid YAML/,
    );
    refuses(() => generate(one('- a\n- b\n')), 'invalid-compose', /not a compose mapping/);
    refuses(() => generate(one('')), 'invalid-compose', /not a compose mapping/);
    refuses(
      () => generate(one('services: [a]\n')),
      'invalid-compose',
      /`services` is not a mapping/,
    );
    refuses(() => generate(one('services:\n  a: x\n')), 'invalid-compose', /"a" is not a mapping/);
    refuses(() => generate(one('name: x\n')), 'invalid-compose', /no services/);
    refuses(
      () => generate(one('services:\n  "a b":\n    image: x\n')),
      'invalid-compose',
      /invalid service name/,
    );
  });

  it('refuses an alias bomb', () => {
    const lines = ['x0: &x0 [a, a, a, a, a, a, a, a, a, a]'];
    for (let i = 1; i < 8; i++)
      lines.push(`x${i}: &x${i} [${Array.from({ length: 10 }, () => `*x${i - 1}`).join(', ')}]`);
    lines.push('services:\n  a:\n    image: x\n    labels: *x7');
    refuses(() => generate(one(lines.join('\n'))), 'invalid-yaml', /too many YAML aliases/);
  });

  it('bounds the input', () => {
    const big = `services:\n  a:\n    image: x\n# ${'x'.repeat(MAX_COMPOSE_FILE_BYTES)}\n`;
    refuses(() => generate(one(big)), 'too-large', /bytes; at most/);
    const many = Array.from({ length: MAX_COMPOSE_FILES + 1 }, (_, i) => ({
      path: `c${i}.yaml`,
      content: 'services: {}\n',
    }));
    refuses(() => generate(many), 'too-large', /compose files; at most/);
    const services = Array.from(
      { length: MAX_COMPOSE_SERVICES + 1 },
      (_, i) => `  s${i}:\n    image: x`,
    ).join('\n');
    refuses(() => generate(one(`services:\n${services}\n`)), 'too-many-services', /65 services/);
  });

  it('budgets hostname copies including build proxy args before rendering', async () => {
    // Use a small budget so a regression can be tested with an ordinary stack.
    vi.resetModules();
    vi.doMock('../../../../sandbox/src/protocol.js', async (importOriginal) => ({
      ...(await importOriginal<typeof import('../../../../sandbox/src/protocol.js')>()),
      SANDBOX_COMPOSE_OVERRIDE_MAX_BYTES: 512,
    }));
    try {
      const { generateComposeOverride: generateWithSmallBudget } =
        await import('../../../src/domain/sandbox/compose-override.js');
      const content = `services:
  app:
    image: nginx:1
  db:
    image: redis:7
    networks:
      default:
        aliases: [cache]
`;
      const run = (text: string) => generateWithSmallBudget(one(text), { projectName: 'demo' });
      expect(readOverride(run(content).yaml).services.app!.extra_hosts).toEqual([
        'cache=127.0.0.1',
        'db=127.0.0.1',
      ]);
      expect(() => run(content.replace('image: nginx:1', 'build: .'))).toThrow(
        expect.objectContaining({
          code: 'too-large',
          message: expect.stringContaining('hostname expansion budget'),
        }),
      );
    } finally {
      vi.doUnmock('../../../../sandbox/src/protocol.js');
      vi.resetModules();
    }
  });

  it('refuses paths outside the checkout, the override itself and bad options', () => {
    const content = 'services:\n  a:\n    image: x\n';
    refuses(() => generate([]), 'invalid-input', /at least one/);
    refuses(() => generate(one(content, '/abs/compose.yaml')), 'invalid-input', /relative/);
    refuses(
      () => generate(one(content, '../compose.yaml')),
      'invalid-input',
      /leaves the checkout/,
    );
    refuses(() => generate(one(content, 'a/../../c.yaml')), 'invalid-input', /leaves the checkout/);
    refuses(() => generate(one(content, 'deploy/')), 'invalid-input', /directory/);
    refuses(
      () => generate([...one(content), ...one(content, './compose.yaml')]),
      'invalid-input',
      /listed twice/,
    );
    refuses(() => generate(one(content), { projectName: 'Demo' }), 'invalid-input', /project name/);
    refuses(
      () => generate(one(content), { profiles: ['--rm'] }),
      'invalid-input',
      /invalid profile/,
    );
    refuses(
      () => generate(one(content), { reservedPorts: [{ port: 70000, owner: 'x' }] }),
      'invalid-input',
      /reserved port/,
    );
  });
});
