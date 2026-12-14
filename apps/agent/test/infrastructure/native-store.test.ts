import type { Pool } from 'pg';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const framework = vi.hoisted(() => ({ init: vi.fn(), getWorkflowRunById: vi.fn() }));
vi.mock('@mastra/pg', () => ({
  PostgresStore: class {
    init = framework.init;
    getStore = async () => ({ getWorkflowRunById: framework.getWorkflowRunById });
  },
}));
const migrations = vi.hoisted(() => ({ migrate: vi.fn(), pending: vi.fn() }));
vi.mock('../../src/infrastructure/storage/native-migrations.js', () => ({
  migrateNative: migrations.migrate,
  pendingNativeMigrations: migrations.pending,
}));

const {
  checkNativeStorage,
  NATIVE_STORAGE_VERSION,
  provisionNativeApplication,
  upgradeNativeApplication,
} = await import('../../src/infrastructure/storage/native-store.js');

const seal = JSON.stringify({ version: NATIVE_STORAGE_VERSION });
const publicationGrant =
  'GRANT INSERT,UPDATE(outcome,evidence) ON native_agents.publications TO native_answer;';

/** A maintenance or runtime pool that records every statement, in order with
 * the migration run. */
function pool(answer: (sql: string) => Record<string, unknown>[] = () => []) {
  const steps: string[] = [];
  migrations.migrate.mockImplementation(async () => steps.push('migrate'));
  const fake = {
    query: async (sql: string) => {
      steps.push(sql);
      if (sql.startsWith('SELECT current_user, current_database() AS db')) {
        const rows = answer(sql);
        return { rows: rows.length ? rows : [{ current_user: 'postgres', db: 'native_answer' }] };
      }
      if (sql.includes("obj_description(oid,'pg_namespace')")) return { rows: [{ seal }] };
      if (sql.includes('format(')) return { rows: [{ sql: 'COMMENT' }] };
      const rows = answer(sql);
      return { rows, rowCount: rows.length };
    },
  };
  return { pool: fake as unknown as Pool, steps };
}

const runtime = {
  current_user: 'native_answer',
  db: 'native_answer',
  rolsuper: false,
  rolcreatedb: false,
  rolcreaterole: false,
  rolreplication: false,
  db_create: false,
  framework_create: false,
  app_create: false,
  public_create: false,
  seal,
};

beforeEach(() => {
  vi.clearAllMocks();
  migrations.pending.mockResolvedValue([]);
});

describe('native store grants', () => {
  it('grants the runtime its publication receipt columns when provisioning', async () => {
    const { pool: maintenance, steps } = pool();
    await provisionNativeApplication(maintenance);
    const grants = steps.at(-1)!;
    expect(steps.indexOf('migrate')).toBeLessThan(steps.length - 1);
    expect(grants).toContain(
      'GRANT SELECT ON ALL TABLES IN SCHEMA native_agents TO native_answer;',
    );
    expect(grants).toContain(publicationGrant);
    expect(grants).toContain(
      'GRANT INSERT,UPDATE(status,draft,pipeline_status,user_notes_count,watch_text,status_ts,status_sha256,updated_at,ended_at,digest) ON native_agents.merge_requests TO native_answer;',
    );
    expect(grants).toContain(
      'GRANT EXECUTE ON FUNCTION native_agents.release_notice_claim(uuid,text) TO native_answer;',
    );
    expect(grants).toContain(
      'GRANT EXECUTE ON FUNCTION native_agents.release_mention_reply(uuid,text,text) TO native_answer;',
    );
    expect(grants).toContain(
      'GRANT INSERT,UPDATE(outcome,run_id) ON native_agents.gitlab_mentions TO native_answer;',
    );
    expect(grants).toContain(
      'GRANT INSERT,UPDATE(muted_by,muted_at,mute_ts,restarted_by,restarted_at,restart_event_id) ON native_agents.thread_state TO native_answer;',
    );
    expect(grants).toContain(
      'GRANT INSERT,UPDATE(root_ts,task_key,run_id,source_reply_ts,failed,cleared_at) ON native_agents.forks TO native_answer;',
    );
    expect(grants).not.toMatch(/DELETE[^;]*native_agents\.forks/);
  });

  it('grants them again after the migrations of an upgrade', async () => {
    const { pool: maintenance, steps } = pool();
    await upgradeNativeApplication(maintenance);
    expect(steps.at(-2)).toBe('migrate');
    expect(steps.at(-1)).toContain(publicationGrant);
  });
});

