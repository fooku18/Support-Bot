/**
 * Credential variables the CLI runtime refuses at startup. The code-mode
 * worker refuses them too (`apps/code-mode/src/config.ts`), so this module
 * imports nothing but the model setting names.
 */
import { MODEL_SETTING_NAMES } from '../../agent/src/contracts/model-catalog.js';

/**
 * Controller, Slack and model provider credentials must never reach the CLI runtime's
 * environment. (A Slack tool instance's bot token is read per instance from
 * the admin service and held in memory only.)
 */
export const FORBIDDEN_CLI_RUNTIME_ENV = [
  'SERVICE_TOKEN',
  'SUPPORT_AGENT_SERVICE_TOKEN',
  'SLACK_BOT_TOKEN',
  'SLACK_APP_TOKEN',
  ...MODEL_SETTING_NAMES,
  'NATIVE_WEB_FETCH_API_KEY',
  'NATIVE_WEB_FETCH_API_KEY_FILE',
  'OPENAI_API_KEY',
  'GOOGLE_APPLICATION_CREDENTIALS',
  'ANTHROPIC_API_KEY',
  'ANTHROPIC_BASE_URL',
  'EXECUTOR_TOKEN',
  'CLI_RUNTIME_TOKEN_SENDER',
];
