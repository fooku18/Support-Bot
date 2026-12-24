/** Persistent command state lives beside configuration, outside runtime purge stores. */
import { createHash, randomUUID } from 'node:crypto';
import { AdminStore, StoreError } from './store.js';
import { TOOL_HELP_EXAMPLES, TOOL_KINDS, TOOL_KIND_TITLES } from './generated/tool-kinds.js';
import { MODEL_EFFORTS } from './generated/model-catalog.js';
import {
  evaluateAuthorization,
  parseAuthorizationPolicy,
} from './generated/authorization-policy.js';
import { normalizeChannelPrompt, ChannelPromptError } from './prompts.js';
import {
  CHANNEL_COMMAND_HELP,
  renderChannelMemory,
  classifyChannelCommand,
  isThreadCommand,
  type ChannelMemorySnapshot,
  type MemoryEntry,
  type CommandReceiptHelp,
  CROSS_POST_HELP,
  type CommandReceiptTable,
} from './generated/channel-commands.js';

type Row = Record<string, string | number | null>;
export interface CommandSource {
  teamId: string;
  channelId: string;
  userId: string;
  messageTs: string;
  threadTs?: string;
  eventId?: string;
  text: string;
}
export interface CommandOutcome {
  id: string;
  kind: 'receipt' | 'configure' | 'feedback';
  grant?: string;
}
/** The draft a Send feedback click opens; the grant ID travels in the modal. */
export interface FeedbackDraft {
  grant: string;
  draft: string;
}
/** Where the private thanks for a stored report goes. */
export interface FeedbackReceipt {
  channelId: string;
  threadTs: string | null;
}
/** Slack's plain-text input limit, and the stored report's. */
export const FEEDBACK_MAX_CHARS = 3000;
export const FEEDBACK_EXPIRED = 'This feedback entry expired; send `!feedback` again.';
export interface SettingsDraft {
  session: string;
  channelName: string | null;
  model: string | null;
  effort: string | null;
  prompt: string | null;
  /** "Automatic thread replies" (default on). */
  autoReplies: boolean;
  newThreads: boolean;
  keys: readonly string[];
  labels: Readonly<Record<string, string>>;
  efforts: readonly string[];
  /** What Inherit runs: the workspace choice, else the deployment default. */
  inheritedModel: string | null;
  inheritedEffort: string | null;
  /**
   * The coding model, only where the channel can change code (a GitLab tool is
   * assigned): `split` when the channel has different planning and coding models.
   */
  coding?:
    | { kind: 'one'; value: string | null; inherited: string | null }
    | { kind: 'split'; planning: string | null; coding: string | null };
}
/** The private reply to `!config`: what the channel is set to, read live. */
export interface SettingsSummary {
  text: string;
  warning: string | null;
  settingsUrl: string | null;
}
/** The catalog's display labels and the deployment default model. */
export interface ModelCatalogView {
  defaultKey: string | null;
  labels: Readonly<Record<string, string>>;
}
/** What a receipt shows besides its text, stored beside it as a list's table is. */
type ReceiptShown = { help: CommandReceiptHelp } | { actor: string };
export interface Receipt {
  id: string;
  teamId: string;
  channelId: string;
  threadTs: string;
  body: string;
  table?: CommandReceiptTable;
  help?: CommandReceiptHelp;
  /** Slack user ID of the person who made the change; the body continues the sentence. */
  actor?: string;
  reconcile: boolean;
  lease: string;
  committedAt: number;
}
export const FULL_MEMBERS_ONLY =
  'Only full members of this workspace can change my settings and memory here. Mention me with your question as usual.';
/** Whether `text` is a command that changes channel settings or memory. */
export function changesChannel(text: unknown, botUserId: string): boolean {
  const kind = typeof text === 'string' ? classifyChannelCommand(text, botUserId)?.kind : undefined;
  return kind === 'configure' || kind === 'remember' || kind === 'replace' || kind === 'delete';
}
export function channelToolsUrl(publicUrl: string, team: string, channel: string): string {
  return `${publicUrl}/workspaces/${team}/channels/${channel}/tools`;
}
function listed(items: string[]): string {
  return items.length < 2
    ? items.join('')
    : `${items.slice(0, -1).join(', ')} and ${items[items.length - 1]}`;
}
function instructionsChange(before: string | null, after: string | null): string | null {
  if (before === after) return null;
  if (after === null) return 'removed';
  return `${before === null ? 'set' : 'edited'} (${after.length.toLocaleString('en-US')} characters)`;
}
const HELP_COMMANDS =
  'Commands: !config (channel settings), !feedback, !memory (channel notes); in a thread: !mute, !unmute, !restart, !fork <prompt>.';
const hash = (value: string): string => createHash('sha256').update(value).digest('hex');
const slackTs = /^\d{10,16}\.\d{1,6}$/;
const SLACK_USER = /^[UW][A-Z0-9]+$/;
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
// eslint-disable-next-line no-control-regex
const CONTROL = /[\u0000-\u0008\u000b-\u001f\u007f-\u009f]/;
const LONE_SURROGATE = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;
function required(value: unknown, pattern: RegExp, name: string): string {
  if (typeof value !== 'string' || !pattern.test(value)) throw new StoreError(`Invalid ${name}`);
  return value;
}

