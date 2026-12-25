import { randomUUID } from 'node:crypto';

import { NOTICE_KINDS, type NoticeText } from '@sp/domain';
import postgres from 'postgres';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';

import {
  cancelMessage,
  markMessageSending,
  MESSAGE_SEND_JOB,
  recordProviderId,
  type TransactionalQueue,
} from './messages';
import {
  creatorNotices,
  hasNotices,
  markNoticesSeen,
  noticeMail,
  tellCreator,
  unreadNotices,
} from './notices';
import { asApp, atOnce, seedCreator, useMigratedDatabase } from './test-helpers';

/** What we tell a creator about our terms and their account, as the app's role. */
describe('notices to a creator (Creator Terms 26.1 (d), 34.6, 34.8)', () => {
  const db = useMigratedDatabase();
  let app: postgres.Sql;
  const NOW = new Date('2027-03-03T09:00:00Z');
  const later = (days: number) => new Date(NOW.getTime() + days * 86_400_000);
  const HOLD: NoticeText = {
    kind: 'hold',
    subject: 'Your payouts are on hold',
    body: 'Your payouts have been on hold since Mar 3, 2027.\n\nA hold is not a penalty.',
  };
  let n = 0;
  let creatorId = '';
  const jobs: unknown[] = [];
  const queue: TransactionalQueue = {
    send: async (name, { payload }) => {
      jobs.push([name, payload]);
      return 'job';
    },
  };

  beforeAll(() => {
    app = postgres(db.url, {
      max: 4,
      connection: { options: '-c role=sp_app' },
      onnotice: () => undefined,
    });
  });
  afterAll(async () => {
    await app.end({ timeout: 5 });
  });
  beforeEach(async () => {
    n += 1;
    ({ creatorId } = await seedCreator(db.sql, `told_${n}`));
    jobs.length = 0;
  });

  const tell = (over: Partial<Parameters<typeof tellCreator>[2]> = {}) =>
    app.begin((tx) =>
      tellCreator(tx, queue, {
        creatorId,
        notice: HOLD,
        key: `hold:${randomUUID()}`,
        requestId: 'req_notice',
        now: NOW,
        ...over,
      }),
    );
  const messageOf = async (noticeId: string) => {
    const [row] = await db.sql<{ id: string; recipient: string; kind: string }[]>`
      SELECT m.* FROM messages m JOIN account_notices n ON n.message_id = m.id
      WHERE n.id = ${noticeId}
    `;
    if (!row) throw new Error('no message');
    return row;
  };
  const seen = (newest: string, read: boolean, now = NOW) =>
    markNoticesSeen(app, creatorId, { newest, read, now });

  it('stands on their dashboard and goes out as a service message, from the same words', async () => {
    const { id, told } = await tell({ key: 'terms:1.1.0' });
    expect(told).toBe(true);
    const message = await messageOf(id);
    expect(message).toMatchObject({
      recipient: `told_${n}@example.com`,
      creator_id: creatorId,
      kind: 'service',
      template_id: 'account.notice',
      idempotency_key: `notice:${id}`,
      created_at: NOW,
    });
    expect(jobs).toEqual([[MESSAGE_SEND_JOB, { messageId: message.id }]]);
    expect(await app.begin((tx) => noticeMail(tx, message.id))).toEqual({
      subject: HOLD.subject,
      body: HOLD.body,
    });
    expect(await app.begin((tx) => noticeMail(tx, randomUUID()))).toBeNull();
    expect(await creatorNotices(app, creatorId, NOW)).toEqual([
      {
        id,
        ...HOLD,
        createdAt: NOW,
        emailedAt: null,
        undelivered: false,
        shownAt: null,
        readAt: null,
        startedAt: null,
      },
    ]);
  });

  it('tells each thing once, also when two tell it at the same moment', async () => {
    const key = 'terms:1.1.0';
    const both = await atOnce(
      db.sql,
      (tx) => tx`SELECT 1 FROM creators WHERE id = ${creatorId} FOR UPDATE`,
      [() => tell({ key }), () => tell({ key })],
    );
    expect(both.map(({ told }) => told).sort()).toEqual([false, true]);
    expect(new Set(both.map(({ id }) => id)).size).toBe(1);
    expect(jobs).toHaveLength(1);
    // Later as well, whatever the words are then; another creator is told for themselves.
    expect(await tell({ key, notice: { ...HOLD, body: 'Other words.' } })).toMatchObject({
      told: false,
    });
    const other = await seedCreator(db.sql, `other_${n}`);
    expect(await tell({ key, creatorId: other.creatorId })).toMatchObject({ told: true });
    expect(await creatorNotices(app, creatorId, NOW)).toHaveLength(1);
  });

  it('is told with what it tells of, or not at all', async () => {
    await expect(
      app.begin(async (tx) => {
        await tellCreator(tx, queue, {
          creatorId,
          notice: HOLD,
          key: 'hold:undone',
          requestId: 'req_notice',
          now: NOW,
        });
        throw new Error('the decision failed');
      }),
    ).rejects.toThrow('the decision failed');
    expect(await creatorNotices(app, creatorId, NOW)).toEqual([]);
    await expect(tell({ creatorId: randomUUID() })).rejects.toThrow('no such creator');
  });

  it('is kept without an email once we have deleted the address of a closed account', async () => {
    await db.sql`
      UPDATE users SET deleted_at = ${NOW}, email = NULL, email_normalized = NULL
      WHERE id = (SELECT user_id FROM creators WHERE id = ${creatorId})
    `;
    expect(await tell({ key: 'closing:late' })).toMatchObject({ told: true });
    expect(await creatorNotices(app, creatorId, NOW)).toMatchObject([
      { body: HOLD.body, emailedAt: null, undelivered: false },
    ]);
    expect(jobs).toEqual([]);
  });

  it('begins its period when the email went, or when they saw it if that did not arrive', async () => {
    const arrived = await tell();
    const sentAt = new Date(NOW.getTime() + 60_000);
    const { id: messageId } = await messageOf(arrived.id);
    await app.begin((tx) => markMessageSending(tx, messageId, sentAt));

    // Sent, but their provider sent it back; and one that they marked as spam, so it was there.
    const [bounced, disliked] = [await tell(), await tell()];
    for (const [notice, reason] of [
      [bounced, 'bounce'],
      [disliked, 'complaint'],
    ] as const) {
      const { id } = await messageOf(notice.id);
      await app.begin(async (tx) => {
        await markMessageSending(tx, id, sentAt);
        await recordProviderId(tx, id, `em_${id}`);
      });
      await db.sql`
        INSERT INTO email_harm (provider_id, reason, at) VALUES (${`em_${id}`}, ${reason}, ${NOW})
      `;
    }

    // Never sent: the address was stopped already.
    const stopped = await tell({ now: later(1) });
    const { id: stoppedId } = await messageOf(stopped.id);
    await app.begin((tx) => cancelMessage(tx, stoppedId, 'bounce', later(1)));

    const notice = async (id: string, now: Date) => {
      const found = (await creatorNotices(app, creatorId, now)).find((one) => one.id === id);
      if (!found) throw new Error('no such notice');
      return found;
    };
    expect(await notice(arrived.id, later(2))).toMatchObject({
      emailedAt: sentAt,
      undelivered: false,
      startedAt: sentAt,
    });
    expect(await notice(stopped.id, later(2))).toMatchObject({
      emailedAt: null,
      undelivered: true,
      startedAt: null,
    });
    expect(await notice(bounced.id, later(2))).toMatchObject({
      emailedAt: sentAt,
      undelivered: true,
      startedAt: null,
    });
    expect((await notice(bounced.id, later(31))).startedAt).toEqual(
      new Date(sentAt.getTime() + 30 * 86_400_000),
    );
    expect(await notice(disliked.id, later(2))).toMatchObject({
      undelivered: false,
      startedAt: sentAt,
    });
    expect((await notice(stopped.id, later(31))).startedAt).toEqual(later(31));
    await seen(stopped.id, false, later(5));
    expect((await notice(stopped.id, later(6))).startedAt).toEqual(later(5));
    expect((await notice(arrived.id, later(6))).startedAt).toEqual(sentAt);
  });

  it('is new until they read it, up to the newest that was on the page', async () => {
    expect(await unreadNotices(app, creatorId)).toBeNull();
    expect(await hasNotices(app, creatorId)).toBe(false);
    const first = await tell();
    expect(await hasNotices(app, creatorId)).toBe(true);
    const second = await tell({
      now: later(1),
      notice: { kind: 'terms', subject: 'Our terms change', body: 'New words.' },
    });
    const unread = await unreadNotices(app, creatorId);
    expect(unread?.kinds.toSorted()).toEqual(['hold', 'terms']);
    expect(unread).toMatchObject({
      newest: { id: second.id, subject: 'Our terms change' },
      shown: false,
    });

    // Shown on every page of the dashboard, but not opened yet.
    await seen(second.id, false, later(2));
    expect(await unreadNotices(app, creatorId)).toMatchObject({
      newest: { id: second.id },
      shown: true,
    });
    // One that comes while the page is open stays new.
    const third = await tell({ now: later(3) });
    await seen(second.id, true, later(4));
    expect(await unreadNotices(app, creatorId)).toEqual({
      kinds: ['hold'],
      newest: { id: third.id, subject: HOLD.subject },
      shown: false,
    });
    const times = async () =>
      (await creatorNotices(app, creatorId, later(9))).map(({ id, shownAt, readAt }) => ({
        id,
        shownAt,
        readAt,
      }));
    expect(await times()).toEqual([
      { id: third.id, shownAt: null, readAt: null },
      { id: second.id, shownAt: later(2), readAt: later(4) },
      { id: first.id, shownAt: later(2), readAt: later(4) },
    ]);

    // Only the first time counts, and one read at once was shown then.
    await seen(second.id, true, later(6));
    await seen(third.id, true, later(7));
    expect(await times()).toEqual([
      { id: third.id, shownAt: later(7), readAt: later(7) },
      { id: second.id, shownAt: later(2), readAt: later(4) },
      { id: first.id, shownAt: later(2), readAt: later(4) },
    ]);
    expect(await unreadNotices(app, creatorId)).toBeNull();
  });

  it('is marked only by the creator it is for', async () => {
    const { id } = await tell();
    const other = await seedCreator(db.sql, `other_${n}`);
    await tell({ creatorId: other.creatorId });
    // Somebody else's notice, or none, marks nothing.
    await markNoticesSeen(app, other.creatorId, { newest: id, read: true, now: NOW });
    await seen(randomUUID(), true);
    for (const theirs of [creatorId, other.creatorId]) {
      expect(await unreadNotices(app, theirs)).toMatchObject({ kinds: ['hold'], shown: false });
    }
  });

  it('is of a kind that the database takes, each of them', async () => {
    const [kinds] = await db.sql<{ rule: string }[]>`
      SELECT pg_get_constraintdef(oid) AS rule FROM pg_constraint
      WHERE conname = 'account_notices_kind_check'
    `;
    const taken = [...(kinds?.rule ?? '').matchAll(/'([a-z_]+)'/g)].map(([, kind]) => kind);
    expect(taken.sort()).toEqual([...NOTICE_KINDS].sort());
  });

  it('is a record: the app cannot change, delete or back-date one', async () => {
    const { id } = await tell();
    for (const change of [
      (tx: postgres.TransactionSql) =>
        tx`UPDATE account_notices SET body = 'Other words.' WHERE id = ${id}`,
      (tx: postgres.TransactionSql) =>
        tx`UPDATE account_notices SET created_at = now() WHERE id = ${id}`,
      (tx: postgres.TransactionSql) => tx`DELETE FROM account_notices WHERE id = ${id}`,
    ]) {
      await expect(asApp(db.sql, change)).rejects.toMatchObject({ code: '42501' });
    }
    await seen(id, true);
    for (const change of [
      (tx: postgres.TransactionSql) =>
        tx`UPDATE account_notices SET shown_at = ${later(-9)} WHERE id = ${id}`,
      (tx: postgres.TransactionSql) =>
        tx`UPDATE account_notices SET read_at = NULL WHERE id = ${id}`,
      (tx: postgres.TransactionSql) =>
        tx`UPDATE account_notices SET shown_at = NULL, read_at = NULL WHERE id = ${id}`,
    ]) {
      await expect(asApp(db.sql, change)).rejects.toThrow(/keeps when it was first shown/);
    }
    // Read before it was shown, or read and never shown: neither can be.
    const { id: fresh } = await tell();
    await expect(
      asApp(db.sql, (tx) => tx`UPDATE account_notices SET read_at = ${NOW} WHERE id = ${fresh}`),
    ).rejects.toMatchObject({ code: '23514' });
    await expect(
      asApp(
        db.sql,
        (tx) => tx`
          UPDATE account_notices SET shown_at = ${later(2)}, read_at = ${later(1)}
          WHERE id = ${fresh}
        `,
      ),
    ).rejects.toMatchObject({ code: '23514' });
  });
});
