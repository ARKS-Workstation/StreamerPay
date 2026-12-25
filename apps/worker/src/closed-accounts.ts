import { BACKUP_DAYS } from '@sp/config';
import { closeAgain, closedAccounts, type ClosedAccount, type ClosedAgain } from '@sp/db';
import type { ObjectStorage } from '@sp/integrations';
import type postgres from 'postgres';

import { stamp } from './backup';
import { defineJob } from './jobs';

/**
 * The accounts that were closed, listed beside the backups and so outside the database (Privacy
 * Policy 20.3; docs/db.md "Restoring a backup"): whoever left after a backup was taken is in
 * it, and is deleted again once it was restored. One object for each number, whose name says all
 * there is to say: the number of the account, and when it was closed.
 */
export const CLOSED_PREFIX = 'closed/';

const DAY = 86_400_000;
/** As long as there can be a backup from before it was closed, and a week. */
const LISTED_DAYS = BACKUP_DAYS + 7;

const keyOf = ({ number, at }: Pick<ClosedAccount, 'number' | 'at'>) =>
  `${CLOSED_PREFIX}${stamp(at)}-${number}.json`;

const ENTRY =
  /^closed\/(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})Z-([0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12})\.json$/;

/** What is in the list; other objects under the same prefix are not. */
async function listed(
  storage: ObjectStorage,
): Promise<{ key: string; number: string; at: Date }[]> {
  return (await storage.list(CLOSED_PREFIX)).flatMap(({ key }) => {
    const [, year, month, day, hour, minute, second, number = ''] = ENTRY.exec(key) ?? [];
    if (!number) return [];
    return [{ key, number, at: new Date(`${year}-${month}-${day}T${hour}:${minute}:${second}Z`) }];
  });
}

/**
 * Brings the list up to date. Who has come back is taken off it, and what is too old for any backup.
 * Nothing goes because this database does not know of it: just after a backup was restored, that is
 * what the list is there for.
 */
export async function listClosedAccounts(
  sql: postgres.Sql,
  storage: ObjectStorage,
  now: Date,
): Promise<{ added: number; removed: number }> {
  const since = new Date(now.getTime() - LISTED_DAYS * DAY);
  const [closings, before] = [await closedAccounts(sql, since), await listed(storage)];
  const there = new Set(before.map(({ key }) => key));
  const added = closings.filter((closing) => !closing.open && !there.has(keyOf(closing)));
  for (const closing of added) {
    const { number, at } = closing;
    const entry = Buffer.from(`${JSON.stringify({ number, closedAt: at })}\n`);
    await storage.put(keyOf(closing), entry, { contentType: 'application/json' });
  }
  const back = new Set(closings.filter(({ open }) => open).map(keyOf));
  const removed = before.filter(({ key, at }) => back.has(key) || at < since);
  for (const { key } of removed) await storage.delete(key);
  return { added: added.length, removed: removed.length };
}

/** Closes everybody in the list again, in a database that was restored from a backup. */
export const closeListedAgain = async (
  sql: postgres.Sql,
  storage: ObjectStorage,
  now: Date,
): Promise<ClosedAgain> =>
  closeAgain(
    sql,
    (await listed(storage)).map(({ number }) => number),
    now,
  );

/** Every five minutes, so that a closing is in the list long before a backup could forget it. */
export const closedAccountsJob = (
  sql: postgres.Sql,
  storage: ObjectStorage,
  clock: () => Date = () => new Date(),
) =>
  defineJob<Record<string, never>>({
    name: 'closed-accounts',
    cron: '*/5 * * * *',
    retryLimit: 1,
    retryDelaySeconds: 60,
    handler: async (_payload, { log }) => {
      const { added, removed } = await listClosedAccounts(sql, storage, clock());
      if (added + removed > 0) log.info({ added, removed }, 'closed accounts listed');
    },
  });
