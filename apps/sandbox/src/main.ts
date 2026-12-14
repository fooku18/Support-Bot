/**
 * The sandbox daemon's entry point (`node apps/sandbox/dist/main.js`), PID 1
 * of the sandbox image under an init that reaps orphans.
 */
import { isMainThread } from 'node:worker_threads';
import { installShutdown, startDaemon } from './daemon.js';
import { DOCKER_CERTS_DIR, REGISTRY_CA_SOURCE, REGISTRY_CONFIG } from './docker/registry.js';
import { LEFTOVER_PROCESS_NAMES, nodeResetFs } from './docker/reset.js';
import { commandIdentity } from './identity.js';
import { errorMessage, stdoutLogger as log } from './log.js';
import { playwrightBrowser } from './screenshot.js';
import { loadSettings } from './settings.js';

// The bundle is also the grep worker's entry (`grep.ts`): a worker thread
// evaluates it for that module only and never starts a daemon.
if (isMainThread) {
  try {
    const settings = loadSettings(process.env);
    // No child may inherit it, whatever environment it is given.
    delete process.env.SANDBOX_TOKEN;
    const daemon = await startDaemon({
      settings,
      runAs: commandIdentity(process.getuid?.() ?? -1),
      host: '0.0.0.0',
      registryConfig: REGISTRY_CONFIG,
      registryCaSource: REGISTRY_CA_SOURCE,
      dockerCertsDir: DOCKER_CERTS_DIR,
      shimDir: '/usr/local/lib/sandbox/bin',
      docker: {
        binary: 'dockerd',
        cli: '/usr/bin/docker',
        ipBinary: 'ip',
        socketPath: '/var/run/docker.sock',
        readyTimeoutMs: 120_000,
        stopTimeoutMs: 20_000,
        cliTimeoutMs: 120_000,
        eventsReconnectMs: 1_000,
        sentinelBackoffMs: { first: 1_000, max: 60_000 },
        terminationLog: '/dev/termination-log',
        mountInfo: '/proc/self/mountinfo',
        umount: 'umount',
        leftoverNames: LEFTOVER_PROCESS_NAMES,
        deleteRetryDelayMs: 2_000,
        resetFs: nodeResetFs,
      },
      keepAliveIntervalMs: 15_000,
      killGraceMs: 5_000,
      browser: playwrightBrowser,
      ffmpeg: 'ffmpeg',
      ffprobe: 'ffprobe',
      log,
    });
    installShutdown(daemon, process, (code) => process.exit(code), log);
    // A failed Docker reset: the termination message is written; exit non-zero.
    void daemon.fatal.then(() => process.exit(1));
  } catch (err) {
    log('start-failed', { error: errorMessage(err) });
    process.exit(1);
  }
}
