import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { expect, it } from 'vitest';
import { ErrorCategory, ErrorDomain, MastraError } from '@mastra/core/error';
import { reason } from '../../src/application/agent-support.js';
import { CoordinatorError } from '../../src/application/errors.js';
import {
  createNativeInputClient,
  NativeInputError,
} from '../../src/integrations/slack/input-client.js';

it('names a refusal error and logs its code, also once Mastra rebuilt it as a plain error', () => {
  const refusal = new CoordinatorError(409, 'service_binding_revoked');
  expect(refusal.name).toBe('CoordinatorError');
  expect(refusal.stack?.split('\n')[0]).toBe('CoordinatorError: service_binding_revoked');
  expect(reason(refusal)).toBe('service_binding_revoked');
  const rebuilt = Object.assign(new Error('service_binding_revoked'), {
    name: 'CoordinatorError',
  });
  expect(reason(rebuilt)).toBe('service_binding_revoked');
});

it('logs no message outside the refusal code pattern, nor a plain error with a code-like message', () => {
  expect(reason(new CoordinatorError(409, 'Revoked for https://private.example'))).toBe(
    'CoordinatorError',
  );
  expect(reason(new CoordinatorError(409, 'ok'))).toBe('CoordinatorError');
  expect(reason(new Error('service_binding_revoked'))).toBe('Error');
});

it('logs the id of a Mastra error', () => {
  const error = new MastraError({
    id: 'AGENT_STREAM_ERROR',
    domain: ErrorDomain.AGENT,
    category: ErrorCategory.SYSTEM,
    text: 'Agent stream finished with https://private.example',
  });
  expect(reason(error)).toBe(`${error.name}:AGENT_STREAM_ERROR`);
});

it('refuses a non-OK native input answer with its status as the code', async () => {
  const server = http.createServer((_req, res) => {
    res.writeHead(403).end('denied');
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  try {
    const client = createNativeInputClient({
      baseUrl: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
      token: 'synthetic',
    });
    const error = await client
      .check({} as never, [{} as never], AbortSignal.timeout(5000))
      .catch((e: unknown) => e);
    expect(error).toBeInstanceOf(NativeInputError);
    expect(error).toMatchObject({ name: 'NativeInputError', code: 'HTTP_403' });
    expect(reason(error)).toBe('NativeInputError:HTTP_403');
  } finally {
    server.closeAllConnections();
    await new Promise<void>((r) => server.close(() => r()));
  }
});
