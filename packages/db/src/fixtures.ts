import { randomUUID } from 'node:crypto';

import { estimatedCardFee, snapshot } from '@sp/config';
import {
  newOrderSnapshot,
  orderSnapshotJson,
  type KeyedHash,
  type OrderSnapshot,
} from '@sp/domain';
import type postgres from 'postgres';

import type { ORDER_STATUSES } from './schema/commerce';

/** Rows for tests and local runs, of every package: nothing that runs in production imports this. */

export interface OrderToSeed {
  /** Where the order stands; `paid` unless said. */
  status?: (typeof ORDER_STATUSES)[number];
  /** A game's slug; the horror game unless said. */
  game?: string;
  /** Who buys: an account there is, or a new one with this address. */
  buyer?: { userId: string } | { email: string };
  /** A streamer's code there is, which takes 10% off; without one the buyer pays the list price. */
  code?: string;
  codeSource?: 'link' | 'typed';
  trackingTag?: string;
  /** Sales tax on top of the price, or found in it; none unless said. */
  taxCents?: bigint;
  taxInPrice?: boolean;
  /** What Stripe took; the plan's estimate (5.4) unless said, and null while it is not known yet. */
  feeCents?: bigint | null;
  /**
   * Who the sale is credited to; by the code unless said, and null while nobody has decided. That
   * comes first, so an order without it has no card fee yet either.
   */
  attribution?: 'credited' | 'self_purchase' | 'no_code' | null;
  cardFingerprint?: string;
  /** `deviceHash` of the buyer's device. */
  deviceHash?: string;
  /** `ipHashCandidates` of the buyer's address: under the current key, and under earlier ones. */
  ip?: readonly KeyedHash[];
  withdrawal?: OrderSnapshot['withdrawal'];
  /** What this order was placed under, where that differs from the terms of today. */
  terms?: Partial<Pick<OrderSnapshot, 'rates' | 'boostSales' | 'refundWindowDays'>>;
  /** When it was placed, and paid; now unless said. */
  at?: Date;
}

export interface SeededOrder {
  orderId: string;
  buyerUserId: string;
  gameId: string;
  /** The licence that came with the payment; null for an order nobody paid. */
  entitlementId: string | null;
  checkoutId: string;
  /** Null for an order nobody paid. */
  paymentIntentId: string | null;
  chargeId: string | null;
  snapshot: OrderSnapshot;
}

/**
 * An order as it stands in the database at any point of its life, with what belongs to that point:
 * its snapshot, Stripe's IDs, the licence (active, on hold or revoked), and the refund or dispute.
 * No ledger lines: those are posted by the code that posts them.
 */
