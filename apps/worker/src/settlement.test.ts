import { recordSighting, syncPayment } from '@sp/db';
import { seedStreamer, type SeededStreamer } from '@sp/db/fixtures';
import {
  deviceHash,
  generateKeyEntry,
  hashIp,
  ipHashCandidates,
  newDeviceId,
  parseKeyring,
} from '@sp/domain';
import { describe, expect, it } from 'vitest';

import { sweepPayments } from './payments';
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

  it('AT-26: a card, a device or an address of the streamer’s own fires no alert and adds no count, and the reason is stored', async () => {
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
      // They paid, so they have the game like any buyer.
      expect(await shop.licences(order.orderId)).toMatchObject([{ status: 'active' }]);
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
