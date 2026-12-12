/**
 * Argument validation for remote MCP tools against the upstream JSON schema
 * pinned by readiness. The model-facing SDK schema is a passthrough, so this
 * is where invalid arguments are refused (in the broker before dispatch and
 * again in the runtime).
 */
import { createContext, Script } from 'node:vm';
import { Ajv2020 } from 'ajv/dist/2020.js';
import { Ajv, type ValidateFunction } from 'ajv';
import type { jsonSchemaValidator } from '@modelcontextprotocol/sdk/validation/types.js';

const MAX_ARGUMENT_BYTES = 64_000;
const MAX_COMPILED_SCHEMAS = 2_000;
const VALIDATION_TIMEOUT_MS = 1_000;
const UNCOMPILABLE = 'the pinned upstream schema cannot be compiled';

export class McpArgumentError extends Error {}

export function canonicalJson(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonicalJson);
  if (value === null || typeof value !== 'object') return value;
  const obj = value as Record<string, unknown>;
  return Object.fromEntries(
    Object.keys(obj)
      .sort()
      .map((key) => [key, canonicalJson(obj[key])]),
  );
}

const options = { strict: false, allErrors: false, validateFormats: false, validateSchema: false };
function schemaCache(createAjv: () => Ajv | Ajv2020, checkSyntax = true) {
  const compiled = new Map<string, ValidateFunction | null>();
  return (key: string) => {
    const cached = compiled.get(key);
    if (cached !== undefined) return cached;
    if (compiled.size >= MAX_COMPILED_SCHEMAS) compiled.clear();
    const schema = JSON.parse(key) as Record<string, unknown>;
    let validator: ValidateFunction | null = null;
    try {
      const ajv = createAjv();
      // Validate against the selected dialect, including nested schema positions.
      const validKeywords = ['$id', '$schema', '$ref'].every(
        (key) => !(key in schema) || typeof schema[key] === 'string',
      );
      // The selected Ajv instance supplies its canonical meta-schema URI.
      const syntax = { ...schema };
      delete syntax.$schema;
      if (!checkSyntax || (validKeywords && ajv.validateSchema(syntax))) {
        const candidate = ajv.compile(schema);
        if (!('$async' in candidate)) validator = candidate;
      }
    } catch {
      validator = null;
    }
    compiled.set(key, validator);
    return validator;
  };
}

const legacy = schemaCache(() => new Ajv(options), false);
const draft07 = schemaCache(() => new Ajv(options));
const draft2020 = schemaCache(() => new Ajv2020(options));
function cacheFor(schema: object, legacyDraft07: boolean) {
  const dialect = '$schema' in schema ? schema.$schema : undefined;
  if (legacyDraft07) return legacy;
  if (
    /^https?:\/\/json-schema\.org\/draft-07\/schema#?$/.test(
      typeof dialect === 'string' ? dialect : '',
    )
  )
    return draft07;
  if (
    dialect === undefined ||
    dialect === 'https://json-schema.org/draft/2020-12/schema' ||
    dialect === 'https://json-schema.org/draft/2020-12/schema#'
  )
    return draft2020;
  return null;
}

function validatorFor(schema: object, legacyDraft07 = false) {
  return cacheFor(schema, legacyDraft07)?.(JSON.stringify(canonicalJson(schema))) ?? null;
}

export function canValidateMcpSchema(schema: object): boolean {
  return validatorFor(schema) !== null;
}
function schemaError(validate: ValidateFunction, legacyDraft07: boolean): string {
  const error = validate.errors?.[0];
  // Property names and JSON pointer segments can contain arbitrary upstream data.
  const path = (error?.instancePath ?? '')
    .split('/')
    .slice(1, 9)
    .map(() => '*')
    .join('/');
  if (legacyDraft07 && error?.keyword === 'required') {
    const field = error.params.missingProperty;
    if (typeof field === 'string' && /^[a-zA-Z_][a-zA-Z0-9_]{0,63}$/.test(field))
      return `missing required property '${field}'`;
  }
  return path ? `invalid value at /${path}` : 'invalid value at root';
}

// The VM watchdog interrupts V8 execution even inside a synchronous native
// RegExp match. A JS timer or AbortSignal cannot interrupt a running validator.
// Only this fixed invocation is evaluated as a script; the schema and value
// stay in the shared Ajv validator and are never used as VM script source.
const evaluation = new Script('evaluate()');
const evaluationContext = createContext({ evaluate: undefined as (() => boolean) | undefined });

function validationError(
  validate: ValidateFunction,
  input: unknown,
  legacyDraft07: boolean,
): string | null {
  evaluationContext.evaluate = () => validate(input) === true;
  try {
    return evaluation.runInContext(evaluationContext, { timeout: VALIDATION_TIMEOUT_MS })
      ? null
      : schemaError(validate, legacyDraft07);
  } catch (error) {
    if (
      typeof error === 'object' &&
      error !== null &&
      'code' in error &&
      error.code === 'ERR_SCRIPT_EXECUTION_TIMEOUT'
    )
      return 'schema validation exceeded its time limit';
    throw error;
  } finally {
    evaluationContext.evaluate = undefined;
  }
}

/** The MCP client's output-schema validator, sharing the content-keyed compile cache. */
export function outputValidator(legacyDraft07 = false): jsonSchemaValidator {
  return {
    getValidator<T>(schema: object) {
      const cache = cacheFor(schema, legacyDraft07);
      const key = JSON.stringify(canonicalJson(schema));
      return (input: unknown) => {
        const validate = cache?.(key);
        if (!validate)
          return { valid: false as const, data: undefined, errorMessage: UNCOMPILABLE };
        const errorMessage = validationError(validate, input, legacyDraft07);
        if (errorMessage === null)
          return { valid: true as const, data: input as T, errorMessage: undefined };
        return {
          valid: false as const,
          data: undefined,
          errorMessage,
        };
      };
    },
  };
}

export const mcpOutputValidator = outputValidator();

/** Returns the arguments as a plain object, or throws a bounded, model-safe reason. */
export function validateMcpArguments(
  schema: Record<string, unknown>,
  args: unknown,
  legacyDraft07 = false,
): Record<string, unknown> {
  const input = args === undefined || args === null ? {} : args;
  if (typeof input !== 'object' || Array.isArray(input))
    throw new McpArgumentError('arguments must be an object');
  let size: number;
  try {
    size = Buffer.byteLength(JSON.stringify(input));
  } catch {
    throw new McpArgumentError('arguments must be JSON');
  }
  if (size > MAX_ARGUMENT_BYTES)
    throw new McpArgumentError(`arguments exceed ${MAX_ARGUMENT_BYTES} bytes`);
  const validate = validatorFor(schema, legacyDraft07);
  if (!validate) throw new McpArgumentError(UNCOMPILABLE);
  // Validate a JSON copy: the upstream sees exactly what was checked.
  const copy = JSON.parse(JSON.stringify(input)) as Record<string, unknown>;
  const errorMessage = validationError(validate, copy, legacyDraft07);
  if (errorMessage !== null)
    throw new McpArgumentError(`arguments do not match the tool schema: ${errorMessage}`);
  return copy;
}
