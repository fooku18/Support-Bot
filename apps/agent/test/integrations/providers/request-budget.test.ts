import { expect, it } from 'vitest';
import { admitModelRequest } from '../../../src/integrations/providers/request-budget.js';
import { NATIVE_INPUT_BYTES } from '../../../src/domain/files/native-inputs.js';

const request = (blocks: unknown[]) =>
  Buffer.from(JSON.stringify({ messages: [{ role: 'user', content: blocks }], max_tokens: 32000 }));

it('raises the serialized body cap from 24 to 32 MiB', () => {
  expect(() =>
    admitModelRequest(request([{ type: 'text', text: 'x'.repeat(25 * 1024 ** 2) }])),
  ).not.toThrow();
  expect(() => admitModelRequest(Buffer.alloc(32 * 1024 ** 2 + 1))).toThrow('model_request_bytes');
});
it('retains image, document, nesting and JSON safeguards with distinct reasons', () => {
  expect(() =>
    admitModelRequest(request(Array.from({ length: 20 }, () => ({ type: 'image' })))),
  ).not.toThrow();
  expect(() =>
    admitModelRequest(request(Array.from({ length: 21 }, () => ({ type: 'image' })))),
  ).toThrow('model_request_images');
  expect(() => admitModelRequest(request([{ type: 'document' }]))).toThrow(
    'model_request_document',
  );
  let nested: unknown = 'text';
  for (let i = 0; i < 105; i++) nested = [nested];
  expect(() => admitModelRequest(request([nested]))).toThrow('model_request_nesting');
  expect(() => admitModelRequest(Buffer.from('{'))).toThrow('model_request_json');
});
it('admits only bounded inline text documents when the native answer caller enables them', () => {
  const document = {
    type: 'document',
    source: { type: 'text', media_type: 'text/plain', data: 'source fact' },
  };
  expect(() => admitModelRequest(request([document]))).toThrow('model_request_document');
  expect(() => admitModelRequest(request([document]), true)).not.toThrow();
  for (const source of [
    { type: 'url', media_type: 'text/plain', url: 'https://arbitrary.invalid' },
    { type: 'text', media_type: 'text/plain', data: 'x'.repeat(NATIVE_INPUT_BYTES + 1) },
  ])
    expect(() => admitModelRequest(request([{ type: 'document', source }]), true)).toThrow(
      'model_request_document',
    );
});
it('admits inline PDFs only when native inputs are on, beside the image cap', () => {
  const pdf = { type: 'base64', media_type: 'application/pdf', data: 'JVBERi0=' };
  const images = Array.from({ length: 20 }, () => ({ type: 'image' }));
  expect(() =>
    admitModelRequest(request([...images, { type: 'document', source: pdf }]), true),
  ).not.toThrow();
  expect(() => admitModelRequest(request([{ type: 'document', source: pdf }]))).toThrow(
    'model_request_document',
  );
  for (const source of [
    { type: 'url', media_type: 'application/pdf', url: 'https://arbitrary.invalid/a.pdf' },
    { type: 'base64', media_type: 'application/pdf', data: 7 },
    { type: 'base64', media_type: 'application/msword', data: 'abc' },
    { type: 'file', file_id: 'file_1' },
  ])
    expect(() => admitModelRequest(request([{ type: 'document', source }]), true)).toThrow(
      'model_request_document',
    );

  const gemini = (parts: unknown[]) => Buffer.from(JSON.stringify({ contents: [{ parts }] }));
  const inline = { inlineData: { mimeType: 'application/pdf', data: 'JVBERi0=' } };
  const image = { inlineData: { mimeType: 'image/png', data: 'iVBORw==' } };
  expect(() =>
    admitModelRequest(gemini([...Array(20).fill(image), inline]), true, 'vertex-gemini'),
  ).not.toThrow();
  for (const [parts, enabled] of [
    [[inline], false],
    [[{ inlineData: { mimeType: 'application/pdf', data: 7 } }], true],
    [[{ fileData: { mimeType: 'application/pdf', fileUri: 'gs://bucket/a.pdf' } }], true],
  ] as const)
    expect(() => admitModelRequest(gemini([...parts]), enabled, 'vertex-gemini')).toThrow(
      'model_request_media',
    );
});
