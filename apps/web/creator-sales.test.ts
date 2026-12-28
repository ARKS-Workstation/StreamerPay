import {
  countCreatorSales,
  createSessionStore,
  creatorNotices,
  creatorSales,
  issueConsoleInvite,
  migrate,
  settleOrder,
  type RateLimiter,
  type SaleView,
  type TransactionalQueue,
} from '@sp/db';
import { seedStreamer, type SeededStreamer } from '@sp/db/fixtures';
import { seedSale, type SaleToSeed } from '@sp/db/money-fixtures';
import { whatTheyPay, whichSales } from '@sp/emails/sale-names';
import { DATABASE_HOOK_TIMEOUT_MS, useTestDatabase } from '@sp/testing';
import postgres from 'postgres';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';

import { TAKEN_FOR } from './chrome/sale-copy';
import { creatorChangeRoute } from './lib/creator-changes';
import { saleNotices, saleRow, type SaleRow } from './lib/creator-sales';

const ORIGIN = 'https://streamerpay.example';
const NOW = new Date('2027-03-03T09:00:00Z');
const DATES = { locale: 'en-US', timeZone: 'America/New_York' };
const allowAll: RateLimiter = { check: async () => ({ allowed: true }) };
const queue: TransactionalQueue = { send: async () => 'job' };

