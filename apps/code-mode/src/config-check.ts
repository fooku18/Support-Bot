/**
 * `admin-cli config-check --role code-mode`: runs the worker's startup rules
 * (`codeModeWorkerConfiguration`) on this process's environment and exits
 * non-zero with the refusal reason. It never connects anywhere, so
 * `--offline` changes nothing here. Prints names and reasons only, never a
 * configured value.
 */
import { parseArgs } from 'node:util';
import { CodeModeConfigurationError, codeModeWorkerConfiguration } from './config.js';

export function runCodeModeConfigCheck(
  argv: string[],
  env: NodeJS.ProcessEnv,
  print: (line: string) => void,
  execArgv: readonly string[] = process.execArgv,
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
    print('config-check: usage: admin-cli config-check [--offline] --role code-mode');
    return 64;
  }
  if (values.role !== 'code-mode') {
    print(`config-check: this entry checks the code-mode role, not ${values.role ?? 'agent'}`);
    return 64;
  }
  try {
    const { port, maxConcurrent } = codeModeWorkerConfiguration(env, execArgv);
    print(`config-check: code-mode configuration accepted (port ${port}, max ${maxConcurrent})`);
    return 0;
  } catch (error) {
    print(
      error instanceof CodeModeConfigurationError
        ? `config-check: code-mode configuration refused: ${error.message}`
        : 'config-check: code-mode configuration refused',
    );
    return 1;
  }
}

const invokedAsMain = process.argv[1]?.endsWith('config-check.js') === true;
if (invokedAsMain)
  process.exitCode = runCodeModeConfigCheck(process.argv.slice(2), process.env, (line) =>
    console.log(line),
  );
