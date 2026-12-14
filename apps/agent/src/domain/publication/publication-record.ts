/**
 * A publication's outcome and its receipt. Restored from 79f4c4a
 * (publication-record.ts); adaptations: the record names the media it
 * attached, and the receipt's gate (`PublicationGate`) and its refusals live
 * here, so the tool and the store share them.
 */

/** Confirmed publication of one project in a run (the receipt's evidence). */
export type PublishRecord = {
  state: string;
  publicationId?: string;
  /** Canonical project path. */
  project: string;
  commit: string | null;
  tree: string | null;
  branch: string | null;
  targetBranch: string | null;
  projectId: number;
  mrIid: number | null;
  mrUrl: string | null;
  /** The media files attached to the merge request description in this publication. */
  media: string[];
  created?: boolean;
  draft?: boolean;
  lastError: string | null;
};

/**
 * The run's receipts around one publication (`native_agents.publications`):
 * refuses while any publication of the task is uncertain, inserts this
 * one's `uncertain` receipt when `send` calls `beforeRemote` (before its
 * first remote effect), and confirms it with the record afterwards. A
 * failure that `isUncertainPublication` marks leaves the receipt uncertain;
 * any other failure resolves it as failed.
 */
export type PublicationGate = (
  project: string,
  send: (beforeRemote: (publicationId: string) => Promise<void>) => Promise<PublishRecord>,
) => Promise<PublishRecord>;

/** A publication that did not run; the message says why and what to do. */
export class PublicationRefusal extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'PublicationRefusal';
  }
}

/** An earlier publication's outcome is unknown: nothing publishes until an operator settles it. */
export const PUBLICATION_UNCERTAIN_REFUSAL =
  'Refused (publication_uncertain_do_not_replay): an earlier publication in this thread has an unconfirmed outcome on GitLab. It is never retried automatically. Tell the user that an operator has to check the task branch and merge request on GitLab and settle it first.';

export const PUBLICATION_UPDATING_REFUSAL =
  'Refused: the assistant is being updated and restarts shortly; nothing was published. Publish again after the restart.';

/**
 * Whether a failed publication may have changed GitLab (a push or write
 * whose answer was lost): its receipt stays uncertain and is never replayed.
 */
export function isUncertainPublication(error: unknown): boolean {
  return (
    error !== null &&
    typeof error === 'object' &&
    (error as { uncertain?: unknown }).uncertain === true
  );
}
