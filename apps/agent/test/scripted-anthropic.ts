import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { testModel, testSelection } from './model-fixture.js';

export type ScriptedReply = { status: number } | { tool: string; input: object } | { text: string };

export async function scriptedAnthropic(replies: ScriptedReply[]) {
  const requests: Array<Record<string, unknown>> = [];
  const server = http.createServer(async (req, res) => {
    let body = '';
    for await (const chunk of req) body += chunk;
    requests.push(JSON.parse(body));
    const reply = replies[Math.min(requests.length, replies.length) - 1]!;
    if ('status' in reply) {
      res.writeHead(reply.status, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ type: 'error', error: { type: 'api_error', message: 'down' } }));
      return;
    }
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    const send = (type: string, data: object) =>
      res.write(`event: ${type}\ndata: ${JSON.stringify({ type, ...data })}\n\n`);
    send('message_start', {
      message: {
        id: `fixture-${requests.length}`,
        role: 'assistant',
        type: 'message',
        model: 'fixture',
        content: [],
        usage: { input_tokens: 9, output_tokens: 0 },
      },
    });
    if ('tool' in reply) {
      send('content_block_start', {
        index: 0,
        content_block: {
          type: 'tool_use',
          id: `toolu_${requests.length}`,
          name: reply.tool,
          input: {},
        },
      });
      send('content_block_delta', {
        index: 0,
        delta: { type: 'input_json_delta', partial_json: JSON.stringify(reply.input) },
      });
    } else {
      send('content_block_start', { index: 0, content_block: { type: 'text', text: '' } });
      send('content_block_delta', { index: 0, delta: { type: 'text_delta', text: reply.text } });
    }
    send('content_block_stop', { index: 0 });
    send('message_delta', {
      delta: { stop_reason: 'tool' in reply ? 'tool_use' : 'end_turn' },
      usage: { output_tokens: 20 },
    });
    send('message_stop', {});
    res.end();
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  return {
    requests,
    binding: testModel(
      `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
      'fixture-token',
      testSelection('reviewer', 'fixture'),
    ),
    close: async () => {
      server.closeAllConnections();
      await new Promise<void>((r) => server.close(() => r()));
    },
  };
}
