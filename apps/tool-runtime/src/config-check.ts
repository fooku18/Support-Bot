/**
 * `admin-cli config-check --role cli-runtime [--offline]`: runs the CLI
 * runtime's startup configuration rules (`cliRuntimeConfiguration`) on this
 * process's environment and exits non-zero with the refusal reason. It never
 * connects anywhere, so `--offline` changes nothing here. Prints names and
 * reasons only, never a configured value.
 */
import { parseArgs } from 'node:util';
import { cliRuntimeConfiguration } from './startup-config.js';

export function runCliRuntimeConfigCheck(
  argv: string[],
  env: NodeJS.ProcessEnv,
  print: (line: string) => void,
): number {
  let values: { offline?: boolean; role?: string };
  try {
    ({ values } = parseArgs({
      args: argv,
      options: { offline: { type: 'boolean' }, role: { type: 'string' } },
      strict: true,
      allowPositionals: false,
    }));
  } catch {
    print('config-check: usage: admin-cli config-check [--offline] --role cli-runtime');
    return 64;
  }
  if (values.role !== 'cli-runtime') {
    print(`config-check: this entry checks the cli-runtime role, not ${values.role ?? 'agent'}`);
    return 64;
  }
  try {
    cliRuntimeConfiguration(env);
    print('config-check: cli-runtime configuration accepted');
    return 0;
  } catch (error) {
    print(
      `config-check: cli-runtime configuration refused: ${error instanceof Error ? error.message : 'invalid'}`,
    );
    return 1;
  }
}

const invokedAsMain = process.argv[1]?.endsWith('config-check.js') === true;
if (invokedAsMain)
  process.exitCode = runCliRuntimeConfigCheck(process.argv.slice(2), process.env, (line) =>
    console.log(line),
  );
