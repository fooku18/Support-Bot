import { randomUUID } from 'node:crypto';
import { expect, it } from 'vitest';
import { InMemoryStore } from '@mastra/core/storage';
import { createNativeRuntime } from '../../src/mastra/runtime/agent.js';
import { runNativeSegment } from '../../src/mastra/runtime/segment.js';
import { CORRECTION_PREFIX } from '../../src/mastra/runtime/corrections.js';
import { scriptedAnthropic } from '../scripted-anthropic.js';

it('adds a correction to the next model call and keeps it in the thread history', async () => {
  const gateway = await scriptedAnthropic([
    { tool: 'search_tools', input: { query: 'pipelines' } },
    { text: 'Answer for staging.' },
    { text: 'Later answer.' },
  ]);
  const arrivals = [[], ['Use the staging branch instead.']];
  const storage = new InMemoryStore({ id: randomUUID() });
  const memory = { thread: randomUUID(), resource: 'T1' };
  const runtime = () =>
    createNativeRuntime({
      storage,
      instructions: 'TRUSTED instructions',
      model: gateway.binding,
      tools: {},
      beforeDispatch: async () => {},
      corrections: async () => arrivals.shift() ?? [],
      contextTokens: 100_000,
      outputTokens: 64,
      maxSteps: 4,
      timeoutMs: 600000,
    });
  const first = runtime();
  try {
    const out = await runNativeSegment(
      await first.agent.stream('List the pipelines', {
        closeOnSuspend: true,
        maxSteps: 4,
        memory,
      }),
    );
    expect(out.text).toBe('Answer for staging.');
    expect(JSON.stringify(gateway.requests[0]!.messages)).not.toContain('staging branch');
    const second = JSON.stringify(gateway.requests[1]!.messages);
    expect(second).toContain(CORRECTION_PREFIX);
    expect(second).toContain('Use the staging branch instead.');
  } finally {
    await first.mastra.shutdown();
  }
  const later = runtime();
  try {
    await runNativeSegment(
      await later.agent.stream('Anything else?', { closeOnSuspend: true, maxSteps: 4, memory }),
    );
    expect(JSON.stringify(gateway.requests[2]!.messages)).toContain(
      'Use the staging branch instead.',
    );
  } finally {
    await later.mastra.shutdown();
    await gateway.close();
  }
});
