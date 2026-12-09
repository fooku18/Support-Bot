import type { Pool, PoolClient } from 'pg';
import { describe, expect, it } from 'vitest';
import { migrationStatus } from '../../src/contracts/migration-status.js';
import {
  awaitNativeMigrations,
  NATIVE_MIGRATIONS,
  pendingNativeMigrations,
} from '../../src/infrastructure/storage/native-migrations.js';

const names = NATIVE_MIGRATIONS.map((migration) => migration.name);

let grantsMissing = 0;

function storeWith(...states: Array<string[] | { code: string }>) {
  const calls: string[] = [];
  const pool = {
    query: async (sql: string) => {
      if (sql.includes('has_table_privilege')) return { rows: [{ missing: grantsMissing }] };
      calls.push(sql);
      const state = states.length > 1 ? states.shift()! : states[0]!;
      if (!Array.isArray(state)) throw Object.assign(new Error('refused'), state);
      return { rows: state.map((id) => ({ id })) };
    },
  };
  return { pool: pool as unknown as Pool, calls };
}

describe('native migrations', () => {
  it('lists append-only IDs in order', () => {
    expect(names).toEqual([
      '0001-baseline',
      '0002-drop-exports',
      '0003-publications',
      '0004-mcp-run-pins',
      '0005-followups',
      '0006-recurring-followups',
      '0007-merge-requests',
      '0008-release-notice-claim',
      '0009-gitlab-mentions',
      '0010-release-mention-reply',
      '0011-merge-request-digests',
    ]);
    expect([...names].sort()).toEqual(names);
  });

  it('reports 0003-publications pending on a store migrated to 0002', async () => {
    expect(await pendingNativeMigrations(storeWith(names.slice(0, 2)).pool)).toEqual([
      '0003-publications',
      '0004-mcp-run-pins',
      '0005-followups',
      '0006-recurring-followups',
      '0007-merge-requests',
      '0008-release-notice-claim',
      '0009-gitlab-mentions',
      '0010-release-mention-reply',
      '0011-merge-request-digests',
    ]);
  });

  it('lets an image that predates 0003-publications run on a store that has it', () => {
    expect(migrationStatus('native', names.slice(0, 2), names)).toEqual({
      pending: [],
      ahead: [
        '0003-publications',
        '0004-mcp-run-pins',
        '0005-followups',
        '0006-recurring-followups',
        '0007-merge-requests',
        '0008-release-notice-claim',
        '0009-gitlab-mentions',
        '0010-release-mention-reply',
        '0011-merge-request-digests',
      ],
    });
  });

  it('reports every migration pending before the version table or its grant exists', async () => {
    expect(await pendingNativeMigrations(storeWith({ code: '42P01' }).pool)).toEqual(names);
    expect(await pendingNativeMigrations(storeWith({ code: '42501' }).pool)).toEqual(names);
    await expect(pendingNativeMigrations(storeWith({ code: '08006' }).pool)).rejects.toThrow(
      'refused',
    );
  });

  it('passes a store migrated by a later image and refuses a gap', async () => {
    expect(await pendingNativeMigrations(storeWith([...names, '9999-later']).pool)).toEqual([]);
    await expect(
      pendingNativeMigrations(storeWith([names[0]!, '0001-other', ...names.slice(1)]).pool),
    ).rejects.toThrow('out of order');
    await expect(pendingNativeMigrations(storeWith(names.slice(1)).pool)).rejects.toThrow(
      'native migrations out of order',
    );
  });

  it('stays pending until the runtime may read every application table', async () => {
    grantsMissing = 1;
    try {
      expect(await pendingNativeMigrations(storeWith(names).pool)).toEqual(['runtime grants']);
    } finally {
      grantsMissing = 0;
    }
    expect(await pendingNativeMigrations(storeWith(names).pool)).toEqual([]);
  });

  it('waits until the maintenance run has applied every migration', async () => {
    const lines: string[] = [];
    const { pool, calls } = storeWith({ code: '42P01' }, names.slice(0, 1), names);
    await awaitNativeMigrations(pool, 10_000, (line) => lines.push(line), 1);
    expect(calls).toHaveLength(3);
    expect(lines).toEqual([`waiting for native migrations: ${names.join(', ')}`]);
  });

  it('gives up after the wait', async () => {
    await expect(awaitNativeMigrations(storeWith([]).pool, 0, () => undefined)).rejects.toThrow(
      'native store lacks migrations 0001-baseline',
    );
  });
});

