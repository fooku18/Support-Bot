/**
 * The agent's section of a task merge request's description. A follow-up
 * replaces only this section. The credential-owning tool runtime does the
 * replacement on the description it reads whole and unredacted, so a
 * person's text outside the section is sent back as read.
 */

export const BOT_START = '<!-- support-agent:start -->';
export const BOT_END = '<!-- support-agent:end -->';
/** The task marker a task MR's section carries: `[task:<workspace id>]`. */
const TASK_MARKER = /\[task:([0-9a-f]{32,64})\]/;

const count = (text: string, marker: string) => text.split(marker).length - 1;

/** A section starts with `BOT_START`, ends with `BOT_END`, holds neither elsewhere, and names its task. */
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

/** The `[task:<id>]` marker of a section, or null. */
export function taskMarkerOf(section: string): { marker: string; workspaceId: string } | null {
  const match = TASK_MARKER.exec(section);
  return match === null ? null : { marker: match[0], workspaceId: match[1]! };
}

/**
 * Model or upload text inside the section can't open or close one: the
 * markers' comment syntax is broken up.
 */
export function neutralizeMarkers(text: string): string {
  return text.replaceAll('<!-- support-agent:', '<!-- support-agent :');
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
