/**
 * The agent process's sandbox lifecycle (handover section 8b): reconcile
 * before coding runs use the sandbox, the periodic sweep, the suspend after
 * a cancel and retention's close. A readiness failure never stops the agent:
 * the tools refuse with the reason, and the next pass tries again.
 */
import { describe, expect, it } from 'vitest';
import { SandboxRuntime } from '../../src/application/bindings/sandbox-runtime.js';
import { SandboxError } from '../../src/infrastructure/sandbox/provider.js';
import { FakeSandboxProvider } from '../infrastructure/sandbox/fake-provider.js';

const WORKSPACE = 'abcdef0123456789abcdef0123456789';

function fixture(options: { create?: () => FakeSandboxProvider } = {}) {
  const lines: string[] = [];
  const provider = new FakeSandboxProvider({
    endpoint: 'http://127.0.0.1:1/',
    token: 't',
    health: { protocol: 3, version: '0', revision: 'r' },
    workspace: {
      freeBytes: 1,
      networkStateReset: false,
      dockerStateReset: false,
      dockerReset: null,
      volumesReset: false,
      dockerStoreSuspect: false,
      digestsPending: false,
      checkouts: {},
    },
  });
  const runtime = new SandboxRuntime({
    provider: options.create ?? (() => provider),
    commandTimeoutMs: 600_000,
    log: {
      info: (line) => lines.push(`info ${line}`),
      warn: (line) => lines.push(`warn ${line}`),
      error: (line) => lines.push(`error ${line}`),
    },
  });
  return { provider, runtime, lines };
}

describe('the sandbox lifecycle of the agent process', () => {
  it('reconciles at start before the tools may use the provider, then sweeps periodically', async () => {
    const { provider, runtime } = fixture();
    expect(runtime.unavailable()).toMatch(/not started/);
    expect(runtime.provider).toBeNull();
    await runtime.start();
    expect(provider.calls).toEqual(['reconcile']);
    expect(runtime.unavailable()).toBeNull();
    expect(runtime.provider).toBe(provider);
    await runtime.pass();
    expect(provider.calls).toEqual(['reconcile', 'sweep']);
  });

  it('runs the task-completion sweep after the provider sweep, only while the lifecycle is ready', async () => {
    let attempts = 0;
    const { provider, runtime } = fixture({
      create: () => {
        attempts += 1;
        if (attempts === 1) throw new Error('the API is unreachable');
        return provider;
      },
    });
    const after: unknown[] = [];
    const completeTasks = async (ready: unknown) => {
      after.push(ready);
    };
    await runtime.start();
    // The pass retries the failed start: no task-completion sweep.
    await runtime.pass(completeTasks);
    expect(after).toEqual([]);
    expect(provider.calls).toEqual(['reconcile']);
    await runtime.pass(completeTasks);
    expect(provider.calls).toEqual(['reconcile', 'sweep']);
    expect(after).toEqual([provider]);
    // A failed provider sweep doesn't hold back the task-completion sweep.
    provider.sweep = async () => {
      throw new Error('the record store could not be listed');
    };
    await runtime.pass(completeTasks);
    expect(after).toHaveLength(2);
  });

  it('a failed start leaves the tools refusing with the reason; the next pass tries again', async () => {
    let attempts = 0;
    const { provider, runtime, lines } = fixture({
      create: () => {
        attempts += 1;
        if (attempts === 1)
          throw new Error('KUBERNETES_SERVICE_HOST and KUBERNETES_SERVICE_PORT unset');
        return provider;
      },
    });
    await runtime.start();
    expect(runtime.unavailable()).toBe(
      'the sandbox is unavailable: KUBERNETES_SERVICE_HOST and KUBERNETES_SERVICE_PORT unset',
    );
    expect(lines.at(-1)).toMatch(/^warn sandbox lifecycle unavailable/);
    await runtime.pass();
    expect(runtime.unavailable()).toBeNull();
    expect(provider.calls).toEqual(['reconcile']);
  });

  it('runs the watch-only callback in a pass whose retried start fails again (G-R2-01)', async () => {
    const { provider, runtime } = fixture();
    let denied = true;
    Object.assign(provider, {
      deniedAccess: async () => (denied ? [{ verb: 'create', resource: 'pods' }] : []),
    });
    const calls: string[] = [];
    const after = async () => {
      calls.push('after');
    };
    const unavailable = async () => {
      calls.push('unavailable');
    };
    await runtime.start();
    await runtime.pass(after, unavailable);
    await runtime.pass(after, unavailable);
    expect(calls).toEqual(['unavailable', 'unavailable']);
    // The start that succeeds runs neither in its pass; the next one sweeps.
    denied = false;
    await runtime.pass(after, unavailable);
    expect(calls).toEqual(['unavailable', 'unavailable']);
    await runtime.pass(after, unavailable);
    expect(calls).toEqual(['unavailable', 'unavailable', 'after']);
  });

  it('refuses a service account without the sandbox RBAC', async () => {
    const { provider, runtime } = fixture();
    Object.assign(provider, {
      deniedAccess: async () => [{ verb: 'create', resource: 'pods' }],
    });
    await runtime.start();
    expect(runtime.unavailable()).toBe(
      'the sandbox is unavailable: the service account may not create pods',
    );
    expect(provider.calls).toEqual([]);
  });

  it('suspends after a cancel; a deferred suspend is only logged', async () => {
    const { provider, runtime, lines } = fixture();
    await runtime.start();
    await provider.acquire(WORKSPACE);
    await runtime.afterCancel(WORKSPACE);
    expect(provider.states.get(WORKSPACE)).toBe('suspended');
    provider.suspend = async () => {
      throw new SandboxError('busy', 'the parked limit (5) is reached');
    };
    await runtime.afterCancel(WORKSPACE);
    expect(lines.at(-1)).toMatch(/^warn sandbox suspend after cancel failed .*parked limit/);
  });

  it('closes for retention only through a ready provider', async () => {
    const { provider, runtime } = fixture();
    expect(await runtime.closeForRetention(WORKSPACE, () => false)).toBe(false);
    await runtime.start();
    await provider.acquire(WORKSPACE);
    expect(await runtime.closeForRetention(WORKSPACE, () => true)).toBe(false);
    expect(provider.states.get(WORKSPACE)).toBe('hot');
    expect(await runtime.closeForRetention(WORKSPACE, () => false)).toBe(true);
    expect(provider.states.get(WORKSPACE)).toBe('closed');
  });
});
