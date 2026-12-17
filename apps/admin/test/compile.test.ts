import { describe, expect, it } from 'vitest';
// The compiled policy must satisfy the agent's unchanged evaluator.
import {
  evaluateAuthorization,
  parseAuthorizationPolicy,
  type AuthorizationAction,
} from '../../agent/src/domain/authorization/policy.js';
import {
  CompileError,
  compileDocument,
  DENY_ALL_BINDING,
  contentHash,
  type ChannelToolRow,
  type ToolInstanceRow,
  type ToolStatusRow,
} from '../src/compile.js';
import {
  ATLASSIAN_READ_OPERATIONS,
  TOOL_KINDS,
  type AtlassianSettings,
  type ToolSettings,
} from '../src/generated/tool-kinds.js';

const installation = {
  teamId: 'T0TEAM1',
  teamName: 'Team',
  botUserId: 'U0BOT1',
  botId: 'B0BOT1',
  trustedBotSenders: [],
};

function policyOf(document: ReturnType<typeof compileDocument>) {
  return parseAuthorizationPolicy(JSON.stringify(document.authorizationPolicy));
}

function allowed(
  document: ReturnType<typeof compileDocument>,
  action: AuthorizationAction,
  channel = 'C0CHAN1',
  workspace = 'T0TEAM1',
  resource?: { resourceType: 'tool' | 'skill' | 'mcp'; resourceId: string },
): boolean {
  return evaluateAuthorization(policyOf(document), {
    workspace,
    channel,
    action,
    ...resource,
  }).allowed;
}

describe('compileDocument', () => {
  it('denies everything when nothing is configured, with a policy the agent accepts', () => {
    const document = compileDocument(1, { installations: [], channels: [] });
    expect(document.installations).toEqual([]);
    expect(policyOf(document).policyId).toBe('admin-v1');
    // The contract needs one binding; it names IDs Slack never issues.
    expect(policyOf(document).bindings).toEqual([DENY_ALL_BINDING]);
    expect(allowed(document, 'task.start')).toBe(false);
  });

  it('grants the people of a channel only in paired workspaces and enabled channels', () => {
    const document = compileDocument(7, {
      installations: [installation],
      channels: [
        { teamId: 'T0TEAM1', channelId: 'C0CHAN1', enabled: true },
        { teamId: 'T0TEAM1', channelId: 'C0OFF', enabled: false },
        { teamId: 'T0GONE', channelId: 'C0CHAN2', enabled: true },
      ],
    });
    expect(document.installations.map((row) => row.teamId)).toEqual(['T0TEAM1']);
    // One base role, no approval action anywhere.
    expect(Object.keys(policyOf(document).roles)).toEqual(['user']);
    expect(JSON.stringify(document.authorizationPolicy)).not.toContain('approve');
    expect(policyOf(document).bindings).toEqual([
      { workspace: 'T0TEAM1', channels: ['C0CHAN1'], roles: ['user'] },
    ]);
    for (const action of ['task.start', 'task.read', 'task.steer', 'task.cancel'] as const) {
      expect(allowed(document, action)).toBe(true);
    }
    // Tools and skills are denied by default until explicitly assigned.
    expect(
      allowed(document, 'tool.use', undefined, undefined, {
        resourceType: 'tool',
        resourceId: 'atlassian',
      }),
    ).toBe(false);
    expect(
      allowed(document, 'skill.use', undefined, undefined, {
        resourceType: 'skill',
        resourceId: 'sk-0000000000000001',
      }),
    ).toBe(false);
    // Disabled channel, unknown workspace.
    expect(allowed(document, 'task.start', 'C0OFF')).toBe(false);
    expect(allowed(document, 'task.start', 'C0CHAN2', 'T0GONE')).toBe(false);
  });

  it('never carries bot tokens and publishes the trusted bot senders of paired teams', () => {
    const senders = [
      { botId: 'B0SENDER', channelIds: ['C0CHAN1'] },
      { botId: 'B0ALERT', channelIds: ['C0CHAN2'] },
    ];
    const document = compileDocument(2, {
      installations: [
        {
          ...installation,
          trustedBotSenders: [...senders, { botId: 'B0FEED', channelIds: [], allChannels: true }],
        },
      ],
      channels: [],
    });
    expect(document.installations[0]?.trustedBotSenders).toEqual([
      ...senders,
      { botId: 'B0FEED', channelIds: [], allChannels: true },
    ]);
    expect(JSON.stringify(document)).not.toContain('"allChannels":false');
    expect(JSON.stringify(document)).not.toContain('xoxb-');
  });

  it('refuses a configuration the agent could not load', () => {
    const channels = Array.from({ length: 257 }, (_, index) => ({
      teamId: 'T0TEAM1',
      channelId: `C${String(index).padStart(6, '0')}`,
      enabled: true,
    }));
    expect(() =>
      compileDocument(4, {
        installations: [installation],
        channels,
      }),
    ).toThrow(CompileError);
  });

  it('keeps the content hash stable across versions of the same configuration', () => {
    const rows = { installations: [installation], channels: [] };
    const first = compileDocument(1, rows);
    const second = compileDocument(2, rows);
    expect(first.hash).not.toBe(second.hash);
    expect(contentHash(first)).toBe(contentHash(second));
  });
});

