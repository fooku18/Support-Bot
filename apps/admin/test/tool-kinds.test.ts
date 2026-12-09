import { describe, expect, it } from 'vitest';
import {
  normalizeToolNote,
  validateToolCredential,
  validateToolInstance,
} from '../src/generated/tool-kinds.js';

describe('Cloudflare tool kind', () => {
  it('defaults the host to the API host and normalizes account and zones', () => {
    expect(validateToolInstance({ kind: 'cloudflare', label: 'Cloudflare' })).toEqual({
      kind: 'cloudflare',
      label: 'Cloudflare',
      host: 'api.cloudflare.com',
      settings: { accountId: null, zones: null },
    });
    expect(
      validateToolInstance({
        kind: 'cloudflare',
        label: 'Cloudflare',
        host: 'API.cloudflare.com',
        settings: {
          accountId: 'ABCDEF0123456789abcdef0123456789',
          zones: ['Shop.Example.com', ' cloud.example.com '],
        },
      }),
    ).toMatchObject({
      host: 'api.cloudflare.com',
      settings: {
        accountId: 'abcdef0123456789abcdef0123456789',
        zones: ['cloud.example.com', 'shop.example.com'],
      },
    });
    // Empty values mean "none" / "every zone".
    expect(
      validateToolInstance({
        kind: 'cloudflare',
        label: 'Cloudflare',
        settings: { accountId: '', zones: [] },
      }).settings,
    ).toEqual({ accountId: null, zones: null });
  });

  it('refuses other hosts, malformed IDs and zone names, duplicates and unknown fields', () => {
    const refused: Array<[Record<string, unknown>, RegExp]> = [
      [{ host: 'api.cloudflare.com.evil.example' }, /host must be api\.cloudflare\.com/],
      [{ host: 'mcp.cloudflare.com' }, /host must be api\.cloudflare\.com/],
      [{ settings: { accountId: 'abc' } }, /accountId must be a Cloudflare account ID/],
      [{ settings: { zones: 'example.com' } }, /zones must be a list/],
      [{ settings: { zones: ['example.com:443'] } }, /zone names such as example\.com/],
      [{ settings: { zones: ['localhost'] } }, /zone names/],
      [{ settings: { zones: ['a.example.com', 'A.example.com'] } }, /duplicate "a\.example\.com"/],
      [{ settings: { token: 'x' } }, /unknown field settings\.token/],
      [
        { settings: { zones: Array.from({ length: 201 }, (_, i) => `z${i}.example.com`) } },
        /at most 200 zones/,
      ],
    ];
    for (const [input, message] of refused)
      expect(() =>
        validateToolInstance({ kind: 'cloudflare', label: 'Cloudflare', ...input }),
      ).toThrow(message);
  });

  it('takes one token without assuming a prefix', () => {
    expect(validateToolCredential('cloudflare', ' abcdEFGH_1234-token ')).toBe(
      'abcdEFGH_1234-token',
    );
    expect(() => validateToolCredential('cloudflare', 'short')).toThrow(/8 to 4096/);
    expect(() => validateToolCredential('cloudflare', 'has a space in it')).toThrow(/8 to 4096/);
  });
});

describe('Slack tool kind', () => {
  it("takes no operator credential (it uses the workspace's bot token)", () => {
    expect(() => validateToolCredential('slack', 'xoxb-some-token-0001')).toThrow(
      "a slack instance uses the workspace's bot token; it takes no credential",
    );
  });

  it('fixes the host to slack.com and takes no settings', () => {
    expect(validateToolInstance({ kind: 'slack', label: 'Slack' })).toEqual({
      kind: 'slack',
      label: 'Slack',
      host: 'slack.com',
      settings: {},
    });
    expect(
      validateToolInstance({ kind: 'slack', label: 'Slack', host: 'Slack.com' }),
    ).toMatchObject({ host: 'slack.com', settings: {} });
    const refused: Array<[Record<string, unknown>, RegExp]> = [
      [{ host: 'files.slack.com' }, /host must be slack\.com/],
      [{ host: 'slack.com.evil.example' }, /host must be slack\.com/],
      [{ settings: { exposeEmail: true } }, /unknown field settings\.exposeEmail/],
      [{ settings: { channels: ['C1'] } }, /unknown field settings\.channels/],
    ];
    for (const [input, message] of refused)
      expect(() => validateToolInstance({ kind: 'slack', label: 'Slack', ...input })).toThrow(
        message,
      );
  });
});

