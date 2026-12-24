import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { AdminStore } from '../src/store.js';
import { ChannelCommands } from '../src/channel-commands.js';
import {
  CHANNEL_COMMAND_HELP,
  CROSS_POST_HELP,
  classifyChannelCommand,
  isThreadCommand,
} from '../src/generated/channel-commands.js';
const stores: AdminStore[] = [];
afterEach(async () => {
  await Promise.all(stores.splice(0).map((store) => store.close()));
});
async function setup(dbPath = ':memory:') {
  const store = await AdminStore.open({ path: dbPath }, Buffer.alloc(32, 7));
  stores.push(store);
  await store.saveInstallation('test', {
    teamId: 'T1',
    teamName: 'Team',
    botUserId: 'UBOT',
    botId: 'B1',
    botToken: 'xoxb-fake',
    scopes: '',
  });
  await store.setChannel('test', {
    teamId: 'T1',
    channelId: 'C1',
    name: 'test',
    isPrivate: false,
    botMember: true,
    enabled: true,
  });
  let now = Date.now() + 1000;
  const commands = new ChannelCommands(
    store,
    () => ['sonnet', 'opus'],
    () => now,
    'https://settings.example.com',
  );
  let sequence = 0;
  const source = (text: string) => ({
    teamId: 'T1',
    channelId: 'C1',
    userId: 'U1',
    messageTs: `${Math.floor(now / 1000)}.${String(++sequence).padStart(6, '0')}`,
    eventId: `Ev${sequence}`,
    text: `<@UBOT> ${text}`,
  });
  const open = async () => {
    const grant = (await commands.execute(source('!config'))).grant!;
    return await commands.open(grant, 'T1', 'C1', 'U1');
  };
  const save = async (session: string, model: string | null = 'opus', part1 = 'Use TypeScript.') =>
    await commands.save(
      session,
      'T1',
      'U1',
      { model, part1, part2: '', autoReplies: true, newThreads: false },
      now + 1800,
    );
  return {
    store,
    commands,
    source,
    open,
    save,
    tick: (n: number) => {
      now += n;
    },
  };
}
describe('channel configuration editor', () => {
  it('saves a session opened before a tools-only Save of the channel page', async () => {
    const { store, open, save } = await setup();
    const draft = await open();
    const { instance } = await store.createToolInstance('test', 'T1', {
      kind: 'webSearch',
      label: 'Search',
    });
    const version = (await store.currentDocument())!.version;
    const audit = (await store.listAudit(1000)).length;
    expect(
      await store.saveChannelForm(
        'test',
        'T1',
        'C1',
        {
          fingerprint: (await store.channelSettings('T1', 'C1')).fingerprint,
          settings: {
            model: null,
            planningModel: null,
            codingModel: null,
            effort: null,
            prompt: '',
            autoReplies: true,
            newThreads: false,
          },
          kinds: { webSearch: { wanted: instance.id, shown: null } },
        },
        ['sonnet', 'opus'],
      ),
    ).toBe(true);
    expect((await store.currentDocument())!.version).toBe(version + 1);
    expect(await store.listAudit(1000)).toHaveLength(audit + 1);
    expect((await store.listAudit(1))[0]).toMatchObject({ action: 'tool.assignments' });
    expect((await save(draft.session)).changed).toBe(true);
    expect(await store.channelSettings('T1', 'C1')).toMatchObject({
      model: 'opus',
      prompt: 'Use TypeScript.',
    });
  });
});
describe('!config summary, effort and coding model', () => {
  const assignGitlab = async (store: AdminStore) => {
    const { instance } = await store.createToolInstance('test', 'T1', {
      kind: 'gitlab',
      label: 'GitLab',
      host: 'gitlab.example.com',
      credential: 'glpat-' + 'x'.repeat(20),
    });
    await store.saveChannelForm(
      'test',
      'T1',
      'C1',
      {
        fingerprint: (await store.channelSettings('T1', 'C1')).fingerprint,
        settings: {},
        kinds: { gitlab: { wanted: instance.id, shown: null } },
      },
      ['sonnet', 'opus'],
    );
  };
  it('sums the channel up in one sentence and warns only about tools that do not work', async () => {
    const { store, commands } = await setup();
    expect(await commands.summary('T1', 'C1')).toEqual({
      text: 'In #test I answer mentions and follow-ups. I use no tools and the default model.',
      warning: null,
      settingsUrl: 'https://settings.example.com/workspaces/T1/channels/C1/settings',
    });
    await assignGitlab(store);
    await store.setChannelSettings(
      'test',
      'T1',
      'C1',
      (await store.channelSettings('T1', 'C1')).fingerprint,
      { model: 'sonnet', codingModel: 'opus', effort: 'high', prompt: 'Be brief.' },
      ['sonnet', 'opus'],
    );
    expect(await commands.summary('T1', 'C1')).toEqual({
      text: "In #test I answer mentions and follow-ups. I use 1 tool and sonnet at high effort, with opus for code changes, and follow this channel's own instructions.",
      warning: '1 tool is not working: GitLab',
      settingsUrl: 'https://settings.example.com/workspaces/T1/channels/C1/settings',
    });
  });
  it('saves effort and one coding model and posts only what changed, never the instructions', async () => {
    const { store, commands, open } = await setup();
    expect((await open()).coding).toBeUndefined();
    await assignGitlab(store);
    const draft = await open();
    expect(draft.coding).toEqual({ kind: 'one', value: null, inherited: null });
    expect(draft.efforts).toEqual(['low', 'medium', 'high', 'xhigh', 'max']);
    await commands.save(
      draft.session,
      'T1',
      'U1',
      {
        model: null,
        effort: 'high',
        coding: 'opus',
        part1: 'Secret runbook.',
        part2: '',
        autoReplies: true,
        newThreads: false,
      },
      Date.now() + 10000,
    );
    expect(await store.channelSettings('T1', 'C1')).toMatchObject({
      effort: 'high',
      planningModel: 'opus',
      codingModel: 'opus',
      prompt: 'Secret runbook.',
    });
    const receipt = (await commands.claimReceipt())!;
    expect(receipt.actor).toBe('U1');
    expect(receipt.body).toBe(
      "changed this channel's settings.\nCoding model: default → opus\nEffort: default → high\nInstructions: set (15 characters)",
    );
    await expect(
      commands.save(
        (await open()).session,
        'T1',
        'U1',
        {
          model: null,
          effort: 'extreme',
          part1: '',
          part2: '',
          autoReplies: true,
          newThreads: false,
        },
        Date.now() + 10000,
      ),
    ).rejects.toThrow(/effort/);
  });
  it('keeps separate planning and coding models when Slack saves other settings', async () => {
    const { store, commands, open } = await setup();
    await assignGitlab(store);
    await store.setChannelSettings(
      'test',
      'T1',
      'C1',
      (await store.channelSettings('T1', 'C1')).fingerprint,
      { planningModel: 'opus', codingModel: 'sonnet' },
      ['sonnet', 'opus'],
    );
    const draft = await open();
    expect(draft.coding).toEqual({ kind: 'split', planning: 'opus', coding: 'sonnet' });
    await commands.save(
      draft.session,
      'T1',
      'U1',
      { model: 'opus', part1: '', part2: '', autoReplies: true, newThreads: false },
      Date.now() + 10000,
    );
    expect(await store.channelSettings('T1', 'C1')).toMatchObject({
      model: 'opus',
      planningModel: 'opus',
      codingModel: 'sonnet',
    });
  });
  it('keeps a stored effort when an older form sends none, and splits differing workspace roles', async () => {
    const { store, commands, open } = await setup();
    await store.setChannelSettings(
      'test',
      'T1',
      'C1',
      (await store.channelSettings('T1', 'C1')).fingerprint,
      { effort: 'high' },
      ['sonnet', 'opus'],
    );
    await commands.save(
      (await open()).session,
      'T1',
      'U1',
      { model: null, part1: 'Kept.', part2: '', autoReplies: true, newThreads: false },
      Date.now() + 10000,
    );
    expect(await store.channelSettings('T1', 'C1')).toMatchObject({
      effort: 'high',
      prompt: 'Kept.',
    });
    expect((await commands.claimReceipt())!.body).not.toContain('Effort');
    await assignGitlab(store);
    await store.setWorkspaceModel(
      'test',
      'T1',
      null,
      ['sonnet', 'opus'],
      undefined,
      'sonnet',
      'opus',
    );
    expect((await open()).coding).toEqual({ kind: 'split', planning: 'opus', coding: 'sonnet' });
  });
  it('keeps a one-sided planning override read-only with its run-time coding fallback', async () => {
    const { store, commands, open } = await setup();
    await assignGitlab(store);
    await store.setChannelSettings(
      'test',
      'T1',
      'C1',
      (await store.channelSettings('T1', 'C1')).fingerprint,
      { model: 'sonnet', planningModel: 'opus' },
      ['sonnet', 'opus'],
    );
    const draft = await open();
    expect(draft.coding).toEqual({ kind: 'split', planning: 'opus', coding: 'opus' });
    await commands.save(
      draft.session,
      'T1',
      'U1',
      {
        model: 'sonnet',
        effort: 'low',
        part1: '',
        part2: '',
        autoReplies: true,
        newThreads: false,
      },
      Date.now() + 10000,
    );
    expect(await store.channelSettings('T1', 'C1')).toMatchObject({
      planningModel: 'opus',
      codingModel: null,
      effort: 'low',
    });
  });
});