describe('compileDocument tool assignments', () => {
  const instance = (
    id: string,
    kind: ToolInstanceRow['kind'],
    extra: Partial<ToolInstanceRow> = {},
  ): ToolInstanceRow => ({
    id,
    teamId: 'T0TEAM1',
    kind,
    label: `${kind} instance`,
    host: null,
    settings: {},
    hasCredential: false,
    credentialVersion: 0,
    status: 'enabled',
    ...extra,
  });
  const gitlab = instance('ti_000000000000000a', 'gitlab', {
    host: 'gitlab.example.com',
    hasCredential: true,
    credentialVersion: 2,
  });
  const atlassianSettings: AtlassianSettings = {
    cloudId: '11111111-2222-3333-4444-555555555555',
    email: 'owner@example.com',
    operations: ['getJiraIssue', 'searchJiraIssues'],
  };
  const atlassian = instance('ti_000000000000000b', 'atlassian', {
    host: 'example.atlassian.net',
    settings: atlassianSettings,
    hasCredential: true,
    credentialVersion: 1,
  });
  const datadog = instance('ti_000000000000000c', 'datadog', {
    host: 'datadoghq.eu',
    settings: { toolsets: 'logs,metrics', denyTools: ['search_datadog_rum'] },
    hasCredential: true,
    credentialVersion: 1,
  });
  // Credential-free: searches run through the AI Gateway.
  const search = instance('ti_000000000000000d', 'webSearch');
  // Stored rows of the retired search-provider shape.
  const legacySearch = instance('ti_0000000000000010', 'webSearch', {
    host: 'search.example.com',
    settings: { endpoint: 'https://search.example.com/v1/search' } as unknown as ToolSettings,
    hasCredential: true,
    credentialVersion: 1,
  });
  const code = instance('ti_000000000000000e', 'codeMode');
  const assign = (channelId: string, row: ToolInstanceRow): ChannelToolRow => ({
    teamId: 'T0TEAM1',
    channelId,
    kind: row.kind,
    instanceId: row.id,
  });
  const ready = (
    row: ToolInstanceRow,
    credentialVersion = row.credentialVersion,
  ): ToolStatusRow => ({
    instanceId: row.id,
    state: 'ready',
    detail: '',
    toolsCount: null,
    credentialVersion,
    reporter: 'cli-runtime',
    reportedAt: 1,
  });
  const base = {
    installations: [installation],
    channels: [
      { teamId: 'T0TEAM1', channelId: 'C0CHAN1', enabled: true, name: 'team-support' },
      { teamId: 'T0TEAM1', channelId: 'C0CHAN2', enabled: true },
      { teamId: 'T0TEAM1', channelId: 'C0OFF', enabled: false },
    ],
    toolInstances: [gitlab, atlassian, datadog, search, code],
  };
  const tool = (resourceId: string) => ({ resourceType: 'tool' as const, resourceId });
  const mcp = (resourceId: string) => ({ resourceType: 'mcp' as const, resourceId });

  it('admits four shared probe tools in 200 channels with a single MCP binding', () => {
    const probes = [
      gitlab,
      atlassian,
      datadog,
      instance('ti_00000000000000ff', 'slack', { hasCredential: true }),
    ];
    const channels = Array.from({ length: 200 }, (_, i) => ({
      teamId: installation.teamId,
      channelId: 'C' + i,
      enabled: true,
    }));
    const server = {
      id: 'a'.repeat(24),
      slug: 'directory',
      label: 'Directory',
      endpointDigest: 'a'.repeat(64),
      endpointRevision: 1,
      grantGeneration: 1,
      ready: true,
      detail: null,
    };
    const document = compileDocument(10, {
      installations: [installation],
      channels,
      toolInstances: probes,
      channelTools: channels.flatMap((c) => probes.map((p) => assign(c.channelId, p))),
      toolStatuses: probes.map((p) => ({ ...ready(p), state: 'error', detail: '界'.repeat(200) })),
      mcpAssignments: new Map([[installation.teamId + '/C0', [server]]]),
    });
    expect(document.toolAssignments).toHaveLength(200);
    expect(Buffer.byteLength(JSON.stringify(document))).toBeLessThan(1048576);
  });

  it('names roles per distinct kind set and grants exactly the assigned kinds', () => {
    const document = compileDocument(10, {
      ...base,
      channelTools: [
        assign('C0CHAN1', code),
        assign('C0CHAN1', gitlab),
        assign('C0CHAN1', atlassian),
        assign('C0OFF', datadog),
      ],
    });
    const policy = policyOf(document);
    expect(Object.keys(policy.roles).sort()).toEqual(['user', 'user-gl-at-cm']);
    expect(policy.bindings).toEqual([
      {
        workspace: 'T0TEAM1',
        channels: ['C0CHAN1'],

        roles: ['user-gl-at-cm'],
      },
      { workspace: 'T0TEAM1', channels: ['C0CHAN2'], roles: ['user'] },
    ]);
    // Every person on the list has the same grants: task actions and the channel's tools.
    expect(document.authorizationPolicy.roles).toMatchObject({
      'user-gl-at-cm': {
        grants: [
          { actions: ['task.start', 'task.read', 'task.steer', 'task.cancel'] },
          {
            actions: ['tool.use'],
            resourceType: 'tool',
            resources: ['gitlab', 'atlassian', 'codeMode'],
          },
          { actions: ['mcp.use'], resourceType: 'mcp', resources: ['atlassian'] },
        ],
      },
    });
    for (const kind of ['gitlab', 'atlassian', 'codeMode'])
      expect(allowed(document, 'tool.use', 'C0CHAN1', undefined, tool(kind))).toBe(true);
    expect(allowed(document, 'tool.use', 'C0CHAN1', undefined, tool('datadog'))).toBe(false);
    expect(allowed(document, 'mcp.use', 'C0CHAN1', undefined, mcp('atlassian'))).toBe(true);
    expect(allowed(document, 'mcp.use', 'C0CHAN1', undefined, mcp('gitlab'))).toBe(false);
    // A channel without assignments: task actions only, no tool or skill.
    expect(allowed(document, 'task.start', 'C0CHAN2')).toBe(true);
    expect(allowed(document, 'tool.use', 'C0CHAN2', undefined, tool('gitlab'))).toBe(false);
    expect(
      allowed(document, 'skill.use', 'C0CHAN2', undefined, {
        resourceType: 'skill',
        resourceId: 'sk-0000000000000001',
      }),
    ).toBe(false);
    // Assignments cover every enabled channel of paired workspaces, disabled channels none.
    expect(document.toolAssignments.map((row) => row.channelId)).toEqual(['C0CHAN1', 'C0CHAN2']);
    expect(document.toolAssignments[0]?.tools.map((row) => row.kind)).toEqual([
      'gitlab',
      'atlassian',
      'codeMode',
    ]);
    expect(document.toolAssignments[0]?.channelName).toBe('team-support');
    expect(document.toolAssignments[1]).toEqual({
      teamId: 'T0TEAM1',
      channelId: 'C0CHAN2',
      channelName: null,
      modelKey: null,
      codingModelKey: null,
      effort: null,
      workspacePrompt: null,
      systemPrompt: null,
      autoReplies: true,
      newThreads: false,
      crossPost: false,
      tools: [],
    });
  });

  it('shares roles between channels with the same kind set and binds channels without people to their role', () => {
    const document = compileDocument(11, {
      ...base,
      channels: [...base.channels, { teamId: 'T0TEAM1', channelId: 'C0EMPTY', enabled: true }],
      channelTools: [assign('C0CHAN2', datadog), assign('C0EMPTY', datadog)],
    });
    const policy = policyOf(document);
    expect(Object.keys(policy.roles).sort()).toEqual(['user', 'user-dd']);
    expect(policy.bindings.find((row) => row.channels[0] === 'C0EMPTY')).toEqual({
      workspace: 'T0TEAM1',
      channels: ['C0EMPTY'],

      roles: ['user-dd'],
    });
  });

  it('refuses more than 64 roles with a clear reason', () => {
    const kinds = TOOL_KINDS;
    const settings: Partial<Record<(typeof TOOL_KINDS)[number], ToolInstanceRow['settings']>> = {
      atlassian: atlassian.settings,
      datadog: datadog.settings,
      cloudflare: { accountId: null, zones: null },
      webSearch: search.settings,
    };
    const instances = kinds.map((kind, index) =>
      instance(`ti_${String(index).padStart(16, '0')}`, kind, { settings: settings[kind] ?? {} }),
    );
    // 64 channels with distinct non-empty kind sets.
    const channels = Array.from(
      { length: 64 },
      (_, index) => `C${String(index + 1).padStart(6, '0')}`,
    );
    const rows = (count: number) => ({
      installations: [installation],
      channels: channels
        .slice(0, count)
        .map((channelId) => ({ teamId: 'T0TEAM1', channelId, enabled: true })),
      toolInstances: instances,
      channelTools: channels
        .slice(0, count)
        .flatMap((channelId, index) =>
          instances
            .filter((_, bit) => ((index + 1) >> bit) & 1)
            .map((row) => assign(channelId, row)),
        ),
    });
    // `user` plus 63 tool sets: 64 distinct sets (including the empty one) fit.
    expect(Object.keys(policyOf(compileDocument(12, rows(63))).roles)).toHaveLength(64);
    expect(() => compileDocument(13, rows(64))).toThrow(
      /65 policy roles \(shared across distinct tool-kind sets, MCP servers and distinct skill sets\).*at most 64/,
    );
  });

  it('omits disabled and foreign instances and keeps the policy independent of readiness', () => {
    const foreign = { ...code, id: 'ti_00000000000000ff', teamId: 'T0OTHER' };
    const rows = {
      ...base,
      toolInstances: [{ ...gitlab, status: 'disabled' as const }, datadog, foreign],
      channelTools: [
        assign('C0CHAN1', gitlab),
        assign('C0CHAN1', datadog),
        { ...assign('C0CHAN1', foreign) },
      ],
    };
    const waiting = compileDocument(14, rows);
    expect(waiting.toolAssignments[0]?.tools.map((row) => row.kind)).toEqual(['datadog']);
    expect(Object.keys(policyOf(waiting).roles)).toContain('user-dd');
    const readyNow = compileDocument(15, { ...rows, toolStatuses: [ready(datadog)] });
    expect(readyNow.toolAssignments[0]?.tools[0]?.ready).toBe(true);
    // Readiness changes the content (the agent refetches) but not the policy.
    expect(contentHash(readyNow)).not.toBe(contentHash(waiting));
    expect({ ...readyNow.authorizationPolicy, policyId: '' }).toEqual({
      ...waiting.authorizationPolicy,
      policyId: '',
    });
  });

  it('computes readiness from credential and the report for the current credential version', () => {
    const noCredential = { ...gitlab, hasCredential: false };
    const document = compileDocument(16, {
      ...base,
      toolInstances: [noCredential, atlassian, datadog, search, code],
      toolStatuses: [
        ready(noCredential),
        ready(atlassian, 0), // stale: probed an older credential
        {
          ...ready(datadog),
          state: 'error',
          detail: 'token rejected (403)',
        },
      ],
      channelTools: [
        assign('C0CHAN1', noCredential),
        assign('C0CHAN1', atlassian),
        assign('C0CHAN1', datadog),
        assign('C0CHAN1', search),
        assign('C0CHAN1', code),
      ],
    });
    const tools = document.toolAssignments[0]?.tools ?? [];
    expect(tools.map((row) => [row.kind, row.ready, row.detail])).toEqual([
      ['gitlab', false, 'no credential'],
      ['atlassian', false, 'waiting for runtime readiness'],
      ['datadog', false, 'token rejected (403)'],
      ['webSearch', true, null],
      ['codeMode', true, null],
    ]);
  });

  it('never advertises a web search row of the retired provider shape as ready', () => {
    const credentialOnly = { ...legacySearch, id: 'ti_0000000000000011', settings: {} };
    const settingsOnly = {
      ...legacySearch,
      id: 'ti_0000000000000012',
      hasCredential: false,
      credentialVersion: 0,
    };
    const rows = [legacySearch, credentialOnly, settingsOnly];
    const document = compileDocument(18, {
      ...base,
      toolInstances: rows,
      // Even a stale ready report from the old web runtime does not count.
      toolStatuses: rows.map((row) => ready(row)),
      channelTools: rows.map((row) => assign('C0CHAN1', row)),
    });
    expect(
      (document.toolAssignments[0]?.tools ?? []).map((row) => [
        row.instanceId,
        row.ready,
        row.detail,
      ]),
    ).toEqual(
      rows.map((row) => [row.id, false, 'legacy search-provider instance: delete and recreate it']),
    );
  });

  it('publishes only non-secret settings the runner needs', () => {
    const document = compileDocument(17, {
      ...base,
      toolInstances: [
        gitlab,
        { ...atlassian, settings: { ...atlassianSettings, operations: null } },
        datadog,
        search,
        code,
      ],
      toolStatuses: [ready(gitlab)],
      channelTools: [gitlab, atlassian, datadog, search, code].map((row) => assign('C0CHAN1', row)),
    });
    const assignment = document.toolAssignments[0];
    expect(assignment).not.toHaveProperty('limits');
    expect(assignment?.tools).toEqual([
      {
        kind: 'gitlab',
        instanceId: gitlab.id,
        label: gitlab.label,
        credentialVersion: 2,
        ready: true,
        detail: null,
        host: 'gitlab.example.com',
      },
      {
        kind: 'atlassian',
        instanceId: atlassian.id,
        label: atlassian.label,
        credentialVersion: 1,
        ready: false,
        detail: 'waiting for runtime readiness',
        operations: [...ATLASSIAN_READ_OPERATIONS].sort(),
      },
      {
        kind: 'datadog',
        instanceId: datadog.id,
        label: datadog.label,
        credentialVersion: 1,
        ready: false,
        detail: 'waiting for runtime readiness',
        denyTools: ['search_datadog_rum'],
      },
      {
        kind: 'webSearch',
        instanceId: search.id,
        label: search.label,
        credentialVersion: 0,
        ready: true,
        detail: null,
      },
      {
        kind: 'codeMode',
        instanceId: code.id,
        label: code.label,
        credentialVersion: 0,
        ready: true,
        detail: null,
      },
    ]);
    const text = JSON.stringify(document);
    for (const secretish of [
      '11111111-2222-3333-4444-555555555555',
      'owner@example.com',
      'https://search.example.com',
      'logs,metrics',
      'example.atlassian.net',
    ])
      expect(text).not.toContain(secretish);
  });

  it('publishes the Cloudflare account and zones and grants mcp.use for the kind', () => {
    const cloudflare = instance('ti_000000000000000f', 'cloudflare', {
      host: 'api.cloudflare.com',
      settings: { accountId: 'c'.repeat(32), zones: ['cloud.example.com'] },
      hasCredential: true,
      credentialVersion: 3,
    });
    const document = compileDocument(19, {
      ...base,
      toolInstances: [cloudflare],
      toolStatuses: [ready(cloudflare)],
      channelTools: [assign('C0CHAN1', cloudflare)],
    });
    expect(document.toolAssignments[0]?.tools).toEqual([
      {
        kind: 'cloudflare',
        instanceId: cloudflare.id,
        label: cloudflare.label,
        credentialVersion: 3,
        ready: true,
        detail: null,
        accountId: 'c'.repeat(32),
        zones: ['cloud.example.com'],
      },
    ]);
    const mcp = { resourceType: 'mcp' as const, resourceId: 'cloudflare' };
    expect(allowed(document, 'mcp.use', 'C0CHAN1', undefined, mcp)).toBe(true);
    expect(allowed(document, 'mcp.use', 'C0CHAN2', undefined, mcp)).toBe(false);
  });

  it('compiles the effective model key: channel, else workspace default, else null', () => {
    const channels = [...base.channels, { teamId: 'T0TEAM1', channelId: 'C0CHAN3', enabled: true }];
    const keys = (modelAssignments: Parameters<typeof compileDocument>[1]['modelAssignments']) =>
      compileDocument(18, { ...base, channels, modelAssignments }).toolAssignments.map((row) => [
        row.channelId,
        row.modelKey,
      ]);
    expect(keys([])).toEqual([
      ['C0CHAN1', null],
      ['C0CHAN2', null],
      ['C0CHAN3', null],
    ]);
    const assignments = [
      { teamId: 'T0TEAM1', channelId: null, modelKey: 'sonnet' },
      { teamId: 'T0TEAM1', channelId: 'C0CHAN2', modelKey: 'opus' },
      // A key the operator removed from CLAUDE_MODELS still compiles.
      { teamId: 'T0TEAM1', channelId: 'C0CHAN3', modelKey: 'retired' },
      // Disabled channels and other workspaces are not in the section.
      { teamId: 'T0TEAM1', channelId: 'C0OFF', modelKey: 'opus' },
      { teamId: 'T0OTHER', channelId: null, modelKey: 'opus' },
    ];
    expect(keys(assignments)).toEqual([
      ['C0CHAN1', 'sonnet'],
      ['C0CHAN2', 'opus'],
      ['C0CHAN3', 'retired'],
    ]);
    // The model is content: changing it changes the hash; the policy is untouched.
    const before = compileDocument(19, { ...base, channels });
    const after = compileDocument(19, { ...base, channels, modelAssignments: assignments });
    expect(contentHash(after)).not.toBe(contentHash(before));
    expect(after.authorizationPolicy).toEqual(before.authorizationPolicy);
  });

  it('compiles the workspace and the channel prompt side by side', () => {
    const channels = [...base.channels, { teamId: 'T0TEAM1', channelId: 'C0CHAN3', enabled: true }];
    const prompts = (
      promptAssignments: Parameters<typeof compileDocument>[1]['promptAssignments'],
    ) =>
      compileDocument(20, { ...base, channels, promptAssignments }).toolAssignments.map((row) => [
        row.channelId,
        row.workspacePrompt,
        row.systemPrompt,
      ]);
    expect(prompts([])).toEqual([
      ['C0CHAN1', null, null],
      ['C0CHAN2', null, null],
      ['C0CHAN3', null, null],
    ]);
    const assignments = [
      { teamId: 'T0TEAM1', channelId: null, text: 'Answer in German.' },
      { teamId: 'T0TEAM1', channelId: 'C0CHAN2', text: 'Answer in French.' },
      // Disabled channels and other workspaces are not in the section.
      { teamId: 'T0TEAM1', channelId: 'C0OFF', text: 'Off.' },
      { teamId: 'T0OTHER', channelId: null, text: 'Other.' },
    ];
    expect(prompts(assignments)).toEqual([
      ['C0CHAN1', 'Answer in German.', null],
      ['C0CHAN2', 'Answer in German.', 'Answer in French.'],
      ['C0CHAN3', 'Answer in German.', null],
    ]);
    const before = compileDocument(21, { ...base, channels });
    const after = compileDocument(21, { ...base, channels, promptAssignments: assignments });
    expect(contentHash(after)).not.toBe(contentHash(before));
    expect(after.authorizationPolicy).toEqual(before.authorizationPolicy);
  });

  it("carries the workspace's cross-posting switch to each enabled public channel", () => {
    const channels = [
      ...base.channels,
      { teamId: 'T0TEAM1', channelId: 'C0PRIVATE', enabled: true, isPrivate: true },
      { teamId: 'T0TEAM1', channelId: 'C0PUBLIC', enabled: true, isPrivate: false },
    ];
    const crossPosts = (crossPostWorkspaces?: string[]) =>
      compileDocument(22, { ...base, channels, crossPostWorkspaces }).toolAssignments.map((row) => [
        row.channelId,
        row.crossPost,
      ]);
    // Off by default, and another workspace's switch changes nothing here.
    for (const off of [undefined, [], ['T0OTHER']])
      expect(crossPosts(off)).toEqual([
        ['C0CHAN1', false],
        ['C0CHAN2', false],
        ['C0PRIVATE', false],
        ['C0PUBLIC', false],
      ]);
    // On: every enabled channel not known to be private; disabled channels are not listed.
    expect(crossPosts(['T0TEAM1'])).toEqual([
      ['C0CHAN1', true],
      ['C0CHAN2', true],
      ['C0PRIVATE', false],
      ['C0PUBLIC', true],
    ]);
    const before = compileDocument(23, { ...base, channels });
    const after = compileDocument(23, { ...base, channels, crossPostWorkspaces: ['T0TEAM1'] });
    expect(contentHash(after)).not.toBe(contentHash(before));
    expect(after.authorizationPolicy).toEqual(before.authorizationPolicy);
  });
});

describe('document sections', () => {
  it('compiles exactly the sections the agent accepts', () => {
    const document = compileDocument(1, { installations: [], channels: [] });
    expect(Object.keys(document).sort()).toEqual([
      'authorizationPolicy',
      'hash',
      'installations',
      'skills',
      'toolAssignments',
      'version',
    ]);
  });
});
