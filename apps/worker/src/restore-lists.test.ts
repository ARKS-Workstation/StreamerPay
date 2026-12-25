import { randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { BACKUP_DAYS } from '@sp/config';
import {
  applyResendEvent,
  closeAccount,
  liftBlock,
  migrate,
  recipientState,
  saveEmailPreferences,
  storeProviderEvent,
  unsubscribeAddress,
} from '@sp/db';
import { localDirectoryStorage, type ObjectStorage } from '@sp/integrations';
import { DATABASE_HOOK_TIMEOUT_MS, useTestDatabase } from '@sp/testing';
import postgres from 'postgres';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';

import { applyRestoreLists, updateRestoreLists } from './restore-lists';

const NOW = new Date('2027-03-03T09:00:00Z');
const day = (days: number) => new Date(NOW.getTime() + days * 86_400_000);

/** What a restored backup must not undo (policy 20.3, 20.5), as the application's role. */
describe('the lists beside the backups', () => {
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
    // Nobody closed or stopped anything yet, which no table would let us say otherwise.
    for (const { sql } of [db, restored]) {
      await sql.begin(async (tx) => {
        await tx`SET LOCAL session_replication_role = replica`;
        await tx`
          TRUNCATE users, suppressions, email_preferences, provider_events, audit_log CASCADE
        `;
      });
    }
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
  const listClosed = async (sql: postgres.Sql, now = NOW) =>
    (await updateRestoreLists(sql, storage, now)).closed;
  const listStopped = async (sql: postgres.Sql, now = NOW) =>
    (await updateRestoreLists(sql, storage, now)).stopped;

  it('has the number of an account and when it was closed, and nothing else', async () => {
    const [gone] = [await somebody(), await somebody()];
    await close(gone, new Date('2027-03-01T14:05:09.250Z'));
    expect(await listClosed(app)).toEqual({ added: 1, removed: 0 });
    const key = `closed/20270301T140509Z-${gone}.json`;
    expect(await keys()).toEqual([key]);
    expect(JSON.parse((await storage.get(key)).toString('utf8'))).toEqual({
      number: gone,
      closedAt: '2027-03-01T14:05:09.250Z',
    });
    // Five minutes later there is nothing to do.
    expect(await listClosed(app)).toEqual({ added: 0, removed: 0 });
    expect(await keys()).toEqual([key]);
  });

  it('keeps an account for as long as a backup may still have it', async () => {
    const [old, young] = [await somebody(), await somebody()];
    await close(old, day(-BACKUP_DAYS - 7));
    await close(young, day(-BACKUP_DAYS));
    expect(await listClosed(app, day(-0.5))).toEqual({ added: 2, removed: 0 });
    expect(await listClosed(app, day(0.1))).toEqual({ added: 0, removed: 1 });
    expect(await keys()).toEqual([expect.stringContaining(young)]);
  });

  it('closes them again in a restored database, which cannot take them off the list', async () => {
    const [gone, stays] = [await somebody(), await somebody()];
    await close(gone, day(-1));
    await listClosed(app);
    // The worker that runs on the restored database first finds nobody who has gone.
    expect(await listClosed(again)).toEqual({ added: 0, removed: 0 });
    // Whatever else is in the bucket is nobody's number.
    await storage.put('closed/readme.txt', Buffer.from('what this is'));
    const result = await applyRestoreLists(again, storage, NOW);
    const nobody = { already: [], unknown: [], founders: [] };
    expect(result).toEqual({ ...nobody, closed: [gone], stopped: 0 });
    const left = await restored.sql`
      SELECT id FROM users WHERE id IN (${gone}, ${stays}) AND deleted_at IS NULL
    `;
    expect(left.map(({ id }) => id as string)).toEqual([stays]);
    const twice = await applyRestoreLists(again, storage, NOW);
    expect(twice).toMatchObject({ closed: [], already: [gone] });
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
    expect(await listClosed(app)).toEqual({ added: 2, removed: 0 });
    await db.sql`
      UPDATE creator_closures SET reopened_at = ${day(-1)}, closed_user_id = ${userId}
      WHERE creator_id = ${creatorId}
    `;
    expect(await listClosed(app)).toEqual({ added: 0, removed: 2 });
    expect(await keys()).toEqual([]);
  });

  describe('of whom we must not write to', () => {
    const unsubscribe = (email: string, now: Date, sql = app) =>
      unsubscribeAddress(sql, email, { source: 'unsubscribe_link', now });
    /** An email of ours bounced there, or somebody marked it as spam. */
    async function harm(email: string, reason: 'bounce' | 'complaint', now: Date, sql = app) {
      const eventId = randomUUID();
      const event = { provider: 'resend', eventId, type: `email.${reason}` } as const;
      await storeProviderEvent(sql, { ...event, payload: {}, now });
      const decided = { reason, recipients: [email], emailId: null };
      await applyResendEvent(sql, eventId, () => decided, now);
    }
    const state = async (email: string, sql = again) => {
      const { suppression, preferences } = await recipientState(sql, email, NOW);
      return [suppression, preferences.lead_mail, preferences.nudges, preferences.recaps];
    };

    it('holds what the do-not-email list says, under a name without the address', async () => {
      await unsubscribe('Leo.Berg+x@gmail.com', day(-2));
      expect(await listStopped(app)).toEqual({ added: 2, removed: 0 });
      const names = await keys();
      expect(names.join()).not.toMatch(/leo|berg|gmail/i);
      const says = await Promise.all(
        names.map(async (key) => JSON.parse((await storage.get(key)).toString('utf8')) as object),
      );
      const all = { address: 'leoberg@gmail.com', at: day(-2).toISOString() };
      const off = { lead_mail: false, nudges: false, recaps: false };
      expect(says).toEqual(
        expect.arrayContaining([
          { ...all, reason: 'unsubscribe', choices: null, name: expect.any(String) as string },
          { ...all, reason: null, choices: off, name: expect.any(String) as string },
        ]),
      );
      expect(await listStopped(app)).toEqual({ added: 0, removed: 0 });
      expect(await listStopped(app, day(95))).toEqual({ added: 0, removed: 0 });
      expect(await listStopped(app, day(96))).toEqual({ added: 0, removed: 2 });
    });

    it('puts every stop back into a restored database, the worst that is known', async () => {
      const all = { bounced: 'b@x.test', spam: 's@x.test', left: 'u@x.test', both: 'ub@x.test' };
      await harm(all.bounced, 'bounce', day(-3));
      await harm(all.spam, 'complaint', day(-3));
      await unsubscribe(all.left, day(-3));
      await unsubscribe(all.both, day(-3));
      await listStopped(app);
      // It was listed as an unsubscribe first, and bounced after that.
      await harm(all.both, 'bounce', day(-2));
      expect(await listStopped(app)).toEqual({ added: 1, removed: 0 });

      // The backup knows of one that it is worse than what the list says.
      await harm(all.left, 'complaint', day(-9), again);
      const before = await state(all.left);
      expect(await applyRestoreLists(again, storage, NOW)).toMatchObject({ stopped: 5 });
      expect(await state(all.bounced)).toEqual(['bounce', null, null, null]);
      expect(await state(all.spam)).toEqual(['complaint', null, null, null]);
      expect(await state(all.both)).toEqual(['bounce', false, false, false]);
      expect(before[0]).toBe('complaint');
      expect(await state(all.left)).toEqual(['complaint', false, false, false]);
      // Run again, everything is known.
      expect(await applyRestoreLists(again, storage, NOW)).toMatchObject({ stopped: 0 });
      // The worker of the restored database takes nobody off the list.
      expect(await listStopped(again)).toMatchObject({ removed: 0 });
    });

    it('puts back which kinds somebody turned off, and never over a later choice', async () => {
      const [tips, later] = ['tips@x.test', 'later@x.test'];
      await saveEmailPreferences(app, tips, { nudges: false }, day(-3));
      await saveEmailPreferences(app, later, { recaps: false }, day(-8));
      await listStopped(app);
      await saveEmailPreferences(app, tips, { nudges: true, lead_mail: false }, day(-2));
      await listStopped(app);
      // The backup is from after this one's choice, and has the next one too.
      await saveEmailPreferences(again, later, { recaps: true }, day(-7));
      expect(await applyRestoreLists(again, storage, NOW)).toMatchObject({ stopped: 2 });
      expect(await state(tips)).toEqual([null, false, true, null]);
      expect(await state(later)).toEqual([null, null, null, true]);
      // So it is with somebody who had unsubscribed, and wanted the recaps after all.
      for (const sql of [app, again]) await unsubscribe('u@x.test', day(-9), sql);
      await saveEmailPreferences(again, 'u@x.test', { recaps: true }, day(-7));
      await listStopped(app);
      expect(await applyRestoreLists(again, storage, NOW)).toMatchObject({ stopped: 0 });
      expect(await state('u@x.test')).toEqual(['unsubscribe', false, false, true]);
    });

    it('ends the invitations of a lead again', async () => {
      const [bounced, left] = ['lead.b@x.test', 'lead.u@x.test'];
      for (const email of [bounced, left]) {
        await restored.sql`
          INSERT INTO leads (email, email_normalized, mx_ok, status, import_batch_id)
          VALUES (${email}, ${email}, true, 'in_sequence', ${randomUUID()})
        `;
      }
      await harm(bounced, 'bounce', day(-1));
      await unsubscribe(left, day(-1));
      await listStopped(app);
      await applyRestoreLists(again, storage, NOW);
      const leads = await restored.sql`SELECT email, status FROM leads ORDER BY email`;
      expect([...leads]).toEqual([
        { email: bounced, status: 'bounced' },
        { email: left, status: 'unsubscribed' },
      ]);
    });

    it('forgets a block that was lifted', async () => {
      const [address, other] = ['back@x.test', 'still@x.test'];
      await harm(address, 'bounce', day(-3));
      await harm(other, 'bounce', day(-3));
      expect(await listStopped(app)).toEqual({ added: 2, removed: 0 });
      const [founder] = await db.sql<{ id: string }[]>`
        WITH person AS (
          INSERT INTO users (email, email_normalized) VALUES ('f@x.test', 'f@x.test') RETURNING id)
        INSERT INTO founders (user_id) SELECT id FROM person RETURNING user_id AS id
      `;
      const by = { founderId: founder?.id ?? '', reason: 'Their mailbox works again' };
      await app.begin((tx) => liftBlock(tx, { email: address, by, now: day(-1) }));
      expect(await listStopped(app)).toEqual({ added: 0, removed: 1 });
      await applyRestoreLists(again, storage, NOW);
      expect(await state(address)).toEqual([null, null, null, null]);
      expect(await state(other)).toEqual(['bounce', null, null, null]);
    });
  });
});