export async function seedOrder(sql: postgres.Sql, wanted: OrderToSeed = {}): Promise<SeededOrder> {
  const status = wanted.status ?? 'paid';
  const slug = wanted.game ?? 'horror';
  const at = wanted.at ?? new Date();
  const paid = !['created', 'expired', 'failed'].includes(status);
  const tag = randomUUID().replaceAll('-', '');
  return sql.begin(async (tx) => {
    const [game] = await tx<{ id: string }[]>`SELECT id FROM games WHERE slug = ${slug}`;
    if (!game) throw new Error(`no game ${slug}`);

    const buyer = wanted.buyer ?? { email: `buyer.${tag}@buyer.test` };
    let buyerUserId = 'userId' in buyer ? buyer.userId : '';
    if ('email' in buyer) {
      const [user] = await tx<{ id: string }[]>`
        INSERT INTO users (email, email_normalized)
        VALUES (${buyer.email}, ${buyer.email.toLowerCase()}) RETURNING id
      `;
      buyerUserId = user?.id ?? '';
    }

    const [code] = wanted.code
      ? await tx<{ id: string; code: string; creator_id: string; referrer: string | null }[]>`
          SELECT c.id, c.code, c.creator_id, sale_referrer(c.creator_id, ${at}) AS referrer
          FROM creator_codes c WHERE c.code = ${wanted.code}
        `
      : [];
    if (wanted.code && !code) throw new Error(`no code ${wanted.code}`);
    const source = wanted.codeSource ?? 'link';
    const placed: OrderSnapshot = {
      ...newOrderSnapshot({
        terms: snapshot(slug),
        code: code ? { id: code.id, code: code.code, creatorId: code.creator_id, source } : null,
        trackingTag: wanted.trackingTag ?? null,
        referrerCreatorId: code?.referrer ?? null,
        legal: { buyerTerms: '1.0', refundPolicy: '1.0', gameLicence: '1.0' },
        withdrawal: wanted.withdrawal ?? null,
      }),
      ...wanted.terms,
    };

    const tax = wanted.taxCents ?? 0n;
    const total = placed.priceCents + (wanted.taxInPrice ? 0n : tax);
    const attribution =
      wanted.attribution === undefined ? (code ? 'credited' : 'no_code') : wanted.attribution;
    const known = wanted.feeCents === undefined ? estimatedCardFee(total) : wanted.feeCents;
    const fee = attribution === null ? null : known;
    const reasons = attribution === 'self_purchase' ? ['account'] : null;
    const [ip, ...earlierIps] = wanted.ip ?? [];
    const checkoutId = `cs_test_${tag}`;
    const paymentIntentId = paid ? `pi_${tag}` : null;
    const chargeId = paid ? `ch_${tag}` : null;
    /** What only a paid order has. */
    const once = <T>(value: T): T | null => (paid ? value : null);
    const [order] = await tx<{ id: string }[]>`
      INSERT INTO orders (buyer_user_id, game_id, creator_code_id, code_source, tracking_tag, status,
        list_price_cents, discount_cents, price_cents, snapshot, stripe_checkout_session_id, device_id,
        ip_hmac, ip_key_version, ip_hmac_earlier, withdrawal_consent_at, created_at,
        tax_cents, total_cents, fee_cents, n_cents, stripe_payment_intent_id, stripe_charge_id,
        stripe_balance_transaction_id, radar_risk_level, card_fingerprint, attribution,
        attribution_reasons, paid_at)
      VALUES (${buyerUserId}, ${game.id}, ${code?.id ?? null}, ${code ? source : 'none'},
        ${placed.trackingTag}, ${status}, ${placed.listPriceCents}, ${placed.discountCents},
        ${placed.priceCents}, ${tx.json(orderSnapshotJson(placed) as unknown as postgres.JSONValue)},
        ${checkoutId}, ${wanted.deviceHash ?? null}, ${ip?.hash ?? null}, ${ip?.keyVersion ?? null},
        ${earlierIps.map(({ hash }) => hash)}::text[], ${placed.withdrawal?.consentedAt ?? null}, ${at},
        ${once(tax)}, ${once(total)}, ${once(fee)}, ${once(fee === null ? null : total - tax - fee)},
        ${paymentIntentId}, ${chargeId}, ${once(fee === null ? null : `txn_${tag}`)}, ${once('normal')},
        ${once(wanted.cardFingerprint ?? `fp${tag}`)}, ${once(attribution)},
        ${once(reasons)}::text[], ${once(at)})
      RETURNING id
    `;
    const orderId = order?.id ?? '';

    let entitlementId: string | null = null;
    if (paid) {
      const revoked = status === 'refunded' || status === 'dispute_lost';
      const [entitlement] = await tx<{ id: string }[]>`
        INSERT INTO entitlements (user_id, game_id, kind, order_id, status, created_at, revoked_at)
        VALUES (${buyerUserId}, ${game.id}, 'purchase', ${orderId},
                ${revoked ? 'revoked' : status === 'disputed' ? 'suspended' : 'active'}, ${at},
                ${revoked ? at : null})
        RETURNING id
      `;
      entitlementId = entitlement?.id ?? null;
    }
    if (status === 'refunded' || status === 'partially_refunded') {
      const whole = status === 'refunded';
      await tx`
        INSERT INTO refunds (order_id, stripe_refund_id, amount_cents, tax_cents, path, status, created_at)
        VALUES (${orderId}, ${`re_${tag}`}, ${whole ? total : 100n}, ${whole ? tax : null},
                ${whole ? 'self_serve' : 'external'}, 'succeeded', ${at})
      `;
    }
    if (status === 'disputed' || status === 'dispute_lost') {
      const lost = status === 'dispute_lost';
      await tx`
        INSERT INTO disputes (order_id, stripe_dispute_id, status, amount_cents, fee_cents, outcome, created_at)
        VALUES (${orderId}, ${`du_${tag}`}, ${lost ? 'lost' : 'needs_response'}, ${total}, 1500,
                ${lost ? 'lost' : null}, ${at})
      `;
    }
    return {
      orderId,
      buyerUserId,
      gameId: game.id,
      entitlementId,
      checkoutId,
      paymentIntentId,
      chargeId,
      snapshot: placed,
    };
  });
}

