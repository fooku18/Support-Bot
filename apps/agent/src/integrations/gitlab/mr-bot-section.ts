/**
 * The agent's section of a task merge request's description. A follow-up
 * replaces only this section. The credential-owning tool runtime does the
 * replacement on the description it reads whole and unredacted, so a
 * person's text outside the section is sent back as read.
 */

export const BOT_START = '<!-- support-agent:start -->';
export const BOT_END = '<!-- support-agent:end -->';
/**
 * The task marker a task MR's section carries on its last line, right
 * before `BOT_END`: `[task:<workspace id>]`. Only that line counts; a marker
 * quoted in the text above it is text. A description a person saved with
 * CRLF line endings keeps the footer.
 */
const TASK_FOOTER = /\r?\n(\[task:([0-9a-f]{32,64})\])\r?\n<!-- support-agent:end -->$/;

export function publicationMarker(id: string): string {
  return `<!-- support-agent:publication:${id} -->`;
}

export function publicationFooter(description: unknown): string | null {
  const section = typeof description === 'string' ? currentBotSection(description) : null;
  if (!section) return null;
  const footer =
    /\r?\n<!-- support-agent:publication:([a-f0-9-]{36}) -->\r?\n\[task:([a-f0-9]{32,64})\]\r?\n<!-- support-agent:end -->$/.exec(
      section,
    );
  return footer ? `${footer[2]}:${footer[1]}` : null;
}

const count = (text: string, marker: string) => text.split(marker).length - 1;

/** A section starts with `BOT_START`, ends with its task line and `BOT_END`, and holds neither marker elsewhere. */
export function isBotSection(text: string): boolean {
  return (
    text.startsWith(BOT_START) &&
    text.endsWith(BOT_END) &&
    text.length >= BOT_START.length + BOT_END.length &&
    count(text, BOT_START) === 1 &&
    count(text, BOT_END) === 1 &&
    taskMarkerOf(text) !== null
  );
}

/** The `[task:<id>]` marker on a section's last line, or null. */
export function taskMarkerOf(section: string): { marker: string; workspaceId: string } | null {
  const match = TASK_FOOTER.exec(section);
  return match === null ? null : { marker: match[1]!, workspaceId: match[2]! };
}

/**
 * Model or upload text inside the section can't open or close one: the
 * markers' comment syntax is broken up.
 */
export function neutralizeMarkers(text: string): string {
  return text.replaceAll('<!-- support-agent:', '<!-- support-agent :');
}

/** The description's one section, or null when it has none or its markers are ambiguous. */
export function currentBotSection(description: string): string | null {
  if (count(description, BOT_START) !== 1 || count(description, BOT_END) !== 1) return null;
  const start = description.indexOf(BOT_START);
  const end = description.indexOf(BOT_END);
  return end < start ? null : description.slice(start, end + BOT_END.length);
}

/**
 * The description with `section` in place of its one section, or appended
 * when it has none. Null when the markers are ambiguous (more than one of
 * either, or one without the other, or out of order): a person's text
 * between them could be lost, so nothing is replaced.
 */
export function replaceBotSection(description: string, section: string): string | null {
  const starts = count(description, BOT_START);
  const ends = count(description, BOT_END);
  if (starts === 0 && ends === 0)
    return description === '' ? section : `${description}\n\n${section}`;
  if (starts !== 1 || ends !== 1) return null;
  const start = description.indexOf(BOT_START);
  const end = description.indexOf(BOT_END);
  if (end < start) return null;
  return `${description.slice(0, start)}${section}${description.slice(end + BOT_END.length)}`;
}

export const PIPELINE_RUNNING_LINE =
  'Pipeline: running; this merge request stays a draft until it passes.';

export const OPEN_ITEMS_LINE =
  'Pipeline: this merge request stays a draft until its pipeline passes and its open verification items clear.';

export function readySection(
  section: string,
  sha: string,
  acceptedFailedPipelineId?: number,
): string | null {
  const line =
    section.lastIndexOf(OPEN_ITEMS_LINE) > section.lastIndexOf(PIPELINE_RUNNING_LINE)
      ? OPEN_ITEMS_LINE
      : PIPELINE_RUNNING_LINE;
  const at = section.lastIndexOf(line);
  const status =
    acceptedFailedPipelineId === undefined
      ? `Pipeline: passed on ${sha.slice(0, 12)}; marked ready.`
      : `Pipeline: ${acceptedFailedPipelineId} failed on ${sha.slice(0, 12)}. An authorized person accepted the failures proven on the target branch. Marked ready.`;
  if (at < 0)
    return acceptedFailedPipelineId === undefined
      ? null
      : section.replace(BOT_START, BOT_START + '\n' + status);
  return section.slice(0, at) + status + section.slice(at + line.length);
}
