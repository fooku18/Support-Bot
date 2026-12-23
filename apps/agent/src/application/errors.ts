export class CoordinatorError extends Error {
  /** A presentation's refusal before it claimed or sent anything: nobody was told. */
  unsent?: true;
  constructor(
    public status: number,
    public code: string,
  ) {
    super(code);
    this.name = 'CoordinatorError';
  }
}

/**
 * The Slack adapter verified that a requester has no authority in the thread
 * any more (they left its channel). A transient Slack failure stays a plain
 * error, tried again.
 */
export class AuthorityDenied extends Error {
  constructor() {
    super('requester authority denied');
    this.name = 'AuthorityDenied';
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
