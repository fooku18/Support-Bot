import { InMemoryStore } from '@mastra/core/storage';
import { expect, it } from 'vitest';
import { createNativeRuntime } from '../../src/mastra/runtime/agent.js';
import { testModel, testSelection } from '../model-fixture.js';

it('bounds a run by its own budget, so a sandbox run gets its hour', async () => {
  const runtime = createNativeRuntime({
    storage: new InMemoryStore(),
    instructions: 'system',
    model: testModel('http://127.0.0.1:9', 'fixture', testSelection('test', 'fixture')),
    tools: {},
    beforeDispatch: async () => {},
    contextTokens: 200_000,
    outputTokens: 64,
    maxSteps: 80,
    timeoutMs: 3_600_000,
  });
  const options = await runtime.mastra.getAgentById('coding').getDefaultOptions();
  await runtime.mastra.shutdown();
  expect(options.modelSettings?.timeout).toEqual({ totalMs: 3_600_000 });
});
