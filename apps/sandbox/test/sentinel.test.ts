import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { SENTINEL_CONTAINER, SENTINEL_IMAGE } from '../src/protocol.js';
import { cleanupHarnesses, eventually, harness, SENTINEL_ID, type Harness } from './helpers.js';

afterEach(cleanupHarnesses);

function sentinelRunning(h: Harness): boolean {
  const engine = h.engine();
  const image = engine.images.find((entry) => entry.tags.includes(SENTINEL_IMAGE));
  const container = engine.containers.find((entry) => entry.name === SENTINEL_CONTAINER);
  return image !== undefined && container?.running === true && container.image === image.id;
}

const initialized = (h: Harness) =>
  fs.existsSync(path.join(h.workspace, '.sandbox', 'docker-initialized'));

describe('sentinel', () => {
  it('the sentinel container is Running after every healthy start', async () => {
    const h = harness();
    const first = await h.start();
    expect(sentinelRunning(h)).toBe(true);
    expect(h.engine().containers[0]).toMatchObject({ restart: 'unless-stopped' });
    // Loaded from the tar before it listened.
    const events = h.events();
    expect(events.indexOf('sentinel-loaded')).toBeLessThan(events.indexOf('listening'));
    expect(events.indexOf('sentinel-created')).toBeLessThan(events.indexOf('listening'));

    await first.shutdown();
    await h.start();
    expect(sentinelRunning(h)).toBe(true);
    // dockerd brought the container back itself (`--restart unless-stopped`): nothing to do.
    expect(h.events().filter((event) => event === 'sentinel-loaded')).toHaveLength(1);
    expect(h.events().filter((event) => event === 'sentinel-created')).toHaveLength(1);

    // A start after an unclean stop, too.
    h.unclean();
    await h.start();
    expect(sentinelRunning(h)).toBe(true);
  });

  it('after the first successful load the daemon writes docker-initialized', async () => {
    const h = harness();
    fs.writeFileSync(path.join(h.record, 'load-error'), 'write /x: no space left on device');
    const first = await h.start();
    // A failed load does not stop the start, and the root is not initialized.
    expect(h.events()).toContain('sentinel-failed');
    expect(h.events()).toContain('listening');
    expect(initialized(h)).toBe(false);
    await first.shutdown();

    fs.rmSync(path.join(h.record, 'load-error'));
    await h.start();
    expect(initialized(h)).toBe(true);
    const events = h.events();
    expect(events.lastIndexOf('sentinel-loaded')).toBeLessThan(
      events.indexOf('docker-initialized'),
    );
  });

  it('a stopped sentinel is restored within seconds', async () => {
    const h = harness();
    await h.start();
    expect(h.cli('stop', SENTINEL_CONTAINER).code).toBe(0);
    expect(sentinelRunning(h)).toBe(false);
    await eventually(() => sentinelRunning(h));
    await eventually(() => h.events().includes('sentinel-started'));
  });

  it('a removed sentinel is restored within seconds', async () => {
    const h = harness();
    await h.start();
    expect(h.cli('rm', '-f', SENTINEL_CONTAINER).code).toBe(0);
    await eventually(() => sentinelRunning(h));
    await eventually(() => h.events().filter((event) => event === 'sentinel-created').length === 2);
  });

  it('a pruned sentinel is restored within seconds: the image is reloaded', async () => {
    const h = harness();
    await h.start();
    // A running sentinel protects its image from a prune.
    h.cli('system', 'prune', '-af');
    expect(h.engine().images.map((image) => image.id)).toEqual([SENTINEL_ID]);

    // Stopped, then pruned before the watch restarted it: container and image are gone.
    h.cli('system', 'prune', '-af', '--x-stop-first', SENTINEL_CONTAINER);
    expect(h.engine()).toMatchObject({ images: [], containers: [] });
    await eventually(() => sentinelRunning(h));
    await eventually(() => h.events().filter((event) => event === 'sentinel-loaded').length === 2);
  });

  it('a sentinel that keeps failing is retried with a growing, bounded backoff that a success resets', async () => {
    const h = harness();
    await h.start();
    const runError = path.join(h.record, 'run-error');
    fs.writeFileSync(runError, 'Error response from daemon: failed to create task: no space left');
    // When each failure was logged (the lines carry no time).
    const failures: Array<Record<string, unknown> & { at: number }> = [];
    const failed = () => h.lines.filter((line) => line.event === 'sentinel-restore-failed');
    const watch = setInterval(() => {
      for (const line of failed().slice(failures.length))
        failures.push({ ...line, at: Date.now() });
    }, 5);
    try {
      expect(h.cli('rm', '-f', SENTINEL_CONTAINER).code).toBe(0);
      // Without a backoff the failure's own events retried it at once, over and over.
      await eventually(() => failures.length >= 5, 10_000);
    } finally {
      clearInterval(watch);
    }
    // Test backoff: 100 ms doubling up to 400 ms (the daemon: 1 s doubling up to 60 s).
    expect(failures.slice(0, 5).map((line) => [line.attempt, line.retryMs])).toEqual([
      [1, 100],
      [2, 200],
      [3, 400],
      [4, 400],
      [5, 400],
    ]);
    for (let i = 1; i < 5; i += 1) {
      const gap = (failures[i]?.at ?? 0) - (failures[i - 1]?.at ?? 0);
      expect(gap).toBeGreaterThanOrEqual(Number(failures[i - 1]?.retryMs) - 15);
    }
    expect(failures[0]?.error).toMatch(/no space left/);

    // The cause goes away: the next try restores it, and the count starts over.
    fs.rmSync(runError);
    await eventually(() => sentinelRunning(h));
    await eventually(() => h.events().includes('sentinel-restored'));
    const before = failed().length;
    fs.writeFileSync(runError, 'Error response from daemon: failed to create task: no space left');
    expect(h.cli('rm', '-f', SENTINEL_CONTAINER).code).toBe(0);
    await eventually(() => failed().length > before);
    expect(failed()[before]).toMatchObject({ attempt: 1, retryMs: 100 });
  });

  it('a sentinel container that will not start is removed with docker rm -f and recreated', async () => {
    const h = harness();
    const daemon = await h.start();
    // While running: the container breaks (RWLayer … is unexpectedly nil).
    h.cli('x-break', SENTINEL_CONTAINER);
    await eventually(() => sentinelRunning(h));
    expect(h.engine().containers.filter((c) => c.name === SENTINEL_CONTAINER)).toHaveLength(1);
    expect(h.lines.find((line) => line.event === 'sentinel-start-failed')?.error).toMatch(
      /RWLayer .* is unexpectedly nil/,
    );
    await daemon.shutdown();

    // At a start: the stored container is broken.
    h.damage((engine) => {
      for (const container of engine.containers) container.broken = true;
    });
    await h.start();
    expect(sentinelRunning(h)).toBe(true);
    const calls = h.cliCalls().filter((call) => call.start === 2);
    expect(calls.map((call) => call.args.slice(0, 2).join(' '))).toEqual(
      expect.arrayContaining(['start support-agent-sentinel', 'rm --force']),
    );
  });

  it("never shows the fake engine's store half written while it changes", async () => {
    // The fake dockerd saves its store on every change; a test (like
    // sentinelRunning) may read it at any moment.
    const h = harness();
    await h.start();
    const pulls = spawn(
      'sh',
      [
        '-c',
        `for i in $(seq 1 60); do "$0" pull "image-$i" >/dev/null || exit 1; done`,
        path.join(h.root, 'real-docker'),
      ],
      { stdio: 'ignore' },
    );
    const ended = new Promise<number | null>((resolve) => pulls.on('close', resolve));
    let running = true;
    void ended.then(() => (running = false));
    let reads = 0;
    while (running) {
      expect(() => h.engine()).not.toThrow();
      reads += 1;
      // A turn for the close event, without leaving the reads much room.
      if (reads % 50 === 0) await new Promise((resolve) => setImmediate(resolve));
    }
    expect(await ended).toBe(0);
    expect(h.engine().images.filter((image) => image.tags[0]?.startsWith('image-'))).toHaveLength(
      60,
    );
  });
});
