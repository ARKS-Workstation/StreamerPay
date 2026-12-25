import type postgres from 'postgres';

import { DECIDED, INQUIRIES } from './disputes';
import { saleMoney, type MoneyOut, type SaleMoney } from './refunds';
import type { ORDER_STATUSES } from './schema/commerce';

export type OrderStatus = (typeof ORDER_STATUSES)[number];

/**
 * The statuses of which a buyer has one order per game (`orders_one_open_per_buyer_and_game`). An order
 * whose money is all on its way back leaves that place to another one (`orders.given_back_at`).
 */
export const OPEN: ReadonlySet<OrderStatus> = new Set([
  'created',
  'paid',
  'partially_refunded',
  'disputed',
]);

/** What following the money did to an order. */
export interface FollowedOrder {
  /** The buyer has the game, and it came with this order. */
  hasGame: boolean;
  change:
    /** The buyer has their money again, and this is the first we hear of it. */
    | 'refunded'
    /** They dispute the payment at their bank: the licence is on hold. */
    | 'disputed'
    /** The bank decided for them, and the licence has ended. */
    | 'dispute_lost'
    /** The money is ours after all, and the game is in their library again. */
    | 'restored'
    | null;
  /** Payment pages that nobody should pay on any more, since the buyer has the game. */
  pages: string[];
}

/** What an order should be, and the licence that came with it. */
interface Standing {
  /** Null for what it is: a refund that is decided changes the order once the money is there. */
  status: OrderStatus | null;
  licence: 'active' | 'suspended' | 'revoked';
}

/** By where the money is and how the disputes stand (plan 5.5, P4; Refund Policy 11 and 14). */
function standingOf(
  { totalCents, out }: SaleMoney,
  disputes: { open: boolean; lost: boolean },
): Standing {
  const refunds = out.filter(({ by }) => by === 'refund');
  const arrived = refunds.filter((refund) => refund.arrived);
  const all = (some: MoneyOut[]) =>
    some.length > 0 && some.reduce((sum, { cents }) => sum + cents, 0n) >= totalCents;
  if (all(arrived)) return { status: 'refunded', licence: 'revoked' };
  if (disputes.lost) return { status: 'dispute_lost', licence: 'revoked' };
  if (disputes.open) return { status: 'disputed', licence: 'suspended' };
  if (all(refunds)) return { status: null, licence: 'revoked' };
  return { status: arrived.length > 0 ? 'partially_refunded' : 'paid', licence: 'active' };
}

/**
 * Brings what a buyer has of an order to where the money of its sale is (plan 5.5, Refund Policy 9.6,
 * 11 and 14). Their licence ends as soon as it is decided that all of the money goes back, and with it
 * every token that the game holds: those are only good while the licence is. It is on hold while they
 * dispute the payment at their bank. When the money is ours after all, since the bank could not accept
 * a refund or decided for us, they have the game again, tokens and all.
 *
 * With the licence goes the order's place: from then on they can buy the game again, however long
 * Stripe takes. An order that wants its place back finds the newer one there, which then stands.
 *
 * In the caller's transaction, which holds the order. `syncPayment` calls it with everything it
 * hears; whoever approves a refund calls it too, so that the game goes as the refund is approved.
 */
export async function followOrder(
  tx: postgres.TransactionSql,
  orderId: string,
  now: Date,
): Promise<FollowedOrder> {
  const [order] = await tx<
    {
      status: OrderStatus;
      gaveWay: boolean;
      licence: Standing['licence'] | null;
      stopped: 'paused' | 'ended' | null;
      deleted: boolean;
      buyerId: string;
      gameId: string;
    }[]
  >`
    SELECT o.status, o.given_back_at IS NOT NULL AS "gaveWay",
      e.status AS licence, e.stopped, u.deleted_at IS NOT NULL AS deleted,
      o.buyer_user_id AS "buyerId", o.game_id AS "gameId"
    FROM orders o JOIN users u ON u.id = o.buyer_user_id
    LEFT JOIN entitlements e ON e.order_id = o.id
    WHERE o.id = ${orderId} AND o.paid_at IS NOT NULL
  `;
  if (!order) return { hasGame: false, change: null, pages: [] };
  const [disputes] = await tx<{ open: boolean | null; lost: boolean | null }[]>`
    SELECT bool_or(outcome = 'lost') AS lost,
      -- A bank that only asked has no say yet, unless it has the money all the same.
      bool_or(status <> ALL (${DECIDED}::text[])
              AND (status <> ALL (${INQUIRIES}::text[]) OR taken_cents > 0)) AS open
    FROM disputes WHERE order_id = ${orderId} AND second_payment_id IS NULL
  `;
  const should = standingOf(await saleMoney(tx, orderId), {
    ...{ open: disputes?.open ?? false, lost: disputes?.lost ?? false },
  });
  const status = should.status ?? order.status;
  // Its licence belongs to a payment that was made before this one (`takeOver`), and it gets no other.
  const moved = order.licence === null;
  // What was ended with somebody's account stays so, and so does what a founder ended or paused
  // (Game Licence 14): the money has no say in that.
  const licence =
    moved || order.stopped === 'ended' || (order.deleted && order.licence === 'revoked')
      ? 'revoked'
      : order.stopped === 'paused' && should.licence === 'active'
        ? 'suspended'
        : should.licence;
  const revives = order.licence === 'revoked' && licence !== 'revoked';
  // `standingOf` names no status while all of the money is on its way back.
  const givenBack = should.status === null || status === 'refunded' || moved;
  const hasPlace = OPEN.has(status) && !givenBack;

  const pages: string[] = [];
  if (hasPlace && (revives || order.gaveWay || !OPEN.has(order.status))) {
    // They may have bought it again since. One order at a time has the game, and one is open.
    const [newer] = await tx<{ id: string; status: string; page: string | null }[]>`
      SELECT id, status, stripe_checkout_session_id AS page FROM orders
      WHERE buyer_user_id = ${order.buyerId} AND game_id = ${order.gameId} AND id <> ${orderId}
        AND status IN ${tx([...OPEN])} AND given_back_at IS NULL
    `;
    if (newer && newer.status !== 'created') return { hasGame: false, change: null, pages };
    if (newer) await tx`UPDATE orders SET status = 'expired' WHERE id = ${newer.id}`;
    if (newer?.page) pages.push(newer.page);
  }
  if (status !== order.status || givenBack !== order.gaveWay) {
    await tx`
      UPDATE orders SET status = ${status},
        given_back_at = CASE WHEN ${givenBack} THEN coalesce(given_back_at, ${now}::timestamptz) END
      WHERE id = ${orderId}
    `;
  }
  if (!moved && licence !== order.licence) {
    await tx`
      UPDATE entitlements SET status = ${licence},
        revoked_at = CASE WHEN ${licence === 'revoked'} THEN GREATEST(${now}, created_at) END
      WHERE order_id = ${orderId}
    `;
  }
  const ends = status === 'refunded' || status === 'dispute_lost' || status === 'disputed';
  return {
    hasGame: licence === 'active',
    change:
      ends && status !== order.status
        ? status
        : licence === 'active' && order.licence !== 'active'
          ? 'restored'
          : null,
    pages,
  };
}
