import { ConfigUnavailable } from '../../src/application/configuration/native-configuration.js';
import { EventEmitter } from 'node:events';
import type { Pool } from 'pg';
import { expect, it } from 'vitest';
import { createNativeAgentStorage } from '../../src/infrastructure/storage/agent-storage.js';

it('keeps a held task lock connection error from crashing the process', async () => {
  const client = Object.assign(new EventEmitter(), {
    query: async () => ({ rows: [{ held: true }] }),
    release: () => undefined,
  });
  const pool = { options: { max: 11 }, connect: async () => client };
  const storage = createNativeAgentStorage(pool as unknown as Pool);
  const held = await storage.taskLock('task-1', 8);
  expect(() => held.emit('error', new Error('Connection terminated unexpectedly'))).not.toThrow();
  await storage.unlock(held, 'task-1');
  expect(client.listenerCount('error')).toBe(0);
});

/**
 * `native_agents.publications` in memory, keyed like the table (run, project),
 * answering exactly the statements `publicationGate` and
 * `publicationReceipts` send.
 */
function publicationsPool(options: { cancelled?: boolean; confirmAnswerLost?: boolean } = {}) {
  const rows = new Map<
    string,
    { task_key: string; run_id: string; project: string; outcome: string; evidence: unknown }
  >();
  const key = (run: unknown, project: unknown) => `${String(run)}\0${String(project)}`;
  const query = async (sql: string, params: unknown[]) => {
    const all = [...rows.values()];
    if (
      sql.startsWith(
        "SELECT 1 FROM native_agents.publications WHERE task_key=$1 AND outcome='uncertain'",
      )
    ) {
      const found = all.filter((row) => row.task_key === params[0] && row.outcome === 'uncertain');
      return { rowCount: found.length, rows: found };
    }
    if (sql.startsWith('INSERT INTO native_agents.publications')) {
      const existing = rows.get(key(params[1], params[2]));
      if (existing?.outcome === 'uncertain') return { rowCount: 0, rows: [] };
      rows.set(key(params[1], params[2]), {
        task_key: String(params[0]),
        run_id: String(params[1]),
        project: String(params[2]),
        outcome: 'uncertain',
        evidence: null,
      });
      return { rowCount: 1, rows: [{ run_id: params[1] }] };
    }
    if (sql.startsWith('UPDATE native_agents.publications SET outcome=')) {
      const row = rows.get(key(params[0], params[1]));
      if (row?.outcome !== 'uncertain') return { rowCount: 0, rows: [] };
      if (sql.includes("outcome='confirmed'") && options.cancelled)
        return { rowCount: 0, rows: [] };
      row.outcome = sql.includes("outcome='confirmed'") ? 'confirmed' : 'failed';
      row.evidence = JSON.parse(String(params[2]));
      // Committed, but the connection broke before its answer arrived.
      if (row.outcome === 'confirmed' && options.confirmAnswerLost)
        throw new Error('Connection terminated unexpectedly');
      return { rowCount: 1, rows: [{ run_id: row.run_id }] };
    }
    if (sql.startsWith('SELECT run_id,project,outcome,evidence FROM native_agents.publications')) {
      const found = all.filter(
        (row) =>
          row.task_key === params[0] && (row.run_id === params[1] || row.outcome === 'uncertain'),
      );
      return { rowCount: found.length, rows: found.map(({ task_key: _, ...rest }) => rest) };
    }
    throw new Error(`unexpected query: ${sql.slice(0, 80)}`);
  };
  return { rows, pool: { options: { max: 11 }, query } as unknown as Pool };
}

const identity = (run: string) =>
  ({ task_key: 'task-1', run_id: run, owner: 'owner-1' }) as unknown as Parameters<
    ReturnType<typeof createNativeAgentStorage>['publicationGate']
  >[0];

const record = (project: string) => ({
  state: 'completed',
  project,
  commit: 'c'.repeat(40),
  tree: 't'.repeat(40),
  branch: 'support-agent/0123456789abcdef',
  targetBranch: 'main',
  projectId: 4242,
  mrIid: 7,
  mrUrl: 'https://gitlab.example.com/group/project/-/merge_requests/7',
  media: [],
  lastError: null,
});

