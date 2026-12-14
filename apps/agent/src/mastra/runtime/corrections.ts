export const CORRECTION_PREFIX =
  'The requester sent this while you were working. Take it into account from now on; where it conflicts with the request, it wins:';

export const correctionText = (text: string) => `${CORRECTION_PREFIX}\n\n${text}`;

export const isCorrectionText = (text: string) => text.startsWith(`${CORRECTION_PREFIX}\n\n`);

export const LATE_CORRECTION =
  'A message you sent while I was working arrived after I finished, so this answer does not include it. Mention me again if it still applies.';

export function correctionQueue(carried: string[] = []) {
  let queue: string[] | undefined = [...carried];
  return {
    add(text: string) {
      if (!queue) return false;
      queue.push(text);
      return true;
    },
    take() {
      return queue?.splice(0) ?? [];
    },
    close() {
      const unread = queue ?? [];
      queue = undefined;
      return unread;
    },
  };
}

export type CorrectionQueue = ReturnType<typeof correctionQueue>;
