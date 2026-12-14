/**
 * `admin-cli config-check [--offline] [--role agent]`: runs the agent's startup
 * configuration rules (`agentStartupSettings`) on this process's environment and
 * exits non-zero with the refusal reason, without a database or network.
 * `--offline` skips only the coding store's filesystem check. The image
 * dispatcher routes `--role cli-runtime` to the tool runtime's own check.
 * Prints names and reasons only, never a configured value.
 */
import { parseArgs } from 'node:util';
import { RuntimeConfigurationError } from '../infrastructure/configuration-error.js';
import { agentStartupSettings } from './configuration.js';

export function runConfigCheck(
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
    print('config-check: usage: admin-cli config-check [--offline] [--role agent|cli-runtime]');
    return 64;
  }
  const role = values.role ?? 'agent';
  if (role !== 'agent') {
    print(`config-check: this entry checks the agent role, not ${role}`);
    return 64;
  }
  try {
    const { coding, warnings } = agentStartupSettings(env, { offline: values.offline === true });
    for (const warning of warnings) print(`config-check: warning: ${warning}`);
    print(`config-check: agent configuration accepted (coding ${coding.mode})`);
    return 0;
  } catch (error) {
    print(
      error instanceof RuntimeConfigurationError
        ? `config-check: agent configuration refused: ${error.message}`
        : 'config-check: agent configuration refused',
    );
    return 1;
  }
}

const invokedAsMain = process.argv[1]?.endsWith('config-check.mjs') === true;
if (invokedAsMain)
  process.exitCode = runConfigCheck(process.argv.slice(2), process.env, (line) =>
    console.log(line),
  );
