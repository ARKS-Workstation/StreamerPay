import { BACKUP_DAYS } from '@sp/config';
import {
  closeAgain,
  closedAccounts,
  stopAgain,
  stopsOnRecord,
  type ClosedAccount,
  type ClosedAgain,
  type StopOnRecord,
} from '@sp/db';
import type { ObjectStorage } from '@sp/integrations';
import type postgres from 'postgres';

import { stamp } from './backup';
import { defineJob } from './jobs';

/**
 * What a restored backup must not undo, listed beside the backups and so outside the database
 * (Privacy Policy 20.3; docs/db.md "Restoring a backup"): which accounts were closed, and who asked
 * us to stop writing to them. One object for each, named after when it was and a number, for as long
 * as there can be a backup from before that.
 */
export const CLOSED_PREFIX = 'closed/';
export const STOPPED_PREFIX = 'stopped/';

const DAY = 86_400_000;
/** As long as there can be a backup from before it, and a week. */
const LISTED_DAYS = BACKUP_DAYS + 7;

interface Listed {
  key: string;
  at: Date;
  /** What follows the time: the account's number, or the name of the stop. */
  name: string;
}

const ENTRY = /^[a-z]+\/(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})Z-([0-9a-z-]+)\.json$/;

const keyOf = (prefix: string, at: Date, name: string) => `${prefix}${stamp(at)}-${name}.json`;

/** What is in a list; other objects under its prefix are not. */
async function listed(storage: ObjectStorage, prefix: string): Promise<Listed[]> {
  return (await storage.list(prefix)).flatMap(({ key }) => {
    const [, year, month, day, hour, minute, second, name = ''] = ENTRY.exec(key) ?? [];
    if (!name) return [];
    return [{ key, name, at: new Date(`${year}-${month}-${day}T${hour}:${minute}:${second}Z`) }];
  });
}

/**
 * Brings a list up to date. What is over is taken off it, and what is too old for any backup.
 * Nothing goes because this database does not know of it: just after a backup was restored, that is
 * what the list is there for.
 */
async function update(
  storage: ObjectStorage,
  prefix: string,
  since: Date,
  now: { entries: { at: Date; name: string; says: object }[]; over: (entry: Listed) => boolean },
): Promise<{ added: number; removed: number }> {
  const before = await listed(storage, prefix);
  const there = new Set(before.map(({ key }) => key));
  const added = now.entries.filter(({ at, name }) => !there.has(keyOf(prefix, at, name)));
  for (const { at, name, says } of added) {
    const body = Buffer.from(`${JSON.stringify(says)}\n`);
    await storage.put(keyOf(prefix, at, name), body, { contentType: 'application/json' });
  }
  const removed = before.filter((entry) => entry.at < since || now.over(entry));
  for (const { key } of removed) await storage.delete(key);
  return { added: added.length, removed: removed.length };
}

/** Brings both lists up to date, and says how many entries that took. */
export async function updateRestoreLists(
  sql: postgres.Sql,
  storage: ObjectStorage,
  now: Date,
): Promise<Record<'closed' | 'stopped', { added: number; removed: number }>> {
  const since = new Date(now.getTime() - LISTED_DAYS * DAY);
  const closings = await closedAccounts(sql, since);
  const back = new Set(
    closings.filter(({ open }) => open).map((one) => keyOf(CLOSED_PREFIX, one.at, one.number)),
  );
  const closed = await update(storage, CLOSED_PREFIX, since, {
    entries: closings
      .filter(({ open }) => !open)
      .map(({ number, at }: ClosedAccount) => ({
        ...{ at, name: number },
        says: { number, closedAt: at },
      })),
    over: ({ key }) => back.has(key),
  });
  const { stops, lifted } = await stopsOnRecord(sql, since);
  const stopped = await update(storage, STOPPED_PREFIX, since, {
    entries: stops.map((stop) => ({ at: stop.at, name: stop.name, says: stop })),
    // The name of a block begins with the number of its row.
    over: ({ name }) => lifted.some((id) => name.startsWith(id)),
  });
  return { closed, stopped };
}

/** What came of both lists in a database that was restored from a backup. */
export interface Restored extends ClosedAgain {
  /** How many stops and choices it did not know. */
  stopped: number;
}

/**
 * Stops our emails again to everybody in the one list, and closes the accounts in the other, in a
 * database that was restored from a backup.
 */
export async function applyRestoreLists(
  sql: postgres.Sql,
  storage: ObjectStorage,
  now: Date,
): Promise<Restored> {
  const stops: StopOnRecord[] = [];
  for (const { key } of await listed(storage, STOPPED_PREFIX)) {
    const { at, ...stop } = JSON.parse((await storage.get(key)).toString('utf8')) as Omit<
      StopOnRecord,
      'at'
    > & { at: string };
    stops.push({ ...stop, at: new Date(at) });
  }
  const stopped = await stopAgain(sql, stops);
  const numbers = (await listed(storage, CLOSED_PREFIX)).map(({ name }) => name);
  return { stopped, ...(await closeAgain(sql, numbers, now)) };
}

/** Every five minutes, so that nothing is long in the database alone. */
export const restoreListsJob = (
  sql: postgres.Sql,
  storage: ObjectStorage,
  clock: () => Date = () => new Date(),
) =>
  defineJob<Record<string, never>>({
    name: 'restore-lists',
    cron: '*/5 * * * *',
    retryLimit: 1,
    retryDelaySeconds: 60,
    handler: async (_payload, { log }) => {
      const { closed, stopped } = await updateRestoreLists(sql, storage, clock());
      if (closed.added + closed.removed + stopped.added + stopped.removed > 0) {
        log.info({ closed, stopped }, 'lists beside the backups brought up to date');
      }
    },
  });
