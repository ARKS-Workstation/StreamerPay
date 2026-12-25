import { isDeepStrictEqual } from 'node:util';

import type { TermsSnapshot } from '@sp/config';
import {
  newOrderSnapshot,
  orderSnapshotJson,
  readOrderSnapshot,
  type AppliedCode,
  type CheckoutFacts,
  type KeyedHash,
  type OrderSnapshot,
  type StoredOrderSnapshot,
} from '@sp/domain';
import type postgres from 'postgres';

import { attributeOrder } from './attribution';
import { creatorOf, usableCodes } from './codes';
import { isOnSale, type StoreGamePage } from './games';
import { copyOf } from './library';
import { queueMessage, type TransactionalQueue } from './messages';
import type { OrderStatus } from './order-state';
import type { PaymentSource } from './payments';
import { RECEIPT_TEMPLATE } from './receipts';
import { agreeToTerms } from './terms';

/**
 * Opening an order (plan 6.1 step 3, 6.2, 6.3): what the buyer pays, whose code applies and which
 * terms the sale is under. That is decided here, in one transaction, by what the database and our
 * terms say now, and the order's snapshot keeps it for good. A page only shows it.
 *
 * A buyer has one open order for a game (T53, AT-27). Coming back to pay, they get the same one with
 * a new payment page. Where anything in it would be different now, that order ends and a new one
 * takes its place.
 */
export interface OrderDeps {
  /** Never held while Stripe is asked. */
  sql: postgres.Sql;
  stripe: Pick<PaymentSource, 'expireCheckout'>;
  /** Takes the receipt of a game that costs nothing. */
  queue: TransactionalQueue;
  clock?: () => Date;
}

/** What a buyer goes on to pay for. */
export interface OrderToOpen {
  buyerUserId: string;
  /** `snapshot(slug)` of `@sp/config`: the game, and its terms now. */
  terms: Readonly<TermsSnapshot>;
  /** The code their browser carries, by a link or typed; null without one. */
  code: AppliedCode | null;
  /** What the page said when they pressed the button. */
  seen: { priceCents: bigint; code: string | null };
  /** The versions of our texts that they agree to by going on. */
  legal: OrderSnapshot['legal'];
  /** The box that a buyer in the EU or the UK ticks; null where nobody was asked to. */
  withdrawal: OrderSnapshot['withdrawal'];
  /** Where they are: to know a streamer who buys with their own code (13), and for a dispute (6.7). */
  from: {
    /** `ipHashCandidates` of their address: under this month's key, and under earlier ones. */
    ip: readonly KeyedHash[];
    ipCountry: string | null;
    /** `deviceHash`, never the ID. */
    deviceHash: string | null;
  };
}

/** An order that waits for its payment. */
export interface OpenOrder {
  id: string;
  /** Which try at paying this is, from 1 (`orders.checkout_attempt`). */
  attempt: number;
  snapshot: OrderSnapshot;
  /** When this try began. */
  startedAt: Date;
  /** The game's name, and the buyer's address, for the payment page. */
  gameTitle: string;
  email: string;
}

export type OpenedOrder =
  | {
      result: 'open';
      order: OpenOrder;
      /**
       * The payment page they had before, when Stripe would not close it. Should they pay there too,
       * that money goes back (6.4).
       */
      leftOpen: string | null;
    }
  /** The code takes everything off: the game is theirs, and Stripe never hears of it (6.2). */
  | { result: 'free'; orderId: string }
  /** They had just paid on the page they had before. `syncPayment` brings that order there. */
  | { result: 'paid'; checkoutId: string }
  /** They have bought it: it is in their library. */
  | { result: 'owned' }
  /** The price or the code is not what the page said any more: they look again before they pay. */
  | { result: 'changed' }
  /** A founder has paused the sales of this game (14.2). */
  | { result: 'paused' }
  | { result: 'not_sold' }
  /** Their account is gone: they sign in again. */
  | { result: 'no_account' };

/** Opens the order, and closes the payment page the buyer had before: they can pay on one only. */
export async function openOrder(
  deps: OrderDeps,
  wanted: OrderToOpen,
  requestId: string,
): Promise<OpenedOrder> {
  const { sql, stripe, clock = () => new Date() } = deps;
  const { opened, earlierPage } = await sql.begin((tx) =>
    place(tx, deps.queue, wanted, { requestId, now: clock() }),
  );
  if (earlierPage === null) return opened;
  let page: CheckoutFacts;
  try {
    page = await stripe.expireCheckout(earlierPage);
  } catch {
    return opened.result === 'open' ? { ...opened, leftOpen: earlierPage } : opened;
  }
  return page.status === 'complete' ? { result: 'paid', checkoutId: earlierPage } : opened;
}

