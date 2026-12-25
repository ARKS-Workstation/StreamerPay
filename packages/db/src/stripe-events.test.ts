import { randomBytes } from 'node:crypto';
import { readFile } from 'node:fs/promises';

import type { Keyring } from '@sp/domain';
import {
  deviceHash,
  ipHashCandidates,
  loadKeyrings,
  newDeviceId,
  readOrderSnapshot,
} from '@sp/domain';
import type postgres from 'postgres';
import { describe, expect, it } from 'vitest';

import { seedOrder } from './fixtures';
import { ORDER_STATUSES } from './schema/commerce';
import { storeStripeEvent } from './stripe-events';
import { asApp, seedCreator, seedPaidOrder, useMigratedDatabase } from './test-helpers';

const NOW = new Date('2027-10-01T09:00:00Z');

describe("Stripe's events on their way in (plan 3.3, 6.4)", () => {
  const db = useMigratedDatabase();

  it('are stored once each, whole, by the application role', async () => {
    const event = {
      eventId: 'evt_store_1',
      type: 'charge.refunded',
      // PostgreSQL refuses a NUL and half a character, which JSON may hold; the rest stays as it is.
      payload: { id: 'evt_store_1', data: { object: { amount: 2699, name: 'a\u0000b\ud800' } } },
      now: NOW,
    };
    await asApp(db.sql, async (tx) => {
      expect(await storeStripeEvent(tx, event)).toBe(true);
      expect(await storeStripeEvent(tx, { ...event, type: 'charge.dispute.created' })).toBe(false);
      expect(await tx`SELECT * FROM stripe_events WHERE event_id = 'evt_store_1'`).toEqual([
        {
          event_id: 'evt_store_1',
          type: 'charge.refunded',
          payload: {
            id: 'evt_store_1',
            data: { object: { amount: 2699, name: 'a\ufffdb\ufffd' } },
          },
          received_at: NOW,
          processed_at: null,
        },
      ]);
    });
  });
});

describe('what an order keeps for tax, disputes and the self-purchase check (0110)', () => {
  const db = useMigratedDatabase();
  const keyring = (): Keyring => {
    const key = (version: number) => `${version}:${randomBytes(32).toString('base64')}`;
    const keys = [3, 2, 1].map(key).join(',');
    return loadKeyrings({ IP_HASH_KEYS: keys, ACCOUNT_HASH_KEYS: keys, SEALING_KEYS: keys }).ipHash;
  };
  const change = (orderId: string, set: (tx: postgres.TransactionSql) => postgres.Fragment) =>
    asApp(db.sql, (tx) => tx`UPDATE orders SET ${set(tx)} WHERE id = ${orderId} RETURNING *`);

  it('takes the address as hashes under every key we have, its country, and the tax address', async () => {
    const { orderId } = await seedOrder(db.sql, { status: 'created' });
    const [now, ...earlier] = ipHashCandidates(keyring(), '198.51.100.23');
    const [row] = await change(
      orderId,
      (tx) => tx`
        ip_hmac = ${now?.hash ?? ''}, ip_key_version = ${now?.keyVersion ?? 0},
        ip_hmac_earlier = ${earlier.map(({ hash }) => hash)}, ip_country = 'SE',
        device_id = ${deviceHash(newDeviceId())},
        tax_country = 'US', tax_state = 'WA', sync_seq = sync_seq + 1
      `,
    );
    expect(row).toMatchObject({ ip_key_version: 3, ip_country: 'SE', sync_seq: 1 });
    expect(row?.ip_hmac_earlier).toHaveLength(2);
    expect(new Set([row?.ip_hmac, ...(row?.ip_hmac_earlier as string[])]).size).toBe(3);
  });

  it('refuses an address, a device ID or a place in the clear', async () => {
    const { orderId } = await seedOrder(db.sql, { status: 'created' });
    const hash = 'a'.repeat(64);
    const refused: [string, (tx: postgres.TransactionSql) => postgres.Fragment][] = [
      ['orders_ip_hashes', (tx) => tx`ip_hmac = '198.51.100.23', ip_key_version = 1`],
      ['orders_ip_hashes', (tx) => tx`ip_hmac_earlier = ${[hash]}`],
      [
        'orders_ip_hashes',
        (tx) => tx`ip_hmac = ${hash}, ip_key_version = 1, ip_hmac_earlier = ${[hash, '10.0.0.1']}`,
      ],
      [
        'orders_ip_hashes',
        (tx) => tx`ip_hmac = ${hash}, ip_key_version = 1, ip_hmac_earlier = ARRAY[NULL]::text[]`,
      ],
      ['orders_device_hash', (tx) => tx`device_id = ${newDeviceId()}`],
      ['orders_ip_country_check', (tx) => tx`ip_country = 'Sweden'`],
      ['orders_tax_country_check', (tx) => tx`tax_country = 'us'`],
      ['orders_tax_state_of_country', (tx) => tx`tax_state = 'WA'`],
      ['orders_sync_seq_check', (tx) => tx`sync_seq = -1`],
    ];
    for (const [constraint, set] of refused) {
      await expect(change(orderId, set)).rejects.toThrow(constraint);
    }
  });

  it('knows a refund that we made by ourselves', async () => {
    const { orderId } = await seedOrder(db.sql);
    await asApp(
      db.sql,
      (tx) => tx`
        INSERT INTO refunds (order_id, amount_cents, path) VALUES (${orderId}, 2999, 'automatic')
      `,
    );
    await expect(
      asApp(
        db.sql,
        (tx) =>
          tx`INSERT INTO refunds (order_id, amount_cents, path) VALUES (${orderId}, 2999, 'nobody')`,
      ),
    ).rejects.toThrow(/refunds_path_check/);
  });
});