describe('Web search tool kind', () => {
  it('takes no credential, host or settings', () => {
    expect(() => validateToolCredential('webSearch', 'provider-api-key-0001')).toThrow(
      'a webSearch instance takes no credential',
    );
    expect(validateToolInstance({ kind: 'webSearch', label: 'Web search' })).toEqual({
      kind: 'webSearch',
      label: 'Web search',
      host: null,
      settings: {},
    });
    const refused: Array<[Record<string, unknown>, RegExp]> = [
      [
        { settings: { endpoint: 'https://search.example.com/v1' } },
        /unknown field settings\.endpoint/,
      ],
      [{ host: 'search.example.com' }, /host/],
    ];
    for (const [input, message] of refused)
      expect(() =>
        validateToolInstance({ kind: 'webSearch', label: 'Web search', ...input }),
      ).toThrow(message);
  });
});

describe('Code Mode tool kind', () => {
  it('takes no credential, host or settings', () => {
    expect(() => validateToolCredential('codeMode', 'anything')).toThrow(
      'a codeMode instance takes no credential',
    );
    expect(validateToolInstance({ kind: 'codeMode', label: 'Code Mode' })).toEqual({
      kind: 'codeMode',
      label: 'Code Mode',
      host: null,
      settings: {},
    });
    expect(() =>
      validateToolInstance({ kind: 'codeMode', label: 'Code Mode', host: 'example.com' }),
    ).toThrow('a codeMode instance takes no host');
    expect(() =>
      validateToolInstance({ kind: 'codeMode', label: 'Code Mode', settings: { x: 1 } }),
    ).toThrow('unknown field settings.x');
  });
});

describe('Optimizely tool kind', () => {
  it('fixes the host and takes no settings', () => {
    expect(validateToolInstance({ kind: 'optimizely', label: 'Optimizely' })).toEqual({
      kind: 'optimizely',
      label: 'Optimizely',
      host: 'api.optimizely.com',
      settings: {},
    });
  });

  it('drops a stored project list, since the runtime discovers the projects', () => {
    expect(
      validateToolInstance({
        kind: 'optimizely',
        label: 'Optimizely',
        settings: { projects: [{ name: 'Web shop', projectId: '1001' }] },
      }).settings,
    ).toEqual({});
  });

  it('refuses unknown settings and other hosts', () => {
    expect(() =>
      validateToolInstance({
        kind: 'optimizely',
        label: 'Optimizely',
        settings: { datafiles: [{ name: 'A', sdkKey: 'AbCdEf0123456789' }] },
      }),
    ).toThrow('unknown field settings.datafiles');
    expect(() =>
      validateToolInstance({ kind: 'optimizely', label: 'Optimizely', host: 'cdn.optimizely.com' }),
    ).toThrow('host must be api.optimizely.com');
  });
});

describe('Opsgenie tool kind', () => {
  it('fixes the host and refuses settings and other hosts', () => {
    expect(validateToolInstance({ kind: 'opsgenie', label: 'Opsgenie' })).toEqual({
      kind: 'opsgenie',
      label: 'Opsgenie',
      host: 'api.opsgenie.com',
      settings: {},
    });
    expect(() =>
      validateToolInstance({ kind: 'opsgenie', label: 'Opsgenie', host: 'api.eu.opsgenie.com' }),
    ).toThrow('host must be api.opsgenie.com');
    expect(() =>
      validateToolInstance({ kind: 'opsgenie', label: 'Opsgenie', settings: { region: 'eu' } }),
    ).toThrow('unknown field settings.region');
  });
});

describe('tool note', () => {
  it('normalizes a note to one line and refuses kinds without tool descriptions', () => {
    expect(normalizeToolNote('opsgenie', '  Teams\n\tare  named  ')).toBe('Teams are named');
    expect(normalizeToolNote('opsgenie', 'Teams are named')).toBe('Teams are named');
    for (const blank of [undefined, null, '', ' \n '])
      expect(normalizeToolNote('datadog', blank)).toBeNull();
    expect(normalizeToolNote('gitlab', 'x'.repeat(500))).toHaveLength(500);
    expect(() => normalizeToolNote('gitlab', 'x'.repeat(501))).toThrow('at most 500');
    expect(() => normalizeToolNote('gitlab', 'bell\u0007')).toThrow('printable');
    expect(() => normalizeToolNote('gitlab', 'next\u0085line')).toThrow('printable');
    expect(() => normalizeToolNote('gitlab', 42)).toThrow('note must be a string');
    expect(() => normalizeToolNote('webSearch', 'hint')).toThrow('takes no note');
    expect(() => normalizeToolNote('codeMode', 'hint')).toThrow('takes no note');
    expect(normalizeToolNote('codeMode', '')).toBeNull();
  });
});
