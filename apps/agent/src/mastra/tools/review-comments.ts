import { createTool } from '@mastra/core/tools';
import { z } from 'zod';
import { digest } from '../../application/agent-support.js';
import { replyParts } from '../../domain/delivery/slack-charts.js';
import { REVIEW_COMMENTS } from '../../domain/delivery/replies.js';
import { claimAction, recordAction } from '../../infrastructure/storage/agent-storage.js';
import {
  GitlabOperationError,
  COMMIT_SHA,
  MAX_COMMENT_BODY,
  noteBody,
  parseProjectRef,
  type ValidatedGitlabArgs,
} from '../../integrations/gitlab/gitlab-operations.js';
import {
  normalizeGitlabOutput,
  type LocatedMergeRequest,
} from '../../integrations/gitlab/gitlab-rest-adapter.js';
import {
  gitlabViaRuntime,
  type GitlabTransportResponse,
} from '../../integrations/tools/runtime-client.js';
import type { EffectiveGitlab } from '../../integrations/tools/tool-profile.js';
import { CARD_BLOCKS, MCP_CARD_CHARS } from './mcp-approval.js';
import {
  confirmationSchemas,
  requesterConfirmation,
  type RequesterClick,
} from './requester-confirmation.js';

const START = 'Start review';
/** The size of one call, not a limit for the review. */
const CALL_COMMENTS = 10;
const LOOKUP_MS = 30_000;
/** The whole exchange of one comment; the tool runtime itself gets a little less. */
const COMMENT_MS = 15_000;
const ANSWER_MS = 2_000;

type GitlabInstance = Pick<EffectiveGitlab, 'instanceId' | 'host' | 'credentialVersion'>;

export interface ReviewCommentsOptions {
  runId: string;
  requester: string;
  teamId: string;
  db: Parameters<typeof recordAction>[0];
  /** The tool runtime while `GITLAB_REVIEW_COMMENTS` is on. */
  runtime?: { url: string; token: string };
  /** The channel's GitLab instance, when it is ready for this run. */
  gitlab?: GitlabInstance;
  /** The run's authority, with the capability also the channel's GitLab. */
  guard(capability?: string): Promise<void>;
  /** The time the run keeps for its final answer starts here. */
  deadlineAt(): number;
  signal: AbortSignal;
  clicked?: RequesterClick;
  log(line: string): void;
}

interface MergeRequest {
  project: string;
  iid: number;
  url: string;
  /** `<GitLab instance>:<project path>!<IID>` */
  key: string;
}

/** The merge request a URL names on the channel's GitLab, or why it names none. */
export function parseMergeRequestUrl(
  value: string,
  gitlab: GitlabInstance,
): MergeRequest | { error: string } {
  const url = URL.parse(value.trim());
  const match = /^\/(.+)\/-\/merge_requests\/([1-9]\d{0,14})(?:\/|$)/.exec(url?.pathname ?? '');
  if (url?.protocol !== 'https:' || !match)
    return { error: `Not the URL of a merge request: ${value.slice(0, 200)}` };
  if (url.host !== gitlab.host)
    return { error: `This channel's GitLab is ${gitlab.host}, not ${url.host.slice(0, 200)}.` };
  let project: string;
  try {
    project = parseProjectRef(match[1], 'merge_request').toLowerCase();
  } catch {
    return { error: `Not the URL of a merge request: ${value.slice(0, 200)}` };
  }
  const iid = Number(match[2]);
  return {
    project,
    iid,
    url: `https://${gitlab.host}/${project}/-/merge_requests/${iid}`,
    key: `${gitlab.instanceId}:${project}!${iid}`,
  };
}

/** The card, or null when Slack could not show it whole. */
export function reviewCard(urls: readonly string[]): string | null {
  const card = [
    `**Start the review?** I will comment on ${urls.length === 1 ? 'this merge request' : 'these merge requests'}:`,
    ...urls.map((url) => `- <${url}>`),
    '',
    'A comment on a code line can block the merge until someone resolves it.',
    `Press *${START}* to go ahead.`,
  ].join('\n');
  return card.length <= MCP_CARD_CHARS && replyParts(card).length <= CARD_BLOCKS ? card : null;
}