describe('checkNativeStorage', () => {
  const grants = {
    insert: true,
    outcome: true,
    evidence: true,
    followup: true,
    followup_state: true,
    followup_text: true,
    followup_due: true,
    followup_count: true,
    mr_insert: true,
    mr_update: true,
    notice_release: true,
    mention_insert: true,
    mention_outcome: true,
    mention_run: true,
    mention_release: true,
    state_insert: true,
    state_update: true,
    fork_insert: true,
    fork_update: true,
    studio_insert: true,
    studio_private: true,
  };
  let steps: string[] = [];
  const check = (granted: Record<string, boolean>) => {
    const store = pool((sql) =>
      sql.startsWith('SELECT current_user')
        ? [runtime]
        : sql.includes('native_agents.publications')
          ? [granted]
          : [],
    );
    steps = store.steps;
    return checkNativeStorage(store.pool);
  };

  it('accepts the runtime with the publication receipt grants', async () => {
    await check(grants);
    expect(framework.getWorkflowRunById).toHaveBeenCalledOnce();
  });

  it('refuses a missing publication insert or receipt update grant', async () => {
    for (const missing of ['insert', 'outcome', 'evidence'])
      await expect(check({ ...grants, [missing]: false })).rejects.toThrow(
        'native publication receipts unavailable',
      );
    expect(framework.getWorkflowRunById).not.toHaveBeenCalled();
  });

  it('refuses a missing follow-up insert or update grant', async () => {
    for (const missing of [
      'followup',
      'followup_state',
      'followup_text',
      'followup_due',
      'followup_count',
    ])
      await expect(check({ ...grants, [missing]: false })).rejects.toThrow(
        'native follow-ups unavailable',
      );
    expect(framework.getWorkflowRunById).not.toHaveBeenCalled();
  });

  it('refuses a missing merge request insert, update or notice release grant', async () => {
    for (const missing of ['mr_insert', 'mr_update', 'notice_release'])
      await expect(check({ ...grants, [missing]: false })).rejects.toThrow(
        'native merge request records unavailable',
      );
    expect(framework.getWorkflowRunById).not.toHaveBeenCalled();
  });

  it('refuses a missing GitLab mention insert, update or reply release grant', async () => {
    for (const missing of ['mention_insert', 'mention_outcome', 'mention_run', 'mention_release'])
      await expect(check({ ...grants, [missing]: false })).rejects.toThrow(
        'native GitLab mention records unavailable',
      );
    expect(framework.getWorkflowRunById).not.toHaveBeenCalled();
  });

  it('refuses a missing thread state insert or update grant', async () => {
    for (const missing of ['state_insert', 'state_update'])
      await expect(check({ ...grants, [missing]: false })).rejects.toThrow(
        'native thread state unavailable',
      );
    expect(framework.getWorkflowRunById).not.toHaveBeenCalled();
  });

  it('refuses a missing fork insert or update grant', async () => {
    for (const missing of ['fork_insert', 'fork_update'])
      await expect(check({ ...grants, [missing]: false })).rejects.toThrow(
        'native forks unavailable',
      );
    expect(framework.getWorkflowRunById).not.toHaveBeenCalled();
  });

  it('refuses a missing Studio web access insert or latch update grant', async () => {
    for (const missing of ['studio_insert', 'studio_private'])
      await expect(check({ ...grants, [missing]: false })).rejects.toThrow(
        'native Studio web access unavailable',
      );
    expect(framework.getWorkflowRunById).not.toHaveBeenCalled();
  });

  it('refuses a store that lacks a migration before it reads the grants', async () => {
    migrations.pending.mockResolvedValue(['0003-publications']);
    await expect(check(grants)).rejects.toThrow('native store lacks migrations 0003-publications');
    expect(steps.some((sql) => sql.includes('native_agents.publications'))).toBe(false);
  });
});
