export class CoordinatorError extends Error {
  constructor(
    public status: number,
    public code: string,
  ) {
    super(code);
    this.name = 'CoordinatorError';
  }
}

export function mastraErrorId(error: { id?: unknown; domain?: unknown }): string | undefined {
  return typeof error.domain === 'string' &&
    typeof error.id === 'string' &&
    /^[A-Z][A-Z0-9_]{1,79}$/.test(error.id)
    ? error.id
    : undefined;
}

export function refusalCode(error: { name?: unknown; message?: unknown }): string | undefined {
  return error.name === 'CoordinatorError' &&
    typeof error.message === 'string' &&
    /^[a-z][a-z0-9_]{2,79}$/.test(error.message)
    ? error.message
    : undefined;
}
