export class ConfigUnavailable extends Error {
  constructor(
    readonly code: string,
    readonly transient: boolean,
  ) {
    super('current admin configuration unavailable');
  }
}
