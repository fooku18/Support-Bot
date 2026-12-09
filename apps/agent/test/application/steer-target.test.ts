/**
 * Which active run a Slack message steers: the requester's own run, never a
 * GitLab mention run (`CODING_MR_MENTIONS=on`), whose model conversation and
 * GitLab reply take no Slack text.
 */
import { describe, expect, it } from 'vitest';
import { steersInto } from '../../src/application/agent-service.js';
import type { NativeAgentInput } from '../../src/application/agent-options.js';
import { mentionEventId, type GitlabMention } from '../../src/domain/publication/mentions.js';

const accepted: NativeAgentInput = {
  installationId: 'UBOT',
  teamId: 'T1',
  channelId: 'C1',
  rootTs: '1794740012.100003',
  messageTs: '1794740012.100003',
  userId: 'U1',
  eventId: 'EvRequest',
  text: 'Question',
  canonicalText: 'Question',
  authorBotId: null,
};
const MENTION: GitlabMention = {
  host: 'gitlab.example.com',
  projectId: 42,
  mrIid: 3,
  noteId: 99,
  discussionId: 'a'.repeat(40),
  userId: 7,
  username: 'dev',
  assignmentId: 'ti_0000000000000001',
  targetBranch: 'main',
};
const run = (extra: Partial<NativeAgentInput> = {}) => ({
  owner: 'owner-1',
  accepted: { ...accepted, ...extra },
});
const message = (extra: Partial<NativeAgentInput> = {}) => ({
  accepted: {
    ...accepted,
    messageTs: '1794740012.100009',
    eventId: 'EvCorrection',
    ...extra,
  },
});

describe('the run a Slack message steers', () => {
  it("is the requester's own active run", () => {
    expect(steersInto(run(), message())).toBe(true);
    expect(steersInto(run(), message({ userId: 'U2' }))).toBe(false);
    expect(steersInto(run(), message({ authorBotId: 'BSENDER' }))).toBe(false);
    // With an expected owner: only that owner's read-only answer run.
    expect(steersInto(run({ readOnly: true }), message(), 'owner-1')).toBe(true);
    expect(steersInto(run({ readOnly: true }), message(), 'owner-2')).toBe(false);
    expect(steersInto(run(), message(), 'owner-1')).toBe(false);
  });

  it("is never a GitLab mention run, also of the thread's requester", () => {
    const mention = run({
      eventId: mentionEventId(MENTION.host, MENTION.noteId),
      mention: MENTION,
    });
    expect(steersInto(mention, message())).toBe(false);
    expect(
      steersInto(
        { ...mention, accepted: { ...mention.accepted, readOnly: true } },
        message(),
        'owner-1',
      ),
    ).toBe(false);
  });
});
