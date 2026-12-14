import type { Pool } from 'pg';
import type { WebAccessStore } from '../../application/web-access.js';

/**
 * A Studio chat's web access state in `native_agents.studio_web_access`,
 * keyed by the server-derived resource and the Mastra thread. The first
 * turn records the chat: clean when the thread held no messages yet,
 * private otherwise (a chat from before the policy). `private` only ever
 * turns true. Studio's links come from the chat's own user messages, so no
 * link is stored.
 */
export function studioWebAccessStore(
  pool: Pick<Pool, 'query'>,
  resourceId: string,
  threadId: string,
  remembered: boolean,
): WebAccessStore {
  const key = [resourceId, threadId];
  return {
    async load() {
      await pool.query(
        `INSERT INTO native_agents.studio_web_access(resource_id,thread_id,private)
         VALUES($1,$2,$3) ON CONFLICT DO NOTHING`,
        [...key, remembered],
      );
      const { rows } = await pool.query<{ private: boolean }>(
        'SELECT private FROM native_agents.studio_web_access WHERE resource_id=$1 AND thread_id=$2',
        key,
      );
      if (rows.length !== 1) throw new Error('studio_web_access_unavailable');
      return { latched: rows[0]!.private, humanUrls: [] };
    },
    async latch() {
      await pool.query(
        `INSERT INTO native_agents.studio_web_access(resource_id,thread_id,private)
         VALUES($1,$2,true) ON CONFLICT (resource_id,thread_id) DO UPDATE SET private=true`,
        key,
      );
    },
    async rememberUrls() {},
  };
}