export interface SeededStreamer {
  userId: string;
  creatorId: string;
  /** Their code, which is their handle in capitals. */
  code: string;
}

/** A streamer who has agreed to the terms and has a code, come through `invitedBy`'s link if said. */
export async function seedStreamer(
  sql: postgres.Sql,
  handle: string,
  { invitedBy }: { invitedBy?: Pick<SeededStreamer, 'creatorId'> } = {},
): Promise<SeededStreamer> {
  const email = `${handle}@streamer.test`;
  const code = handle.toUpperCase();
  // The referral is only taken along with the account (plan 12.1).
  return sql.begin(async (tx) => {
    const [user] = await tx<{ id: string }[]>`
      INSERT INTO users (email, email_normalized) VALUES (${email}, ${email}) RETURNING id
    `;
    const userId = user?.id ?? '';
    const [creator] = await tx<{ id: string }[]>`
      INSERT INTO creators (user_id, handle) VALUES (${userId}, ${handle}) RETURNING id
    `;
    const creatorId = creator?.id ?? '';
    if (invitedBy) {
      await tx`
        INSERT INTO referrals (referred_creator_id, referrer_creator_id, captured_via)
        VALUES (${creatorId}, ${invitedBy.creatorId}, 'invite_link')
      `;
    }
    // Long ago: whoever invited them earns on their sales since both had agreed (`sale_referrer`).
    await tx`
      INSERT INTO terms_acceptances (user_id, document, version, accepted_at)
      VALUES (${userId}, 'creator', '1.0', ${new Date('2026-01-01T00:00:00Z')})
    `;
    await tx`
      INSERT INTO creator_codes (creator_id, code, is_primary) VALUES (${creatorId}, ${code}, true)
    `;
    return { userId, creatorId, code };
  });
}

export interface PlayToSeed {
  creatorId: string;
  /** A game's slug; the horror game unless said. */
  game?: string;
  /** Which copy of it: their creator copy unless said. */
  kind?: 'creator' | 'playtest' | 'review';
  /** It was played for `minutes` whole minutes from the one of `from` on. */
  from: Date;
  minutes: number;
}

/** A session in which a streamer played a game, as its heartbeats leave it. */
export async function seedPlay(
  sql: postgres.Sql,
  { creatorId, game = 'horror', kind = 'creator', from, minutes }: PlayToSeed,
): Promise<void> {
  const first = Math.floor(from.getTime() / 60_000);
  await sql.begin(async (tx) => {
    await tx`
      INSERT INTO entitlements (user_id, game_id, kind)
      SELECT c.user_id, g.id, ${kind} FROM creators c CROSS JOIN games g
      WHERE c.id = ${creatorId} AND g.slug = ${game} AND NOT EXISTS (
        SELECT FROM entitlements e
        WHERE e.user_id = c.user_id AND e.game_id = g.id AND e.kind = ${kind}
      )
    `;
    await tx`
      INSERT INTO play_sessions (session_id, entitlement_id, install_id, version, platform, covered,
        last_seq, started_at)
      SELECT gen_random_uuid(), e.id, gen_random_uuid(), '1.0.0', 'windows',
        int4multirange(int4range(${first}, ${first + minutes})), ${minutes}, ${from}
      FROM entitlements e JOIN creators c ON c.user_id = e.user_id JOIN games g ON g.id = e.game_id
      WHERE c.id = ${creatorId} AND g.slug = ${game} AND e.kind = ${kind}
    `;
  });
}
