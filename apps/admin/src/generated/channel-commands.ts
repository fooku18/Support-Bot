/** GENERATED from apps/agent/src/contracts/channel-commands.ts; run npm run generate:protocol. */
/** exact, deterministic commands; shared by intake and history filtering. */
export type ChannelCommand =
  | { kind: 'capabilities' }
  | { kind: 'configure' }
  | { kind: 'invalid' }
  | { kind: 'list'; page: number }
  | { kind: 'remember'; text: string }
  | { kind: 'replace'; id: number; text: string }
  | { kind: 'delete'; id: number }
  /** Written feedback to the operators; `text` is the literal draft ('' when absent). */
  | { kind: 'feedback'; text: string }
  | ThreadCommand;

/**
 * Thread commands: the agent handles them (thread state), not the admin command service.
 * `fork` continues a thread in a new one; `prompt` is the literal rest of the
 * message in Slack's raw form ('' when absent or blank).
 *
 * @public
 */
export type ThreadCommand =
  { kind: 'mute' } | { kind: 'unmute' } | { kind: 'restart' } | { kind: 'fork'; prompt: string };

/**
 * Whether `command` is one the agent handles in a thread.
 *
 * @public
 */
export function isThreadCommand(command: ChannelCommand | null): command is ThreadCommand {
  return (
    command?.kind === 'mute' ||
    command?.kind === 'unmute' ||
    command?.kind === 'restart' ||
    command?.kind === 'fork'
  );
}

/**
 * The attribution a Slack app appends when it posts for a person (Claude's
 * Slack app: `*Sent using* <@U…>`), at the very end of the message. One
 * separator before it (space, tab, `\n` or `\r\n`) belongs to it, so the text
 * of a memory note keeps any other whitespace literally. The attribution stays
 * on one line, and nothing repeats before `Sent using`, so long whitespace runs
 * cost linear time. A local copy of the form `APP_ATTRIBUTION` accepts:
 * `generate:protocol` copies this file verbatim, without its imports.
 */
const TRAILING_ATTRIBUTION =
  /(?:\r\n|[ \t\n])(?:\*Sent using\*|Sent using)[ \t]+<@[UW][A-Z0-9]+(?:\|[^<>\r\n]*)?>\s*$/;

/**
 * `text` without one trailing Slack app attribution.
 *
 * @public
 */
export function withoutTrailingAttribution(text: string): string {
  return text.replace(TRAILING_ATTRIBUTION, '');
}

/** @public */
export function classifyChannelCommand(text: string, botUserId: string): ChannelCommand | null {
  const mention = /^\s*<@([A-Z0-9]+)>\s*([\s\S]*)$/.exec(text);
  if (!mention || mention[1] !== botUserId) return null;
  const input = withoutTrailingAttribution(mention[2]!);
  if (/^(?:!help|(?:help|what can you do here)\??)\s*$/i.test(input))
    return { kind: 'capabilities' };
  if (!input.startsWith('!')) return null;
  if (/^!config\s*$/i.test(input)) return { kind: 'configure' };
  // One separator only: the remainder is a literal draft; a blank tail is an empty draft.
  const feedback = /^!feedback(?:[ \t\n]([\s\S]*))?$/i.exec(input);
  if (feedback) {
    const text = feedback[1] ?? '';
    return { kind: 'feedback', text: text.trim() ? text : '' };
  }
  const thread = /^!(mute|unmute|restart)\s*$/i.exec(input);
  if (thread) return { kind: thread[1]!.toLowerCase() as 'mute' | 'unmute' | 'restart' };
  // As `!feedback`: one separator, then the literal prompt; a blank tail is no prompt.
  const fork = /^!fork(?:(?:\r\n|[ \t\n])([\s\S]*))?$/i.exec(input);
  if (fork) {
    const prompt = fork[1] ?? '';
    return { kind: 'fork', prompt: prompt.trim() ? prompt : '' };
  }
  const list = /^!memory(?:\s+list(?:\s+([1-9][0-9]*))?)?\s*$/i.exec(input);
  if (list) {
    const page = Number(list[1] ?? 1);
    return Number.isSafeInteger(page) ? { kind: 'list', page } : { kind: 'invalid' };
  }
  // Consume one separator only: the remainder is literal, including newlines/spaces.
  const add = /^!memory\s+remember[ \t\n]([\s\S]+)$/i.exec(input);
  if (add) return { kind: 'remember', text: add[1]! };
  const replace = /^!memory\s+replace\s+#?([1-9][0-9]*)[ \t\n]([\s\S]+)$/i.exec(input);
  if (replace && Number.isSafeInteger(Number(replace[1])))
    return { kind: 'replace', id: Number(replace[1]), text: replace[2]! };
  const del = /^!memory\s+delete\s+#?([1-9][0-9]*)\s*$/i.exec(input);
  if (del && Number.isSafeInteger(Number(del[1]))) return { kind: 'delete', id: Number(del[1]) };
  return { kind: 'invalid' };
}