describe('0003-publications', () => {
  const publications = NATIVE_MIGRATIONS.find(
    (migration) => migration.name === '0003-publications',
  )!;
  const preShape = {
    kind: 'r',
    columns: [
      ['task_key', 'text', true, false],
      ['run_id', 'uuid', true, false],
      ['project', 'text', true, false],
      ['outcome', 'text', true, false],
      ['evidence', 'jsonb', false, false],
    ],
    constraints: [
      'FOREIGN KEY (run_id) REFERENCES native_agents.requests(run_id)',
      'PRIMARY KEY (run_id, project)',
    ],
  };

  /** A migration client whose catalog shows `shape` for the table (none when
   * undefined) and `rows` rows in it. */
  async function migrate(shape: unknown, rows = 0) {
    const calls: string[] = [];
    const client = {
      query: async (sql: string) => {
        calls.push(sql.replace(/\s+/g, ' ').trim());
        if (sql.includes('json_build_object')) return { rows: shape ? [{ shape }] : [] };
        if (sql.startsWith('SELECT 1 FROM native_agents.publications'))
          return { rows: Array(rows).fill({}), rowCount: rows };
        return { rows: [], rowCount: 0 };
      },
    };
    const outcome = await publications.up(client as unknown as PoolClient).then(
      () => 'applied',
      (error: unknown) => error,
    );
    return { calls, outcome };
  }
  const ddl = (calls: string[]) => calls.filter((sql) => /^(CREATE|DROP|LOCK)/.test(sql));
  const create =
    'CREATE TABLE native_agents.publications ( task_key text NOT NULL, run_id uuid NOT NULL REFERENCES native_agents.requests, project text NOT NULL, outcome text NOT NULL, evidence jsonb, PRIMARY KEY(run_id,project))';

  it('creates the pre-#51 table without IF NOT EXISTS', async () => {
    const { calls, outcome } = await migrate(undefined);
    expect(outcome).toBe('applied');
    expect(calls[0]).toBe('SET LOCAL search_path TO pg_catalog');
    expect(ddl(calls)).toEqual([create]);
  });

  it('adopts an orphan table of the pre-#51 shape without DDL', async () => {
    const { calls, outcome } = await migrate(preShape, 1);
    expect(outcome).toBe('applied');
    expect(ddl(calls)).toEqual([]);
  });

  it('recreates an empty table of another shape', async () => {
    for (const shape of [
      { ...preShape, columns: preShape.columns.slice(0, 4) },
      {
        ...preShape,
        columns: [...preShape.columns.slice(0, 4), ['evidence', 'json', false, false]],
      },
      { ...preShape, columns: [['task_key', 'text', false, false], ...preShape.columns.slice(1)] },
      { ...preShape, columns: [['task_key', 'text', true, true], ...preShape.columns.slice(1)] },
      { ...preShape, constraints: ['PRIMARY KEY (run_id, project)'] },
      { ...preShape, constraints: [...preShape.constraints, 'UNIQUE (task_key)'] },
      { ...preShape, kind: 'v' },
    ]) {
      const { calls, outcome } = await migrate(shape);
      expect(outcome).toBe('applied');
      expect(ddl(calls)).toEqual([
        'LOCK TABLE native_agents.publications IN ACCESS EXCLUSIVE MODE',
        'DROP TABLE native_agents.publications',
        create,
      ]);
    }
  });

  it('refuses a table of another shape that holds rows and leaves it', async () => {
    const { calls, outcome } = await migrate({ ...preShape, constraints: [] }, 1);
    expect(outcome).toMatchObject({
      code: 'publications-shape-differs-with-rows',
      message: expect.stringContaining('another shape and holds rows'),
    });
    expect(ddl(calls)).toEqual(['LOCK TABLE native_agents.publications IN ACCESS EXCLUSIVE MODE']);
  });
});

describe('migrationStatus', () => {
  const known = ['0001-a', '0002-b', '0003-c'];
  it('returns the pending tail and IDs past the known list', () => {
    expect(migrationStatus('test', known, ['0001-a'])).toEqual({
      pending: ['0002-b', '0003-c'],
      ahead: [],
    });
    expect(migrationStatus('test', known, [...known, '0004-d'])).toEqual({
      pending: [],
      ahead: ['0004-d'],
    });
  });
  it('refuses gaps and unknown IDs before pending ones', () => {
    expect(() => migrationStatus('test', known, ['0001-a', '0003-c'])).toThrow('out of order');
    expect(() => migrationStatus('test', known, ['0001-a', '0002-x'])).toThrow('out of order');
  });
});
