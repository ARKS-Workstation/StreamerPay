import { randomUUID } from 'node:crypto';

import { generateKeyEntry, parseKeyring } from '@sp/domain';
import postgres from 'postgres';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { closeAccount, emptyClosedCreators } from './closing';
import { payOut, seedOrder, seedStreamer } from './fixtures';
import { liveEvidence, openQueueItems } from './founder-queue';
import { keptAccounts, keptEvidence } from './kept-accounts';
import type { TransactionalQueue } from './messages';
import { seedSale } from './money-fixtures';
import { storeReply } from './replies';
import { getReply, settleReply } from './reply-record';
import { sendSupportRequest } from './support';
import { useMigratedDatabase } from './test-helpers';

const NOW = new Date('2027-03-10T12:00:00Z');
const day = (n: number) => new Date(NOW.getTime() + n * 86_400_000);

/**
 * People who closed their account while something was on its way to them (policy 23.1), as the app
 * role: we keep their address and write to it, so a founder reads what comes back.
 */
describe('closed accounts whose address we keep', () => {
  const db = useMigratedDatabase();
  const sealing = parseKeyring(generateKeyEntry(1), { min: 32, max: 32 }, 'SEALING_KEYS');
  let app: postgres.Sql;
  const queue: TransactionalQueue = { send: async () => randomUUID() };

  beforeAll(() => {
    app = postgres(db.url, {
      max: 4,
      connection: { options: '-c role=sp_app' },
      onnotice: () => undefined,
    });
  });
  afterAll(() => app.end({ timeout: 5 }));

  /** What the evidence about an address says, section by section. */
  const says = async (address: string, now = NOW) =>
    (await keptEvidence(app, address, now)).map(({ heading, rows = [] }) => ({
      heading,
      ...Object.fromEntries(rows.map(({ label, value }) => [label, value])),
    }));
  /** A streamer who closed everything a day ago, with one sale that nobody has paid them for. */
  const owed = async (handle: string) => {
    const who = await seedStreamer(db.sql, handle);
    const sale = await seedSale(db.sql, { code: who.code, at: day(-40) });
    await closeAccount(app, { userId: who.userId, scope: 'account', now: day(-1) });
    return { ...who, sale, address: `${handle}@streamer.test` };
  };
  const write = (sender: string, at: Date) =>
    storeReply(
      app,
      { queue, sealing },
      {
        ...{ providerMessageId: `test:${randomUUID()}`, sender, senderCheck: 'pass' },
        words: {
          ...{ subject: 'Re: Your payout came back', text: 'I have another account now.' },
          ...{ whole: false, attachments: 0, quotedFor: [] },
        },
        ...{ automatic: null, receivedAt: at },
      },
      { requestId: 'req-1', now: at },
    );

  it('say what a streamer is owed, and what became of their last payout', async () => {
    const kim = await owed('kim_left');
    const account = {
      heading: 'Their closed account',
      Closed: { at: day(-1).toISOString() },
      Streamer: { creator: kim.creatorId, text: 'kim_left' },
      'We owe them': { cents: 762 },
    };
    expect(await says('Kim_Left@streamer.test')).toEqual([account]);
    const lines = await db.sql<{ id: string }[]>`
      SELECT id FROM ledger_entries WHERE account_id = ${kim.creatorId}
    `;
    await payOut(
      db.sql,
      kim.creatorId,
      lines.map(({ id }) => id),
      { to: 'failed' },
    );
    expect(await says(kim.address)).toEqual([
      { ...account, 'Last payout': { text: 'Not paid: it was not sent, or it came back' } },
    ]);
    // An open account, and an address that nobody has, are not kept for anything.
    await seedStreamer(db.sql, 'still_here');
    for (const other of ['still_here@streamer.test', 'nobody@else.test', 'x']) {
      expect(await keptAccounts(app, other)).toEqual([]);
      expect(await says(other)).toEqual([]);
    }
  });

  it('say which orders of a buyer are still open', async () => {
    const email = 'refund-1@buyer.test';
    const { orderId, buyerUserId } = await seedOrder(db.sql, { buyer: { email }, at: day(-3) });
    const [refund] = await db.sql<{ id: string }[]>`
      INSERT INTO refunds (order_id, stripe_refund_id, amount_cents, path, status)
      VALUES (${orderId}, 're_kept', 2999, 'self_serve', 'pending') RETURNING id
    `;
    await closeAccount(app, { userId: buyerUserId, scope: 'account', now: NOW });
    const account = {
      heading: 'Their closed account',
      Closed: { at: NOW.toISOString() },
      Order: { code: orderId },
    };
    expect(await says(email)).toMatchObject([
      { ...account, 'Waits for': { text: 'A refund is on its way to them' } },
    ]);
    await db.sql`UPDATE refunds SET status = 'failed' WHERE id = ${refund?.id ?? ''}`;
    expect(await says(email)).toMatchObject([
      {
        ...account,
        'Waits for': { text: 'A refund did not reach them, so the money is with us' },
      },
    ]);
    const reply = await write(email, NOW);
    if (reply.status !== 'stored') throw new Error(reply.status);
    expect(await getReply(app, reply.id)).toMatchObject({ from: 'unknown', waits: true });
  });

  it('are shown beside what somebody writes to support who kept their own account', async () => {
    const both = await seedStreamer(db.sql, 'both_sides');
    await seedSale(db.sql, { code: both.code, at: day(-40) });
    await db.sql`
      INSERT INTO entitlements (user_id, game_id, kind)
      SELECT ${both.userId}, id, 'review' FROM games WHERE slug = 'cozy'
    `;
    await closeAccount(app, { userId: both.userId, scope: 'creator', now: day(-1) });
    const sent = await sendSupportRequest(
      app,
      sealing,
      {
        ...{ userId: both.userId, topic: 'other', about: null, key: randomUUID() },
        ...{ text: 'When do I get my last payout?', withDetails: false },
      },
      NOW,
    );
    if (sent.status !== 'sent') throw new Error(sent.status);
    const { items } = await openQueueItems(app);
    const item = items.find(({ subject }) => subject === `support_thread:${sent.threadId}`);
    if (!item) throw new Error('no item');
    const sections = await liveEvidence({ sql: app, sealing, now: NOW }, item);
    const kept = sections.find(({ heading }) => heading === 'Their closed account');
    expect(kept?.rows).toContainEqual({ label: 'We owe them', value: { cents: 762 } });
    expect(kept?.rows).toContainEqual({
      label: 'Streamer',
      value: { creator: both.creatorId, text: 'both_sides' },
    });
  });

  it('keep what a streamer wrote until somebody has dealt with it, and 25 days more', async () => {
    const mia = await owed('mia_left');
    const sent = await write(mia.address, NOW);
    if (sent.status !== 'stored') throw new Error(sent.status);
    expect(await getReply(app, sent.id)).toMatchObject({ stage: 'closed', waits: true });
    /** What the nightly job leaves of it, so many days from now. */
    const after = async (days: number) => {
      const now = day(days);
      await emptyClosedCreators(app, { before: day(days - 25), now, limit: 100 });
      return (await getReply(app, sent.id)) !== null;
    };
    // Nobody has read it yet, long after the account was closed.
    expect(await after(60)).toBe(true);
    await settleReply(app, sent.id, day(60));
    expect(await after(84)).toBe(true);
    expect(await after(86)).toBe(false);
  });
});
