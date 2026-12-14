import { describe, expect, it } from 'vitest';
import { FORBIDDEN_CLI_RUNTIME_ENV } from '../../tool-runtime/src/forbidden-env.js';
import {
  assertCodeModeRuntime,
  codeModeWorkerConfiguration,
  forbiddenCodeModeEnv,
} from '../src/config.js';
import { runCodeModeConfigCheck } from '../src/config-check.js';

const FLAG = ['--no-node-snapshot'];
/** What a Kubernetes pod with `enableServiceLinks: false` and the image still carry. */
const POD = {
  PATH: '/usr/local/bin:/usr/bin',
  HOME: '/home/node',
  HOSTNAME: 'code-mode-0',
  NODE_ENV: 'production',
  NODE_VERSION: '26.14.0',
  SUPPORT_AGENT_REVISION: 'synthetic',
  KUBERNETES_SERVICE_HOST: '10.0.0.1',
  KUBERNETES_SERVICE_PORT: '443',
  KUBERNETES_SERVICE_PORT_HTTPS: '443',
  KUBERNETES_PORT: 'tcp://10.0.0.1:443',
  CODE_MODE_PORT: '9885',
  CODE_MODE_MAX_CONCURRENT: '8',
};

describe('code-mode startup', () => {
  it('accepts a pod environment with defaults', () => {
    expect(codeModeWorkerConfiguration(POD, FLAG)).toEqual({ port: 9885, maxConcurrent: 8 });
    expect(codeModeWorkerConfiguration({}, FLAG)).toEqual({ port: 9885, maxConcurrent: 8 });
    expect(
      codeModeWorkerConfiguration({ CODE_MODE_PORT: '7000', CODE_MODE_MAX_CONCURRENT: '2' }, FLAG),
    ).toEqual({ port: 7000, maxConcurrent: 2 });
  });

  it.each([
    ...FORBIDDEN_CLI_RUNTIME_ENV,
    'SERVICE_TOKEN',
    'CLI_RUNTIME_TOKEN',
    'WEB_RUNTIME_TOKEN',
    'ADMIN_INTERNAL_TOKEN',
    'ADMIN_URL',
    // What Kubernetes injects for an admin Service when service links are on.
    'ADMIN_APP_SERVICE_HOST',
    'NATIVE_PG_PASSWORD_FILE',
    'NATIVE_PG_HOST',
    'NATIVE_ANTHROPIC_API_KEY',
    'NATIVE_OPENAI_API_KEY_FILE',
    'SLACK_CLIENT_SECRET',
    'CLI_RUNTIME_URL',
    'WEB_RUNTIME_URL',
    'SANDBOX_STATIC_TOKEN',
    'GITLAB_TOKEN',
    'SOME_PRIVATE_KEY',
    'DB_PASSWORD',
    'E2E_ADMIN_TOKEN',
    // A model setting that is not (yet) in the generated catalog.
    'MODEL_SYNTHETIC_ROUTE',
  ])('refuses to start with %s set, naming it without its value', (name) => {
    const env = { ...POD, [name]: 'synthetic-value-9b1e' };
    expect(forbiddenCodeModeEnv(env)).toEqual([name]);
    expect(() => codeModeWorkerConfiguration(env, FLAG)).toThrow(name);
    const lines: string[] = [];
    expect(runCodeModeConfigCheck(['--role', 'code-mode'], env, (l) => lines.push(l), FLAG)).toBe(
      1,
    );
    expect(lines.join('\n')).toContain(name);
    expect(lines.join('\n')).not.toContain('synthetic-value-9b1e');
  });

  it('ignores credential names that are set but empty', () => {
    expect(forbiddenCodeModeEnv({ ...POD, SERVICE_TOKEN: '', ADMIN_URL: '' })).toEqual([]);
  });

  it('names every credential variable at once, sorted', () => {
    expect(() =>
      codeModeWorkerConfiguration(
        { SLACK_APP_TOKEN: 'x', ADMIN_URL: 'y', SERVICE_TOKEN: 'z' },
        FLAG,
      ),
    ).toThrow('(ADMIN_URL,SERVICE_TOKEN,SLACK_APP_TOKEN)');
  });

  it('refuses to start without --no-node-snapshot', () => {
    expect(() => codeModeWorkerConfiguration({}, [])).toThrow(/--no-node-snapshot/);
    expect(() => assertCodeModeRuntime([], '--max-old-space-size=512')).toThrow(
      /--no-node-snapshot/,
    );
    expect(() => assertCodeModeRuntime([], '--trace-warnings --no-node-snapshot')).not.toThrow();
    expect(() => assertCodeModeRuntime(['--no-node-snapshot'], '')).not.toThrow();
  });

  it.each([
    [{ CODE_MODE_PORT: '0' }, 'CODE_MODE_PORT must be a TCP port from 1 to 65535'],
    [{ CODE_MODE_PORT: '70000' }, 'CODE_MODE_PORT must be a TCP port from 1 to 65535'],
    [{ CODE_MODE_PORT: 'http' }, 'CODE_MODE_PORT must be a TCP port from 1 to 65535'],
    [{ CODE_MODE_MAX_CONCURRENT: '0' }, 'CODE_MODE_MAX_CONCURRENT must be an integer from 1 to 64'],
    [
      { CODE_MODE_MAX_CONCURRENT: '65' },
      'CODE_MODE_MAX_CONCURRENT must be an integer from 1 to 64',
    ],
  ])('refuses %o', (env, message) => {
    expect(() => codeModeWorkerConfiguration(env, FLAG)).toThrow(message);
  });

  it('checks only the code-mode role', () => {
    const lines: string[] = [];
    expect(runCodeModeConfigCheck(['--role', 'code-mode'], POD, (l) => lines.push(l), FLAG)).toBe(
      0,
    );
    expect(runCodeModeConfigCheck(['--role', 'agent'], POD, (l) => lines.push(l), FLAG)).toBe(64);
    expect(runCodeModeConfigCheck(['--bogus'], POD, (l) => lines.push(l), FLAG)).toBe(64);
    expect(lines[0]).toBe('config-check: code-mode configuration accepted (port 9885, max 8)');
  });
});