describe('seedOrder', () => {
  const db = useMigratedDatabase();

  it('makes an order at every point of its life, with the licence it then has', async () => {
    const licences: Record<string, string | null> = {};
    for (const status of ORDER_STATUSES) {
      const seeded = await seedOrder(db.sql, { status, taxCents: 243n });
      const [row] = await db.sql<{ status: string; snapshot: unknown; n: string | null }[]>`
        SELECT status, snapshot, n_cents::text AS n FROM orders WHERE id = ${seeded.orderId}
      `;
      expect(row?.status).toBe(status);
      expect(readOrderSnapshot(row?.snapshot)).toEqual(seeded.snapshot);
      // List price and tax, less the tax and the plan's estimate of the fee: 4.9% and 27 cents.
      expect(row?.n).toBe(seeded.chargeId ? '2813' : null);
      const [licence] = await db.sql<{ status: string }[]>`
        SELECT status FROM entitlements WHERE id = ${seeded.entitlementId}
      `;
      licences[status] = licence?.status ?? null;
    }
    expect(licences).toEqual({
      created: null,
      expired: null,
      failed: null,
      paid: 'active',
      partially_refunded: 'active',
      disputed: 'suspended',
      refunded: 'revoked',
      dispute_lost: 'revoked',
    });
    expect(await db.sql`SELECT status, count(*)::int FROM refunds GROUP BY 1`).toEqual([
      { status: 'succeeded', count: 2 },
    ]);
    expect(await db.sql`SELECT status, outcome FROM disputes ORDER BY status`).toEqual([
      { status: 'lost', outcome: 'lost' },
      { status: 'needs_response', outcome: null },
    ]);
  });

  it('takes a buyer, a code with its streamer and referrer, and a fee that is still to come', async () => {
    const sale = await seedPaidOrder(db.sql, 'seeded');
    const { userId } = await seedCreator(db.sql, 'seeded_buyer');
    const seeded = await seedOrder(db.sql, {
      buyer: { userId },
      code: 'C_SEEDED',
      codeSource: 'typed',
      feeCents: null,
      withdrawal: { consentedAt: NOW, version: '1.0' },
      at: NOW,
    });
    expect(seeded.snapshot).toMatchObject({
      priceCents: 2699n,
      code: { id: sale.codeId, creatorId: sale.creatorId, source: 'typed' },
      referrerCreatorId: sale.referrerId,
    });
    const [row] = await db.sql`
      SELECT buyer_user_id, creator_code_id, attribution, fee_cents, n_cents, paid_at,
             withdrawal_consent_at
      FROM orders WHERE id = ${seeded.orderId}
    `;
    expect(row).toEqual({
      buyer_user_id: userId,
      creator_code_id: sale.codeId,
      attribution: 'credited',
      fee_cents: null,
      n_cents: null,
      paid_at: NOW,
      withdrawal_consent_at: NOW,
    });
    await expect(seedOrder(db.sql, { code: 'NOBODYS' })).rejects.toThrow('no code NOBODYS');
  });

  it('is not part of what the services import', async () => {
    const index = await readFile(new URL('./index.ts', import.meta.url), 'utf8');
    expect(index).not.toContain('fixtures');
  });
});
