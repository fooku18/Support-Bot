import { outputValidator, validateMcpArguments } from '../mcp/mcp-schema.js';
export { McpArgumentError as DatadogArgumentError } from '../mcp/mcp-schema.js';

export const datadogOutputValidator = outputValidator(true);
export function validateDatadogArguments(schema: Record<string, unknown>, args: unknown) {
  return validateMcpArguments(schema, args, true);
}