describe('channel command grammar', () => {
  it('accepts only a trailing Slack app attribution on help questions', () => {
    const suffix = '\n*Sent using* <@UAPP>';
    for (const question of ['help', 'what can you do here?'])
      expect(classifyChannelCommand(`<@UBOT> ${question}${suffix}`, 'UBOT')).toEqual({
        kind: 'capabilities',
      });
    for (const text of [`help me${suffix}`, `help${suffix} please`, 'help\nSent using Claude'])
      expect(classifyChannelCommand(`<@UBOT> ${text}`, 'UBOT')).toBeNull();
  });
  // Separators, both wordings and the mention forms Slack apps use.
  const attributions = [' ', '\t', '\n', '\r\n'].flatMap((separator) =>
    ['*Sent using*', 'Sent using'].flatMap((phrase) =>
      ['<@UAPP>', '<@W0APP>', '<@UAPP|Claude>'].map(
        (mention) => `${separator}${phrase} ${mention}`,
      ),
    ),
  );
  // Spaces and tabs between the phrase and the mention.
  attributions.push(' *Sent using*\t<@UAPP>', '\nSent using   <@UAPP>', ' *Sent using* \t <@UAPP>');
  const classify = (text: string) => classifyChannelCommand(`<@UBOT> ${text}`, 'UBOT');
  it('ignores a trailing Slack app attribution on every command', () => {
    const commands = [
      'help',
      'what can you do here?',
      '!help',
      '!config',
      '!mute',
      '!unmute',
      '!restart',
      '!fork look at the alerts',
      '!memory',
      '!memory list 2',
      '!memory delete #3',
      '!feedback',
    ];
    for (const command of commands) {
      const typed = classify(command);
      expect(typed).not.toBeNull();
      expect(typed).not.toEqual({ kind: 'invalid' });
      for (const attribution of attributions)
        expect(classify(`${command}${attribution}`), JSON.stringify(attribution)).toEqual(typed);
      expect(classify(`${command}\n*Sent using* <@UAPP>  \n`)).toEqual(typed);
    }
  });
  it('keeps memory text literal apart from the attribution and its one separator', () => {
    const remember = '!memory remember  line one \nline two ';
    const replace = '!memory replace #2 line one\n\tline two  ';
    for (const command of [remember, replace])
      for (const attribution of attributions)
        expect(classify(`${command}${attribution}`)).toEqual(classify(command));
    expect(classify(remember)).toEqual({ kind: 'remember', text: ' line one \nline two ' });
    expect(classify(`${replace}\n\n*Sent using* <@UAPP>`)).toEqual({
      kind: 'replace',
      id: 2,
      text: 'line one\n\tline two  \n',
    });
    const feedback = '!feedback the summary skipped\nthe pinned thread ';
    for (const attribution of attributions)
      expect(classify(`${feedback}${attribution}`)).toEqual({
        kind: 'feedback',
        text: 'the summary skipped\nthe pinned thread ',
      });
    expect(classify('!feedback *Sent using* <@UAPP>')).toEqual({ kind: 'feedback', text: '' });
    // Footer-only notes are refused, not saved.
    for (const command of ['!memory remember', '!memory replace #1'])
      expect(classify(`${command} *Sent using* <@UAPP>`)).toEqual({ kind: 'invalid' });
  });
  it('accepts only one well-formed attribution at the very end', () => {
    const malformed = [
      ' *Sent using* <@UAPP> now',
      ' *Sent using* <@UAPP> *Sent using* <@UAPP>',
      '*Sent using* <@UAPP>',
      ' *Sent using*<@UAPP>',
      ' *Sent using* <@uapp>',
      ' *Sent using* <!here>',
      ' *Sent using*\n<@UAPP>',
      ' *Sent using* <@UAPP|Cla\nude>',
      ' *Sent using <@UAPP>',
      ' _Sent using_ <@UAPP>',
    ];
    for (const suffix of malformed) {
      expect(classify(`!mute${suffix}`), JSON.stringify(suffix)).toEqual({ kind: 'invalid' });
      if (suffix.includes('<@UAPP> *Sent using*')) continue;
      // Free text keeps whatever is not exactly one trailing attribution.
      expect(classify(`!memory remember note${suffix}`), JSON.stringify(suffix)).toEqual({
        kind: 'remember',
        text: `note${suffix}`,
      });
      expect(classify(`!memory replace #4 note${suffix}`), JSON.stringify(suffix)).toEqual({
        kind: 'replace',
        id: 4,
        text: `note${suffix}`,
      });
    }
    // Of two attributions only the last one goes.
    expect(classify('!memory remember a *Sent using* <@UAPP> *Sent using* <@UAPP>')).toEqual({
      kind: 'remember',
      text: 'a *Sent using* <@UAPP>',
    });
  });
  it('classifies long whitespace runs in linear time', () => {
    const spaces = ' '.repeat(1_000_000);
    expect(classify(`!mute${spaces}x`)).toEqual({ kind: 'invalid' });
    expect(classify(`!mute${spaces}*Sent using* <@UAPP> x`)).toEqual({ kind: 'invalid' });
    expect(classify(`!mute${spaces}*Sent using* <@UAPP>`)).toEqual({ kind: 'mute' });
  });
  it('answers all three help commands with one reply from the current channel assignment', async () => {
    const { commands, source, store } = await setup();
    await commands.execute(source('help'));
    const first = (await commands.claimReceipt())!;
    expect(first.body).not.toMatch(/^Committed/);
    expect(first.body).toContain('chart');
    expect(first.body).toContain('Tools here: none yet.');
    expect(first.body).toMatch(/not available here: .*Web search/i);
    expect(first.body).toContain('!config');
    expect(first.help).toMatchObject({
      tools: [],
      missing: expect.arrayContaining(['Web search', 'GitLab']),
      settingsUrl: 'https://settings.example.com/workspaces/T1/channels/C1/tools',
    });
    expect(first.help!.examples).toHaveLength(2);
    await commands.reportReceipt(first.id, first.lease, 'delivered', '1792940000.123456');
    await commands.execute(source('!help'));
    const bang = (await commands.claimReceipt())!;
    expect(bang.body).toBe(first.body);
    expect(bang.help).toEqual(first.help);
    await commands.reportReceipt(bang.id, bang.lease, 'delivered', '1792940000.123457');
    const { instance } = await store.createToolInstance('test', 'T1', {
      kind: 'webSearch',
      label: 'Search',
    });
    await store.assignTool('test', 'T1', 'C1', 'webSearch', instance.id);
    await commands.execute(source('what can you do here?'));
    const second = (await commands.claimReceipt())!;
    expect(second.body).toContain('Tools here: Web search.');
    expect(second.body).toContain('official docs');
    expect(second.body).toMatch(/not available here: .*GitLab/i);
    expect(second.body).not.toMatch(/not available here: .*Web search/i);
    expect(second.help!.tools).toEqual(['Web search']);
    expect(second.help!.examples[0]).toContain('official docs');
    expect(second.help!.crossPost).toBeUndefined();
    expect(second.body).not.toContain(CROSS_POST_HELP);
    await commands.reportReceipt(second.id, second.lease, 'delivered', '1792940000.123458');
    await store.setWorkspaceCrossPost('test', 'T1', true);
    await commands.execute(source('help'));
    const shared = (await commands.claimReceipt())!;
    expect(shared.help!.crossPost).toBe(true);
    expect(shared.body).toContain(CROSS_POST_HELP);
    expect(classifyChannelCommand('<@UBOT> help me debug this', 'UBOT')).toBeNull();
  });
  it('lists ready MCP servers by label and leaves out unready ones', async () => {
    const { commands, source, store } = await setup();
    const document = (await store.currentDocument())!;
    vi.spyOn(store, 'currentDocument').mockResolvedValue({
      ...document,
      toolAssignments: [
        {
          teamId: 'T1',
          channelId: 'C1',
          tools: [],
          mcpServers: [
            { label: 'Data <warehouse>', ready: true },
            { label: 'Broken', ready: false },
          ],
        },
      ],
    } as unknown as typeof document);
    await commands.execute(source('help'));
    const receipt = (await commands.claimReceipt())!;
    expect(receipt.help!.tools).toEqual(['Data <warehouse>']);
    expect(receipt.body).toContain('Tools here: Data <warehouse>.');
    expect(receipt.body).not.toContain('Broken');
  });
  describe('the MCP servers of the workspace that are off in the channel', () => {
    async function withServers() {
      const t = await setup();
      const add = async (
        label: string,
        membersCanAssign: boolean,
        slug = label.toLowerCase().replaceAll(' ', '-'),
        teamId = 'T1',
      ) => {
        await t.store.mcp.create('test', teamId, {
          slug,
          label,
          endpoint: 'https://mcp.example.org/mcp',
          token: 'synthetic-token-value',
          membersCanAssign,
        });
        return (await t.store.mcp.list(teamId)).find((server) => server.slug === slug)!;
      };
      const assign = async (ids: string[]) =>
        await t.store.mcp.assign(
          'test',
          'T1',
          'C1',
          ids,
          (await t.store.mcp.assignmentView('T1', 'C1')).fingerprint,
        );
      const help = async () => {
        await t.commands.execute(t.source('!help'));
        const receipt = (await t.commands.claimReceipt())!;
        await t.commands.reportReceipt(receipt.id, receipt.lease, 'delivered', '1792940000.123456');
        return receipt;
      };
      return { ...t, add, assign, help };
    }
    it('names them by who can add them, sorted by label, and keeps them out of the text', async () => {
      const { store, add, help } = await withServers();
      await store.mcp.switch('test', true);
      await add('Release notes', true, 'a');
      await add('Inventory data', true, 'b');
      await add('Audit archive', false);
      const receipt = await help();
      expect(receipt.help!.offHere).toEqual({
        open: ['Inventory data', 'Release notes'],
        adminOnly: ['Audit archive'],
      });
      expect(receipt.body).not.toMatch(/Inventory data|Release notes|Audit archive/);
    });
    it('leaves out an assigned server, ready or not', async () => {
      const { store, add, assign, help } = await withServers();
      await store.mcp.switch('test', true);
      const ready = await add('Inventory data', true);
      const broken = await add('Audit archive', false);
      await add('Release notes', true);
      await assign([ready.id, broken.id]);
      const tool = { name: 'read', schemaHash: 'a'.repeat(64) };
      const report = async (configRevision: number) =>
        await store.mcp.report(ready.id, {
          configRevision,
          ready: true,
          detail: null,
          checks: { auth: 'passed', initialize: 'passed' },
          inventory: [{ ...tool, classification: 'unannotated', inputSchemaBytes: 32 }],
        });
      await report(1);
      await store.mcp.update('test', 'T1', ready.id, {
        expectedConfigRevision: 1,
        expectedEndpointRevision: 1,
        mode: 'custom',
        allowed: [tool],
      });
      await report(2);
      const { mcpServers } = (await store.currentDocument())!.toolAssignments[0]!;
      expect(mcpServers!.map((server) => server.ready).sort()).toEqual([false, true]);
      expect((await help()).help!.offHere).toEqual({ open: ['Release notes'], adminOnly: [] });
      const rest = (await store.mcp.list('T1')).map((server) => server.id);
      await assign(rest);
      expect((await help()).help).not.toHaveProperty('offHere');
    });
    it('has no field while remote MCP is off, without a server, or for another workspace', async () => {
      const { store, add, help } = await withServers();
      await store.mcp.switch('test', true);
      expect((await help()).help).not.toHaveProperty('offHere');
      await store.saveInstallation('test', {
        teamId: 'T2',
        teamName: 'Other',
        botUserId: 'UBOT2',
        botId: 'B2',
        botToken: 'xoxb-fake-2',
        scopes: '',
      });
      await add('Inventory data', true, 'inventory', 'T2');
      expect((await help()).help).not.toHaveProperty('offHere');
      await add('Release notes', true);
      expect((await help()).help!.offHere).toEqual({ open: ['Release notes'], adminOnly: [] });
      await store.mcp.switch('test', false);
      expect((await help()).help).not.toHaveProperty('offHere');
    });
    it('stores and returns 200 servers with 80-character labels in one receipt', async () => {
      const { store, commands, source } = await withServers();
      await store.mcp.switch('test', true);
      const servers = Array.from({ length: 200 }, (_, i) => ({
        id: String(i),
        membersCanAssign: true,
        label: String(i).padStart(3, '0').padEnd(80, '&'),
      }));
      vi.spyOn(store.mcp, 'list').mockResolvedValue(servers as never);
      await commands.execute(source('!help'));
      const receipt = (await commands.claimReceipt())!;
      expect(receipt.help!.offHere!.open).toEqual(servers.map((server) => server.label));
      expect(await commands.claimReceipt()).toBeNull();
    });
  });
  it('keeps the full command syntax for invalid commands, without a Committed line', async () => {
    const { commands, source } = await setup();
    await commands.execute(source('!nope'));
    const receipt = (await commands.claimReceipt())!;
    expect(receipt.body).toBe(CHANNEL_COMMAND_HELP);
    expect(receipt.help).toBeUndefined();
  });
  it('only reserves direct bot-leading commands; recognizes malformed/unknown commands without inference', () => {
    for (const text of [
      'example <@UBOT> !memory',
      '> <@UBOT> !help',
      '<@OTHER> !help',
      '<@UBOT> normal !help',
    ])
      expect(classifyChannelCommand(text, 'UBOT')).toBeNull();
    expect(classifyChannelCommand('<@UBOT> !MEMORY replace #2  x\ny ', 'UBOT')).toEqual({
      kind: 'replace',
      id: 2,
      text: ' x\ny ',
    });
    for (const text of [
      '!unknown',
      '!memory delete all',
      '!memory list 0',
      '!config please',
      '!mute please',
      '!restart now',
    ])
      expect(classifyChannelCommand(`<@UBOT> ${text}`, 'UBOT')).toEqual({ kind: 'invalid' });
  });
  it('recognizes the thread commands, alone and in any case', () => {
    expect(classifyChannelCommand('<@UBOT> !mute', 'UBOT')).toEqual({ kind: 'mute' });
    expect(classifyChannelCommand('<@UBOT>!UNMUTE \n', 'UBOT')).toEqual({ kind: 'unmute' });
    expect(classifyChannelCommand('<@UBOT> !Restart', 'UBOT')).toEqual({ kind: 'restart' });
    expect(isThreadCommand(classifyChannelCommand('<@UBOT> !mute', 'UBOT'))).toBe(true);
    expect(isThreadCommand(classifyChannelCommand('<@UBOT> !config', 'UBOT'))).toBe(false);
    expect(isThreadCommand(null)).toBe(false);
  });
  it('reads `!fork` with its literal prompt after one separator', () => {
    const fork = (text: string) => classifyChannelCommand(`<@UBOT> ${text}`, 'UBOT');
    expect(fork('!fork  check &lt;this&gt;\n now ')).toEqual({
      kind: 'fork',
      prompt: ' check &lt;this&gt;\n now ',
    });
    expect(fork('!FORK\r\nnext')).toEqual({ kind: 'fork', prompt: 'next' });
    expect(fork('!fork\tnext')).toEqual({ kind: 'fork', prompt: 'next' });
    // No prompt, or only whitespace: an empty one, for the private hint.
    for (const text of ['!fork', '!fork ', '!fork \n\t '])
      expect(fork(text), JSON.stringify(text)).toEqual({ kind: 'fork', prompt: '' });
    expect(fork('!forklift')).toEqual({ kind: 'invalid' });
    expect(fork('!fork <@UBOT> retry')).toEqual({ kind: 'fork', prompt: '<@UBOT> retry' });
    expect(isThreadCommand(fork('!fork x'))).toBe(true);
    expect(isThreadCommand(fork('!fork'))).toBe(true);
  });
  it('leaves thread commands to the agent: no receipt, no memory change', async () => {
    const { commands, source } = await setup();
    for (const command of ['!mute', '!unmute', '!restart', '!fork x', '!fork'])
      await expect(commands.execute(source(command))).rejects.toThrow('Not a channel command');
    expect(await commands.claimReceipt()).toBeNull();
  });
});
describe('persistent explicit memory', () => {
  it('deduplicates by event and source, including replay of an add after deletion', async () => {
    const { commands, source } = await setup();
    const add = source('!memory remember  literal\n text ');
    const outcome = await commands.execute(add);
    await commands.execute({ ...add, eventId: 'EvAlias' });
    expect((await commands.snapshot('T1', 'C1')).entries[0]?.text).toBe(' literal\n text ');
    await commands.execute(source('!memory delete #1'));
    expect(await commands.execute(add)).toEqual(outcome);
    expect((await commands.snapshot('T1', 'C1')).entries).toEqual([]);
    await commands.execute(source('!memory remember another'));
    expect((await commands.snapshot('T1', 'C1')).entries[0]?.id).toBe(2);
  });
  it('preserves no-op revision/hash/timestamps and serializes literal replacement', async () => {
    const { commands, source, tick } = await setup();
    await commands.execute(source('!memory remember abc'));
    const pin = await commands.snapshot('T1', 'C1');
    tick(2000);
    await commands.execute(source('!memory replace #1 abc'));
    expect(await commands.snapshot('T1', 'C1')).toEqual(pin);
    await commands.execute(source('!memory replace #1 xyz'));
    await commands.execute(source('!memory replace #1 last'));
    expect(await commands.snapshot('T1', 'C1')).toMatchObject({
      revision: 3,
      entries: [{ text: 'last' }],
    });
  });
  it('bounds writes without truncation or config recompilation and omits note bodies from audit', async () => {
    const { commands, source, store } = await setup();
    const version = (await store.currentDocument())!.version;
    for (let i = 0; i < 13; i++)
      await commands.execute(source('!memory remember ' + 'x'.repeat(1000)));
    await commands.execute(source('!memory remember ' + 'x'.repeat(1001)));
    expect((await commands.snapshot('T1', 'C1')).entries).toHaveLength(12);
    expect((await store.currentDocument())!.version).toBe(version);
    expect(JSON.stringify(await store.listAudit(50))).not.toContain('x'.repeat(100));
  });
  it('checks live access even for duplicates; defers disabled receipts, scrubs confirmed content', async () => {
    const { commands, source, store } = await setup();
    const src = source('!memory remember secret note');
    await commands.execute(src);
    await store.setChannel('test', {
      teamId: 'T1',
      channelId: 'C1',
      name: 'test',
      isPrivate: false,
      botMember: true,
      enabled: false,
    });
    await expect(commands.execute(src)).rejects.toThrow(/access/);
    expect(await commands.claimReceipt()).toBeNull();
    await store.setChannel('test', {
      teamId: 'T1',
      channelId: 'C1',
      name: 'test',
      isPrivate: false,
      botMember: true,
      enabled: true,
    });
    const receipt = (await commands.claimReceipt())!;
    expect(receipt.reconcile).toBe(false);
    await commands.reportReceipt(receipt.id, receipt.lease, 'delivered', '1792940000.123456');
    expect(await commands.claimReceipt()).toBeNull();
    expect((await store.get('SELECT body FROM channel_command_receipts'))?.body).toBeNull();
    await commands.execute(src);
    expect(await commands.claimReceipt()).toBeNull();
  });
  it('refuses commands while the stored policy does not parse, though the channel is enabled', async () => {
    const { commands, source, store } = await setup();
    const document = (await store.currentDocument())!;
    await store.run(
      'UPDATE config_versions SET compiled_json = ? WHERE version = ?',
      JSON.stringify({
        ...document,
        authorizationPolicy: { ...document.authorizationPolicy, blocked: [] },
      }),
      document.version,
    );
    expect((await store.channel('T1', 'C1'))?.enabled).toBe(true);
    await expect(commands.execute(source('!memory remember note'))).rejects.toThrow(/access/);
  });
  it('reconciles expired posting leases and cascades workspace deletion', async () => {
    const { commands, source, tick, store } = await setup();
    await commands.execute(source('!memory remember note'));
    const first = (await commands.claimReceipt())!;
    tick(61000);
    const retry = (await commands.claimReceipt())!;
    expect(retry.id).toBe(first.id);
    expect(retry.reconcile).toBe(true);
    await expect(
      commands.reportReceipt(first.id, first.lease, 'delivered', '1792940000.123456'),
    ).rejects.toThrow(/lease/);
    await store.deleteInstallation('test', 'T1');
    for (const table of [
      'channel_memory',
      'channel_memory_state',
      'channel_commands',
      'channel_command_aliases',
      'channel_command_receipts',
    ])
      expect((await store.get(`SELECT count(*) AS n FROM ${table}`))?.n).toBe(0);
  });
});
describe('atomic shared configuration', () => {
  it.each(['', ' \t\r\n'])(
    'saves text without a mode and restores inheritance when cleared to %j',
    async (empty) => {
      const { store, commands, open } = await setup();
      await store.setWorkspacePrompt('admin', 'T1', 'Workspace instructions');
      const draft = await open();
      expect(draft.prompt).toBeNull();
      const input = {
        model: null,
        part1: ' Answer in pirate ',
        part2: 'language.\r\n ',
        autoReplies: true,
        newThreads: false,
      };
      const saved = await commands.save(draft.session, 'T1', 'U1', input, Date.now() + 10000);
      expect(saved.changed).toBe(true);
      expect((await open()).prompt).toBe('Answer in pirate language.');
      expect(await commands.save(draft.session, 'T1', 'U1', input, Date.now() + 10000)).toEqual(
        saved,
      );
      await expect(
        commands.save(draft.session, 'T1', 'U1', { ...input, effort: null }, Date.now() + 10000),
      ).rejects.toThrow(/already saved/);
      const clear = await open();
      const cleared = await commands.save(
        clear.session,
        'T1',
        'U1',
        { model: null, part1: empty, part2: '', autoReplies: true, newThreads: false },
        Date.now() + 10000,
      );
      expect(cleared.changed).toBe(true);
      expect((await store.channelSettings('T1', 'C1')).prompt).toBeNull();
      expect(await open()).toMatchObject({ prompt: null });
      await expect(
        commands.save(clear.session, 'T1', 'U1', input, Date.now() + 10000),
      ).rejects.toThrow(/already saved/);
    },
  );
  it('saves a continuation-only prompt and preserves the full boundary-sized text', async () => {
    const { commands, open } = await setup();
    const save = async (part1: string, part2: string) =>
      await commands.save(
        (await open()).session,
        'T1',
        'U1',
        { model: null, part1, part2, autoReplies: true, newThreads: false },
        Date.now() + 10000,
      );
    await save('', 'Continuation only');
    expect((await open()).prompt).toBe('Continuation only');
    const first = 'a'.repeat(2999),
      second = '😀' + 'b'.repeat(999);
    await save(first, second);
    expect((await open()).prompt).toBe(first + second);
  });

  it('commits both settings once and terminally binds a form to the canonical payload', async () => {
    const { store, open, save, commands } = await setup();
    const draft = await open();
    const v = (await store.currentDocument())!.version;
    const saved = await save(draft.session);
    expect(saved).toEqual({ changed: true, configVersion: v + 1 });
    expect(await store.channelSettings('T1', 'C1')).toMatchObject({
      model: 'opus',
      prompt: 'Use TypeScript.',
    });
    expect(await save(draft.session)).toEqual(saved);
    await expect(save(draft.session, 'sonnet')).rejects.toThrow(/already saved/);
    expect(await commands.claimReceipt()).not.toBeNull();
    expect(await commands.claimReceipt()).toBeNull();
  });
  it('rejects stale admin and Slack editors, but workspace defaults do not stale inherit drafts', async () => {
    const { store, open, save } = await setup();
    const first = await open(),
      second = await open();
    const fingerprint = (await store.channelSettings('T1', 'C1')).fingerprint;
    await save(first.session);
    await expect(save(second.session)).rejects.toThrow(/changed/);
    await expect(
      store.setChannelSettings('admin', 'T1', 'C1', fingerprint, { model: 'sonnet' }, [
        'sonnet',
        'opus',
      ]),
    ).rejects.toThrow(/changed/);
    const third = await open();
    await store.setWorkspacePrompt('admin', 'T1', 'Workspace default');
    expect(await save(third.session, 'sonnet')).toMatchObject({ changed: true });
  });
  it('rolls back settings, session and receipt together, including deadline expiry', async () => {
    const { store, commands, open } = await setup();
    const draft = await open();
    const before = await store.channelSettings('T1', 'C1');
    await expect(
      commands.save(
        draft.session,
        'T1',
        'U1',
        {
          model: 'opus',
          part1: 'x'.repeat(3000),
          part2: 'x'.repeat(1001),
          autoReplies: true,
          newThreads: false,
        },
        Date.now() + 10000,
      ),
    ).rejects.toThrow(/4000/);
    expect(await store.channelSettings('T1', 'C1')).toEqual(before);
    await expect(
      commands.save(
        draft.session,
        'T1',
        'U1',
        { model: 'opus', part1: '', part2: '', autoReplies: true, newThreads: false },
        0,
      ),
    ).rejects.toThrow(/deadline/);
    expect(await store.channelSettings('T1', 'C1')).toEqual(before);
  });
  it('consumes no-op saves without a receipt and checks actor, expiry and live authorization', async () => {
    const { commands, open, source, tick } = await setup();
    const grant = (await commands.execute(source('!config'))).grant!;
    await expect(commands.open(grant, 'T1', 'C1', 'U2')).rejects.toThrow(/requester/);
    const draft = await open();
    const input = { model: null, part1: '', part2: '', autoReplies: true, newThreads: false };
    expect(
      (await commands.save(draft.session, 'T1', 'U1', input, Date.now() + 10000)).changed,
    ).toBe(false);
    expect(await commands.claimReceipt()).toBeNull();
    await expect(
      commands.save(draft.session, 'T1', 'U1', { ...input, model: 'opus' }, Date.now() + 10000),
    ).rejects.toThrow(/already saved/);
    tick(61 * 60000);
    await expect(commands.open(grant, 'T1', 'C1', 'U1')).rejects.toThrow(/expired/);
  });
});

