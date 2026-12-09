import { randomUUID } from 'node:crypto';
import type { NativeAgentOptions } from '../agent-options.js';
import { coordinatorRunConfiguration, type CoordinatorConfig } from '../configuration/config.js';
import {
  resolveChannelTools,
  type EffectiveToolName,
} from '../../integrations/tools/tool-profile.js';
import {
  fetchCliRuntimeReadiness,
  type CliRuntimeReadiness,
  verifyGitlabInstance,
  verifyAtlassianInstance,
  verifyDatadogInstance,
  verifyCloudflareInstance,
  verifySlackInstance,
  verifyOptimizelyInstance,
  verifyOpsgenieInstance,
} from '../../integrations/tools/tool-runtime-readiness.js';
import {
  gitlabViaRuntime,
  atlassianViaRuntime,
  datadogViaRuntime,
  describeDatadogCatalog,
  cloudflareViaRuntime,
  slackViaRuntime,
  optimizelyViaRuntime,
  opsgenieViaRuntime,
  webViaRuntime,
  type BrokerToolResult,
} from '../../integrations/tools/runtime-client.js';
import {
  GITLAB_READ_OPERATIONS,
  operationScopeLabel,
  validateGitlabOperation,
  type ValidatedGitlabArgs,
} from '../../integrations/gitlab/gitlab-operations.js';
import {
  hintProjectPaths,
  mergeRequestIdentity,
  normalizeGitlabOutput,
  renderGitlabResultText,
  retrySmallerSearchPage,
} from '../../integrations/gitlab/gitlab-rest-adapter.js';
import { validateAtlassianOperation } from '../../integrations/atlassian/atlassian-operations.js';
import { validateDatadogArguments } from '../../integrations/datadog/datadog-schema.js';
import {
  validateCloudflareGet,
  validateCloudflareGraphql,
} from '../../integrations/cloudflare/cloudflare-api-adapter.js';
import {
  validateSlackRequest,
  type SlackOperation,
} from '../../integrations/slack/slack-api-adapter.js';
import {
  listChannelThreads,
  readSlackMessage,
  type NativeMessageClient,
} from '../../integrations/slack/message-client.js';
import { publicWebUrl, readWebPage, type WebReader } from '../../integrations/web/gemini-reader.js';
import {
  resolveOptimizelyProject,
  validateOptimizelyOperation,
} from '../../integrations/optimizely/optimizely-operations.js';
import { validateOpsgenieOperation } from '../../integrations/opsgenie/opsgenie-operations.js';

function webQuestion(value: unknown): string {
  const question = typeof value === 'string' ? value.trim() : '';
  if (question.length < 3 || question.length > 500)
    throw new Error('web_fetch requires a question of 3 to 500 characters');
  return question;
}

/** Typed, credential-free clients over the existing approved tool runtime.
 * Mastra createTool owns invocation. No ToolBroker instance, action journal,
 * checkout, publisher or old execution protocol is instantiated here. */