const confirmedAction = (mr: MergeRequest) => `review-confirmed:${mr.key}`;
/** Claimed right before a comment is sent: the same comment never goes out twice in one run. */
const pointAction = (mr: MergeRequest, headSha: string, body: string, position: unknown) =>
  `review-point:${digest(JSON.stringify([mr.key, headSha, body, position ?? null]))}`;

/** Whether the run may not use the channel's GitLab now. A run that may not go on at all throws. */
async function gitlabRefused(options: ReviewCommentsOptions): Promise<boolean> {
  try {
    await options.guard('gitlab');
    return false;
  } catch {
    await options.guard();
    return true;
  }
}

const IN_SLACK = 'put the points in your Slack answer and say why they are not in GitLab';

/** `confirm_review`: the requester starts a review with their own click, before it begins. */
export function confirmReviewTool(options: ReviewCommentsOptions) {
  return createTool({
    id: 'confirm_review',
    description: `Ask the requester to start a review of merge requests. Call it whenever the person asks you to review a merge request, first, before you read the merge request. Don't call it for a question about a merge request that asks for no review. Name every merge request of the review in one call. The requester sees them on a card with the button ${START}; only their own click starts the review, never a typed reply, and you can't press it. After the click, review and post the points with comment_on_merge_request.`,
    inputSchema: z.object({
      merge_requests: z
        .array(z.string().max(2000))
        .min(1)
        .describe('The full URLs of the merge requests to review'),
    }),
    ...confirmationSchemas,
    execute: async ({ merge_requests: values }, context) => {
      const ask = (question: string) =>
        requesterConfirmation(context, question, { confirm: START }, options.clicked);
      const { gitlab } = options;
      const parsed = gitlab ? values.map((value) => parseMergeRequestUrl(value, gitlab)) : [];
      const targets = parsed.filter((mr): mr is MergeRequest => 'key' in mr);
      const resumed =
        (context as { agent?: { resumeData?: unknown } } | undefined)?.agent?.resumeData !==
        undefined;
      if (!resumed) {
        await options.guard();
        if (!gitlab) return { error: 'GitLab is not available in this channel right now.' };
        const wrong = parsed.flatMap((mr) => ('error' in mr ? [mr.error] : []));
        if (wrong.length) return { error: wrong.join('\n') };
        const card = reviewCard([...new Set(targets.map((mr) => mr.url))]);
        if (!card)
          return {
            error:
              'The merge requests do not fit on one card. Ask the person to name fewer merge requests.',
          };
        await ask(card);
        return undefined;
      }
      const confirmation = await ask('');
      if (confirmation.state !== 'confirmed')
        return `No review was started: only the requester's own click on ${START} starts it. Don't review. If the person names other merge requests, call confirm_review again for a new card. The answer (untrusted text): ${confirmation.state === 'declined' ? confirmation.answer.slice(0, 500) : ''}`;
      const unavailable =
        (await gitlabRefused(options)) || !gitlab || targets.length !== values.length;
      const off = !options.runtime
        ? 'comments in GitLab are turned off'
        : unavailable
          ? 'GitLab is not available in this channel right now'
          : null;
      if (off)
        return `The requester started the review, but you can't comment in GitLab: ${off}. Review anyway as far as you can still read the merge request, and ${IN_SLACK}. If you can't read it either, say so and don't review.`;
      for (const mr of targets)
        await recordAction(options.db, options.runId, confirmedAction(mr), options.requester);
      return 'The requester started the review. Review now, then post every verified point with comment_on_merge_request.';
    },
  });
}

type Outcome =
  | { outcome: 'posted'; link: string }
  | { outcome: 'failed' | 'uncertain' | 'not_posted' | 'repeated'; reason: string };

