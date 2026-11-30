import type { PreviousStop } from '../layout.js';
import type { WorkspaceReport } from '../protocol.js';

/** The Docker fields of `GET /v1/workspace`. */
export type DockerReport = Pick<
  WorkspaceReport,
  'networkStateReset' | 'dockerStateReset' | 'dockerReset' | 'volumesReset' | 'dockerStoreSuspect'
>;

/** dockerd could not be started; the daemon exits without listening. */
export class DockerStartError extends Error {
  constructor(
    message: string,
    /** The tail of dockerd's output, which classifies the failure. */
    readonly output = '',
  ) {
    super(message);
    this.name = 'DockerStartError';
  }
}

/**
 * What the daemon needs from Docker. The daemon calls `start` before it
 * listens (the pod's TCP probe relies on that: listening means dockerd is
 * ready), `afterListen` once it listens, `report` per `GET /v1/workspace`,
 * `acceptsCommands` before each command and `stop` on SIGTERM.
 */
export interface DockerSupervisor {
  /**
   * Starts dockerd and resolves when its API answers and the store is
   * usable; throws `DockerStartError`. `previous` is how the last daemon on
   * this claim ended.
   */
  start(previous: PreviousStop): Promise<void>;
  /** Work that must wait until the daemon answers requests. */
  afterListen(): void;
  report(): DockerReport;
  /** Whether a command may start now. */
  acceptsCommands(): boolean;
  /** Stops dockerd within the bound; true when it exited by itself (a clean stop). */
  stop(): Promise<boolean>;
}