it('revalidates enabled delivery and lease ownership immediately before posting', async () => {
  const { store, commands, source } = await setup();
  await commands.execute(source('!help'));
  const receipt = (await commands.claimReceipt())!;
  expect(await commands.authorizeReceipt(receipt.id, receipt.lease)).toEqual({ ok: true });
  expect(await commands.authorizeReceipt(receipt.id, 'stale')).toEqual({ ok: false });
  await store.setChannel('test', {
    teamId: 'T1',
    channelId: 'C1',
    name: 'test',
    isPrivate: false,
    botMember: true,
    enabled: false,
  });
  expect(await commands.authorizeReceipt(receipt.id, receipt.lease)).toEqual({ ok: false });
  await store.setChannel('test', {
    teamId: 'T1',
    channelId: 'C1',
    name: 'test',
    isPrivate: false,
    botMember: true,
    enabled: true,
  });
  expect(await commands.authorizeReceipt(receipt.id, receipt.lease)).toEqual({ ok: true });
});

it('retains memory tombstones, aliases and settings sessions after reopening the SQLite store', async () => {
  const dbPath = join(mkdtempSync(join(tmpdir(), 'channel-commands-store-')), 'admin.sqlite');
  const { store, commands, source, open } = await setup(dbPath);
  const add = source('!memory remember retained');
  const outcome = await commands.execute(add);
  await commands.execute(source('!memory delete #1'));
  const draft = await open();
  await store.close();
  stores.splice(stores.indexOf(store), 1);
  const reopened = await AdminStore.open({ path: dbPath }, Buffer.alloc(32, 7));
  stores.push(reopened);
  const recovered = new ChannelCommands(reopened, () => ['sonnet', 'opus']);
  expect(await recovered.execute({ ...add, eventId: 'reopened-alias' })).toEqual(outcome);
  expect((await recovered.snapshot('T1', 'C1')).entries).toEqual([]);
  await recovered.execute(source('!memory remember fresh'));
  expect((await recovered.snapshot('T1', 'C1')).entries[0]?.id).toBe(2);
  expect(
    (
      await recovered.save(
        draft.session,
        'T1',
        'U1',
        { model: 'opus', part1: '', part2: '', autoReplies: true, newThreads: false },
        Date.now() + 1800,
      )
    ).changed,
  ).toBe(true);
});
it('rechecks access on invocation, open and save, and invalidates editors across re-pairing', async () => {
  const { store, commands, source, open, save } = await setup();
  const src = source('!config');
  const grant = (await commands.execute(src)).grant!;
  const draft = await open();
  await store.setChannel('test', {
    teamId: 'T1',
    channelId: 'C1',
    name: 'test',
    isPrivate: false,
    botMember: true,
    enabled: false,
  });
  await expect(commands.execute(src)).rejects.toThrow(/access/);
  await expect(commands.open(grant, 'T1', 'C1', 'U1')).rejects.toThrow(/access/);
  await expect(save(draft.session)).rejects.toThrow(/access/);
  await store.setChannel('test', {
    teamId: 'T1',
    channelId: 'C1',
    name: 'test',
    isPrivate: false,
    botMember: true,
    enabled: true,
  });
  // A later installation epoch models the durable OAuth re-pair transaction.
  await store.run('UPDATE installations SET installed_at=installed_at+10000 WHERE team_id=?', 'T1');
  await expect(commands.open(grant, 'T1', 'C1', 'U1')).rejects.toThrow(/expired/);
  await expect(save(draft.session)).rejects.toThrow(/expired/);
  await expect(commands.execute(source('!memory remember old'))).rejects.toThrow(/predates/);
  // Already committed commands still deduplicate across the installation epoch.
  expect((await commands.execute(src)).grant).toBe(grant);
});

