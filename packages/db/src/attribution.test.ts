import { randomBytes } from 'node:crypto';

import {
  deviceHash,
  generateKeyEntry,
  hashIp,
  ipHashCandidates,
  newDeviceId,
  parseKeyring,
} from '@sp/domain';
import type postgres from 'postgres';
import { describe, expect, it } from 'vitest';

import { attributeOrder } from './attribution';
import { seedOrder, seedStreamer, type OrderToSeed, type SeededStreamer } from './fixtures';
import { recordSighting } from './sightings';
import { asApp, leftAndCameBack, useMigratedDatabase } from './test-helpers';

const PAID = new Date('2027-03-31T18:20:00Z');
const day = (text: string) => new Date(`${text}Z`);

describe('whose sale a paid order is (plan 6.2, 13, T53, Creator Terms 8.2)', () => {
  const db = useMigratedDatabase();
  let made = 0;
  const streamer = () => seedStreamer(db.sql, `streamer_${(made += 1)}`);
  /** An order that somebody paid, and that nobody has looked at yet. */
  const paid = (wanted: OrderToSeed) =>
    seedOrder(db.sql, { attribution: null, at: PAID, ...wanted });
  /** What the application decides about it, and what the order then says. */
  const decided = (orderId: string) =>
    asApp(db.sql, async (tx) => {
      const attribution = await attributeOrder(tx, orderId, new Date());
      const [order] = await tx<{ attribution: string; reasons: string[] | null }[]>`
        SELECT attribution, attribution_reasons AS reasons FROM orders WHERE id = ${orderId}
      `;
      expect(order?.attribution).toBe(attribution);
      return order && [order.attribution, order.reasons];
    });
  const seen = ({ userId }: SeededStreamer, at: Date, by: { device?: string; ip?: string }) =>
    recordSighting(db.sql, {
      userId,
      at,
      ip: by.ip ? { hash: by.ip, keyVersion: 1 } : null,
      deviceHash: by.device ?? null,
    });
  const someHash = () => randomBytes(32).toString('hex');

  it('is the streamer’s whose code is on it, however it came there', async () => {
    const { code } = await streamer();
    for (const codeSource of ['link', 'typed'] as const) {
      const { orderId } = await paid({ code, codeSource });
      expect(await decided(orderId)).toEqual(['credited', null]);
    }
  });

  it('is nobody’s without a code', async () => {
    const { orderId } = await paid({});
    expect(await decided(orderId)).toEqual(['no_code', null]);
  });

  it('is nobody’s when nothing was paid', async () => {
    const { code } = await streamer();
    const { orderId } = await paid({ code });
    await db.sql`
      UPDATE orders SET discount_cents = list_price_cents, price_cents = 0 WHERE id = ${orderId}
    `;
    expect(await decided(orderId)).toEqual(['free_copy', null]);
  });

  it('is the streamer’s own purchase from their own account', async () => {
    const { code, userId } = await streamer();
    const { orderId } = await paid({ code, buyer: { userId } });
    expect(await decided(orderId)).toEqual(['self_purchase', ['account']]);
  });

  it('is their own with a card that they used on their own orders, in the last 13 months', async () => {
    const cases = [
      { at: day('2027-03-31T18:00:00'), counts: true },
      { at: day('2026-03-01T00:00:00'), counts: true },
      { at: day('2026-02-28T18:21:00'), counts: true },
      { at: day('2026-02-28T18:19:00'), counts: false },
    ];
    for (const { at, counts } of cases) {
      const { code, userId } = await streamer();
      const card = `card_${code}`;
      // Their own order needs no code, and any game will do.
      await seedOrder(db.sql, { game: 'cozy', buyer: { userId }, cardFingerprint: card, at });
      const { orderId } = await paid({ code, cardFingerprint: card });
      expect([at, await decided(orderId)]).toEqual([
        at,
        counts ? ['self_purchase', ['card']] : ['credited', null],
      ]);
    }
  });

  it('is their own with a card from before they left and came back (30.7)', async () => {
    const maya = await streamer();
    const card = { cardFingerprint: `card_${maya.code}` };
    const at = day('2027-01-10T12:00:00');
    await seedOrder(db.sql, { game: 'cozy', buyer: { userId: maya.userId }, ...card, at });
    await leftAndCameBack(db.sql, maya, { left: at, back: day('2027-02-01T12:00:00') });
    const { orderId } = await paid({ code: maya.code, ...card });
    expect(await decided(orderId)).toEqual(['self_purchase', ['card']]);
    // Theirs alone: with anybody else's code it is a sale.
    const other = await paid({ code: (await streamer()).code, ...card });
    expect(await decided(other.orderId)).toEqual(['credited', null]);
  });

  it('is their own from a device or an address that opened their dashboard in the last 30 days', async () => {
    // A sighting stands for its whole day: the first day that counts is the one 30 days before.
    const cases = [
      { at: day('2027-03-31T18:00:00'), counts: true },
      { at: day('2027-03-01T00:00:00'), counts: true },
      { at: day('2027-02-28T23:59:59'), counts: false },
    ];
    for (const { at, counts } of cases) {
      const [byDevice, byAddress] = [await streamer(), await streamer()];
      const [device, ip] = [deviceHash(newDeviceId()), someHash()];
      await seen(byDevice, at, { device });
      await seen(byAddress, at, { ip });
      const orders = {
        device: await paid({ code: byDevice.code, deviceHash: device }),
        ip: await paid({ code: byAddress.code, ip: [{ hash: ip, keyVersion: 1 }] }),
      };
      for (const [sign, { orderId }] of Object.entries(orders)) {
        expect([at, await decided(orderId)]).toEqual([
          at,
          counts ? ['self_purchase', [sign]] : ['credited', null],
        ]);
      }
    }
  });

  it('AT-26: knows an address that was seen under last month’s key', async () => {
    const [old, current] = [generateKeyEntry(1), generateKeyEntry(2)];
    const ring = (...entries: string[]) =>
      parseKeyring(entries.join(','), { min: 32, max: 32 }, 'IP_HASH_KEYS');
    const lastMonth = ring(old);
    const thisMonth = ring(old, current);
    const [home, elsewhere] = ['203.0.113.7', '198.51.100.23'];
    const them = await streamer();
    await recordSighting(db.sql, {
      userId: them.userId,
      at: day('2027-03-30T09:00:00'),
      ip: hashIp(lastMonth, home),
      deviceHash: null,
    });
    const own = await paid({ code: them.code, ip: ipHashCandidates(thisMonth, home) });
    expect(await decided(own.orderId)).toEqual(['self_purchase', ['ip']]);
    const other = await paid({ code: them.code, ip: ipHashCandidates(thisMonth, elsewhere) });
    expect(await decided(other.orderId)).toEqual(['credited', null]);
    // Without the hash under the old key there would be nothing to compare with.
    const [newest] = ipHashCandidates(thisMonth, home);
    const blind = await paid({ code: them.code, ip: newest ? [newest] : [] });
    expect(await decided(blind.orderId)).toEqual(['credited', null]);
  });

  it('knows a home by its IPv6 network, though the computer has another address in it by now', async () => {
    const ring = parseKeyring(generateKeyEntry(1), { min: 32, max: 32 }, 'IP_HASH_KEYS');
    const them = await streamer();
    await recordSighting(db.sql, {
      userId: them.userId,
      at: day('2027-03-30T09:00:00'),
      ip: hashIp(ring, '2001:db8:1:2:aaaa:bbbb:cccc:dddd'),
      deviceHash: null,
    });
    const from = (address: string) =>
      paid({ code: them.code, ip: ipHashCandidates(ring, address) });
    const own = await from('2001:db8:1:2:1234:5678:9abc:def0');
    expect(await decided(own.orderId)).toEqual(['self_purchase', ['ip']]);
    const next = await from('2001:db8:1:3:1234:5678:9abc:def0');
    expect(await decided(next.orderId)).toEqual(['credited', null]);
  });

  it('looks at the streamer of the code only: others may share whatever they like', async () => {
    const [them, other] = [await streamer(), await streamer()];
    const [device, ip] = [deviceHash(newDeviceId()), someHash()];
    await seen(other, PAID, { device, ip });
    await seedOrder(db.sql, { buyer: { userId: other.userId }, cardFingerprint: 'card_shared' });
    const { orderId } = await paid({
      code: them.code,
      cardFingerprint: 'card_shared',
      deviceHash: device,
      ip: [{ hash: ip, keyVersion: 1 }],
      // Another streamer buying is a sale like any other.
      game: 'cozy',
      buyer: { userId: other.userId },
    });
    expect(await decided(orderId)).toEqual(['credited', null]);
  });

  it('keeps every sign there was', async () => {
    const them = await streamer();
    const [device, ip] = [deviceHash(newDeviceId()), someHash()];
    await seen(them, PAID, { device, ip });
    await seedOrder(db.sql, {
      game: 'cozy',
      buyer: { userId: them.userId },
      cardFingerprint: 'card_all',
      at: PAID,
    });
    const { orderId } = await paid({
      code: them.code,
      buyer: { userId: them.userId },
      cardFingerprint: 'card_all',
      deviceHash: device,
      ip: [{ hash: ip, keyVersion: 1 }],
    });
    expect(await decided(orderId)).toEqual(['self_purchase', ['account', 'card', 'device', 'ip']]);
  });

  it('is not decided before the money is there', async () => {
    const { code } = await streamer();
    const { orderId } = await seedOrder(db.sql, { code, status: 'created' });
    await expect(asApp(db.sql, (tx) => attributeOrder(tx, orderId, new Date()))).rejects.toThrow(
      'paid order',
    );
  });

  it('has its reason, and only then, whatever the application says', async () => {
    const { code } = await streamer();
    const { orderId } = await paid({ code });
    const say = (attribution: string, reasons: string[] | null) =>
      asApp(
        db.sql,
        (tx: postgres.TransactionSql) => tx`
          UPDATE orders SET attribution = ${attribution}, attribution_reasons = ${reasons}::text[]
          WHERE id = ${orderId}
        `,
      );
    await say('self_purchase', ['payout_name']);
    const refused: [string, string[] | null][] = [
      ['self_purchase', null],
      ['self_purchase', []],
      ['self_purchase', ['a hunch']],
      ['credited', ['ip']],
      ['no_code', []],
    ];
    for (const [attribution, reasons] of refused) {
      await expect(say(attribution, reasons)).rejects.toThrow('orders_attribution_reasons');
    }
  });
});
