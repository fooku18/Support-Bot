import { testModel, testSelection } from '../model-fixture.js';
import { vi } from 'vitest';
import type { Pool } from 'pg';
import type { PostgresStore } from '@mastra/pg';
import { compileDocument } from '../../../admin/src/compile.js';
import { createNativeAgentService } from '../../src/application/agent-service.js';
import { digest } from '../../src/application/agent-support.js';
import type { CodingBinding } from '../../src/application/bindings/coding.js';
import type { SandboxRuntime } from '../../src/application/bindings/sandbox-runtime.js';
import { deriveCoordinatorConfig } from '../../src/application/configuration/config.js';
import { buildTaskKey } from '../../src/contracts/protocol.js';
import type {
  NativeAgentInput,
  NativeAgentOptions,
  NativeAgentSender,
} from '../../src/application/agent-options.js';

export const RUN = '7f0c6a3e-2b1d-4c5e-9a8f-0e1d2c3b4a59';
export const request: NativeAgentInput = {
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

const GITLAB = {
  id: 'ti_4242000000000001',
  teamId: 'T1',
  kind: 'gitlab',
  label: 'Synthetic GitLab',
  status: 'enabled',
  credentialVersion: 1,
  host: 'gitlab.example.com',
  settings: {},
  hasCredential: true,
};

export function setupSandboxService(
  extra: Partial<CodingBinding> = {},
  more: {
    send?: NativeAgentSender;
    mergeRequestStatus?: NativeAgentOptions['mergeRequestStatus'];
    codingModel?: boolean;
    /** The channel has a ready GitLab assignment (read on every configuration read). */
    gitlab?: () => boolean;
    /** Answers queries the default handler doesn't know (null: not handled). */
    query?: (sql: string, values: unknown[]) => { rows: unknown[]; rowCount: number } | null;
    /** The task lock's advisory lock answer. */
    held?: boolean;
    /** The framework's run store (inspection of suspended runs). */
    storage?: unknown;
    /** Answers the task lock's connection doesn't know (null: the default). */
    clientQuery?: (sql: string, values: unknown[]) => { rows: unknown[]; rowCount: number } | null;
    /** Sees each configuration the service reads. */
    configured?: (cfg: object) => void;
    options?: Partial<NativeAgentOptions>;
  } = {},
) {
  const taskKey = buildTaskKey(request);
  const row = {
    run_id: RUN,
    task_key: taskKey,
    owner: 'owner-1',
    accepted: request,
    execution_policy_hash: 'hash',
  };
  const queries: string[] = [];
  const query = vi.fn(async (sql: string, values: unknown[] = []) => {
    queries.push(sql);
    const answered = more.query?.(sql, values);
    if (answered) return answered;
    if (sql.startsWith('SELECT * FROM native_agents.requests WHERE run_id'))
      return { rows: [row], rowCount: 1 };
    if (sql.startsWith('SELECT owner FROM native_agents.tasks'))
      return { rows: [{ owner: row.owner }], rowCount: 1 };
    if (sql.includes('WITH current_owner AS') && sql.includes("SELECT $1,'cancel',$2")) {
      const owned = values[2] === taskKey && values[3] === row.owner;
      return { rows: owned ? [{}] : [], rowCount: Number(owned) };
    }
    if (sql.startsWith('SELECT r.input_receipts')) return { rows: [], rowCount: 0 };
    // `!mute`: an unmuted thread.
    if (sql.startsWith('SELECT 1 FROM native_agents.thread_state'))
      return { rows: [], rowCount: 0 };
    // `!fork`: no fork made this thread.
    if (/^SELECT (?:1|\*) FROM native_agents\.forks WHERE task_key=/.test(sql))
      return { rows: [], rowCount: 0 };
    if (sql.includes("accepted->>'phase'='coding'")) return { rows: [], rowCount: 0 };
    if (sql.startsWith('SELECT q.run_id, q.owner FROM native_agents.requests q JOIN'))
      return { rows: [], rowCount: 0 };
    // The stopped:no-answer marker: an answer from the model here.
    if (
      sql.startsWith('SELECT action FROM native_agents.actions WHERE run_id=$1 AND action IN') ||
      sql.startsWith('SELECT 1 FROM native_agents.actions WHERE run_id=$1 AND action=$2')
    )
      return { rows: [], rowCount: 0 };
    throw new Error(`unexpected query: ${sql}`);
  });
  const sandbox = {
    afterCancel: vi.fn(async () => {}),
    pass: vi.fn(async () => {}),
  };
  const coding: CodingBinding = {
    mode: 'sandbox',
    version: 'sandbox-4',
    publish: false,
    sandbox: sandbox as unknown as SandboxRuntime,
    prepare: async () => undefined,
    ...extra,
  };
  const client = {
    on: vi.fn(),
    off: vi.fn(),
    release: vi.fn(),
    query: vi.fn(async (sql: string, values: unknown[] = []) => {
      queries.push(sql);
      const answered = more.clientQuery?.(sql, values);
      if (answered) return answered;
      if (sql.includes('pg_try_advisory_lock')) return { rows: [{ held: more.held ?? true }] };
      // The admission of a new request (and its task) succeeds.
      if (sql.trimStart().startsWith('INSERT INTO native_agents.'))
        return { rows: [{ run_id: 'admitted' }], rowCount: 1 };
      return { rows: [], rowCount: 0 };
    }),
  };
  const connect = vi.fn(async () => client);
  const services = vi.fn();
  const warn = vi.fn();
  const service = createNativeAgentService({
    ...(more.send ? { send: more.send } : {}),
    ...(more.mergeRequestStatus ? { mergeRequestStatus: more.mergeRequestStatus } : {}),
    pool: { options: { max: 10 }, connect, query } as unknown as Pool,
    log: { info() {}, warn, error() {} },
    storage: (more.storage ?? {}) as PostgresStore,
    configuration: async () => {
      const cfg = deriveCoordinatorConfig(
        compileDocument(1, {
          installations: [
            {
              teamId: 'T1',
              teamName: 'Synthetic',
              botUserId: 'UBOT',
              botId: 'B1',
              trustedBotSenders: [],
            },
          ],
          channels: [{ teamId: 'T1', channelId: 'C1', enabled: true }],
          codingModelAssignments: more.codingModel
            ? [{ teamId: 'T1', channelId: null, modelKey: 'coder' }]
            : [],
          toolInstances: more.gitlab?.() ? [GITLAB] : [],
          toolStatuses: more.gitlab?.()
            ? [
                {
                  instanceId: GITLAB.id,
                  state: 'ready',
                  detail: 'synthetic',
                  credentialVersion: 1,
                  reporter: 'fixture',
                  toolsCount: 24,
                  reportedAt: Date.now(),
                },
              ]
            : [],
          channelTools: more.gitlab?.()
            ? [{ teamId: 'T1', channelId: 'C1', kind: 'gitlab', instanceId: GITLAB.id }]
            : [],
        } as never),
        {
          modelPolicy: {
            defaultKey: 'test',
            models: [testSelection('test', 'synthetic'), testSelection('coder', 'coder')],
          },
          admission: { global: 5, perThread: 1 },
          execution: { maxInferenceInvocations: 4 },
        },
      );
      await more.configured?.(cfg);
      return cfg;
    },
    authority: vi.fn().mockResolvedValue(undefined),
    bindModel: (selection) => testModel('http://unused', 'synthetic', selection),
    instructions: 'Synthetic',
    services,
    channelInstructions: async () => '',
    limits: { outputTokens: 100, maxSteps: 2, timeoutMs: 1000 },
    coding,
    ...more.options,
  });
  return {
    service,
    warn,
    sandbox,
    connect,
    client,
    queries,
    services,
    workspaceId: digest(taskKey),
    row,
  };
}