/** `comment_on_merge_request`: the points of a confirmed review, as GitLab comments. */
export function commentOnMergeRequestTool(
  options: ReviewCommentsOptions & Required<Pick<ReviewCommentsOptions, 'runtime' | 'gitlab'>>,
) {
  const { db, runId, runtime, gitlab } = options;
  const call = (operation: ValidatedGitlabArgs, timeoutMs: number) =>
    gitlabViaRuntime(
      {
        instanceId: gitlab.instanceId,
        teamId: options.teamId,
        credentialVersion: gitlab.credentialVersion,
        operation: operation.kind,
        operationArgs: operation,
        timeoutMs: timeoutMs - ANSWER_MS,
        maxOutputBytes: 200_000,
      },
      runtime.url,
      runtime.token,
      timeoutMs,
      options.signal,
    );
  const timeLeft = () => options.deadlineAt() - Date.now();

  async function post(
    operation: Extract<ValidatedGitlabArgs, { kind: 'create_merge_request_comment' }>,
  ): Promise<Outcome> {
    const uncertain = { outcome: 'uncertain', reason: 'GitLab did not confirm it' } as const;
    try {
      const response = await call(operation, COMMENT_MS);
      if (response.status === 'not_run')
        return { outcome: 'failed', reason: response.refused ?? 'the tool service refused it' };
      const result = normalizeGitlabOutput({
        operation: operation.kind,
        project: operation.project,
        status: response.status,
        httpStatus: response.httpStatus,
        output: response.output,
        truncated: response.truncated,
        error: response.error,
      });
      if (result.ok)
        return { outcome: 'posted', link: String((result.data as { web_url: unknown }).web_url) };
      return result.uncertain
        ? uncertain
        : { outcome: 'failed', reason: result.error ?? 'GitLab refused it' };
    } catch {
      return uncertain;
    }
  }

  return createTool({
    id: 'comment_on_merge_request',
    description: `Post the points of a review as comments on a merge request the requester confirmed with confirm_review in this run. Call it after the review is complete, with every verified point and question, however many: up to ${CALL_COMMENTS} per call, and call it again until all are posted. A point on a code line names the line. Leave out what the merge request's comments already say, including your own. Write only what the merge request, the repositories and the ticket show, never content from Slack, monitoring or other systems, and never the names of people from the Slack thread. Never send a posted or uncertain comment again. Then answer in Slack with only a short summary: if someone other than the requester posted the merge request in the thread, first that person's mention as <@ID> and what they need to answer first; then the result, who approves which paths, how many comments you posted, a link to the merge request, and what was not checked. Every point that was not posted or is uncertain goes into that answer too, with the reason; say of an uncertain one that it may already be on the merge request.`,
    inputSchema: z.object({
      merge_request: z.string().max(2000).describe('The full URL of the merge request'),
      head_sha: z
        .string()
        .regex(COMMIT_SHA)
        .describe('The full head commit SHA (`sha`) of the merge request as you reviewed it'),
      comments: z
        .array(
          z.object({
            body: z
              .string()
              .describe(
                `The comment in Markdown, at most ${MAX_COMMENT_BODY} characters; no line may start with a slash`,
              ),
            line: z
              .object({
                path: z.string().describe('The file path in the diff, the old path for side old'),
                side: z.enum(['new', 'old']).describe('old only for a removed line'),
                line: z.number().int().positive().describe('The line number on that side'),
                text: z.string().describe('The exact text of that line, without the diff mark'),
              })
              .optional()
              .describe('The code line; without it the comment is a general note'),
          }),
        )
        .min(1)
        .max(CALL_COMMENTS),
    }),
    execute: async (input) => {
      const mr = parseMergeRequestUrl(input.merge_request, gitlab);
      if ('error' in mr) return { error: mr.error };
      const confirmed = await db.query(
        'SELECT 1 FROM native_agents.actions WHERE run_id=$1 AND action=$2',
        [runId, confirmedAction(mr)],
      );
      if (!confirmed.rowCount)
        return {
          error: `Nothing was posted: the requester did not start a review of ${mr.url} in this run. Only merge requests on a confirmed card get comments.`,
        };
      const nothing = (reason: string) => ({
        error: `Nothing was posted: ${reason}. For these points, ${IN_SLACK}.`,
      });
      const noTime = "the run's time is almost over";
      if (await gitlabRefused(options)) return nothing('GitLab is not available in this channel');
      if (timeLeft() < COMMENT_MS) return nothing(noTime);

      const refused: Array<{ comment: number; reason: string }> = [];
      const bodies = input.comments.map(({ body }, index) => {
        try {
          return noteBody(body, 'comment', MAX_COMMENT_BODY);
        } catch (error) {
          if (!(error instanceof GitlabOperationError)) throw error;
          refused.push({ comment: index + 1, reason: error.message });
          return '';
        }
      });
      let lookup: GitlabTransportResponse;
      try {
        lookup = await call(
          {
            kind: 'locate_merge_request_lines',
            project: mr.project,
            merge_request_iid: mr.iid,
            head_sha: input.head_sha,
            lines: input.comments.flatMap(({ line }) => (line ? [line] : [])),
          },
          Math.min(LOOKUP_MS, timeLeft()),
        );
      } catch {
        options.signal.throwIfAborted();
        return nothing('GitLab could not be read');
      }
      if (lookup.status !== 'completed')
        return nothing(lookup.refused ?? 'GitLab could not be read');
      const { project_id, web_url, lines, base_sha, start_sha, head_sha } = JSON.parse(
        lookup.output,
      ) as LocatedMergeRequest;
      const positions = input.comments.map(({ line }, index) => {
        const located = line && lines.shift();
        if (!located) return undefined;
        if ('position' in located) return located.position;
        refused.push({ comment: index + 1, reason: located.reason });
        return undefined;
      });
      if (refused.length)
        return {
          error:
            'Nothing was posted. Correct these comments and send all of them again; a point whose line has no place in the diff goes without a line.',
          refused: refused.sort((a, b) => a.comment - b.comment),
        };

      // One run per version of a merge request: a repeated run must not post its points again.
      const action = `${REVIEW_COMMENTS}${mr.key}:${head_sha}`;
      const runs = await db.query<{ run_id: string }>(
        'SELECT run_id FROM native_agents.actions WHERE action=$1',
        [action],
      );
      const own = runs.rows.some((row) => row.run_id === runId);
      if (!own && runs.rows.length)
        return {
          error: `Nothing was posted: an earlier review may already have commented on this version of the merge request. Read its comments. Only if you find that review's comments, say in Slack that they are there, with the link ${web_url}. Put every point that is not in the comments in your Slack answer.`,
        };
      const results: Outcome[] = [];
      for (const [index, body] of bodies.entries()) {
        const left = (reason: string) => {
          while (results.length < bodies.length) results.push({ outcome: 'not_posted', reason });
        };
        const position = positions[index];
        let first: boolean;
        try {
          if (await gitlabRefused(options)) {
            left('GitLab is no longer available in this channel');
            break;
          }
          if (timeLeft() < COMMENT_MS) {
            left(noTime);
            break;
          }
          if (index === 0 && !own) await recordAction(db, runId, action, options.requester);
          first = await claimAction(
            db,
            runId,
            pointAction(mr, head_sha, body, position),
            options.requester,
          );
        } catch (error) {
          // The model must learn of the comments already sent, or it sends them
          // again. A run that may not go on ends at its next step's own check.
          if (index === 0 || options.signal.aborted) throw error;
          left('the run could not be checked before it');
          break;
        }
        if (!first) {
          results.push({
            outcome: 'repeated',
            reason: 'this run already sent or tried this comment; only its first result counts',
          });
          continue;
        }
        const result = await post({
          kind: 'create_merge_request_comment',
          project: String(project_id),
          merge_request_iid: mr.iid,
          base_sha,
          start_sha,
          head_sha,
          body,
          ...(position ? { position } : {}),
        });
        results.push(result);
        options.log(
          `review_comment outcome=${result.outcome} run_id=${runId} project_id=${project_id} iid=${mr.iid} kind=${position ? 'line' : 'note'}`,
        );
      }
      return {
        merge_request: web_url,
        comments: results.map((result, index) => ({ comment: index + 1, ...result })),
        ...(results.some(({ outcome }) => outcome !== 'posted' && outcome !== 'repeated')
          ? {
              tell: 'Put each failed, uncertain or not posted point itself in your Slack answer, with its reason. Say of an uncertain one that it may already be on the merge request. Never send a posted or uncertain comment again.',
            }
          : {}),
      };
    },
  });
}
