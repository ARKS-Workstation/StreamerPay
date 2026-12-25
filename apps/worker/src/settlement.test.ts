import { loadEnvironment, stripeEnvironmentSchema } from '@sp/config';
import { recordSighting, storeStripeEvent, syncPayment } from '@sp/db';
import { seedStreamer, type SeededStreamer } from '@sp/db/fixtures';
import {
  deviceHash,
  generateKeyEntry,
  hashIp,
  ipHashCandidates,
  newDeviceId,
  parseKeyring,
} from '@sp/domain';
import type { PgBoss } from 'pg-boss';
import { describe, expect, it } from 'vitest';

import type { JobDefinition } from './jobs';
import { checkCardFee, handleStripeEvent, sweepPayments } from './payments';
import { stripeJobs } from './stripe';
import { useShop } from './test-shop';

describe('what a payment means for the streamer (plan 6.2, 13)', () => {
  const shop = useShop();
  let made = 0;
  const streamer = () => seedStreamer(shop.sql, `sells_${(made += 1)}`);
  const attribution = async (orderId: string) => {
    const { attribution, attribution_reasons: reasons } = await shop.row(orderId);
    return [attribution, reasons];
  };
  /** How often the streamer's overlay was told of a sale: what its alert and its count show. */
  const alerts = async ({ creatorId }: SeededStreamer) =>
    (await shop.sql`SELECT FROM sale_events WHERE creator_id = ${creatorId}`).length;

  it('credits a sale with their code to them, and their overlay hears of it', async () => {
    const maya = await streamer();
    const order = await shop.order({ code: maya.code });
    shop.standIn.pay(order.checkoutId);
    expect(await shop.hearAll()).toMatchObject([{ changes: ['paid'], attributed: 'credited' }]);
    expect(await attribution(order.orderId)).toEqual(['credited', null]);
    expect(await alerts(maya)).toBe(1);
    // The log says what was decided, and nothing of by what.
    expect(shop.logged.at(-1)).toContain('"attributed":"credited"');
  });

  it('AT-26: a card, a device or an address of the streamer’s own posts no line for them, fires no alert, adds no count, and the reason is stored', async () => {
    const [old, current] = [generateKeyEntry(1), generateKeyEntry(2)];
    const ring = (...entries: string[]) =>
      parseKeyring(entries.join(','), { min: 32, max: 32 }, 'IP_HASH_KEYS');
    const [lastMonth, thisMonth] = [ring(old), ring(old, current)];
    const address = '203.0.113.7';
    const device = deviceHash(newDeviceId());

    const maya = await streamer();
    // Last month they opened their dashboard at home, and they own a game bought with their card.
    await recordSighting(shop.app, {
      userId: maya.userId,
      at: new Date(shop.now.getTime() - 20 * 86_400_000),
      ip: hashIp(lastMonth, address),
      deviceHash: device,
    });
    const theirs = await shop.order({ game: 'cozy', buyer: { userId: maya.userId } });
    shop.standIn.pay(theirs.checkoutId, { card: { fingerprint: 'fpOfMaya' } });
    await shop.hearAll();

    // Another account each time, with one thing in common.
    const cases = [
      { sign: 'card', order: {}, card: 'fpOfMaya' },
      { sign: 'device', order: { deviceHash: device }, card: 'fpOfNobody1' },
      { sign: 'ip', order: { ip: ipHashCandidates(thisMonth, address) }, card: 'fpOfNobody2' },
    ];
    for (const { sign, order: wanted, card } of cases) {
      const order = await shop.order({ code: maya.code, ...wanted });
      shop.standIn.pay(order.checkoutId, { card: { fingerprint: card } });
      expect(await shop.hearAll()).toMatchObject([
        { changes: ['paid'], attributed: 'self_purchase' },
      ]);
      expect(await attribution(order.orderId)).toEqual(['self_purchase', [sign]]);
      // They paid, so they have the game like any buyer, and the sale is the platform's.
      expect(await shop.licences(order.orderId)).toMatchObject([{ status: 'active' }]);
      expect((await shop.ledger(order.orderId)).map(([, line]) => line)).toEqual([
        ...['platform_share', 'publisher_share'],
      ]);
    }
    expect(await alerts(maya)).toBe(0);
  });

  it('is settled by the event’s job when the thank-you page had looked at the payment first', async () => {
    const maya = await streamer();
    const order = await shop.order({ code: maya.code });
    shop.standIn.pay(order.checkoutId);
    expect(await syncPayment(shop.deps, { checkoutId: order.checkoutId }, 'request')).toMatchObject(
      { changes: ['paid'] },
    );
    expect(await attribution(order.orderId)).toEqual([null, null]);
    expect(await shop.hearAll()).toMatchObject([{ changes: [], attributed: 'credited' }]);
    expect(await alerts(maya)).toBe(1);
  });

  it('is settled within minutes also when whoever was at it died and no event ever comes', async () => {
    const maya = await streamer();
    const order = await shop.order({ code: maya.code });
    shop.standIn.pay(order.checkoutId);
    await syncPayment(shop.deps, { checkoutId: order.checkoutId }, 'request');
    expect(await sweepPayments(shop.deps, shop.context)).toMatchObject({ settled: 0 });
    shop.later(0, 0.1);
    expect(await sweepPayments(shop.deps, shop.context)).toMatchObject({ settled: 1, failed: 0 });
    expect(await sweepPayments(shop.deps, shop.context)).toMatchObject({ settled: 0 });
    expect(await attribution(order.orderId)).toEqual(['credited', null]);
    expect(await alerts(maya)).toBe(1);
  });

  it('never keeps the game from its buyer, whatever goes wrong with the streamer’s side', async () => {
    const maya = await streamer();
    const order = await shop.order({ code: maya.code });
    shop.standIn.pay(order.checkoutId);
    const event = shop.news().at(-1);
    if (!event) throw new Error('no event');
    // Something stands in the way of every new sale event.
    await shop.sql`ALTER TABLE sale_events ADD CONSTRAINT in_the_way CHECK (false) NOT VALID`;
    await expect(shop.hear(event)).rejects.toThrow('in_the_way');
    expect(await shop.licences(order.orderId)).toMatchObject([{ status: 'active' }]);
    expect(await shop.mails(order.orderId)).toHaveLength(1);
    expect(await attribution(order.orderId)).toEqual([null, null]);
    // The event stays open, so the job tries again and the founders hear of it.
    await shop.sql`ALTER TABLE sale_events DROP CONSTRAINT in_the_way`;
    expect(await shop.hear(event)).toMatchObject({ changes: [], attributed: 'credited' });
    expect(await alerts(maya)).toBe(1);
  });
});

