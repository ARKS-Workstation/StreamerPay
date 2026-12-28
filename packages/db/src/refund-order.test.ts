import { randomUUID } from 'node:crypto';

import { refundEligibility } from '@sp/domain';
import { describe, expect, it } from 'vitest';

import { seedOrder } from './fixtures';
import { refundOrder } from './refund-order';
import { registerRelease } from './releases';
import { asApp, unsignedRelease, useMigratedDatabase } from './test-helpers';

const NOW = new Date('2027-03-10T12:00:00Z');
const day = (n: number) => new Date(NOW.getTime() + n * 86_400_000);

/** An order as the refund rules ask about it, from its rows (plan 6.6). */
describe('loading an order for the refund rules', () => {
  const db = useMigratedDatabase();
  const load = (orderId: string, more: { askedAt?: Date } = {}) =>
    asApp(db.sql, (tx) =>
      refundOrder(tx, orderId, { timeZone: 'Europe/Stockholm', now: NOW, ...more }),
    );

  it('is what was agreed when it was bought, and what happened since', async () => {
    const order = await seedOrder(db.sql, {
      ...{ at: day(-20), terms: { refundWindowDays: 30 } },
      withdrawal: { consentedAt: day(-20), version: '1.0' },
    });
    await db.sql`UPDATE orders SET tax_country = 'SE' WHERE id = ${order.orderId}`;
    const fresh = await load(order.orderId);
    expect(fresh).toEqual({
      ...{ paidAt: day(-20), country: 'SE', timeZone: 'Europe/Stockholm', askedAt: null },
      ...{
        withdrawalConsentAt: day(-20),
        consentConfirmedAt: null,
        downloadedAt: null,
        refusedMinutes: 0,
      },
      ...{ activated: false, played: null, offlineDevices: [] },
      snapshot: { refund_window_days: 30, refund_max_play_minutes: 120 },
    });
    // By the terms of that day it is in time.
    expect(fresh && refundEligibility(fresh, NOW)).toMatchObject({
      ...{ answer: 'refund', reason: 'never_activated' },
    });

    // The first receipt was given up while Resend was down, and the second one left (M2 review).
    await db.sql`
      INSERT INTO messages (recipient, kind, template_id, idempotency_key, order_id, cancelled_at,
        cancel_reason)
      SELECT u.email, 'service', 'receipt', ${`receipt:${order.orderId}`}, ${order.orderId},
        ${day(-20)}, 'send_failed'
      FROM users u WHERE u.id = ${order.buyerUserId}
    `;
    expect(await load(order.orderId)).toMatchObject({ consentConfirmedAt: null });
    await db.sql`
      INSERT INTO messages (recipient, kind, template_id, idempotency_key, order_id, sent_at)
      SELECT u.email, 'service', 'receipt', ${`receipt:${order.orderId}:2`}, ${order.orderId}, ${day(-19)}
      FROM users u WHERE u.id = ${order.buyerUserId}
    `;
    const by = { founderId: randomUUID(), releaseTokenId: randomUUID(), now: NOW };
    const release = await registerRelease(db.sql, unsignedRelease(), by);
    if (release.status !== 'registered') throw new Error(release.status);
    for (const n of [-17, -18]) {
      await db.sql`
        INSERT INTO downloads (entitlement_id, release_id, created_at)
        VALUES (${order.entitlementId}, ${release.id}, ${day(n)})
      `;
    }
    await db.sql`
      INSERT INTO licence_tokens (jti, kid, entitlement_id, install_id, issued_at, expires_at)
      VALUES (${randomUUID()}, 'k1', ${order.entitlementId}, ${randomUUID()}, ${day(-16)}, ${day(14)})
    `;
    expect(await load(order.orderId, { askedAt: day(-1) })).toMatchObject({
      ...{ consentConfirmedAt: day(-19), downloadedAt: day(-18) },
      ...{ activated: true, askedAt: day(-1) },
      offlineDevices: [{ lastSeen: day(-16) }],
    });
  });

  it('is none that the rules say nothing about', async () => {
    for (const status of ['created', 'refunded', 'disputed', 'dispute_lost', 'expired'] as const) {
      const { orderId } = await seedOrder(db.sql, { status, at: day(-1) });
      expect(await load(orderId), status).toBeNull();
    }
    expect(await load(randomUUID())).toBeNull();
  });
});
