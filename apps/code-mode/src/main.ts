/**
 * The `code-mode` role: validates the environment (no credential or service
 * variable, `--no-node-snapshot`), then serves `GET /healthz` and the
 * WebSocket `GET /v1/run` on `CODE_MODE_PORT`. SIGTERM stops accepting and
 * lets running scripts finish (each ends within its 15 s timeout).
 */
import { codeModeWorkerConfiguration, CodeModeConfigurationError } from './config.js';
import { startCodeModeWorker } from './worker.js';

let configuration;
try {
  configuration = codeModeWorkerConfiguration(process.env);
} catch (error) {
  console.error(
    error instanceof CodeModeConfigurationError
      ? `code-mode startup refused: ${error.message}`
      : 'code-mode startup refused',
  );
  process.exit(1);
}
const worker = await startCodeModeWorker(configuration);
console.log(
  `code-mode listening port=${worker.port} max_concurrent=${configuration.maxConcurrent}`,
);
let stopping = false;
for (const signal of ['SIGTERM', 'SIGINT'] as const)
  process.on(signal, () => {
    if (stopping) return;
    stopping = true;
    void worker.close().then(() => process.exit(0));
  });
