/**
 * `node dist/native/sandbox-reset.mjs`, run inside the agent container of
 * the Compose test instance: empties the `static` sandbox
 * (`StaticSandboxProvider.reset`: every process and workload container,
 * replaces the sentinel and removes unused named volumes and networks, every checkout, every
 * provided git dependency, the media and the stored Compose overrides;
 * images and the build cache stay).
 * The live runner runs it before each sandbox scenario, so a scenario never
 * sees an earlier one's work. It reads the
 * same `SANDBOX_*` settings as the agent, refuses every provider but
 * `static`, and prints one JSON line with the counts, never the token.
 * Exit 0 on success, 1 when the reset failed, 2 on a refused configuration.
 */
import { RuntimeConfigurationError } from '../infrastructure/configuration-error.js';
import {
  StaticSandboxProvider,
  type StaticResetReport,
} from '../infrastructure/sandbox/static-provider.js';
import { sandboxConfiguration } from './sandbox-configuration.js';

export async function runSandboxReset(
  env: NodeJS.ProcessEnv,
  io: { out(text: string): void; err(line: string): void },
  deps: { reset?: (provider: StaticSandboxProvider) => Promise<StaticResetReport> } = {},
): Promise<number> {
  let provider: StaticSandboxProvider;
  try {
    const config = sandboxConfiguration(env);
    if (config.provider !== 'static')
      throw new RuntimeConfigurationError('sandbox-reset resets only SANDBOX_PROVIDER=static');
    provider = new StaticSandboxProvider({
      url: config.url,
      token: config.token,
      readyTimeoutSeconds: config.limits.readyTimeoutSeconds,
      log: { info: io.err, warn: io.err, error: io.err },
    });
  } catch (error) {
    if (!(error instanceof RuntimeConfigurationError)) throw error;
    io.err(`sandbox-reset: refused: ${error.message}`);
    return 2;
  }
  try {
    const report = await (deps.reset ?? ((p) => p.reset()))(provider);
    io.out(JSON.stringify({ reset: true, ...report }));
    return 0;
  } catch (error) {
    io.err(`sandbox-reset: failed: ${(error as Error).message.slice(0, 500)}`);
    return 1;
  }
}

const invokedAsMain = process.argv[1]?.endsWith('sandbox-reset.mjs') === true;
if (invokedAsMain) {
  const code = await runSandboxReset(process.env, {
    out: (text) => process.stdout.write(`${text}\n`),
    err: (line) => console.error(line),
  });
  process.stdout.write('', () => process.exit(code));
}
