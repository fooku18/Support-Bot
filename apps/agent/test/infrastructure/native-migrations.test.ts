import type { Pool } from 'pg';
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
    expect(names.slice(0, 2)).toEqual(['0001-baseline', '0002-drop-exports']);
    expect([...names].sort()).toEqual(names);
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
