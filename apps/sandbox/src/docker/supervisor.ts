import type { RequestError } from '../errors.js';
import type { PreviousStop } from '../layout.js';
import type {
  DockerCheckResult,
  DockerCleanupMode,
  DockerResetStatus,
  WorkspaceReport,
} from '../protocol.js';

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
 * `commandRefusal` before each command, the Docker endpoints' methods, and
 * `stop` on SIGTERM.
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
  /** Why no command may start now (a 503), or null when one may. */
  commandRefusal(): RequestError | null;
  /** Stops or removes every container by ID, then replaces the sentinel. */
  cleanup(mode: DockerCleanupMode): Promise<number>;
  /** `POST /v1/docker/check`. */
  check(): Promise<DockerCheckResult>;
  /** `POST /v1/docker/reset`: `stopCommands` ends the running commands first. */
  startReset(stopCommands: () => Promise<void>): { id: string };
  /** `GET /v1/docker/reset`: the last reset's status. */
  resetStatus(): DockerResetStatus;
  /** Stops dockerd within the bound; true when it exited by itself (a clean stop). */
  stop(): Promise<boolean>;
}