export function nativeReadServices(options: {
  configuration(): Promise<CoordinatorConfig>;
  cli?: { url: string; token: string; readinessRetryMs?: number };
  /** Page reads: Gemini's URL context, or the isolated web runtime. */
  web?: { reader: WebReader } | { url: string; token: string };
  /** Linked message reads; offered with an assigned, ready Slack instance. */
  messages?: NativeMessageClient;
}): NativeAgentOptions['services'] {
  return async (identity, signal, run) => {
    const config = await options.configuration();
    const current = coordinatorRunConfiguration(config, identity.teamId, identity.channelId);
    const profile = resolveChannelTools(
      {
        teamId: identity.teamId,
        channelId: identity.channelId,
        tools: current.tools,
      } as Parameters<typeof resolveChannelTools>[0],
      { gitlab: true },
    );
    const { cli } = options;
    const find = (kind: EffectiveToolName) => profile.tools.find((t) => t.name === kind);
    const webFetch = options.web ? find('webFetch') : undefined;
    const at = find('atlassian'),
      dd = find('datadog'),
      cf = find('cloudflare'),
      sl = find('slack'),
      op = find('optimizely'),
      og = find('opsgenie');
    const gl = profile.gitlab;
    const leftOut: Array<{ tool: string; reason: string }> = [];
    const reason = (error: unknown) =>
      (error instanceof Error ? error.message : String(error)).slice(0, 200);
    const assigned = [
      ...(gl ? ['gitlab'] : []),
      ...[at, dd, cf, sl, op, og].flatMap((t) => t?.name ?? []),
    ];
    let readiness: CliRuntimeReadiness | undefined;
    if (cli && assigned.length > 0) {
      const runtime = await fetchCliRuntimeReadiness(
        cli.url,
        cli.token,
        undefined,
        cli.readinessRetryMs,
      ).catch(reason);
      if (typeof runtime === 'string' || runtime.syncError) {
        const why = typeof runtime === 'string' ? runtime : 'tool configuration unavailable';
        leftOut.push(...assigned.map((tool) => ({ tool, reason: why })));
      } else readiness = runtime;
    }
    const status = (id: string) => readiness?.instances.find((i) => i.instanceId === id);
    const qualify = async <T>(
      tool: string,
      check: (() => T | Promise<T>) | false | null | undefined,
    ): Promise<T | undefined> => {
      if (!readiness || !check) return undefined;
      try {
        return await check();
      } catch (error) {
        leftOut.push({ tool, reason: reason(error) });
        return undefined;
      }
    };
    const gitlab = await qualify(
      'gitlab',
      gl && (() => verifyGitlabInstance(status(gl.instanceId), gl, identity.teamId)),
    );
    const atlassian = await qualify(
      'atlassian',
      at && (() => verifyAtlassianInstance(status(at.instanceId), at, identity.teamId)),
    );
    const datadog = await qualify(
      'datadog',
      cli && dd && (() => verifyDatadogInstance(status(dd.instanceId), dd, identity.teamId, cli)),
    );
    const cloudflare = await qualify(
      'cloudflare',
      cf && (() => verifyCloudflareInstance(status(cf.instanceId), cf, identity.teamId)),
    );
    const slack = await qualify(
      'slack',
      sl && (() => verifySlackInstance(status(sl.instanceId), sl, identity.teamId)),
    );
    const searchToken =
      slack && sl && status(sl.instanceId)?.slack?.searchScope === true
        ? run?.actionToken
        : undefined;
    const slackSearch = !!searchToken;
    const optimizely = await qualify(
      'optimizely',
      op && (() => verifyOptimizelyInstance(status(op.instanceId), op, identity.teamId)),
    );
    const opsgenie = await qualify(
      'opsgenie',
      og && (() => verifyOpsgenieInstance(status(og.instanceId), og, identity.teamId)),
    );
    // Per binding, so a continuation cannot cross runs or GitLab instances.
    // Holds the identities already returned, never rows.
    const mrPages = new Map<string, { query: string; returned: readonly string[] }>();
    const limits = { timeoutMs: 30000, maxOutputBytes: 48000 };
    const ref = (instanceId: string | undefined) => {
      signal.throwIfAborted();
      if (!instanceId) throw new Error('read service not assigned');
      return { instanceId, teamId: identity.teamId, ...limits };
    };
    const reply = (value: { status: string; output: string }): BrokerToolResult => {
      let data: unknown;
      try {
        data = JSON.parse(value.output);
      } catch {
        /* bounded plain-text service result */
      }
      return {
        ok: value.status === 'completed',
        output: value.output,
        operationId: 'native-read',
        ...(data === undefined ? {} : { data }),
      };
    };
    const unavailable = async (): Promise<never> => {
      throw new Error('Unavailable in native answer candidate');
    };
    const slackCall = async (
      operation: SlackOperation,
      args: unknown,
      actionToken?: string,
    ): Promise<BrokerToolResult> => {
      if (!cli || !slack) return unavailable();
      const response = await slackViaRuntime(
        {
          ...ref(sl?.instanceId),
          operation,
          arguments: validateSlackRequest(operation, args),
          binding: slack,
          ...(actionToken ? { actionToken } : {}),
        },
        cli.url,
        cli.token,
        signal,
      ).catch((error: unknown) => {
        if (operation === 'searchMessages') run?.searched('runtime_error');
        throw error;
      });
      if (operation === 'searchMessages') run?.searched(response.errorCategory ?? response.status);
      return reply(response);
    };
    return {
      unavailable: leftOut,
      enabled: new Set<EffectiveToolName>([
        ...(atlassian?.operations.length ? ['atlassian' as const] : []),
        ...(datadog ? ['datadog' as const] : []),
        ...(cloudflare ? ['cloudflare' as const] : []),
        ...(slack ? ['slack' as const] : []),
        ...(webFetch ? ['webFetch' as const] : []),
        ...(optimizely ? ['optimizely' as const] : []),
        ...(opsgenie ? ['opsgenie' as const] : []),
      ]),
      catalog: {
        gitlab: !!gitlab,
        atlassianOperations: atlassian?.operations,
        datadogTools: datadog?.tools,
        slackSearch,
        slackMessages: !!slack && !!options.messages,
        optimizelyProjects: optimizely?.projects,
        toolNotes: Object.fromEntries(
          current.tools.flatMap((t) => (t.note ? [[t.kind, t.note]] : [])),
        ),
      },
      services: {
        async optimizely(operation, args) {
          if (!cli || !optimizely) return unavailable();
          const validated = validateOptimizelyOperation(operation, args);
          if (validated.kind !== 'search' || validated.query || validated.project !== undefined)
            validated.project = resolveOptimizelyProject(
              optimizely.projects,
              validated.project,
            ).projectId;
          return reply(
            await optimizelyViaRuntime(
              {
                ...ref(op?.instanceId),
                operation: validated.kind,
                operationArgs: validated,
                binding: optimizely.binding,
              },
              cli.url,
              cli.token,
              signal,
            ),
          );
        },
        async opsgenie(operation, args) {
          if (!cli || !opsgenie) return unavailable();
          const validated = validateOpsgenieOperation(operation, args);
          return reply(
            await opsgenieViaRuntime(
              {
                ...ref(og?.instanceId),
                operation: validated.kind,
                operationArgs: validated,
                binding: opsgenie,
              },
              cli.url,
              cli.token,
              signal,
            ),
          );
        },
        async webFetch(input) {
          if (!webFetch || !options.web) return unavailable();
          if ('reader' in options.web) {
            const output = await readWebPage(
              options.web.reader,
              publicWebUrl(input.url),
              webQuestion(input.question),
              signal,
            );
            return { ok: true, output, operationId: 'native-web-fetch' };
          }
          const target = new URL(typeof input.url === 'string' ? input.url : '');
          if (
            !['http:', 'https:'].includes(target.protocol) ||
            target.username ||
            target.password ||
            (target.port && !['80', '443'].includes(target.port))
          )
            throw new Error('web_fetch requires a public HTTP(S) URL without credentials');
          const result = await webViaRuntime(
            {
              path: '/fetch',
              body: {
                instanceId: webFetch.instanceId,
                teamId: identity.teamId,
                url: target.href,
                maxOutputBytes: 48000,
              },
            },
            options.web.url,
            options.web.token,
            30000,
            signal,
          );
          if (Buffer.byteLength(result.output) > 48000)
            throw new Error('web_fetch output bound exceeded');
          return { ok: true, output: result.output, operationId: 'native-web-fetch' };
        },
        async gitlab(operation, args) {
          if (!cli || !gitlab || typeof operation !== 'string') return unavailable();
          if (!(GITLAB_READ_OPERATIONS as readonly string[]).includes(operation))
            return unavailable();
          const {
            page_offset: offset = 0,
            page_token: pageToken,
            ...filters
          } = args as Record<string, unknown>;
          const list = operation === 'list_merge_requests';
          if (
            list &&
            (typeof offset !== 'number' || !Number.isInteger(offset) || offset < 0 || offset > 99)
          )
            throw new Error('Invalid merge request page offset');
          const validatedArgs = validateGitlabOperation(operation, list ? filters : args);
          const query = list ? JSON.stringify(validatedArgs) : '';
          const started = typeof pageToken === 'string' ? mrPages.get(pageToken) : undefined;
          if (
            list &&
            (offset !== 0 || pageToken !== undefined) &&
            (!started || started.query !== query || offset !== started.returned.length)
          ) {
            throw new Error(
              'Merge request continuation unavailable for this query. Restart the page without page_offset or page_token and replace its earlier results.',
            );
          }
          // A continuation reads the page again and skips the rows already
          // returned, so a reordered page loses no row and only rows the
          // credential still reads reach the model. Every partial answer
          // issues its own token, so an issued history never changes.
          const mrPage = list
            ? {
                offset: Number(offset),
                token: randomUUID(),
                ...(started ? { returned: started.returned } : {}),
              }
            : undefined;
          const read = async (validated: ValidatedGitlabArgs) => {
            signal.throwIfAborted();
            const response = await gitlabViaRuntime(
              {
                ...ref(gitlab.instanceId),
                // The capture bound; the shared normalization bounds what
                // reaches the model.
                maxOutputBytes: 200000,
                operation: validated.kind,
                operationArgs: validated,
              },
              cli.url,
              cli.token,
              40000,
              signal,
            );
            if (response.status === 'not_run')
              return { refused: (response.refused ?? response.output).slice(0, 300) };
            // Bounded fields and collections, the trace report, the decoded
            // repository file.
            const normalized = normalizeGitlabOutput({
              operation: validated.kind,
              mergeRequestListPage: validated.kind === 'list_merge_requests' ? mrPage : undefined,
              project: operationScopeLabel(validated),
              status: response.status,
              httpStatus: response.httpStatus,
              output: response.output,
              truncated: response.truncated,
              error: response.error,
              ...('page' in validated ? { page: validated.page } : {}),
              ...('per_page' in validated ? { per_page: validated.per_page } : {}),
              ...(validated.kind === 'search' ? { scope: validated.scope } : {}),
              textMeta: response.textMeta,
            });
            if (
              mrPage &&
              normalized.ok &&
              Array.isArray(normalized.data) &&
              normalized.pagination.next_page_offset !== undefined
            ) {
              if (mrPages.size >= 16) mrPages.delete(mrPages.keys().next().value!);
              mrPages.set(mrPage.token, {
                query,
                returned: [
                  ...(mrPage.returned ?? []),
                  ...normalized.data.map(mergeRequestIdentity),
                ],
              });
            }
            return normalized;
          };
          const result = await read(validatedArgs);
          if ('refused' in result)
            return {
              ok: false,
              output: `failed (${validatedArgs.kind} @ ${operationScopeLabel(validatedArgs)}): [refused] ${result.refused}`,
              operationId: 'native-read',
            };
          const reread = async (next: ValidatedGitlabArgs) => {
            const answer = await read(next);
            if ('refused' in answer) throw new Error('GitLab read refused');
            return answer;
          };
          const normalized = await hintProjectPaths(
            await retrySmallerSearchPage(validatedArgs, result, reread),
            reread,
          );
          return {
            ok: normalized.ok,
            output: renderGitlabResultText(normalized),
            operationId: 'native-read',
            ...(normalized.ok ? { data: normalized.data } : {}),
            ...(normalized.ok && normalized.warnings.length > 0
              ? { warnings: normalized.warnings }
              : {}),
          };
        },
        async atlassian(operation, args) {
          if (!cli || typeof operation !== 'string') return unavailable();
          if (!atlassian?.operations.includes(operation)) return unavailable();
          return reply(
            await atlassianViaRuntime(
              {
                ...ref(at?.instanceId),
                operation,
                operationArgs: validateAtlassianOperation(operation, args),
                binding: atlassian,
              },
              cli.url,
              cli.token,
              signal,
            ),
          );
        },
        async datadogDescribe(input) {
          if (!datadog) return unavailable();
          return describeDatadogCatalog(datadog.tools, input);
        },
        async datadog(tool, args) {
          const entry = datadog?.tools.find((t) => t.name === tool);
          if (!cli || !entry || !datadog) return unavailable();
          return reply(
            await datadogViaRuntime(
              {
                ...ref(dd?.instanceId),
                tool,
                arguments: validateDatadogArguments(entry.inputSchema, args),
                binding: datadog.binding,
              },
              cli.url,
              cli.token,
              signal,
            ),
          );
        },
        async cloudflareGet(args) {
          if (!cli || !cloudflare) return unavailable();
          return reply(
            await cloudflareViaRuntime(
              {
                ...ref(cf?.instanceId),
                operation: 'get',
                request: validateCloudflareGet(args, {
                  restrictedZones: cloudflare.restrictedZones,
                  accountId: cloudflare.binding.accountId,
                  zoneIds: cloudflare.zones.map((z) => z.id),
                }),
                binding: cloudflare.binding,
              },
              cli.url,
              cli.token,
              signal,
            ),
          );
        },
        async cloudflareGraphql(args) {
          if (!cli || !cloudflare) return unavailable();
          return reply(
            await cloudflareViaRuntime(
              {
                ...ref(cf?.instanceId),
                operation: 'graphql',
                request: validateCloudflareGraphql(args, {
                  accountId: cloudflare.binding.accountId,
                  zoneIds: cloudflare.zones.map((z) => z.id),
                  restrictedZones: cloudflare.restrictedZones,
                }),
                binding: cloudflare.binding,
              },
              cli.url,
              cli.token,
              signal,
            ),
          );
        },
        slackGetUser: (args) => slackCall('getUser', args),
        slackLookupUserByEmail: (args) => slackCall('lookupByEmail', args),
        slackSearchMessages: (args) =>
          searchToken ? slackCall('searchMessages', args, searchToken) : unavailable(),
        async slackReadMessage(args) {
          if (!slack || !options.messages) return unavailable();
          return {
            ...(await readSlackMessage(options.messages, identity, args, signal, {
              search: slackSearch,
            })),
            operationId: 'native-slack-read',
          };
        },
        async slackChannelThreads(args) {
          if (!slack || !options.messages) return unavailable();
          return {
            ...(await listChannelThreads(options.messages, identity, args, signal)),
            operationId: 'native-slack-read',
          };
        },
      },
    };
  };
}
