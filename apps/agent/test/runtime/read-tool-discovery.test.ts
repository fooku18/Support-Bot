import { testModel, testSelection } from '../model-fixture.js';
import { randomUUID } from 'node:crypto';
import { expect, it, vi } from 'vitest';
import { InMemoryStore } from '@mastra/core/storage';
import { createTool } from '@mastra/core/tools';
import { z } from 'zod';
import { createNativeRuntime } from '../../src/mastra/runtime/agent.js';
import { runNativeSegment } from '../../src/mastra/runtime/segment.js';

type Request = {
  tools: Array<{ name: string }>;
  messages: unknown[];
};
type Part =
  | { type: 'text'; text: string }
  | { type: 'tool_use'; id: string; name: string; input: Record<string, string> };

function response(part: Part) {
  const events: string[] = [];
  const send = (type: string, data: object) =>
    events.push(`event: ${type}\ndata: ${JSON.stringify({ type, ...data })}\n\n`);
  send('message_start', {
    message: {
      id: randomUUID(),
      type: 'message',
      role: 'assistant',
      model: 'synthetic',
      content: [],
      stop_reason: null,
      usage: { input_tokens: 10, output_tokens: 0 },
    },
  });
  send('content_block_start', {
    index: 0,
    content_block: part.type === 'text' ? { type: 'text', text: '' } : { ...part, input: {} },
  });
  send('content_block_delta', {
    index: 0,
    delta:
      part.type === 'text'
        ? { type: 'text_delta', text: part.text }
        : { type: 'input_json_delta', partial_json: JSON.stringify(part.input) },
  });
  send('content_block_stop', { index: 0 });
  send('message_delta', {
    delta: { stop_reason: part.type === 'text' ? 'end_turn' : 'tool_use', stop_sequence: null },
    usage: { output_tokens: 10 },
  });
  send('message_stop', {});
  return new Response(events.join(''), { headers: { 'content-type': 'text/event-stream' } });
}

it.each([false, true])(
  'discovers assigned read tools with Code Mode bound: %s',
  async (withCodeMode) => {
    const requests: Request[] = [];
    let reads = 0;
    let denied = false;
    let revokeAtRead = false;
    let mode: 'release' | 'code' = 'release';
    const fact = `release-${randomUUID()}`;
    const authorize = async () => {
      if (denied) throw new Error('revoked');
    };
    vi.stubGlobal('fetch', async (_url: unknown, init: RequestInit) => {
      const request = JSON.parse(String(init.body)) as Request;
      requests.push(request);
      const names = request.tools.map((t) => t.name);
      expect(names).toContain('ask_user');
      expect(names).toContain('search_tools');
      const allowed = ['ask_user', 'search_tools', 'read_release'];
      if (withCodeMode) allowed.push('execute_typescript');
      expect(names.filter((n) => !allowed.includes(n))).toEqual([]);
      if (mode === 'code') {
        if (!names.includes('execute_typescript'))
          return response({
            type: 'tool_use',
            id: randomUUID(),
            name: 'search_tools',
            input: { query: 'execute_typescript' },
          });
        expect(JSON.stringify(request.tools)).toContain('declare function external_fixture');
        return response({ type: 'text', text: 'Code Mode discovered.' });
      }
      if (!names.includes('read_release'))
        return response({
          type: 'tool_use',
          id: randomUUID(),
          name: 'search_tools',
          input: { query: 'read_release' },
        });
      if (!JSON.stringify(request.messages).includes(fact)) {
        if (revokeAtRead) denied = true;
        return response({ type: 'tool_use', id: randomUUID(), name: 'read_release', input: {} });
      }
      return response({ type: 'text', text: fact });
    });
    const runtime = createNativeRuntime({
      ...(withCodeMode && {
        codeMode: {
          execute_typescript: createTool({
            id: 'execute_typescript',
            description:
              'Execute a TypeScript program that orchestrates the available tools in a sandbox. Prefer this over calling tools one at a time when a task needs multiple tool calls.\n\ndeclare function external_fixture(): void;',
            inputSchema: z.object({ code: z.string() }),
            execute: async () => 'synthetic',
          }),
        },
      }),
      instructions: 'Read the assigned release with read_release.',
      tools: {
        read_release: createTool({
          id: 'read_release',
          description: 'Read the current release version and summary for the assigned project.',
          inputSchema: z.object({}).strict(),
          execute: async () => {
            await authorize();
            reads++;
            return { version: '1.2.3', summary: fact };
          },
        }),
      },
      storage: new InMemoryStore({ id: randomUUID() }),
      model: testModel('http://127.0.0.1:9999', 'synthetic', testSelection('test', 'synthetic')),
      beforeDispatch: authorize,
      contextTokens: 8000,
      outputTokens: 1000,
      maxSteps: 5,
      timeoutMs: 600000,
    });
    const run = async (thread: string) =>
      runNativeSegment(
        await runtime.agent.stream('Read the assigned release.', {
          runId: randomUUID(),
          memory: { thread, resource: 'tenant' },
          closeOnSuspend: true,
          autoResumeSuspendedTools: false,
          disableBackgroundTasks: true,
          modelSettings: { maxOutputTokens: 1000, maxRetries: 0 },
        }),
      );
    try {
      const first = await run('thread-a');
      expect(first.uncertain).toBe(false);
      expect(first.text).toBe(fact);
      expect(reads).toBe(1);
      expect(requests).toHaveLength(3);
      expect(requests[0]!.tools.map((t) => t.name)).not.toContain('read_release');
      expect(JSON.stringify(requests[0])).not.toContain('declare function external_fixture');
      if (withCodeMode) {
        mode = 'code';
        expect((await run('thread-a')).text).toBe('Code Mode discovered.');
        mode = 'release';
      }
      revokeAtRead = true;
      const before = requests.length;
      await expect(run('thread-b')).rejects.toThrow('revoked');
      expect(requests.slice(before).map((r) => JSON.stringify(r.messages))).toEqual([
        expect.not.stringContaining(fact),
        expect.not.stringContaining(fact),
      ]);
      expect(reads).toBe(1);
    } finally {
      await runtime.mastra.shutdown();
      vi.unstubAllGlobals();
    }
  },
);