export class ChannelCommands {
  constructor(
    private readonly store: AdminStore,
    private readonly models: () => readonly string[] | null,
    private readonly now = Date.now,
    private readonly publicUrl = '',
    private readonly catalog: () => ModelCatalogView = () => ({ defaultKey: null, labels: {} }),
  ) {}
  private label(key: string | null): string {
    const { defaultKey, labels } = this.catalog();
    const effective = key ?? defaultKey;
    return effective === null ? 'the default model' : (labels[effective] ?? effective);
  }
  /** The `!config` reply's sentence and warning, from the compiled document. */
  async summary(team: string, channel: string): Promise<SettingsSummary> {
    const row = (await this.store.currentDocument())?.toolAssignments.find(
      (a) => a.teamId === team && a.channelId === channel,
    );
    const settingsUrl = this.publicUrl
      ? `${this.publicUrl}/workspaces/${team}/channels/${channel}/settings`
      : null;
    if (!row) return { text: 'This channel has no settings yet.', warning: null, settingsUrl };
    const when = listed([
      'mentions',
      ...(row.autoReplies ? ['follow-ups'] : []),
      ...(row.newThreads ? ['new top-level messages'] : []),
    ]);
    const servers = row.mcpServers ?? [];
    const count = row.tools.length + servers.length;
    const tools = count === 0 ? 'no tools' : count === 1 ? '1 tool' : `${count} tools`;
    const effort = row.effort === null ? '' : ` at ${row.effort} effort`;
    const coding = row.codingModelKey ?? row.planningModelKey ?? null;
    const code =
      row.tools.some((tool) => tool.kind === 'gitlab') && coding !== null && coding !== row.modelKey
        ? `, with ${this.label(coding)} for code changes`
        : '';
    const instructions =
      row.systemPrompt !== null
        ? "this channel's own instructions"
        : row.workspacePrompt !== null
          ? 'the workspace instructions'
          : null;
    const where = row.channelName === null ? 'Here' : `In #${row.channelName}`;
    const text = `${where} I answer ${when}. I use ${tools} and ${this.label(row.modelKey)}${effort}${code}${
      instructions === null ? '.' : `, and follow ${instructions}.`
    }`;
    const broken = [
      ...row.tools.filter((tool) => !tool.ready).map((tool) => TOOL_KIND_TITLES[tool.kind]),
      ...servers.filter((server) => !server.ready).map((server) => server.label),
    ];
    const warning =
      broken.length === 0
        ? null
        : `${broken.length === 1 ? '1 tool is' : `${broken.length} tools are`} not working: ${broken.join(', ')}`;
    return { text, warning, settingsUrl };
  }
  private async get(sql: string, ...params: Array<string | number>): Promise<Row | undefined> {
    return (await this.store.get(sql, ...params)) as Row | undefined;
  }
  private async rows(sql: string, ...params: Array<string | number>): Promise<Row[]> {
    return (await this.store.all(sql, ...params)) as Row[];
  }
  async sessionChannel(session: string, team: string, actor: string): Promise<string | null> {
    const row = await this.get(
      'SELECT channel_id FROM channel_config_sessions WHERE id=? AND team_id=? AND actor=? AND expires_at>?',
      session,
      team,
      actor,
      Date.now(),
    );
    return row ? String(row.channel_id) : null;
  }
  private async authorize(team: string, channel: string, actor: string): Promise<number> {
    required(team, /^T[A-Z0-9]+$/, 'workspace');
    required(channel, /^[CG][A-Z0-9]+$/, 'channel');
    required(actor, SLACK_USER, 'actor');
    const installation = await this.store.installation(team);
    const document = await this.store.currentDocument();
    let allowed = false;
    if (document) {
      try {
        allowed = evaluateAuthorization(
          parseAuthorizationPolicy(JSON.stringify(document.authorizationPolicy)),
          {
            workspace: team,
            channel,
            action: 'task.start',
          },
        ).allowed;
      } catch {
        /* An invalid persisted document never grants command access. */
      }
    }
    if (
      !installation ||
      !(await this.store.channel(team, channel))?.enabled ||
      !allowed ||
      installation.installedAt === null
    )
      throw new StoreError('You do not currently have access to channel commands.', 403);
    return installation.installedAt;
  }
  private async enabled(team: string, channel: string): Promise<boolean> {
    return (await this.store.channel(team, channel))?.enabled === true;
  }
  async snapshot(team: string, channel: string): Promise<ChannelMemorySnapshot> {
    return await this.store.transaction(async () => {
      if (!(await this.enabled(team, channel)))
        throw new StoreError('Channel memory is unavailable for this channel.', 403);
      return await this.readSnapshot(team, channel);
    });
  }
  private async readSnapshot(team: string, channel: string): Promise<ChannelMemorySnapshot> {
    const entries = (
      await this.rows(
        'SELECT entry_json FROM channel_memory WHERE team_id=? AND channel_id=? ORDER BY id',
        team,
        channel,
      )
    ).map((r) => JSON.parse(String(r.entry_json)) as MemoryEntry);
    const rendered = renderChannelMemory(entries);
    const revision = Number(
      (
        await this.get(
          'SELECT revision FROM channel_memory_state WHERE team_id=? AND channel_id=?',
          team,
          channel,
        )
      )?.revision ?? 0,
    );
    return { entries, revision, rendered, hash: hash(rendered) };
  }
  private async receipts(
    id: string,
    team: string,
    channel: string,
    thread: string,
    body: string,
    shown?: ReceiptShown,
  ): Promise<void> {
    // Plain text blocks prevent note content from creating mentions, links or formatting.
    const points = Array.from(body);
    for (let offset = 0, part = 0; offset < points.length; part++) {
      let text = '';
      while (offset < points.length && text.length + points[offset]!.length <= 2800)
        text += points[offset++];
      await this.store.run(
        'INSERT INTO channel_command_receipts(id,team_id,channel_id,thread_ts,body,committed_at) VALUES(?,?,?,?,?,?)',
        `${id}:${part}`,
        team,
        channel,
        thread,
        text,
        this.now(),
      );
    }
    if (shown)
      await this.store.run(
        'INSERT INTO channel_command_receipt_tables VALUES(?,?)',
        `${id}:0`,
        JSON.stringify(shown),
      );
  }
  private async listReceipts(
    id: string,
    team: string,
    channel: string,
    thread: string,
    snapshot: ChannelMemorySnapshot,
    page: number,
    pages: number,
  ): Promise<void> {
    const rows = snapshot.entries
      .slice((page - 1) * 10, page * 10)
      .map((entry): CommandReceiptTable['rows'][number] => {
        const confirmed = `${new Date(entry.lastConfirmedAt).toISOString().slice(0, 16).replace('T', ' ')} UTC`;
        return SLACK_USER.test(entry.editor)
          ? [`#${entry.id}`, entry.text, confirmed, entry.editor]
          : [
              `#${entry.id}`,
              entry.text,
              `${confirmed}\n${Array.from(entry.editor).slice(0, 80).join('')}`,
            ];
      });
    // Slack allows 10,000 characters across table cells. Keep headroom for headers,
    // never split a note, and persist each part's immutable presentation for retries.
    const parts: CommandReceiptTable[] = [];
    let current: CommandReceiptTable = { rows: [] };
    let chars = 0;
    for (const row of rows) {
      const size = row.reduce((sum, cell) => sum + (cell?.length ?? 0), 0);
      if (chars + size > 8500 && current.rows.length) {
        parts.push(current);
        current = { rows: [] };
        chars = 0;
      }
      current.rows.push(row);
      chars += size;
    }
    if (current.rows.length || !parts.length) parts.push(current);
    for (const [part, table] of parts.entries()) {
      const receiptId = `${id}:${part}`;
      const body =
        `Channel memory · revision ${snapshot.revision} · page ${page}/${pages}` +
        (parts.length > 1 ? ` · part ${part + 1}/${parts.length}` : '') +
        `\nListed ${new Date(this.now()).toISOString().slice(0, 16).replace('T', ' ')} UTC` +
        (rows.length ? '' : '\nNo saved notes.');
      await this.store.run(
        'INSERT INTO channel_command_receipts(id,team_id,channel_id,thread_ts,body,committed_at) VALUES(?,?,?,?,?,?)',
        receiptId,
        team,
        channel,
        thread,
        body,
        this.now(),
      );
      await this.store.run(
        'INSERT INTO channel_command_receipt_tables VALUES(?,?)',
        receiptId,
        JSON.stringify(table),
      );
    }
  }
  /** The remote MCP servers of the workspace that are not assigned to the channel. */
  private async serversOffHere(
    team: string,
    channel: string,
  ): Promise<CommandReceiptHelp['offHere']> {
    if (!(await this.store.mcp.enabled())) return undefined;
    const assigned = new Set(await this.store.mcp.assignments(team, channel));
    const off = (await this.store.mcp.list(team))
      .filter((server) => !assigned.has(server.id))
      .sort((a, b) => a.label.localeCompare(b.label));
    if (!off.length) return undefined;
    const labels = (open: boolean) =>
      off.filter((server) => server.membersCanAssign === open).map((server) => server.label);
    return { open: labels(true), adminOnly: labels(false) };
  }
  async execute(source: CommandSource): Promise<CommandOutcome> {
    return await this.store.transaction(async () => {
      const { teamId: team, channelId: channel, userId: actor } = source;
      const epoch = await this.authorize(team, channel, actor);
      required(source.messageTs, slackTs, 'message timestamp');
      const thread =
        source.threadTs === undefined
          ? source.messageTs
          : required(source.threadTs, slackTs, 'thread timestamp');
      if (typeof source.text !== 'string' || source.text.length > 16000)
        throw new StoreError('Invalid command text');
      const aliases = [`message:${channel}:${source.messageTs}`];
      if (source.eventId !== undefined)
        aliases.push(`event:${required(source.eventId, /^[A-Za-z0-9_-]{1,128}$/, 'event ID')}`);
      const existing = (
        await Promise.all(
          aliases.map((alias) =>
            this.get(
              'SELECT c.* FROM channel_command_aliases a JOIN channel_commands c ON c.id=a.command_id WHERE a.team_id=? AND a.alias=?',
              team,
              alias,
            ),
          ),
        )
      ).filter((r): r is Row => r !== undefined);
      if (existing.length) {
        const row = existing[0]!;
        if (
          existing.some((r) => r.id !== row.id) ||
          row.channel_id !== channel ||
          row.actor !== actor ||
          row.source_ts !== source.messageTs
        )
          throw new StoreError('Command identity conflict', 409);
        for (const alias of aliases)
          await this.store.run(
            'INSERT INTO channel_command_aliases VALUES(?,?,?) ON CONFLICT (team_id, alias) DO NOTHING',
            team,
            alias,
            String(row.id),
          );
        return JSON.parse(String(row.outcome_json)) as CommandOutcome;
      }
      if (Number(source.messageTs) * 1000 < epoch)
        throw new StoreError(
          'This command predates the current installation; send a new command.',
          409,
        );
      const command = classifyChannelCommand(
        source.text,
        (await this.store.installation(team))!.botUserId,
      );
      if (command === null) throw new StoreError('Not a channel command');
      // `!mute`, `!unmute` and `!restart` change thread state: the agent handles them.
      if (isThreadCommand(command)) throw new StoreError('Not a channel command');
      const id = randomUUID();
      let outcome: CommandOutcome = { id, kind: 'receipt' };
      let receipt = CHANNEL_COMMAND_HELP;
      let shown: ReceiptShown | undefined;
      if (command.kind === 'configure') {
        const grant = randomUUID();
        await this.store.run(
          'INSERT INTO channel_config_grants VALUES(?,?,?,?,?,?,?)',
          grant,
          team,
          channel,
          actor,
          thread,
          epoch,
          this.now() + 15 * 60000,
        );
        outcome = { id, kind: 'configure', grant };
      } else if (command.kind === 'feedback') {
        // The draft stays here: a button value holds at most 2,000 characters.
        const grant = randomUUID();
        await this.store.pruneFeedbackGrants(this.now());
        await this.store.run(
          'INSERT INTO feedback_grants(grant_id,team_id,channel_id,user_id,thread_ts,draft,epoch,expires_at,entry_expires_at) VALUES(?,?,?,?,?,?,?,?,?)',
          grant,
          team,
          channel,
          actor,
          source.threadTs ?? null,
          command.text,
          epoch,
          this.now() + 15 * 60000,
          this.now() + 15 * 60000,
        );
        outcome = { id, kind: 'feedback', grant };
      } else if (command.kind === 'capabilities') {
        const assignment = (await this.store.currentDocument())?.toolAssignments.find(
          (a) => a.teamId === team && a.channelId === channel,
        );
        const kinds = [
          ...new Set(assignment?.tools.filter((tool) => tool.ready).map((t) => t.kind)),
        ];
        const tools = [
          ...kinds.map((kind) => TOOL_KIND_TITLES[kind]),
          ...(assignment?.mcpServers ?? [])
            .filter((server) => server.ready)
            .map((server) => server.label),
        ];
        const missing = TOOL_KINDS.filter((kind) => !kinds.includes(kind)).map(
          (kind) => TOOL_KIND_TITLES[kind],
        );
        const examples = [
          ...kinds.map((kind) => TOOL_HELP_EXAMPLES[kind]),
          'What did we decide in this thread?',
          'Can you chart these numbers?',
        ].slice(0, 3);
        const offHere = await this.serversOffHere(team, channel);
        shown = {
          help: {
            tools,
            missing,
            examples,
            ...(assignment?.crossPost ? { crossPost: true as const } : {}),
            ...(offHere ? { offHere } : {}),
            ...(this.publicUrl
              ? { settingsUrl: channelToolsUrl(this.publicUrl, team, channel) }
              : {}),
          },
        };
        // `offHere` stays out of this text: the adapter shows it only in a channel
        // that is not shared, and a long list would split the receipt.
        receipt = [
          'Mention me with a question and I answer in its thread. I can also summarize a thread and chart numbers you share.',
          ...(assignment?.crossPost ? [CROSS_POST_HELP] : []),
          `Tools here: ${tools.length ? tools.join(', ') : 'none yet'}.`,
          ...(missing.length
            ? [
                `Not available here: ${missing.join(', ')}. Assign a ready connection on this channel's Tools tab in the channel settings.`,
              ]
            : []),
          ...examples.map((q) => `• ${q}`),
          HELP_COMMANDS,
        ].join('\n');
      } else if (command.kind !== 'invalid') {
        const before = await this.readSnapshot(team, channel);
        if (command.kind === 'list') {
          const pages = Math.max(1, Math.ceil(before.entries.length / 10));
          receipt = `Memory has ${pages} page(s). ${CHANNEL_COMMAND_HELP}`;
          if (command.page <= pages) {
            await this.listReceipts(id, team, channel, thread, before, command.page, pages);
            receipt = '';
          }
        } else {
          // Validation failures become durable public command outcomes, without partial mutation.
          const change = await this.changeMemory(source, command, before);
          receipt = change.text;
          if (change.actor) shown = { actor: change.actor };
        }
      }
      await this.store.run(
        'INSERT INTO channel_commands VALUES(?,?,?,?,?,?,?,?)',
        id,
        team,
        channel,
        actor,
        source.messageTs,
        thread,
        JSON.stringify(outcome),
        this.now(),
      );
      for (const alias of aliases)
        await this.store.run('INSERT INTO channel_command_aliases VALUES(?,?,?)', team, alias, id);
      if (outcome.kind === 'receipt' && receipt)
        await this.receipts(id, team, channel, thread, receipt, shown);
      return outcome;
    });
  }
  /** The receipt text; with `actor` (a made change) it continues a sentence that starts with them. */
  private async changeMemory(
    source: CommandSource,
    command: Extract<
      NonNullable<ReturnType<typeof classifyChannelCommand>>,
      { kind: 'remember' | 'replace' | 'delete' }
    >,
    before: ChannelMemorySnapshot,
  ): Promise<{ text: string; actor?: string }> {
    const { teamId: team, channelId: channel, userId: actor } = source;
    const entries = [...before.entries];
    const old = command.kind === 'remember' ? undefined : entries.find((e) => e.id === command.id);
    if (command.kind !== 'remember' && !old) return { text: `No active note #${command.id}.` };
    if (command.kind === 'replace' && old!.text === command.text)
      return { text: `Note #${command.id} unchanged (revision ${before.revision}).` };
    if (command.kind !== 'delete') {
      // Literal means no trimming/normalization of accepted text.
      if (
        !command.text.trim() ||
        command.text.length > 1000 ||
        // eslint-disable-next-line no-control-regex
        /[\u0000-\u0008\u000b-\u001f\u007f-\u009f]/.test(command.text) ||
        /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/.test(command.text)
      )
        return {
          text: 'A note must contain 1–1,000 UTF-16 units and no control characters except tab/newline.',
        };
    }
    const nextId = Number(
      (
        await this.get(
          'SELECT next_id FROM channel_memory_state WHERE team_id=? AND channel_id=?',
          team,
          channel,
        )
      )?.next_id ?? 1,
    );
    const id = command.kind === 'remember' ? nextId : command.id;
    const now = this.now();
    const entry: MemoryEntry | undefined =
      command.kind === 'delete'
        ? undefined
        : {
            id,
            text: command.text,
            creator: old?.creator ?? actor,
            editor: actor,
            channelId: channel,
            threadTs: source.threadTs ?? source.messageTs,
            messageTs: source.messageTs,
            createdAt: old?.createdAt ?? now,
            lastConfirmedAt: now,
          };
    const candidate = entries.filter((e) => e.id !== id);
    if (entry) candidate.push(entry);
    const rendered = JSON.stringify(
      candidate.map((e) => ({
        id: e.id,
        text: e.text,
        channelId: e.channelId,
        threadTs: e.threadTs,
        messageTs: e.messageTs,
      })),
    );
    if (
      candidate.length > 50 ||
      candidate.reduce((n, e) => n + e.text.length, 0) > 12000 ||
      rendered.length > 24000
    )
      return {
        text: 'Memory limit exceeded: 50 notes, 12,000 raw units, 24,000 rendered units. Delete or shorten a note explicitly.',
      };
    await this.store.run(
      'INSERT INTO channel_memory_state(team_id,channel_id) VALUES(?,?) ON CONFLICT (team_id, channel_id) DO NOTHING',
      team,
      channel,
    );
    await this.store.run(
      'UPDATE channel_memory_state SET revision=revision+1,next_id=? WHERE team_id=? AND channel_id=?',
      command.kind === 'remember' ? nextId + 1 : nextId,
      team,
      channel,
    );
    if (entry)
      await this.store.run(
        'INSERT INTO channel_memory VALUES(?,?,?,?) ON CONFLICT(team_id,channel_id,id) DO UPDATE SET entry_json=excluded.entry_json',
        team,
        channel,
        id,
        JSON.stringify(entry),
      );
    else
      await this.store.run(
        'DELETE FROM channel_memory WHERE team_id=? AND channel_id=? AND id=?',
        team,
        channel,
        id,
      );
    await this.store.audit(
      `slack:${team}/${actor}`,
      `memory.${command.kind}`,
      `${team}/${channel}/${id}`,
      {
        chars: entry?.text.length ?? 0,
        hash: entry ? hash(entry.text) : null,
        revision: before.revision + 1,
      },
    );
    return {
      actor,
      text: `${command.kind === 'delete' ? 'deleted' : command.kind === 'replace' ? 'replaced' : 'saved'} note #${id} (revision ${before.revision + 1}).${entry ? '\n' + entry.text : ' Deletion does not remove Slack history, earlier run evidence or backups.'}`,
    };
  }
  async open(
    grantId: string,
    team: string,
    channel: string,
    actor: string,
  ): Promise<SettingsDraft> {
    return await this.store.transaction(async () => {
      const epoch = await this.authorize(team, channel, actor);
      const grant = await this.get('SELECT * FROM channel_config_grants WHERE id=?', grantId);
      if (
        !grant ||
        grant.team_id !== team ||
        grant.channel_id !== channel ||
        grant.actor !== actor ||
        grant.epoch !== epoch ||
        Number(grant.expires_at) <= this.now()
      )
        throw new StoreError(
          'Configure entry expired or belongs to another requester; send !config.',
          403,
        );
      const settings = await this.store.channelSettings(team, channel);
      const session = randomUUID();
      await this.store.run(
        'INSERT INTO channel_config_sessions(id,team_id,channel_id,actor,thread_ts,epoch,expires_at,fingerprint) VALUES(?,?,?,?,?,?,?,?)',
        session,
        team,
        channel,
        actor,
        String(grant.thread_ts),
        epoch,
        this.now() + 60 * 60000,
        settings.fingerprint,
      );
      const { defaultKey, labels } = this.catalog();
      const workspaceModel = (await this.store.modelAssignment(team, null)) ?? defaultKey;
      const gitlab = (await this.store.currentDocument())?.toolAssignments
        .find((a) => a.teamId === team && a.channelId === channel)
        ?.tools.some((tool) => tool.kind === 'gitlab');
      const answer = settings.model ?? workspaceModel;
      const workspacePlanning = await this.store.modelAssignment(
        team,
        null,
        'planning_model_assignments',
      );
      const workspaceCoding = await this.store.modelAssignment(
        team,
        null,
        'coding_model_assignments',
      );
      const planningKey = settings.planningModel ?? workspacePlanning;
      const codingKey = settings.codingModel ?? workspaceCoding;
      const planning = planningKey ?? codingKey ?? answer;
      const effective = codingKey ?? planningKey ?? answer;
      // One select only while both roles resolve alike from the same source;
      // otherwise one label would misname a role, or a save overwrite one.
      const coding: SettingsDraft['coding'] = !gitlab
        ? undefined
        : settings.planningModel === settings.codingModel &&
            (settings.codingModel !== null || planning === effective)
          ? {
              kind: 'one',
              value: settings.codingModel,
              inherited: workspaceCoding ?? workspacePlanning ?? answer,
            }
          : { kind: 'split', planning, coding: effective };
      return {
        session,
        channelName: (await this.store.channel(team, channel))?.name || null,
        model: settings.model,
        effort: settings.effort,
        prompt: settings.prompt,
        autoReplies: settings.autoReplies,
        newThreads: settings.newThreads,
        keys: this.models() ?? [],
        labels,
        efforts: MODEL_EFFORTS,
        inheritedModel: workspaceModel,
        inheritedEffort: await this.store.effortAssignment(team, null),
        ...(coding ? { coding } : {}),
      };
    });
  }
  async save(
    sessionId: string,
    team: string,
    actor: string,
    input: {
      model: unknown;
      effort?: unknown;
      coding?: unknown;
      part1: unknown;
      part2: unknown;
      autoReplies: unknown;
      newThreads: unknown;
    },
    deadline: number,
  ): Promise<{ changed: boolean; configVersion: number }> {
    return await this.store.transaction(async () => {
      const session = await this.get('SELECT * FROM channel_config_sessions WHERE id=?', sessionId);
      if (!session || session.team_id !== team || session.actor !== actor)
        throw new StoreError('Invalid configuration form.', 403);
      const channel = String(session.channel_id);
      const epoch = await this.authorize(team, channel, actor);
      if (session.epoch !== epoch || Number(session.expires_at) <= this.now())
        throw new StoreError('Configuration form expired; reopen.', 409);
      if (input.model !== null && typeof input.model !== 'string')
        throw new StoreError('Choose a model or Inherit.');
      if (
        typeof input.part1 !== 'string' ||
        typeof input.part2 !== 'string' ||
        input.part1.length > 3000 ||
        input.part2.length > 3000
      )
        throw new StoreError('Each prompt part must be at most 3,000 units.');
      let prompt: string | null;
      try {
        prompt = normalizeChannelPrompt(input.part1 + input.part2);
      } catch (error) {
        if (error instanceof ChannelPromptError) throw new StoreError(error.message);
        throw error;
      }
      if (typeof input.autoReplies !== 'boolean')
        throw new StoreError('Automatic thread replies must be on or off.');
      const autoReplies = input.autoReplies;
      if (typeof input.newThreads !== 'boolean')
        throw new StoreError('Answer new threads must be on or off.');
      const newThreads = input.newThreads;
      // A form without the effort field (opened before it existed) keeps the stored effort.
      const effort = input.effort as string | null | undefined;
      if (
        effort !== undefined &&
        effort !== null &&
        !(MODEL_EFFORTS as readonly unknown[]).includes(effort)
      )
        throw new StoreError('Choose an effort or the workspace default.');
      if (input.coding !== undefined && input.coding !== null && typeof input.coding !== 'string')
        throw new StoreError('Choose a coding model or the default.');
      const coding = input.coding as string | null | undefined;
      const payloadHash = hash(
        JSON.stringify([
          input.model,
          prompt,
          autoReplies,
          newThreads,
          effort === undefined ? 'unset' : effort,
          coding === undefined ? 'unset' : coding,
        ]),
      );
      if (session.result_json !== null) {
        if (session.payload_hash !== payloadHash)
          throw new StoreError('This form already saved; reopen for another edit.', 409);
        return JSON.parse(String(session.result_json)) as {
          changed: boolean;
          configVersion: number;
        };
      }
      if (!Number.isFinite(deadline) || deadline <= this.now())
        throw new StoreError(
          'Save deadline expired; outcome unknown. Check the public receipt or retry this form.',
          503,
        );
      const before = await this.store.channelSettings(team, channel);
      const result = await this.store.setChannelSettings(
        `slack:${team}/${actor}`,
        team,
        channel,
        session.fingerprint,
        {
          model: input.model as string | null,
          effort,
          prompt,
          autoReplies,
          newThreads,
          ...(coding === undefined ? {} : { planningModel: coding, codingModel: coding }),
        },
        this.models(),
      );
      const outcome = { changed: result.changed, configVersion: result.document.version };
      await this.store.run(
        'UPDATE channel_config_sessions SET payload_hash=?,result_json=? WHERE id=?',
        payloadHash,
        JSON.stringify(outcome),
        sessionId,
      );
      if (result.changed) {
        const inherit = (key: string | null) => (key === null ? 'default' : this.label(key));
        const changes = [
          ...(before.autoReplies !== autoReplies || before.newThreads !== newThreads
            ? [
                `When I answer: ${listed([
                  'mentions',
                  ...(autoReplies ? ['follow-ups'] : []),
                  ...(newThreads ? ['new top-level messages'] : []),
                ])}`,
              ]
            : []),
          ...(before.model !== input.model
            ? [`Model: ${inherit(before.model)} → ${inherit(input.model as string | null)}`]
            : []),
          ...(coding !== undefined &&
          (before.codingModel !== coding || before.planningModel !== coding)
            ? [
                `Coding model: ${inherit(before.codingModel ?? before.planningModel)} → ${inherit(coding)}`,
              ]
            : []),
          ...(effort !== undefined && before.effort !== effort
            ? [`Effort: ${before.effort ?? 'default'} → ${effort ?? 'default'}`]
            : []),
          ...(instructionsChange(before.prompt, prompt) === null
            ? []
            : [`Instructions: ${instructionsChange(before.prompt, prompt)}`]),
        ];
        await this.receipts(
          sessionId,
          team,
          channel,
          String(session.thread_ts),
          ["changed this channel's settings.", ...changes].join('\n'),
          { actor },
        );
      }
      if (deadline <= this.now())
        throw new StoreError('Save deadline expired; retry this form.', 503);
      return outcome;
    });
  }
  /**
   * The channel of a feedback grant, for the membership check of a form
   * submission (Slack sends no channel with it). Deliberately ignores expiry
   * and use, so an old form gets its own message after the membership check.
   */
  async feedbackChannel(grantId: string, team: string, actor: string): Promise<string | null> {
    if (!uuid.test(grantId)) return null;
    const row = await this.get(
      'SELECT channel_id FROM feedback_grants WHERE grant_id=? AND team_id=? AND user_id=?',
      grantId,
      team,
      actor,
    );
    return row ? String(row.channel_id) : null;
  }
  /**
   * A Send feedback click: checks the grant and keeps the form open for an hour.
   * Only the button's first 15 minutes open forms, so clicks cannot keep a
   * grant alive past the button's expiry plus one hour.
   */
  async feedbackOpen(
    grantId: string,
    team: string,
    channel: string,
    actor: string,
  ): Promise<FeedbackDraft> {
    return await this.store.transaction(async () => {
      const epoch = await this.authorize(team, channel, actor);
      const grant = uuid.test(grantId)
        ? await this.get('SELECT * FROM feedback_grants WHERE grant_id=?', grantId)
        : undefined;
      if (
        !grant ||
        grant.team_id !== team ||
        grant.channel_id !== channel ||
        grant.user_id !== actor ||
        Number(grant.epoch) !== epoch ||
        grant.used_at !== null ||
        Number(grant.entry_expires_at) <= this.now()
      )
        throw new StoreError(FEEDBACK_EXPIRED, 403);
      await this.store.run(
        'UPDATE feedback_grants SET expires_at=? WHERE grant_id=?',
        this.now() + 60 * 60000,
        grantId,
      );
      return { grant: grantId, draft: String(grant.draft) };
    });
  }
  /**
   * Stores one report and consumes its grant, atomically. A refused text
   * leaves the grant usable; a second submit of the same grant stores nothing.
   */
  async feedbackReport(
    grantId: string,
    team: string,
    actor: string,
    input: unknown,
    deadline: number,
  ): Promise<FeedbackReceipt> {
    return await this.store.transaction(async () => {
      const grant = uuid.test(grantId)
        ? await this.get(
            'SELECT * FROM feedback_grants WHERE grant_id=? AND team_id=? AND user_id=?',
            grantId,
            team,
            actor,
          )
        : undefined;
      if (!grant) throw new StoreError('Invalid feedback form.', 403);
      const channel = String(grant.channel_id);
      const epoch = await this.authorize(team, channel, actor);
      if (grant.used_at !== null)
        throw new StoreError(
          'This feedback was already sent. Send `!feedback` again to add more.',
          409,
        );
      if (Number(grant.epoch) !== epoch || Number(grant.expires_at) <= this.now())
        throw new StoreError(FEEDBACK_EXPIRED, 409);
      const text = typeof input === 'string' ? input.replace(/\r\n?/g, '\n') : '';
      if (!text.trim()) throw new StoreError('Write your feedback first.');
      if (text.length > FEEDBACK_MAX_CHARS)
        throw new StoreError(`Feedback can be at most ${FEEDBACK_MAX_CHARS} characters.`);
      if (CONTROL.test(text) || LONE_SURROGATE.test(text))
        throw new StoreError(
          'Feedback cannot contain control characters other than tab and newline.',
        );
      if (!Number.isFinite(deadline) || deadline <= this.now())
        throw new StoreError(
          'Sending took too long; nothing was stored. Send the form again.',
          503,
        );
      const consumed = await this.store.run(
        // The report holds the text now; the grant keeps no copy of the draft.
        "UPDATE feedback_grants SET used_at=?,draft='' WHERE grant_id=? AND team_id=? AND user_id=? AND epoch=? AND used_at IS NULL AND expires_at>?",
        this.now(),
        grantId,
        team,
        actor,
        epoch,
        this.now(),
      );
      if (consumed !== 1)
        throw new StoreError(
          'This feedback was already sent. Send `!feedback` again to add more.',
          409,
        );
      const threadTs = grant.thread_ts === null ? null : String(grant.thread_ts);
      await this.store.run(
        'INSERT INTO feedback_reports(id,team_id,channel_id,thread_ts,user_id,body,created_at) VALUES(?,?,?,?,?,?,?)',
        randomUUID(),
        team,
        channel,
        threadTs,
        actor,
        text,
        this.now(),
      );
      // Roll back rather than store a report the adapter could no longer confirm.
      if (deadline <= this.now())
        throw new StoreError(
          'Sending took too long; nothing was stored. Send the form again.',
          503,
        );
      return { channelId: channel, threadTs };
    });
  }
  async claimReceipt(): Promise<Receipt | null> {
    return await this.store.transaction(async () => {
      const row = await this.get(
        `SELECT r.* FROM channel_command_receipts r JOIN channels c ON c.team_id=r.team_id AND c.channel_id=r.channel_id WHERE c.enabled=1 AND r.state IN ('pending','posting','uncertain') AND r.lease_until<=? ORDER BY r.committed_at,r.id LIMIT 1`,
        this.now(),
      );
      if (!row) return null;
      const lease = randomUUID();
      await this.store.run(
        "UPDATE channel_command_receipts SET state='posting',lease=?,lease_until=?,attempts=attempts+1 WHERE id=?",
        lease,
        this.now() + 60000,
        String(row.id),
      );
      const presentation = await this.get(
        'SELECT table_json FROM channel_command_receipt_tables WHERE receipt_id=?',
        String(row.id),
      );
      const shown = presentation
        ? (JSON.parse(String(presentation.table_json)) as CommandReceiptTable | ReceiptShown)
        : undefined;
      return {
        ...(shown ? ('rows' in shown ? { table: shown } : shown) : {}),
        id: String(row.id),
        teamId: String(row.team_id),
        channelId: String(row.channel_id),
        threadTs: String(row.thread_ts),
        body: String(row.body),
        reconcile: row.state !== 'pending',
        lease,
        committedAt: Number(row.committed_at),
      };
    });
  }
  async authorizeReceipt(id: string, lease: string): Promise<{ ok: boolean }> {
    return await this.store.transaction(async () => {
      const row = await this.get(
        `SELECT * FROM channel_command_receipts WHERE id=? AND lease=? AND lease_until>? AND state='posting'`,
        id,
        lease,
        this.now(),
      );
      if (!row || !(await this.enabled(String(row.team_id), String(row.channel_id))))
        return { ok: false };
      // Renew only while still owned and enabled, immediately before each network operation.
      await this.store.run(
        'UPDATE channel_command_receipts SET lease_until=? WHERE id=? AND lease=?',
        this.now() + 60000,
        id,
        lease,
      );
      return { ok: true };
    });
  }
  async reportReceipt(
    id: string,
    lease: string,
    state: 'delivered' | 'uncertain' | 'failed',
    ts?: string,
    retryAfterMs = 30000,
  ): Promise<void> {
    await this.store.transaction(async () => {
      const row = await this.get(
        'SELECT * FROM channel_command_receipts WHERE id=? AND lease=? AND lease_until>?',
        id,
        lease,
        this.now(),
      );
      if (!row) throw new StoreError('Receipt lease expired', 409);
      if (!['delivered', 'uncertain', 'failed'].includes(state))
        throw new StoreError('Invalid receipt outcome');
      if (state === 'delivered') {
        required(ts, slackTs, 'receipt timestamp');
        await this.store.run('DELETE FROM channel_command_receipt_tables WHERE receipt_id=?', id);
      }
      await this.store.run(
        "UPDATE channel_command_receipts SET state=?,slack_ts=?,body=CASE WHEN ?='delivered' THEN NULL ELSE body END,lease=NULL,lease_until=?,last_error=? WHERE id=?",
        state,
        ts ?? null,
        state,
        this.now() + Math.max(30000, Number.isFinite(retryAfterMs) ? retryAfterMs : 30000),
        state === 'delivered' ? null : state,
        id,
      );
    });
  }
}