/** The console's page of a streamer's sales (Creator Terms 8.4, 8.6, 27.2), as the app's role. */
describe('the sales of a creator', () => {
  const db = useTestDatabase();
  let app: postgres.Sql;
  let cookie = '';
  let maya: SeededStreamer;
  let n = 0;

  beforeAll(async () => {
    await migrate(db.url);
    app = postgres(db.url, { max: 4, connection: { options: '-c role=sp_app' } });
    const { userId } = await issueConsoleInvite(db.sql, { email: 'ada@example.test', now: NOW });
    const { token } = await createSessionStore(app).signIn({ userId, method: 'passkey' });
    cookie = `__Host-sp_session=${token}`;
  }, DATABASE_HOOK_TIMEOUT_MS);
  afterAll(() => app?.end({ timeout: 5 }));
  beforeEach(async () => {
    n += 1;
    maya = await seedStreamer(db.sql, `maya_${n}`);
  });

  const hoursAgo = (hours: number) => new Date(NOW.getTime() - hours * 3_600_000);
  const sale = (hours: number, wanted: Partial<SaleToSeed> = {}) =>
    seedSale(db.sql, { code: maya.code, feeCents: 159n, ...wanted, at: hoursAgo(hours) });
  const own = (hours: number, wanted: Partial<SaleToSeed> = {}) =>
    sale(hours, { buyer: { userId: maya.userId }, ...wanted });
  const rows = async (view: SaleView, before: string | null = null, limit = 50) =>
    (await creatorSales(app, maya.creatorId, { view, before, limit })).map((one) =>
      saleRow(one, DATES),
    );
  const change = async (name: string, body: unknown, id = maya.creatorId) => {
    const deps = {
      ...{ sql: app, sessions: createSessionStore(app), limiter: allowAll, origin: ORIGIN },
      ...{ env: { TRUSTED_PROXY_HEADER: undefined }, clock: () => NOW, queue: async () => queue },
    };
    const request = new Request(`${ORIGIN}/console/api/creators`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', cookie },
      body: JSON.stringify(body),
    });
    const response = await creatorChangeRoute(() => deps)(request, id, name);
    const { error } = (await response.json()) as { error?: { code: string } };
    return error ? [response.status, error.code] : response.status;
  };
  const picked = (sales: { orderId: string }[]) => ({
    orderIds: sales.map(({ orderId }) => orderId),
    reason: 'They wrote to us',
  });
  const told = () => creatorNotices(app, maya.creatorId, NOW);
  /** What the dialog shows before it goes out, for these rows. */
  const shown = (
    { one, several }: ReturnType<typeof saleNotices>['credited'],
    about: SaleRow[],
  ) => {
    const { subject, body } = about.length === 1 ? one : several;
    const fill = (text: string) =>
      text
        .replaceAll('[[which]]', whichSales(about))
        .replaceAll('[[count]]', String(about.length))
        .replaceAll('[[pays]]', whatTheyPay(about));
    return { subject: fill(subject), body: fill(body) };
  };

  it('are listed the newest first, page by page, with what stands out about each', async () => {
    const old = await sale(30, { cardFingerprint: 'fp_same' });
    const typed = await sale(20, { codeSource: 'typed', cardFingerprint: 'fp_same' });
    const plain = await sale(10);
    const theirs = await own(5);
    await db.sql`UPDATE orders SET radar_risk_level = 'elevated' WHERE id = ${old.orderId}`;
    expect(await rows('credited')).toMatchObject([
      { id: plain.orderId, gets: '$7.62', signs: '—', day: 'Mar 2, 2027' },
      { id: typed.orderId, gets: '$7.62', signs: 'Code typed in · Same card as 1 other' },
      {
        ...{ id: old.orderId, gets: '$7.62' },
        signs: 'Higher risk, says Stripe · Same card as 1 other',
      },
    ]);
    expect(await rows('nobody')).toMatchObject([
      { id: theirs.orderId, gets: '$0.00', signs: 'Own purchase: their own account' },
    ]);
    expect((await rows('credited', null, 2)).map(({ id }) => id)).toEqual([
      plain.orderId,
      typed.orderId,
    ]);
    expect((await rows('credited', typed.orderId)).map(({ id }) => id)).toEqual([old.orderId]);
    expect(await rows('credited', 'no-id')).toHaveLength(3);
    expect(await countCreatorSales(app, maya.creatorId)).toEqual({
      ...{ credited: 3, held: 0, nobody: 1 },
    });
    // Nothing that says who bought.
    expect(JSON.stringify([...(await rows('credited')), ...(await rows('nobody'))])).not.toMatch(
      /@|fp_|email/,
    );
  });

  it('credit what we took for their own purchase, and they read what the dialog showed', async () => {
    const [one, two] = [await own(30), await own(5, { game: 'cozy' })];
    const before = await rows('nobody');
    expect(await change('credit-sales', picked([one, two]))).toBe(200);
    expect((await told())[0]).toMatchObject(shown(saleNotices(ORIGIN).credited, before));
    expect((await rows('credited')).map(({ gets }) => gets)).toEqual(['$2.22', '$7.62']);
    expect(await rows('nobody')).toEqual([]);
    // Somebody else was faster.
    expect(await change('credit-sales', picked([one]))).toEqual([409, 'changed']);
  });

  it('credit one whose money went back, and promise nothing for it, in the dialog as in the notice', async () => {
    const [here, back] = [await own(30), await own(5, { game: 'cozy' })];
    await db.sql`
      INSERT INTO refunds (order_id, stripe_refund_id, amount_cents, path, status)
      SELECT id, 're_own', total_cents, 'external', 'succeeded' FROM orders WHERE id = ${back.orderId}
    `;
    const before = await rows('nobody');
    expect(before.map((row) => row.back)).toEqual([true, false]);
    expect(await change('credit-sales', picked([here, back]))).toBe(200);
    const [notice] = await told();
    expect(notice).toMatchObject(shown(saleNotices(ORIGIN).credited, before));
    expect(notice?.body).toContain('so the sale pays you nothing');
  });

  it.each(TAKEN_FOR.map(({ value }) => value))('take a sale back: %s', async (why) => {
    const taken = await sale(5);
    const [before] = await rows('credited');
    expect(await change('take-sales-back', { ...picked([taken]), why })).toBe(200);
    const [notice] = await told();
    expect(notice).toMatchObject(shown(saleNotices(ORIGIN).takenBack[why], before ? [before] : []));
    const [after] = await rows('nobody');
    expect(after?.gets).toBe('$0.00');
    expect(after?.signs).toMatch(
      why === 'own_purchase' ? /^Own purchase: found by a founder$/ : /^Fraud: /,
    );
  });

  it('hold some and let them go: no email, and a flag for the founders', async () => {
    const odd = await sale(5);
    expect(await change('hold-sales', picked([odd]))).toBe(200);
    expect(await rows('held')).toMatchObject([{ id: odd.orderId, signs: 'On hold' }]);
    expect(await change('release-sales', picked([odd]))).toBe(200);
    expect(await rows('held')).toEqual([]);
    expect(await told()).toEqual([]);
  });

  it('one whose card was reported stolen is on hold too, and is let go with its own flag', async () => {
    const [stolen, odd] = [await sale(5), await sale(9)];
    await db.sql`UPDATE orders SET fraud_warned_at = ${hoursAgo(1)} WHERE id = ${stolen.orderId}`;
    await settleOrder({ sql: app, clock: () => NOW }, stolen.orderId, null);
    expect(await change('hold-sales', picked([odd]))).toBe(200);
    const signs = async () => (await rows('held')).map((row) => row.signs);
    expect(await signs()).toEqual(['On hold · Card reported stolen', 'On hold']);
    // All of them, or none.
    expect(await change('release-sales', picked([odd, stolen]))).toEqual([409, 'refused']);
    expect(await signs()).toHaveLength(2);
    expect(await change('release-sales', picked([odd]))).toBe(200);
    expect(await signs()).toEqual(['On hold · Card reported stolen']);
  });

  it('take nothing that the page would not send', async () => {
    const one = await sale(5);
    const { orderIds, reason } = picked([one]);
    for (const [name, body] of [
      ['hold-sales', { orderIds: [], reason }],
      ['hold-sales', { orderIds: Array.from({ length: 101 }, () => one.orderId), reason }],
      ['hold-sales', { orderIds: ['du_1'], reason }],
      ['hold-sales', { orderIds, reason: '' }],
      ['take-sales-back', { orderIds, reason }],
      ['take-sales-back', { orderIds, reason, why: 'mood' }],
    ] as const) {
      expect(await change(name, body)).toEqual([400, 'invalid_request']);
    }
    const bo = await seedStreamer(db.sql, `bo_${n}`);
    expect(await change('hold-sales', picked([one]), bo.creatorId)).toEqual([409, 'changed']);
  });
});