/** The statuses of an order whose game is the buyer's, or whose payment is in dispute. */
const BOUGHT: ReadonlySet<OrderStatus> = new Set(['paid', 'partially_refunded', 'disputed']);

interface Placed {
  opened: OpenedOrder;
  /** The payment page the buyer had for this game until now. */
  earlierPage: string | null;
}

async function place(
  tx: postgres.TransactionSql,
  queue: TransactionalQueue,
  { buyerUserId, terms, code: held, seen, legal, withdrawal, from }: OrderToOpen,
  { requestId, now }: { requestId: string; now: Date },
): Promise<Placed> {
  const no = (result: 'owned' | 'changed' | 'paused' | 'not_sold' | 'no_account'): Placed => ({
    opened: { result },
    earlierPage: null,
  });
  // One at a time for each buyer: of two checkouts that are started at once, the second finds the
  // order of the first (AT-12). An account that is being closed is waited for as well.
  const [buyer] = await tx<{ email: string }[]>`
    SELECT email FROM users WHERE id = ${buyerUserId} AND deleted_at IS NULL FOR NO KEY UPDATE
  `;
  if (!buyer) return no('no_account');
  // In the order in which a payment takes them (`syncPayment`), which may be under way.
  const orders = await tx<
    {
      id: string;
      status: OrderStatus;
      gaveWay: boolean;
      checkoutId: string | null;
      snapshot: StoredOrderSnapshot;
    }[]
  >`
    SELECT o.id, o.status, o.given_back_at IS NOT NULL AS "gaveWay",
      o.stripe_checkout_session_id AS "checkoutId", o.snapshot
    FROM orders o JOIN games g ON g.id = o.game_id
    WHERE o.buyer_user_id = ${buyerUserId} AND g.slug = ${terms.game}
    ORDER BY o.id FOR NO KEY UPDATE OF o
  `;
  if (
    // Not one that is being refunded: the game can be bought again from the moment that is decided.
    orders.some(({ status, gaveWay }) => BOUGHT.has(status) && !gaveWay) ||
    (await copyOf(tx, buyerUserId, terms.game)) === 'bought'
  ) {
    return no('owned');
  }
  const [game] = await tx<
    (Pick<StoreGamePage, 'status' | 'title'> & { id: string; open: boolean })[]
  >`
    SELECT g.id, g.status, g.title, coalesce(s.is_on, false) AS open
    FROM games g LEFT JOIN runtime_switches s ON s.name = 'checkout:' || g.slug
    WHERE g.slug = ${terms.game}
  `;
  if (!game || !isOnSale(game)) return no('not_sold');
  if (!game.open) return no('paused');

  const code = held && (await codeThatApplies(tx, buyerUserId, held));
  const snapshot = newOrderSnapshot({
    terms,
    code,
    trackingTag: code && held ? held.tag : null,
    referrerCreatorId: code && (await referrerOf(tx, code.creatorId, now)),
    legal,
    withdrawal,
  });
  if (snapshot.priceCents !== seen.priceCents || (code?.code ?? null) !== seen.code) {
    return no('changed');
  }

  // Going on to pay is agreeing to the Buyer Terms (7.2 of them), to each version once.
  await agreeToTerms(tx, {
    userId: buyerUserId,
    document: 'buyer',
    version: legal.buyerTerms,
    now,
  });

  const [ip, ...earlierIps] = from.ip;
  const whereFrom = {
    ip_hmac: ip?.hash ?? null,
    ip_key_version: ip?.keyVersion ?? null,
    ip_hmac_earlier: earlierIps.map(({ hash }) => hash),
    ip_country: from.ipCountry,
    device_id: from.deviceHash,
  };
  const waiting = orders.find(({ status }) => status === 'created');
  const stored = orderSnapshotJson(snapshot);
  let order: { id: string; attempt: number; snapshot: StoredOrderSnapshot } | undefined;
  if (waiting && isDeepStrictEqual(agreed(waiting.snapshot), agreed(stored))) {
    // Without a page until it has its new one: nothing that Stripe still says of the earlier page
    // ends the order now.
    [order] = await tx`
      UPDATE orders SET ${tx(whereFrom)}, checkout_attempt = checkout_attempt + 1,
        stripe_checkout_session_id = NULL
      WHERE id = ${waiting.id} RETURNING id, checkout_attempt AS attempt, snapshot
    `;
  } else {
    if (waiting) await tx`UPDATE orders SET status = 'expired' WHERE id = ${waiting.id}`;
    [order] = await tx`
      INSERT INTO orders ${tx({
        buyer_user_id: buyerUserId,
        game_id: game.id,
        creator_code_id: code?.id ?? null,
        code_source: code?.source ?? 'none',
        tracking_tag: snapshot.trackingTag,
        list_price_cents: snapshot.listPriceCents.toString(),
        discount_cents: snapshot.discountCents.toString(),
        price_cents: snapshot.priceCents.toString(),
        snapshot: tx.json(stored),
        withdrawal_consent_at: snapshot.withdrawal?.consentedAt ?? null,
        created_at: now,
        ...whereFrom,
      })}
      RETURNING id, checkout_attempt AS attempt, snapshot
    `;
  }
  if (!order) throw new Error('an order was not written');
  const earlierPage = waiting?.checkoutId ?? null;
  const { id, attempt } = order;
  if (snapshot.priceCents === 0n) {
    await giveAway(tx, id, now);
    await queueMessage(tx, queue, {
      kind: 'receipt',
      recipient: buyer.email,
      templateId: RECEIPT_TEMPLATE,
      idempotencyKey: `receipt:${id}`,
      orderId: id,
      requestId,
    });
    return { opened: { result: 'free', orderId: id }, earlierPage };
  }
  return {
    opened: {
      result: 'open',
      order: {
        id,
        attempt,
        snapshot: readOrderSnapshot(order.snapshot),
        startedAt: now,
        gameTitle: game.title,
        email: buyer.email,
      },
      leftOpen: null,
    },
    earlierPage,
  };
}