it('names the person of a changed note and nobody in a refusal', async () => {
  const { commands, source, store } = await setup();
  const receipt = async (text: string, parts = 1) => {
    await commands.execute(source(text));
    const claimed = [];
    for (let part = 0; part < parts; part++) {
      const { id, lease, body, actor } = (await commands.claimReceipt())!;
      await commands.reportReceipt(id, lease, 'delivered', '1792940000.123456');
      claimed.push(actor === undefined ? [body] : [body, actor]);
    }
    return claimed;
  };
  expect(await receipt('!memory remember <@U2> owns it')).toEqual([
    ['saved note #1 (revision 1).\n<@U2> owns it', 'U1'],
  ]);
  expect(await receipt('!memory replace #1 <@U3> owns it')).toEqual([
    ['replaced note #1 (revision 2).\n<@U3> owns it', 'U1'],
  ]);
  expect(await receipt('!memory replace #1 <@U3> owns it')).toEqual([
    ['Note #1 unchanged (revision 2).'],
  ]);
  expect(await receipt('!memory delete #7')).toEqual([['No active note #7.']]);
  expect(await receipt(`!memory remember ${'x'.repeat(1001)}`)).toEqual([
    [expect.stringContaining('A note must contain')],
  ]);
  expect(await receipt('!memory delete #1')).toEqual([
    [expect.stringMatching(/^deleted note #1 /), 'U1'],
  ]);
  expect((await store.get('SELECT count(*) AS n FROM channel_command_receipt_tables'))?.n).toBe(0);
});

it('keeps an editor that is no Slack user as plain text in the list', async () => {
  const { commands, source, store } = await setup();
  await commands.execute(source('!memory remember note'));
  const { id, lease } = (await commands.claimReceipt())!;
  await commands.reportReceipt(id, lease, 'delivered', '1792940000.123456');
  await store.run(
    `UPDATE channel_memory SET entry_json=REPLACE(entry_json,'"editor":"U1"','"editor":"operator"')`,
  );
  await commands.execute(source('!memory list'));
  expect((await commands.claimReceipt())!.table!.rows).toEqual([
    ['#1', 'note', expect.stringMatching(/ UTC\noperator$/)],
  ]);
});

it('lists literal notes in bounded durable tables, reuses snapshot parts and scrubs delivered cells', async () => {
  const { commands, source, store, tick } = await setup();
  const finish = async () => {
    let receipt;
    while ((receipt = await commands.claimReceipt()))
      await commands.reportReceipt(receipt.id, receipt.lease, 'delivered', '1792940000.123456');
  };
  for (let n = 0; n < 10; n++)
    await commands.execute(source('!memory remember ' + '<!channel>\n'.padEnd(1000, 'x')));
  await finish();
  const src = source('!memory list');
  await commands.execute(src);
  const first = (await commands.claimReceipt())!;
  expect(first.table!.rows[0]).toEqual([
    '#1',
    '<!channel>\n'.padEnd(1000, 'x'),
    expect.stringMatching(/ UTC$/),
    'U1',
  ]);
  expect(first.body).toContain('part 1/2');
  expect(first.table!.rows.flat().join('').length).toBeLessThan(9000);
  tick(61000);
  const retry = (await commands.claimReceipt())!;
  expect(retry.table).toEqual(first.table);
  expect(first.body).toContain('Listed ');
  expect(retry.body).toBe(first.body);
  await commands.reportReceipt(retry.id, retry.lease, 'delivered', '1792940000.123456');
  const second = (await commands.claimReceipt())!;
  expect(second.body).toContain('part 2/2');
  expect(first.table!.rows.length + second.table!.rows.length).toBe(10);
  await commands.reportReceipt(second.id, second.lease, 'delivered', '1792940000.123457');
  expect((await store.get('SELECT count(*) AS n FROM channel_command_receipt_tables'))?.n).toBe(0);
  await commands.execute(src);
  expect(await commands.claimReceipt()).toBeNull();
});

describe('automatic thread replies setting', () => {
  it('defaults on, saves off explicitly, keeps it across other edits and compiles it', async () => {
    const { store, commands, open, tick } = await setup();
    expect((await open()).autoReplies).toBe(true);
    expect((await store.currentDocument())?.toolAssignments[0]?.autoReplies ?? true).toBe(true);
    const session = (await open()).session;
    const saved = await commands.save(
      session,
      'T1',
      'U1',
      { model: null, part1: '', part2: '', autoReplies: false, newThreads: false },
      Date.now() + 1800 + 1000,
    );
    expect(saved.changed).toBe(true);
    expect((await store.channelSettings('T1', 'C1')).autoReplies).toBe(false);
    expect((await store.currentDocument())?.toolAssignments[0]).toMatchObject({
      channelId: 'C1',
      autoReplies: false,
    });
    // A later edit of another field keeps the saved choice.
    tick(1000);
    const next = await open();
    expect(next.autoReplies).toBe(false);
    await commands.save(
      next.session,
      'T1',
      'U1',
      { model: 'opus', part1: '', part2: '', autoReplies: false, newThreads: false },
      Date.now() + 1800 + 2000,
    );
    expect((await store.channelSettings('T1', 'C1')).autoReplies).toBe(false);
    // The public receipt names the setting.
    const receipt = await commands.claimReceipt();
    expect(receipt?.body).toContain('When I answer: mentions');
    // Turning it back on stores the explicit choice.
    tick(1000);
    const again = await open();
    await commands.save(
      again.session,
      'T1',
      'U1',
      { model: 'opus', part1: '', part2: '', autoReplies: true, newThreads: false },
      Date.now() + 1800 + 3000,
    );
    expect((await store.channelSettings('T1', 'C1')).autoReplies).toBe(true);
    expect(await store.listReplySettings()).toEqual([
      { teamId: 'T1', channelId: 'C1', autoReplies: true },
    ]);
  });

  it('refuses a value that is not a boolean', async () => {
    const { commands, open } = await setup();
    const session = (await open()).session;
    await expect(
      commands.save(
        session,
        'T1',
        'U1',
        { model: null, part1: '', part2: '', autoReplies: 'yes', newThreads: false },
        Date.now() + 1800 + 1000,
      ),
    ).rejects.toThrow(/Automatic thread replies/);
  });
});

describe('answer new threads setting', () => {
  it('defaults off, saves on, compiles it, audits it and turns it off again', async () => {
    const { store, commands, open, tick } = await setup();
    expect((await open()).newThreads).toBe(false);
    expect((await store.currentDocument())?.toolAssignments[0]?.newThreads ?? false).toBe(false);
    const saved = await commands.save(
      (await open()).session,
      'T1',
      'U1',
      { model: null, part1: '', part2: '', autoReplies: true, newThreads: true },
      Date.now() + 1800 + 1000,
    );
    expect(saved.changed).toBe(true);
    expect((await store.currentDocument())?.toolAssignments[0]).toMatchObject({
      channelId: 'C1',
      newThreads: true,
    });
    expect((await commands.claimReceipt())?.body).toContain(
      'When I answer: mentions, follow-ups and new top-level messages',
    );
    expect(
      (await store.all("SELECT detail_json FROM audit WHERE action = 'channel.newThreads'")).length,
    ).toBe(1);
    tick(1000);
    const next = await open();
    expect(next.newThreads).toBe(true);
    await commands.save(
      next.session,
      'T1',
      'U1',
      { model: null, part1: '', part2: '', autoReplies: true, newThreads: false },
      Date.now() + 1800 + 2000,
    );
    expect(await store.listNewThreadChannels()).toEqual([]);
    expect((await store.currentDocument())?.toolAssignments[0]?.newThreads).toBe(false);
  });

  it('refuses a value that is not a boolean', async () => {
    const { commands, open } = await setup();
    await expect(
      commands.save(
        (await open()).session,
        'T1',
        'U1',
        { model: null, part1: '', part2: '', autoReplies: true, newThreads: 'yes' },
        Date.now() + 1800 + 1000,
      ),
    ).rejects.toThrow(/Answer new threads/);
  });
});

describe('written feedback', () => {
  // The fake clock moves forward by hours in these tests.
  const deadline = () => Date.now() + 24 * 3600000;
  it('classifies !feedback alone and with a literal draft', () => {
    expect(classifyChannelCommand('<@UBOT> !feedback', 'UBOT')).toEqual({
      kind: 'feedback',
      text: '',
    });
    expect(classifyChannelCommand('<@UBOT> !FEEDBACK   \n ', 'UBOT')).toEqual({
      kind: 'feedback',
      text: '',
    });
    expect(classifyChannelCommand('<@UBOT> !feedback  two\nlines ', 'UBOT')).toEqual({
      kind: 'feedback',
      text: ' two\nlines ',
    });
    expect(classifyChannelCommand('<@UBOT> !feedbackfoo', 'UBOT')).toEqual({ kind: 'invalid' });
    expect(isThreadCommand(classifyChannelCommand('<@UBOT> !feedback x', 'UBOT'))).toBe(false);
  });
  it('grants a private form, stores one report and keeps no receipt', async () => {
    const { store, commands, source } = await setup();
    const src = {
      ...source('!feedback the summary skipped the pinned thread'),
      threadTs: '1767225600.000100',
    };
    const outcome = await commands.execute(src);
    expect(outcome.kind).toBe('feedback');
    expect(await commands.claimReceipt()).toBeNull();
    // A redelivered event returns the same grant.
    expect((await commands.execute(src)).grant).toBe(outcome.grant);
    expect(await commands.feedbackChannel(outcome.grant!, 'T1', 'U1')).toBe('C1');
    expect(await commands.feedbackChannel(outcome.grant!, 'T1', 'U2')).toBeNull();
    const draft = await commands.feedbackOpen(outcome.grant!, 'T1', 'C1', 'U1');
    expect(draft).toEqual({
      grant: outcome.grant,
      draft: 'the summary skipped the pinned thread',
    });
    expect(
      await commands.feedbackReport(
        outcome.grant!,
        'T1',
        'U1',
        'line one\r\nline two\rthree',
        deadline(),
      ),
    ).toEqual({ channelId: 'C1', threadTs: '1767225600.000100' });
    const reports = await store.feedbackReports();
    expect(reports).toEqual([
      expect.objectContaining({
        teamId: 'T1',
        channelId: 'C1',
        channelName: 'test',
        threadTs: '1767225600.000100',
        userId: 'U1',
        text: 'line one\nline two\nthree',
      }),
    ]);
    await expect(
      commands.feedbackReport(outcome.grant!, 'T1', 'U1', 'again', deadline()),
    ).rejects.toThrow(/already sent/);
    await expect(commands.feedbackOpen(outcome.grant!, 'T1', 'C1', 'U1')).rejects.toThrow(
      /expired/,
    );
    expect(await store.feedbackReports()).toHaveLength(1);
  });
  it('stores one report for a concurrent double submit', async () => {
    const { store, commands, source } = await setup();
    const { grant } = await commands.execute(source('!feedback'));
    const results = await Promise.allSettled([
      commands.feedbackReport(grant!, 'T1', 'U1', 'once', deadline()),
      commands.feedbackReport(grant!, 'T1', 'U1', 'once', deadline()),
    ]);
    expect(results.map((r) => r.status).sort()).toEqual(['fulfilled', 'rejected']);
    expect(await store.feedbackReports()).toHaveLength(1);
  });
  it('stores no thread for a top-level command', async () => {
    const { store, commands, source } = await setup();
    const { grant } = await commands.execute(source('!feedback'));
    expect((await commands.feedbackOpen(grant!, 'T1', 'C1', 'U1')).draft).toBe('');
    expect(await commands.feedbackReport(grant!, 'T1', 'U1', 'top level', deadline())).toEqual({
      channelId: 'C1',
      threadTs: null,
    });
    expect((await store.feedbackReports())[0]!.threadTs).toBeNull();
  });
  it('refuses empty, oversized and control-character text and keeps the grant usable', async () => {
    const { store, commands, source } = await setup();
    const { grant } = await commands.execute(source('!feedback'));
    for (const [text, error] of [
      ['', /Write your feedback/],
      [' \n\t ', /Write your feedback/],
      ['x'.repeat(3001), /at most 3000/],
      ['nul\u0000here', /control characters/],
      ['bell\u0007', /control characters/],
      ['lone \ud83d surrogate', /control characters/],
      [42, /Write your feedback/],
    ] as const)
      await expect(commands.feedbackReport(grant!, 'T1', 'U1', text, deadline())).rejects.toThrow(
        error,
      );
    expect(await store.feedbackReports()).toEqual([]);
    await commands.feedbackReport(grant!, 'T1', 'U1', 'tab\tand\nnewline ok', deadline());
    expect((await store.feedbackReports())[0]!.text).toBe('tab\tand\nnewline ok');
  });
  it('deletes the draft once sent and prunes expired drafts', async () => {
    const { store, commands, source } = await setup();
    const sent = (await commands.execute(source('!feedback private draft'))).grant!;
    await commands.feedbackReport(sent, 'T1', 'U1', 'sent text', deadline());
    expect(await store.get('SELECT draft FROM feedback_grants WHERE grant_id=?', sent)).toEqual({
      draft: '',
    });
    const unsent = (await commands.execute(source('!feedback never sent'))).grant!;
    const row = await store.get('SELECT expires_at FROM feedback_grants WHERE grant_id=?', unsent);
    const expiry = Number(row!.expires_at);
    await store.pruneFeedbackGrants(expiry - 1);
    expect(await store.get('SELECT draft FROM feedback_grants WHERE grant_id=?', unsent)).toEqual({
      draft: 'never sent',
    });
    await store.pruneFeedbackGrants(expiry);
    expect(await store.all('SELECT grant_id FROM feedback_grants')).toEqual([]);
    expect((await store.feedbackReports()).map((r) => r.text)).toEqual(['sent text']);
  });
  it('refuses another requester, another channel, an expired grant and a re-pair', async () => {
    const { store, commands, source, tick } = await setup();
    const { grant } = await commands.execute(source('!feedback x'));
    await expect(commands.feedbackOpen(grant!, 'T1', 'C1', 'U2')).rejects.toThrow(/expired/);
    // C2 is enabled, so the grant's own channel check refuses, not channel access.
    await store.setChannel('test', {
      teamId: 'T1',
      channelId: 'C2',
      name: 'other',
      isPrivate: false,
      botMember: true,
      enabled: true,
    });
    await expect(commands.feedbackOpen(grant!, 'T1', 'C2', 'U1')).rejects.toThrow(/expired/);
    await store.saveInstallation('test', {
      teamId: 'T2',
      teamName: 'Other team',
      botUserId: 'UBOT2',
      botId: 'B2',
      botToken: 'xoxb-fake-2',
      scopes: '',
    });
    await store.setChannel('test', {
      teamId: 'T2',
      channelId: 'C1',
      name: 'test',
      isPrivate: false,
      botMember: true,
      enabled: true,
    });
    await expect(commands.feedbackOpen(grant!, 'T2', 'C1', 'U1')).rejects.toThrow(/expired/);
    expect(await commands.feedbackChannel(grant!, 'T2', 'U1')).toBeNull();
    await expect(commands.feedbackReport(grant!, 'T2', 'U1', 'x', deadline())).rejects.toThrow(
      /Invalid feedback form/,
    );
    await expect(commands.feedbackOpen('not-a-grant', 'T1', 'C1', 'U1')).rejects.toThrow(/expired/);
    await expect(commands.feedbackReport(grant!, 'T1', 'U2', 'x', deadline())).rejects.toThrow(
      /Invalid feedback form/,
    );
    // Opened: valid for an hour from the click, not 15 minutes from the command.
    tick(14 * 60000);
    await commands.feedbackOpen(grant!, 'T1', 'C1', 'U1');
    tick(30 * 60000);
    await commands.feedbackReport(grant!, 'T1', 'U1', 'still open', deadline());
    // An opened form expires an hour after the click. After its first 15
    // minutes the button opens no form, so clicks cannot extend the grant.
    const opened = (await commands.execute(source('!feedback opened'))).grant!;
    await commands.feedbackOpen(opened, 'T1', 'C1', 'U1');
    tick(20 * 60000);
    await expect(commands.feedbackOpen(opened, 'T1', 'C1', 'U1')).rejects.toThrow(/expired/);
    tick(41 * 60000);
    await expect(commands.feedbackReport(opened, 'T1', 'U1', 'x', deadline())).rejects.toThrow(
      /expired/,
    );
    const late = (await commands.execute(source('!feedback late'))).grant!;
    tick(16 * 60000);
    await expect(commands.feedbackOpen(late, 'T1', 'C1', 'U1')).rejects.toThrow(/expired/);
    await expect(commands.feedbackReport(late, 'T1', 'U1', 'x', deadline())).rejects.toThrow(
      /expired/,
    );
    const repaired = (await commands.execute(source('!feedback before re-pair'))).grant!;
    await store.run(
      'UPDATE installations SET installed_at=installed_at+10000 WHERE team_id=?',
      'T1',
    );
    await expect(commands.feedbackOpen(repaired, 'T1', 'C1', 'U1')).rejects.toThrow(/expired/);
    await expect(commands.feedbackReport(repaired, 'T1', 'U1', 'x', deadline())).rejects.toThrow(
      /expired/,
    );
    expect((await store.feedbackReports()).map((r) => r.text)).toEqual(['still open']);
  });
  it('rechecks channel access and stores nothing after the deadline', async () => {
    const { store, commands, source } = await setup();
    const { grant } = await commands.execute(source('!feedback x'));
    await expect(
      commands.feedbackReport(grant!, 'T1', 'U1', 'too late', Date.now() - 1),
    ).rejects.toThrow(/took too long/);
    await store.setChannel('test', {
      teamId: 'T1',
      channelId: 'C1',
      name: 'test',
      isPrivate: false,
      botMember: true,
      enabled: false,
    });
    await expect(commands.feedbackOpen(grant!, 'T1', 'C1', 'U1')).rejects.toThrow(/access/);
    await expect(commands.feedbackReport(grant!, 'T1', 'U1', 'x', deadline())).rejects.toThrow(
      /access/,
    );
    expect(await store.feedbackReports()).toEqual([]);
  });
  it('keeps reports when the channel is deleted, drops them with the workspace, and audits a delete', async () => {
    const { store, commands, source } = await setup();
    const sent = (await commands.execute(source('!feedback a'))).grant!;
    await commands.feedbackReport(sent, 'T1', 'U1', 'kept', deadline());
    const pending = (await commands.execute(source('!feedback b'))).grant!;
    await store.deleteChannel('test', 'T1', 'C1');
    expect(
      await store.get('SELECT * FROM feedback_grants WHERE grant_id=?', pending),
    ).toBeUndefined();
    const [report] = await store.feedbackReports();
    expect(report).toEqual(expect.objectContaining({ text: 'kept', channelName: null }));
    expect(await store.deleteFeedbackReport('alice', '00000000-0000-4000-8000-000000000000')).toBe(
      false,
    );
    expect(await store.deleteFeedbackReport('alice', report!.id)).toBe(true);
    const audit = (await store.listAudit(10)).find((row) => row.action === 'feedback.delete');
    expect(audit).toEqual(expect.objectContaining({ actor: 'alice', target: report!.id }));
    expect(JSON.stringify(audit)).not.toContain('kept');
    await commands.feedbackReport(
      (await (async () => {
        await store.setChannel('test', {
          teamId: 'T1',
          channelId: 'C1',
          name: 'test',
          isPrivate: false,
          botMember: true,
          enabled: true,
        });
        return (await commands.execute(source('!feedback c'))).grant!;
      })())!,
      'T1',
      'U1',
      'gone with the workspace',
      deadline(),
    );
    await store.deleteInstallation('test', 'T1');
    expect(await store.feedbackReports()).toEqual([]);
  });
});
