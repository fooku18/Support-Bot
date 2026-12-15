export interface StageLogger {
  info(message: string): void;
  warn(message: string): void;
  error(message: string): void;
}

/**
 * Minimal stage logger. Callers pass pre-formatted strings containing only
 * sanitized identifiers (IDs, stage names); no helper here accepts arbitrary
 * objects, so payloads and credentials cannot be dumped by accident. Escape
 * controls at the sink so a diagnostic cannot split a record or use terminal
 * controls to alter its display.
 */
export function createStageLogger(scope: string): StageLogger {
  const write = (level: string, message: string, sink: (message: string) => void): void => {
    const record = `${new Date().toISOString()} ${level.padEnd(5)} [${scope}] ${message}`;
    sink(
      record.replace(
        /[\p{Cc}\p{Zl}\p{Zp}\p{Bidi_Control}]/gu,
        (char) => `\\u${char.charCodeAt(0).toString(16).padStart(4, '0')}`,
      ),
    );
  };
  return {
    info: (message) => write('info', message, console.log),
    warn: (message) => write('warn', message, console.warn),
    error: (message) => write('error', message, console.error),
  };
}
