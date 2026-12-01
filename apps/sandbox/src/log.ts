/** One structured log line; fields never carry the token or a request body. */
export type Logger = (event: string, fields?: Record<string, unknown>) => void;

/** JSON lines on stdout. */
export const stdoutLogger: Logger = (event, fields = {}) => {
  process.stdout.write(`${JSON.stringify({ time: new Date().toISOString(), event, ...fields })}\n`);
};

export function errorMessage(err: unknown): string {
  return (err instanceof Error ? err.message : String(err)).slice(0, 2000);
}
