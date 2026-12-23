import { JWT } from 'google-auth-library';
import { InMemoryStore } from '@mastra/core/storage';
import { afterEach, expect, it } from 'vitest';
import { cleanupHarnesses } from '../../../sandbox/test/helpers.js';
import { createNativeRuntime } from '../../src/mastra/runtime/agent.js';
import { runNativeSegment } from '../../src/mastra/runtime/segment.js';
import { cleanupSessionFixtures } from '../infrastructure/sandbox/session-fixtures.js';
import { toolsFixture } from './sandbox-tools-fixtures.js';

afterEach(async () => {
  await cleanupHarnesses();
  cleanupSessionFixtures();
});

const authClient = new JWT();
authClient.setCredentials({ access_token: 'fixture-vertex-token' });
const vertex = {
  connection: 'vertex',
  authClient,
  project: 'fixture-project',
  location: 'global',
  host: 'aiplatform.googleapis.com',
} as const;
interface Tool {
  name?: string;
  functionDeclarations?: Tool[];
  input_schema?: PlanInput;
  parameters?: PlanInput;
  parametersJsonSchema?: PlanInput;
}
interface PlanInput {
  required: string[];
  properties: { plan: { description: string; anyOf: unknown[] } };
}
const literal = { type: 'string', const: 'unchanged' };
const choice = { type: 'string', enum: ['unchanged'] };

it.each([
  ['anthropic', { connection: 'anthropic', apiKey: 'synthetic' }, literal],
  ['openai', { connection: 'openai', apiKey: 'synthetic' }, literal],
  ['vertex-claude', vertex, choice],
  ['vertex-gemini', vertex, choice],
] as const)('%s is offered the full plan or exactly "unchanged"', async (route, access, text) => {
  const t = await toolsFixture();
  const requests: Array<{ tools: Tool[] }> = [];
  const runtime = createNativeRuntime({
    storage: new InMemoryStore(),
    model: {
      selection: {
        key: 'planner',
        route,
        model: 'fixture-model',
        connection: access.connection,
        webSearch: false,
        contextTokens: 64000,
      },
      access,
      async fetchImpl(_input, init) {
        requests.push(JSON.parse(String(init?.body)));
        return new Response('{}', { status: 400 });
      },
    },
    instructions: 'Plan.',
    tools: {},
    coding: t.binding(),
    beforeDispatch: async () => {},
    contextTokens: 64000,
    outputTokens: 128,
    maxSteps: 1,
    timeoutMs: 10000,
  });
  // Only the request counts; the model's answer is an error.
  await expect(
    (async () =>
      runNativeSegment(await runtime.agent.stream('Plan it.', { closeOnSuspend: true })))(),
  ).rejects.toThrow();
  const tool = requests[0]!.tools
    .flatMap((entry) => entry.functionDeclarations ?? [entry])
    .find((entry) => entry.name === 'propose_plan')!;
  const schema = (tool.input_schema ?? tool.parameters ?? tool.parametersJsonSchema)!;
  expect(schema.required).toEqual(['plan']);
  const { description, anyOf } = schema.properties.plan;
  expect(description).toMatch(/Any change they ask for, however small, needs the full plan/);
  expect(anyOf).toHaveLength(2);
  expect(anyOf[0]).toMatchObject({
    type: 'object',
    required: ['goal', 'acceptance', 'changes', 'checks', 'assumptions'],
    properties: { changes: { items: { properties: { file: { type: 'string' } } } } },
  });
  expect(anyOf[1]).toEqual(text);
});