it('publication receipts: uncertain before the first remote effect, confirmed with the record after', async () => {
  const { rows, pool } = publicationsPool();
  const storage = createNativeAgentStorage(pool);
  const gate = storage.publicationGate(identity('run-1'), async () => {});
  const outcomes: string[] = [];
  const published = await gate('group/project', async (beforeRemote) => {
    await beforeRemote();
    outcomes.push(rows.get('run-1\0group/project')!.outcome);
    return record('group/project');
  });
  expect(outcomes).toEqual(['uncertain']);
  expect(published.mrIid).toBe(7);
  expect(await storage.publicationReceipts(identity('run-1'))).toEqual([
    {
      run_id: 'run-1',
      project: 'group/project',
      outcome: 'confirmed',
      evidence: record('group/project'),
    },
  ]);
  // A second publication of the same project in the run takes the receipt through uncertain again.
  await gate('group/project', async (beforeRemote) => {
    await beforeRemote();
    outcomes.push(rows.get('run-1\0group/project')!.outcome);
    return record('group/project');
  });
  expect(outcomes).toEqual(['uncertain', 'uncertain']);
});

it('publication receipts: a refusal before any remote effect leaves none, a definite failure is failed, an uncertain one stays and refuses the next', async () => {
  const { rows, pool } = publicationsPool();
  const storage = createNativeAgentStorage(pool);
  const gate = storage.publicationGate(identity('run-1'), async () => {});
  await expect(
    gate('group/project', async () => {
      throw new Error('publication refused: verify first');
    }),
  ).rejects.toThrow(/verify first/);
  expect(rows.size).toBe(0);
  await expect(
    gate('group/project', async (beforeRemote) => {
      await beforeRemote();
      throw new Error('remote rejected the push: declined');
    }),
  ).rejects.toThrow(/declined/);
  expect(rows.get('run-1\0group/project')).toMatchObject({
    outcome: 'failed',
    evidence: { error: 'remote rejected the push: declined' },
  });
  await expect(
    gate('group/project', async (beforeRemote) => {
      await beforeRemote();
      throw Object.assign(new Error('push outcome uncertain: timed out'), { uncertain: true });
    }),
  ).rejects.toThrow(/timed out/);
  expect(rows.get('run-1\0group/project')?.outcome).toBe('uncertain');
  // A later run of the same task: refused before its send runs at all.
  let sent = false;
  await expect(
    storage.publicationGate(identity('run-2'), async () => {})('other/project', async () => {
      sent = true;
      return record('other/project');
    }),
  ).rejects.toThrow(/publication_uncertain_do_not_replay/);
  expect(sent).toBe(false);
  // The answer of the later run reports it.
  expect(await storage.publicationReceipts(identity('run-2'))).toEqual([
    { run_id: 'run-1', project: 'group/project', outcome: 'uncertain', evidence: null },
  ]);
});

it('preserves uncertainty if settings refuse a publication after remote writes were admitted', async () => {
  const { rows, pool } = publicationsPool();
  const gate = createNativeAgentStorage(pool).publicationGate(identity('run-1'), async () => {});
  const refusal = new ConfigUnavailable('CONFIG_TIMEOUT', true);
  await expect(
    gate('group/project', async (beforeRemote) => {
      await beforeRemote();
      throw refusal;
    }),
  ).rejects.toMatchObject({ uncertain: true });
  expect(rows.get('run-1\0group/project')?.outcome).toBe('uncertain');
});

it('publication receipts: GitLab took it but the run was cancelled meanwhile: unconfirmed, marked uncertain', async () => {
  const { rows, pool } = publicationsPool({ cancelled: true });
  const storage = createNativeAgentStorage(pool);
  const failure = await storage
    .publicationGate(identity('run-1'), async () => {})('group/project', async (beforeRemote) => {
      await beforeRemote();
      return record('group/project');
    })
    .catch((error: unknown) => error);
  expect(failure).toMatchObject({ uncertain: true });
  expect(String((failure as Error).message)).toMatch(/publication_confirmation_uncertain/);
  expect(rows.get('run-1\0group/project')?.outcome).toBe('uncertain');
});

it('publication receipts: a confirmation whose answer is lost is uncertain, never a sure failure (C-R3-01)', async () => {
  const { rows, pool } = publicationsPool({ confirmAnswerLost: true });
  const storage = createNativeAgentStorage(pool);
  const failure = await storage
    .publicationGate(identity('run-1'), async () => {})('group/project', async (beforeRemote) => {
      await beforeRemote();
      return record('group/project');
    })
    .catch((error: unknown) => error);
  // The caller keeps its pending watch: the poller's recovery finds the receipt confirmed.
  expect(failure).toMatchObject({ uncertain: true });
  expect(String((failure as Error).message)).toMatch(/Connection terminated/);
  expect(rows.get('run-1\0group/project')).toMatchObject({
    outcome: 'confirmed',
    evidence: record('group/project'),
  });
});
