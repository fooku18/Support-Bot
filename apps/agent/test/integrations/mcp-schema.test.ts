import { describe, expect, it } from 'vitest';
import {
  McpArgumentError,
  mcpOutputValidator,
  validateMcpArguments,
} from '../../src/integrations/mcp/mcp-schema.js';

describe('Datadog argument validation', () => {
  it('validates against a fresh catalog schema without keeping earlier schemas registered', () => {
    const schema = () => ({
      $id: 'https://example.invalid/search_logs',
      type: 'object',
      properties: { query: { $ref: '#/definitions/query' } },
      definitions: { query: { type: 'string' } },
    });
    for (let refresh = 0; refresh < 3; refresh += 1) {
      const current = schema();
      expect(validateMcpArguments(current, { query: 'service:web' })).toEqual({
        query: 'service:web',
      });
      expect(() => validateMcpArguments(current, { query: 1 })).toThrow(McpArgumentError);
    }
  });

  it('compiles schemas that declare a draft 2020-12 $schema, as the MCP SDK does', () => {
    const schema = {
      $schema: 'https://json-schema.org/draft/2020-12/schema',
      type: 'object',
      properties: { query: { type: 'string' } },
    };
    expect(validateMcpArguments(schema, { query: 'service:web' })).toEqual({
      query: 'service:web',
    });
    const validate = mcpOutputValidator.getValidator(schema);
    expect(validate({ query: 'service:web' }).valid).toBe(true);
    expect(validate({ query: 1 }).valid).toBe(false);
  });
});
