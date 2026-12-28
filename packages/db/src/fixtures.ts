import { randomUUID } from 'node:crypto';

import { estimatedCardFee, snapshot } from '@sp/config';
import {
  newOrderSnapshot,
  orderSnapshotJson,
  uuidv7,
  type KeyedHash,
  type OrderSnapshot,
  type RiskLevel,
} from '@sp/domain';
import type postgres from 'postgres';

import type { ORDER_STATUSES } from './schema/commerce';

/** Rows for tests and local runs, of every package: nothing that runs in production imports this. */

export interface OrderToSeed {
  /** Its ID, for a picture that has to stay the same; a new one unless said. */
  id?: string;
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
  attribution?: 'credited' | 'self_purchase' | 'fraud' | 'no_code' | null;
  cardFingerprint?: string;
  /** What Radar thought of the payment; `normal` unless said. */
  risk?: RiskLevel;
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
    const reasons =
      attribution === 'self_purchase'
        ? ['account']
        : attribution === 'fraud'
          ? ['stolen_card']
          : null;
    const [ip, ...earlierIps] = wanted.ip ?? [];
    const checkoutId = `cs_test_${tag}`;
    const paymentIntentId = paid ? `pi_${tag}` : null;
    const chargeId = paid ? `ch_${tag}` : null;
    /** What only a paid order has. */
    const once = <T>(value: T): T | null => (paid ? value : null);
    const [order] = await tx<{ id: string }[]>`
      INSERT INTO orders (id, buyer_user_id, game_id, creator_code_id, code_source, tracking_tag,
        status, list_price_cents, discount_cents, price_cents, snapshot, stripe_checkout_session_id, device_id,
        ip_hmac, ip_key_version, ip_hmac_earlier, withdrawal_consent_at, created_at,
        tax_cents, total_cents, fee_cents, n_cents, stripe_payment_intent_id, stripe_charge_id,
        stripe_balance_transaction_id, radar_risk_level, card_fingerprint, attribution,
        attribution_reasons, paid_at, unsettled_since, given_back_at)
      VALUES (${wanted.id ?? uuidv7()}, ${buyerUserId}, ${game.id}, ${code?.id ?? null},
        ${code ? source : 'none'}, ${placed.trackingTag}, ${status}, ${placed.listPriceCents},
        ${placed.discountCents}, ${placed.priceCents},
        ${tx.json(orderSnapshotJson(placed) as unknown as postgres.JSONValue)},
        ${checkoutId}, ${wanted.deviceHash ?? null}, ${ip?.hash ?? null}, ${ip?.keyVersion ?? null},
        ${earlierIps.map(({ hash }) => hash)}::text[], ${placed.withdrawal?.consentedAt ?? null}, ${at},
        ${once(tax)}, ${once(total)}, ${once(fee)}, ${once(fee === null ? null : total - tax - fee)},
        ${paymentIntentId}, ${chargeId}, ${once(fee === null ? null : `txn_${tag}`)},
        ${once(wanted.risk ?? 'normal')},
        ${once(wanted.cardFingerprint ?? `fp${tag}`)}, ${once(attribution)},
        ${once(reasons)}::text[], ${once(at)}, ${once(fee === null ? at : null)},
        ${status === 'refunded' ? at : null})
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
        INSERT INTO disputes (order_id, stripe_dispute_id, status, amount_cents, taken_cents,
          fee_cents, outcome, created_at)
        VALUES (${orderId}, ${`du_${tag}`}, ${lost ? 'lost' : 'needs_response'}, ${total}, ${total},
          1500, ${lost ? 'lost' : null}, ${at})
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

/**
 * A refund that waits for a person: the buyer of a paid order says that the game doesn't work. Its
 * item in the founder queue, about `refund:<refundId>`, is the caller's to open.
 */
export async function seedRefundRequest(
  sql: postgres.Sql,
  wanted: OrderToSeed = {},
): Promise<SeededOrder & { refundId: string }> {
  const order = await seedOrder(sql, wanted);
  const [refund] = await sql<{ id: string }[]>`
    INSERT INTO refunds (order_id, amount_cents, tax_cents, path, status, created_at)
    SELECT id, total_cents, tax_cents, 'review', 'requested', paid_at FROM orders
    WHERE id = ${order.orderId} RETURNING id
  `;
  return { ...order, refundId: refund?.id ?? '' };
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

/**
 * The next version of a creator's payout details, by its marks alone: nobody can open it. For tests of
 * what comes of a name or an account; `seedPayee` in `test-books.ts` seals real ones.
 */
export async function seedPayoutProfile(
  sql: postgres.Sql | postgres.TransactionSql,
  creatorId: string,
  profile: {
    /** The keyed hash of the account. */
    account?: string;
    /** That of its country and end. */
    end?: string;
    name?: string;
    /** The key that both hashes were made with. */
    keyVersion?: number;
    createdAt?: Date;
    /** When it was verified, and its name checked. */
    checkedAt?: Date | null;
  } = {},
): Promise<string> {
  const unique = () => randomUUID().replaceAll('-', '').repeat(2);
  const { account = unique(), end = unique(), name = 'Test Payee', keyVersion = 1 } = profile;
  const { createdAt = new Date(), checkedAt = null } = profile;
  const [row] = await sql<{ id: string }[]>`
    INSERT INTO payout_profiles (creator_id, version, bank_details_encrypted, ending_encrypted,
      key_version, account_hmac, details_hmac, account_end_hmac, hmac_key_version, payout_name,
      country, verified_at, sanctions_checked_at, created_at)
    SELECT ${creatorId}, coalesce(max(version), 0) + 1, ${Buffer.alloc(48, 5)},
      ${Buffer.alloc(32, 5)}, 1, ${account}, ${account}, ${end}, ${keyVersion}, ${name}, 'SE',
      ${checkedAt}, ${checkedAt}, ${createdAt}
    FROM payout_profiles WHERE creator_id = ${creatorId}
    RETURNING id
  `;
  return row?.id ?? '';
}

let payoutPeriod = 0;

/**
 * Pays ledger lines to a creator the way plan 7.2 does: a verified, screened profile, a draft batch,
 * the payout and its items, then a founder's approval, export and mark-paid. Each call uses its own
 * month (from 2100 on), so tests never collide on a batch period. `to` stops it on the way, or has
 * the bank send the money back.
 */
export async function payOut(
  sql: postgres.Sql,
  creatorId: string,
  lineIds: readonly string[],
  options: {
    /** Runs while the lines sit in the draft batch's payout ('included'), before approval. */
    whileIncluded?: () => Promise<void>;
    /** Exported, and in a file that nobody has taken along to the bank yet. */
    inFile?: boolean;
    to?: 'draft' | 'approved' | 'exported' | 'paid' | 'failed';
  } = {},
): Promise<string> {
  payoutPeriod += 1;
  const period = `${2100 + Math.floor(payoutPeriod / 12)}-${String((payoutPeriod % 12) + 1).padStart(2, '0')}-01`;
  const [founder] = await sql<{ id: string }[]>`
    INSERT INTO users (email, email_normalized)
    VALUES (${`payer${payoutPeriod}@group.test`}, ${`payer${payoutPeriod}@group.test`}) RETURNING id
  `;
  await sql`INSERT INTO founders (user_id) VALUES (${founder?.id ?? ''})`;
  const profile = await seedPayoutProfile(sql, creatorId, { checkedAt: new Date() });
  const [batch] = await sql<
    { id: string }[]
  >`INSERT INTO payout_batches (period) VALUES (${period}) RETURNING id`;
  const payoutId = await sql.begin(async (tx) => {
    const [total] = await tx<{ cents: string }[]>`
      SELECT sum(amount_cents)::text AS cents FROM ledger_entries WHERE id IN ${tx(lineIds as string[])}
    `;
    const [payout] = await tx<{ id: string }[]>`
      INSERT INTO payouts (batch_id, creator_id, payout_profile_id, amount_cents)
      VALUES (${batch?.id ?? ''}, ${creatorId}, ${profile}, ${total?.cents ?? '0'}) RETURNING id
    `;
    for (const line of lineIds) {
      await tx`INSERT INTO payout_items (payout_id, ledger_entry_id) VALUES (${payout?.id ?? ''}, ${line})`;
    }
    return payout?.id ?? '';
  });
  const { to = 'paid' } = options;
  await options.whileIncluded?.();
  if (to === 'draft') return payoutId;
  await sql`
    UPDATE payout_batches SET status = 'approved', approved_by = ${founder?.id ?? ''}, approved_at = now()
    WHERE id = ${batch?.id ?? ''}
  `;
  if (to === 'approved') return payoutId;
  await sql.begin(async (tx) => {
    await tx`
      UPDATE payouts SET status = 'exported', exported_at = now(),
        left_at = CASE WHEN NOT ${options.inFile ?? false} THEN now() END
      WHERE id = ${payoutId}
    `;
    await tx`
      UPDATE payout_batches SET status = 'exported', exported_at = now(), provider = 'bank_file', file_format = 'csv-1', provider_reference = ${`1:${'e'.repeat(64)}`}
      WHERE id = ${batch?.id ?? ''}
    `;
  });
  if (to === 'failed') {
    await sql.begin(async (tx) => {
      await tx`UPDATE payouts SET status = 'failed', failure = 'returned', failed_at = now(), failure_reason = 'account closed' WHERE id = ${payoutId}`;
      await tx`UPDATE payout_items SET released_at = now() WHERE payout_id = ${payoutId}`;
    });
  } else if (to === 'paid') {
    await sql`UPDATE payouts SET status = 'paid', paid_at = now(), bank_reference = 'TEST-REF' WHERE id = ${payoutId}`;
  }
  return payoutId;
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
