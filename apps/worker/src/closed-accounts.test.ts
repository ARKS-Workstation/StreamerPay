import { randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { BACKUP_DAYS } from '@sp/config';
import { closeAccount, migrate } from '@sp/db';
import { localDirectoryStorage, type ObjectStorage } from '@sp/integrations';
import { DATABASE_HOOK_TIMEOUT_MS, useTestDatabase } from '@sp/testing';
import postgres from 'postgres';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';

import { closeListedAgain, listClosedAccounts } from './closed-accounts';

const NOW = new Date('2027-03-03T09:00:00Z');
const day = (days: number) => new Date(NOW.getTime() + days * 86_400_000);

/** The list of closed accounts beside the backups (policy 20.3), as the application's role. */
describe('the list of closed accounts', () => {
  const db = useTestDatabase();
  const restored = useTestDatabase();
  let app: postgres.Sql;
  let again: postgres.Sql;
  let dir: string;
  let storage: ObjectStorage;
  let n = 0;

  beforeAll(async () => {
    await Promise.all([migrate(db.url), migrate(restored.url)]);
    const connect = (url: string) =>
      postgres(url, {
        max: 2,
        connection: { options: '-c role=sp_app' },
        onnotice: () => undefined,
      });
    [app, again] = [connect(db.url), connect(restored.url)];
    dir = await mkdtemp(join(tmpdir(), 'sp-closed-test-'));
  }, DATABASE_HOOK_TIMEOUT_MS);
  afterAll(async () => {
    await Promise.all([app?.end({ timeout: 5 }), again?.end({ timeout: 5 })]);
    await rm(dir, { recursive: true, force: true });
  });
  beforeEach(async () => {
    n += 1;
    storage = localDirectoryStorage(join(dir, `bucket${n}`));
    // Nobody closed anything yet, which the ledger would never let us say otherwise.
    await db.sql.begin(async (tx) => {
      await tx`SET LOCAL session_replication_role = replica`;
      await tx`TRUNCATE users CASCADE`;
    });
  });

  /** Somebody with an account, in the backup as well. */
  async function somebody(): Promise<string> {
    const id = randomUUID();
    const email = `${id}@buyer.test`;
    for (const { sql } of [db, restored]) {
      await sql`INSERT INTO users (id, email, email_normalized) VALUES (${id}, ${email}, ${email})`;
    }
    return id;
  }
  const close = (userId: string, now: Date) => closeAccount(app, { userId, scope: 'account', now });
  const keys = async () => (await storage.list('')).map(({ key }) => key);

  it('has the number of an account and when it was closed, and nothing else', async () => {
    const [gone] = [await somebody(), await somebody()];
    await close(gone, new Date('2027-03-01T14:05:09.250Z'));
    expect(await listClosedAccounts(app, storage, NOW)).toEqual({ added: 1, removed: 0 });
    const key = `closed/20270301T140509Z-${gone}.json`;
    expect(await keys()).toEqual([key]);
    expect(JSON.parse((await storage.get(key)).toString('utf8'))).toEqual({
      number: gone,
      closedAt: '2027-03-01T14:05:09.250Z',
    });
    // Five minutes later there is nothing to do.
    expect(await listClosedAccounts(app, storage, NOW)).toEqual({ added: 0, removed: 0 });
    expect(await keys()).toEqual([key]);
  });

  it('keeps an account for as long as a backup may still have it', async () => {
    const [old, young] = [await somebody(), await somebody()];
    await close(old, day(-BACKUP_DAYS - 7));
    await close(young, day(-BACKUP_DAYS));
    expect(await listClosedAccounts(app, storage, day(-0.5))).toEqual({ added: 2, removed: 0 });
    expect(await listClosedAccounts(app, storage, day(0.1))).toEqual({ added: 0, removed: 1 });
    expect(await keys()).toEqual([expect.stringContaining(young)]);
  });

  it('closes them again in a restored database, which cannot take them off the list', async () => {
    const [gone, stays] = [await somebody(), await somebody()];
    await close(gone, day(-1));
    await listClosedAccounts(app, storage, NOW);
    // The worker that runs on the restored database first finds nobody who has gone.
    expect(await listClosedAccounts(again, storage, NOW)).toEqual({ added: 0, removed: 0 });
    // Whatever else is in the bucket is nobody's number.
    await storage.put('closed/readme.txt', Buffer.from('what this is'));
    const result = await closeListedAgain(again, storage, NOW);
    expect(result).toEqual({ closed: [gone], already: [], unknown: [], founders: [] });
    const left = await restored.sql`
      SELECT id FROM users WHERE id IN (${gone}, ${stays}) AND deleted_at IS NULL
    `;
    expect(left.map(({ id }) => id as string)).toEqual([stays]);
    expect(await closeListedAgain(again, storage, NOW)).toMatchObject({
      closed: [],
      already: [gone],
    });
  });

  it('takes whoever came back off the list', async () => {
    const userId = await somebody();
    const [creator] = await db.sql<{ id: string }[]>`
      INSERT INTO creators (user_id, handle, status) VALUES (${userId}, ${`back_${n}`}, 'closed')
      RETURNING id
    `;
    const creatorId = creator?.id ?? '';
    await db.sql`UPDATE users SET deleted_at = ${day(-3)} WHERE id = ${userId}`;
    await db.sql`
      INSERT INTO creator_closures (creator_id, closed_at, cause)
      VALUES (${creatorId}, ${day(-3)}, 'asked')
    `;
    expect(await listClosedAccounts(app, storage, NOW)).toEqual({ added: 2, removed: 0 });
    await db.sql`
      UPDATE creator_closures SET reopened_at = ${day(-1)}, closed_user_id = ${userId}
      WHERE creator_id = ${creatorId}
    `;
    expect(await listClosedAccounts(app, storage, NOW)).toEqual({ added: 0, removed: 2 });
    expect(await keys()).toEqual([]);
  });
});