/** @public */
export const CHANNEL_COMMAND_HELP =
  'Commands: !help; !config (channel settings, including automatic thread replies); !mute and !unmute (in a thread: stop or resume my unprompted replies there); !restart (in a thread: my next reply starts a fresh conversation that rereads the thread); !fork <prompt> (in a thread: continue it in a new thread in this channel); !feedback [text] (send written feedback to the operators of this bot); !memory [list [page]]; !memory remember <text>; !memory replace <#id> <text>; !memory delete <#id>. Memory is saved only by these explicit commands. Changes apply to newly pinned runs. Deletion does not erase Slack history, earlier runs or backups.';
/** @public */
export const COMMAND_RECEIPT_TYPE = 'support_agent_command_receipt';
export interface MemoryEntry {
  id: number;
  text: string;
  creator: string;
  editor: string;
  channelId: string;
  threadTs: string;
  messageTs: string;
  createdAt: number;
  lastConfirmedAt: number;
}
export interface ChannelMemorySnapshot {
  revision: number;
  hash: string;
  rendered: string;
  entries: MemoryEntry[];
}

export function renderChannelMemory(entries: MemoryEntry[]): string {
  return entries.length === 0
    ? ''
    : JSON.stringify(
        entries.map((e) => ({
          id: e.id,
          text: e.text,
          channelId: e.channelId,
          threadTs: e.threadTs,
          messageTs: e.messageTs,
        })),
      );
}
/** Structural validation shared by fresh claims and persisted journals. Hash checked by caller. */
export function isChannelMemorySnapshot(value: unknown): value is ChannelMemorySnapshot {
  if (typeof value !== 'object' || value === null) return false;
  const v = value as ChannelMemorySnapshot;
  if (
    !Number.isSafeInteger(v.revision) ||
    v.revision < 0 ||
    typeof v.hash !== 'string' ||
    !/^[a-f0-9]{64}$/.test(v.hash) ||
    typeof v.rendered !== 'string' ||
    v.rendered.length > 24000 ||
    !Array.isArray(v.entries) ||
    v.entries.length > 50
  )
    return false;
  let previous = 0,
    total = 0;
  for (const e of v.entries) {
    if (
      !e ||
      !Number.isSafeInteger(e.id) ||
      e.id <= previous ||
      typeof e.text !== 'string' ||
      !e.text.trim() ||
      e.text.length > 1000 ||
      typeof e.creator !== 'string' ||
      typeof e.editor !== 'string' ||
      typeof e.channelId !== 'string' ||
      typeof e.threadTs !== 'string' ||
      typeof e.messageTs !== 'string' ||
      !Number.isSafeInteger(e.createdAt) ||
      !Number.isSafeInteger(e.lastConfirmedAt)
    )
      return false;
    previous = e.id;
    total += e.text.length;
  }
  return total <= 12000 && renderChannelMemory(v.entries) === v.rendered;
}

/**
 * Literal cells for the durable memory-list presentation: ID, note and
 * confirmation. A fourth entry is the editor's Slack user ID, which the
 * adapter shows as a mention below the confirmation.
 *
 * @public
 */
export interface CommandReceiptTable {
  rows: Array<[string, string, string, string?]>;
}

/**
 * The help reply's parts, which the adapter formats. `tools` and `missing` are
 * display names (MCP server labels are admin-entered text), `settingsUrl` the
 * channel's Tools tab when the settings service knows its public URL.
 *
 * @public
 */
export interface CommandReceiptHelp {
  tools: string[];
  missing: string[];
  examples: string[];
  settingsUrl?: string;
  /** An admin turned cross-posting (`slack_cross_post`) on for the channel's workspace. */
  crossPost?: true;
  /**
   * Labels of the workspace's remote MCP servers that are not assigned to the
   * channel: `open` to its members, or for an admin to add. Absent when there
   * are none, and in receipts from before the field existed.
   */
  offHere?: { open: string[]; adminOnly: string[] };
}

/** The help line of a channel with cross-posting on. */
export const CROSS_POST_HELP =
  'Ask me to share a summary in other public channels: pick each channel with #, or describe a set of the channels I am in, and I post it after you press Post on the preview.';
