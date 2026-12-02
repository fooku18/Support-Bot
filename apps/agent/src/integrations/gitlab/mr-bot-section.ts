/**
 * The agent's section of a task merge request's description. A follow-up
 * replaces only this section. The credential-owning tool runtime does the
 * replacement on the description it reads whole and unredacted, so a
 * person's text outside the section is written back byte for byte.
 */

export const BOT_START = '<!-- support-agent:start -->';
export const BOT_END = '<!-- support-agent:end -->';

/** A section starts with `BOT_START`, ends with `BOT_END` and holds neither elsewhere. */
export function isBotSection(text: string): boolean {
  return (
    text.startsWith(BOT_START) &&
    text.endsWith(BOT_END) &&
    text.length >= BOT_START.length + BOT_END.length &&
    text.indexOf(BOT_START, 1) === -1 &&
    text.indexOf(BOT_END) === text.length - BOT_END.length
  );
}

/** Replaces the first section in `description`, or appends `section` when there is none. */
export function replaceBotSection(description: string, section: string): string {
  const start = description.indexOf(BOT_START);
  const end = start >= 0 ? description.indexOf(BOT_END, start + BOT_START.length) : -1;
  if (start >= 0 && end >= 0)
    return `${description.slice(0, start)}${section}${description.slice(end + BOT_END.length)}`;
  return description === '' ? section : `${description}\n\n${section}`;
}
