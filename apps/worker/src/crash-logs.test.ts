import { migrate } from '@sp/db';
import { DATABASE_HOOK_TIMEOUT_MS, useTestDatabase } from '@sp/testing';
import postgres from 'postgres';
import { afterAll, beforeAll, expect, it } from 'vitest';

import { crashLogDeleteJob, deleteForgottenLogs } from './crash-logs';

const NOW = new Date('2027-03-20T12:00:00Z');
const YESTERDAY = new Date(NOW.getTime() - 86_400_000);

const db = useTestDatabase();
let sql: postgres.Sql;
beforeAll(async () => {
  await migrate(db.url);
  sql = postgres(db.url, {
    max: 2,
    connection: { options: '-c role=sp_app' },
    onnotice: () => undefined,
  });
}, DATABASE_HOOK_TIMEOUT_MS);
afterAll(async () => {
  await sql?.end({ timeout: 5 });
});

it('deletes the crash logs of deleted accounts, and tries again what it could not', async () => {
  await db.sql`
    INSERT INTO forgotten_crash_logs (object_key, forgotten_at) VALUES
      ('horror/a.log', ${YESTERDAY}), ('horror/b.log', ${YESTERDAY}), ('horror/c.log', ${YESTERDAY}),
      ('horror/just-now.log', ${NOW})
  `;
  const stored = new Set(['horror/a.log', 'horror/b.log', 'horror/c.log', 'horror/just-now.log']);
  let broken: string | null = 'horror/b.log';
  const logs = {
    delete: async (key: string) => {
      if (key === broken) throw new Error('the bucket says no');
      stored.delete(key);
    },
  };
  const run = () => deleteForgottenLogs({ sql, logs, clock: () => NOW });
  await expect(run()).rejects.toThrow('crash logs of deleted accounts are still there');
  expect([...stored]).toEqual(['horror/b.log', 'horror/just-now.log']);
  broken = null;
  expect(await run()).toBe(1);
  expect(await run()).toBe(0);
  // A link to the last one could still work, so it waits for an hour.
  expect([...stored]).toEqual(['horror/just-now.log']);
  const left = await db.sql`SELECT object_key FROM forgotten_crash_logs`;
  expect([...left]).toEqual([{ object_key: 'horror/just-now.log' }]);
  expect(crashLogDeleteJob(sql, logs)).toMatchObject({
    ...{ name: 'crash-log-delete', cron: '37 * * * *' },
  });
});