describe('what a sale pays to whom (plan 5.2, 5.4)', () => {
  const shop = useShop();
  let made = 0;
  const streamer = (...more: [Parameters<typeof seedStreamer>[2]?]) =>
    seedStreamer(shop.sql, `earns_${(made += 1)}`, ...more);
  const publisher = async (gameId: string) => {
    const [game] = await shop.sql`SELECT publisher_id AS id FROM games WHERE id = ${gameId}`;
    return String(game?.id);
  };

  // At Stripe the card costs what the plan estimates (5.4): 4.9% and 27 cents.
  it('AT-01: a purchase posts the amounts of the plan’s table, to the cent', async () => {
    const maya = await streamer();
    const cleo = await streamer({ invitedBy: maya });
    const cases = [
      { game: 'horror', code: maya.code, n: 2540, shares: [762, null, 127, 1651] },
      { game: 'horror', code: cleo.code, n: 2540, shares: [762, 127, 0, 1651] },
      { game: 'cozy', code: maya.code, n: 828, shares: [248, null, 41, 539] },
      { game: 'szr', code: maya.code, n: 1085, shares: [326, null, 54, 705] },
      { game: 'horror', n: 2825, shares: [null, null, 141, 2684] },
    ];
    for (const { game, code, n, shares } of cases) {
      const order = await shop.order({ game, ...(code ? { code } : {}) });
      shop.standIn.pay(order.checkoutId);
      expect(await shop.hearAll()).toMatchObject([{ changes: ['paid'], sale: 'posted' }]);
      expect(await shop.row(order.orderId)).toMatchObject({ n_cents: String(n) });
      const [commission, referral, platform, rest] = shares;
      const whose = code === cleo.code ? cleo : maya;
      expect(await shop.ledger(order.orderId)).toEqual([
        ...(commission ? [['sale', 'commission', whose.creatorId, commission]] : []),
        ...(referral ? [['sale', 'referral', maya.creatorId, referral]] : []),
        ['sale', 'platform_share', 'platform', platform],
        ['sale', 'publisher_share', await publisher(order.gameId), rest],
      ]);
    }
  });

  it('AT-20: A invites B, B invites C: C’s sale pays B a referral share, and A nothing', async () => {
    const a = await streamer();
    const b = await streamer({ invitedBy: a });
    const c = await streamer({ invitedBy: b });
    const order = await shop.order({ code: c.code });
    shop.standIn.pay(order.checkoutId);
    await shop.hearAll();
    const posted = await shop.ledger(order.orderId);
    const whose = (line: string) => posted.filter((row) => row[1] === line).map((row) => row[2]);
    expect(whose('commission')).toEqual([c.creatorId]);
    expect(whose('referral')).toEqual([b.creatorId]);
    expect(posted.map((row) => row[2])).not.toContain(a.creatorId);
  });

  it('takes the fee back into dollars when the account settles in another currency', async () => {
    const maya = await streamer();
    const order = await shop.order({ code: maya.code });
    shop.standIn.settlement = { currency: 'sek', rate: 10.4312 };
    shop.standIn.pay(order.checkoutId);
    shop.standIn.settlement = null;
    await shop.hearAll();
    expect(await shop.row(order.orderId)).toMatchObject({
      ...{ fee_cents: '159', n_cents: '2540', fee_exchange_rate: '10.4312000000' },
    });
  });

  describe('when Stripe says the card fee later', () => {
    const wait = async () => {
      const maya = await streamer();
      const order = await shop.order({ code: maya.code });
      const { id: chargeId } = shop.standIn.pay(order.checkoutId, { settleLater: true });
      shop.looks.length = 0;
      return { maya, order, chargeId };
    };

    it('the buyer has the game at once, and the sale follows the fee within seconds', async () => {
      const { maya, order, chargeId } = await wait();
      expect(await shop.hearAll()).toMatchObject([
        { changes: ['paid'], attributed: 'credited', sale: 'waits_for_fee' },
      ]);
      expect(await shop.licences(order.orderId)).toMatchObject([{ status: 'active' }]);
      expect(await shop.mails(order.orderId)).toHaveLength(1);
      expect(await shop.ledger(order.orderId)).toEqual([]);

      shop.standIn.settle(chargeId);
      const [{ look }] = shop.looks as [(typeof shop.looks)[number]];
      expect(await checkCardFee(shop.deps, look, shop.context)).toMatchObject({ sale: 'posted' });
      expect((await shop.ledger(order.orderId))[0]).toEqual([
        ...['sale', 'commission', maya.creatorId, 762],
      ]);
      // One that comes too late has nothing to ask.
      const asked = shop.standIn.calls.length;
      expect(await checkCardFee(shop.deps, look, shop.context)).toBeNull();
      expect(shop.standIn.calls).toHaveLength(asked);
    });

    it('looks after 5 seconds, then less and less often, and leaves the rest to the sweep', async () => {
      const { order, chargeId } = await wait();
      const paidAt = shop.now.getTime();
      await shop.hearAll();
      const after: number[] = [];
      for (let next = shop.looks.shift(); next; next = shop.looks.shift()) {
        shop.now = next.at;
        after.push((next.at.getTime() - paidAt) / 1000);
        await checkCardFee(shop.deps, next.look, shop.context);
      }
      expect(after).toEqual([5, 20, 80, 380]);
      expect(await sweepPayments(shop.deps, shop.context)).toMatchObject({
        ...{ settled: 0, waiting: 1, failed: 0 },
      });
      shop.standIn.settle(chargeId);
      expect(await sweepPayments(shop.deps, shop.context)).toMatchObject({
        ...{ settled: 1, waiting: 0, failed: 0 },
      });
      expect(await shop.ledger(order.orderId)).toHaveLength(3);
    });

    it('is looked at again by a job that the worker queues for itself', async () => {
      const { order, chargeId } = await wait();
      const sent: unknown[] = [];
      const jobs = stripeJobs({
        env: loadEnvironment(stripeEnvironmentSchema, {
          APP_ENV: 'test',
          STRIPE_SECRET_KEY: shop.standIn.secretKey,
          STRIPE_API_ORIGIN: shop.standIn.settings.origin,
        }),
        origin: 'http://localhost:3000',
        sql: shop.app,
        boss: { send: async (...job: unknown[]) => void sent.push(job) } as unknown as PgBoss,
        ...{ queue: shop.deps.queue, alerter: shop.alerter, log: shop.context.log },
      }) as JobDefinition<object>[];
      const run = (name: string, payload: object) =>
        jobs
          .find((job) => job.name === name)
          ?.handler(payload, {
            ...{ ...shop.context, jobId: 'job', retryCount: 0 },
            signal: new AbortController().signal,
          });
      const names = jobs.map(({ name }) => name);
      expect(names.indexOf('card-fee')).toBeLessThan(names.indexOf('stripe-event'));

      const event = shop.news().at(-1);
      if (!event) throw new Error('no event');
      const { id: eventId, type } = event;
      await storeStripeEvent(shop.app, { eventId, type, payload: event, now: shop.now });
      await run('stripe-event', { eventId });
      const look = { orderId: order.orderId, nth: 1 };
      expect(sent).toEqual([
        ['card-fee', { requestId: shop.context.requestId, payload: look }, { startAfter: 5 }],
      ]);
      shop.standIn.settle(chargeId);
      await run('card-fee', look);
      expect(await shop.ledger(order.orderId)).toHaveLength(3);
      expect(sent).toHaveLength(1);
    });

    it('keeps the event open until that look is queued', async () => {
      const { order, chargeId } = await wait();
      const [event] = shop.news().slice(-1);
      if (!event) throw new Error('no event');
      const { id: eventId, type } = event;
      await storeStripeEvent(shop.app, { eventId, type, payload: event, now: shop.now });
      const queueDown = {
        ...shop.deps,
        lookAgain: () => Promise.reject(new Error('the queue is down')),
      };
      await expect(handleStripeEvent(queueDown, eventId, shop.context)).rejects.toThrow('is down');
      expect(await handleStripeEvent(shop.deps, eventId, shop.context)).toMatchObject({
        ...{ orderId: order.orderId, sale: 'waits_for_fee' },
      });
      expect(await handleStripeEvent(shop.deps, eventId, shop.context)).toBeNull();
      expect(shop.looks.map(({ look }) => look)).toEqual([{ orderId: order.orderId, nth: 1 }]);
      shop.standIn.settle(chargeId);
      const look = { orderId: order.orderId, nth: 1 };
      expect(await checkCardFee(shop.deps, look, shop.context)).toMatchObject({ sale: 'posted' });
    });

    it('tells the founders after a day, until the last of them is settled', async () => {
      const { order, chargeId } = await wait();
      await shop.hearAll();
      shop.alerts.length = 0;
      shop.later(0, 23.9);
      await sweepPayments(shop.deps, shop.context);
      expect(shop.alerts).toEqual([]);
      shop.later(0, 0.2);
      for (const _ of [1, 2]) await sweepPayments(shop.deps, shop.context);
      expect(shop.alerts).toMatchObject([
        { key: 'sales_unsettled', detail: { orders: [order.orderId] } },
      ]);
      shop.standIn.settle(chargeId);
      await sweepPayments(shop.deps, shop.context);
      expect(await shop.alerter.open(['sales_unsettled'])).toEqual([]);
    });
  });
});
