import { createTool } from '@mastra/core/tools';
import { z } from 'zod';
import {
  GITLAB_READ_OPERATIONS,
  isGitlabOperationName,
} from '../../integrations/gitlab/gitlab-operations.js';
import { nativeOperationCapability } from './discovery.js';
import {
  createServiceToolDefinitions,
  type BrokerToolCatalogOptions,
  type BrokerToolReply,
} from '../../integrations/tools/service-catalog.js';
import type {
  ServiceToolHandlers,
  WebFetchCheck,
} from '../../integrations/tools/runtime-client.js';
import type { WebAccessIdentity } from '../agents/shared.js';
import type { WebLookupTaintMode } from '../../application/web-access.js';
import { frameworkRunId } from '../run-identity.js';
import type { EffectiveToolName } from '../../integrations/tools/tool-profile.js';
import { OPTIMIZELY_TOOLS } from '../../integrations/optimizely/optimizely-operations.js';
import { OPSGENIE_TOOLS } from '../../integrations/opsgenie/opsgenie-operations.js';

// Keep the broker's structured result for scripts. When the model text embeds
// that JSON, store only the surrounding header and warnings alongside it.
function storedRead({ result, content }: BrokerToolReply) {
  const text = content.map((part) => part.text).join('\n');
  const { output, ...fields } = result;
  const json = JSON.stringify(result.data);
  if (result.ok && json !== undefined) {
    const at = text.indexOf(json);
    if (at >= 0)
      return {
        result: fields,
        beforeData: text.slice(0, at),
        afterData: text.slice(at + json.length),
      };
  }
  // Plain text, errors and specialized renderings (such as a job trace).
  return text.endsWith(output)
    ? { result, prefix: text.slice(0, text.length - output.length) }
    : { result, modelText: text };
}

/** Reuse typed service contracts, never the broker's execution/state machine.
 * Credential-owning transports stay behind trusted closures. Search requiring
 * an action token is omitted unless the existing scoped transport qualified it. */
export function createReadServiceTools(options: {
  services: Pick<
    ServiceToolHandlers,
    | 'gitlab'
    | 'atlassian'
    | 'datadogDescribe'
    | 'datadog'
    | 'cloudflareGraphql'
    | 'cloudflareGet'
    | 'slackGetUser'
    | 'slackLookupUserByEmail'
    | 'slackSearchMessages'
  > &
    Partial<
      Pick<
        ServiceToolHandlers,
        'webFetch' | 'slackReadMessage' | 'slackChannelThreads' | 'optimizely' | 'opsgenie'
      >
    >;
  enabled: ReadonlySet<EffectiveToolName>;
  catalog: BrokerToolCatalogOptions;
  authorize(capability: string): Promise<void>;
  /**
   * The web access policy: its `WEB_LOOKUP_TAINT_MODE` and its URL check for
   * the calling conversation. Without it `web_fetch` reads nothing. The mode
   * also picks the `web_fetch` description: only `enforce` tells the model
   * which URLs it may pass. `log` changes nothing the model sees, so its
   * `web_lookup_taint_would_block` lines count what the model would do.
   */
  webAccess?: {
    mode: WebLookupTaintMode;
    check(identity: WebAccessIdentity): WebFetchCheck;
  };
}) {
  const allowed = new Set<string>([
    ...GITLAB_READ_OPERATIONS,
    ...(options.catalog.atlassianOperations ?? []),
    'datadog_describe_tools',
    'datadog_call',
    'cloudflare_graphql',
    'cloudflare_get',
    'slack_get_user',
    'slack_lookup_user_by_email',
    'web_fetch',
    ...Object.values(OPTIMIZELY_TOOLS),
    ...Object.values(OPSGENIE_TOOLS),
    ...(options.catalog.slackMessages ? ['slack_read_message', 'slack_channel_threads'] : []),
    ...(options.catalog.slackSearch ? ['slack_search_messages'] : []),
  ]);
  // The shared catalog closes over method references; unselected workspace/write
  // handlers are never exposed or executed. No new schema facade or transport.
  const definitions = createServiceToolDefinitions(
    {
      ...options.services,
      webFetch: options.services.webFetch ?? unavailable,
      optimizely: options.services.optimizely ?? unavailable,
      opsgenie: options.services.opsgenie ?? unavailable,
      slackReadMessage: options.services.slackReadMessage ?? unavailable,
      slackChannelThreads: options.services.slackChannelThreads ?? unavailable,
    },
    options.enabled,
    {
      ...options.catalog,
      // Without the policy every URL is refused, as in `enforce`.
      webFetchProvenance: (options.webAccess?.mode ?? 'enforce') === 'enforce',
    },
  ).filter((d) => allowed.has(d.name));
  const webFetch = async (
    args: { url?: unknown; question?: unknown },
    context: Parameters<NonNullable<ReturnType<typeof createTool>['execute']>>[1] | undefined,
  ) => {
    if (!options.services.webFetch) return unavailable();
    const agent = context?.agent;
    const runId = frameworkRunId(context?.requestContext);
    const check = options.webAccess?.check({
      ...(agent?.threadId ? { threadId: agent.threadId } : {}),
      ...(agent?.resourceId ? { resourceId: agent.resourceId } : {}),
      ...(runId ? { runId } : {}),
      remembered: true,
    });
    const result = await options.services.webFetch(args, check);
    return { result, content: [{ type: 'text' as const, text: result.output }] };
  };
  const describe = ({ name, description }: { name: string; description: string }) => {
    const note = options.catalog.toolNotes?.[nativeOperationCapability(name) ?? ''];
    return note ? `${description}\n\nWorkspace admin note: ${note}` : description;
  };
  return Object.fromEntries(
    definitions.map((d) => [
      d.name,
      createTool({
        id: d.name,
        description: describe(d),
        inputSchema: isGitlabOperationName(d.name)
          ? z.object(d.inputSchema).strict()
          : z.object(d.inputSchema),
        execute: async (args, context) => {
          const capability = nativeOperationCapability(d.name);
          if (!capability) throw new Error('unavailable service');
          await options.authorize(capability);
          const result =
            d.name === 'web_fetch' ? await webFetch(args, context) : await d.handler(args);
          await options.authorize(capability);
          return storedRead(result);
        },
        toModelOutput: (reply) => {
          const read = reply as ReturnType<typeof storedRead> | undefined;
          if (read && typeof read.beforeData === 'string')
            return {
              type: 'text',
              value: read.beforeData + JSON.stringify(read.result.data) + read.afterData,
            };
          if (
            read &&
            typeof read === 'object' &&
            ('prefix' in read || 'modelText' in read) &&
            'output' in read.result
          )
            return {
              type: 'text',
              value: read.modelText ?? (read.prefix ?? '') + read.result.output,
            };
          const content = (reply as Partial<BrokerToolReply> | null)?.content;
          return Array.isArray(content)
            ? { type: 'text', value: content.map((part) => part.text).join('\n') }
            : { type: 'json', value: reply };
        },
      }),
    ]),
  );
}

async function unavailable(): Promise<never> {
  throw new Error('This read is not configured');
}