/** The buyer's code if it takes effect. A streamer's own does nothing for them (6.2, AT-25). */
async function codeThatApplies(
  tx: postgres.TransactionSql,
  buyerUserId: string,
  held: AppliedCode,
): Promise<OrderSnapshot['code']> {
  const [usable] = await usableCodes(tx, [held.code]);
  if (!usable || usable.creatorId === (await creatorOf(tx, buyerUserId))) return null;
  const { id, code, creatorId } = usable;
  return { id, code, creatorId, source: held.source };
}

/** Who gets the 5% for having invited the streamer, by the rule that the ledger asks too (0102). */
async function referrerOf(
  tx: postgres.TransactionSql,
  creatorId: string,
  now: Date,
): Promise<string | null> {
  const [row] = await tx<{ id: string | null }[]>`SELECT sale_referrer(${creatorId}, ${now}) AS id`;
  return row?.id ?? null;
}

/** What an order says, but for the moment at which the box was ticked: it may be ticked again. */
const agreed = ({ withdrawal, ...order }: StoredOrderSnapshot) => ({
  ...order,
  withdrawal: withdrawal?.version ?? null,
});

/** Nothing to pay and nothing to share: the order is settled as it is made, and the game theirs (6.2). */
async function giveAway(tx: postgres.TransactionSql, orderId: string, now: Date): Promise<void> {
  await tx`
    UPDATE orders SET status = 'paid', paid_at = ${now}, tax_cents = 0, total_cents = 0,
      fee_cents = 0, n_cents = 0
    WHERE id = ${orderId}
  `;
  await tx`
    INSERT INTO entitlements (user_id, game_id, kind, order_id)
    SELECT buyer_user_id, game_id, 'purchase', id FROM orders WHERE id = ${orderId}
  `;
  await attributeOrder(tx, orderId, now);
}

/**
 * Notes the payment page that was made for a try at paying an order. False when the order has moved
 * on since: another tab has begun a later try, or it is paid or over. Nobody may pay on this page
 * then, so the caller closes it.
 */
export async function keepPaymentPage(
  sql: postgres.Sql,
  { orderId, attempt, checkoutId }: { orderId: string; attempt: number; checkoutId: string },
): Promise<boolean> {
  const kept = await sql`
    UPDATE orders SET stripe_checkout_session_id = ${checkoutId}
    WHERE id = ${orderId} AND checkout_attempt = ${attempt} AND status = 'created'
      AND stripe_checkout_session_id IS NULL
  `;
  return kept.count === 1;
}

/** The order that the checkout of a game tells a buyer about. */
export interface CheckoutOrder {
  id: string;
  status: OrderStatus;
  /** Stripe's payment page for it; null while there is none. */
  checkoutId: string | null;
}

/** Their order for this game: the one that is paid and theirs to keep, or else the latest. */
export async function checkoutOrder(
  sql: postgres.Sql,
  buyerUserId: string,
  slug: string,
): Promise<CheckoutOrder | null> {
  const [order] = await sql<CheckoutOrder[]>`
    SELECT o.id, o.status, o.stripe_checkout_session_id AS "checkoutId"
    FROM orders o JOIN games g ON g.id = o.game_id
    WHERE o.buyer_user_id = ${buyerUserId} AND g.slug = ${slug}
    ORDER BY (o.status = ANY (${[...BOUGHT]}::text[]) AND o.given_back_at IS NULL) DESC,
      o.created_at DESC, o.id DESC
    LIMIT 1
  `;
  return order ? { ...order } : null;
}
