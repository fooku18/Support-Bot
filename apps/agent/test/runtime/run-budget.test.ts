import { InMemoryStore } from '@mastra/core/storage';
import { expect, it } from 'vitest';
import { createNativeRuntime } from '../../src/mastra/runtime/agent.js';
import { testModel, testSelection } from '../model-fixture.js';

async function runBudget(timeoutMs: number) {
  const runtime = createNativeRuntime({
    storage: new InMemoryStore(),
    instructions: 'system',
    model: testModel('http://127.0.0.1:9', 'fixture', testSelection('test', 'fixture')),
    tools: {},
    beforeDispatch: async () => {},
    contextTokens: 200_000,
    outputTokens: 64,
    maxSteps: 80,
    timeoutMs,
  });
  const options = await runtime.mastra.getAgentById('coding').getDefaultOptions();
  await runtime.mastra.shutdown();
  return options.modelSettings?.timeout;
}

it('gives a sandbox run its hour and no run less than one model call', async () => {
  expect(await runBudget(3_600_000)).toEqual({ totalMs: 3_600_000 });
  expect(await runBudget(300_000)).toEqual({ totalMs: 600_000 });
});
