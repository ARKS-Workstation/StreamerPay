import { REFUND_RULES } from '@sp/config';
import {
  isUuid,
  readOrderSnapshot,
  refundEligibility,
  refundWindowEnds,
  type RefundEligibility,
  type RefundOrder,
} from '@sp/domain';
import type postgres from 'postgres';

import { openQueueItem } from './founder-queue';
import { queueMessage, type TransactionalQueue } from './messages';
import type { OrderStatus } from './order-state';
import { playedMinutes } from './play';
import type { QueueEvidence } from './queue-kinds';
import { approveRequest, leftOfSale } from './refund-decisions';
import { refundOrder, ruleSays } from './refund-order';
import { refundCause } from './refunds';

/**
 * Asking for a refund (plan 6.6, T22, P29, P36; Refund Policy 3 to 8, Buyer Terms 15). Who gets one
 * just for asking is `refundEligibility`'s to say (`@sp/domain`). Here is what a request does.
 *
 * A request is a row in `refunds` with the status `requested`, and an order has one at a time:
 *
 * - `self_serve`: a change of mind. It waits for its buyer, to confirm it or to open the game online
 *   first, and has ended after a week.
 * - `review`: it waits for a person, with an item in the founder queue (`refund:<id>`).
 *
 * Everything that changes one holds the order while it looks, so a second press, a payment's news and
 * a founder's decision are taken one after the other.
 *
 * After a founder's no they can ask again, and the day on which they first asked still counts, also
 * after a second one. If that goes to a person too, it waits for one, however long it takes (Refund
 * Policy 8.3).
 *
 * Nobody asks for anything whose account is deleted (`heldOrder`).
 */

type Sql = postgres.Sql | postgres.TransactionSql;

/** Who asks, and for which order. */
export interface Asking {
  userId: string;
  orderId: string;
  /** Where their days begin and end, as an IANA name; null when nobody told us. */
  timeZone: string | null;
}

/** What our rules send to a person, or what the buyer says is the matter. */
export type ReviewPath = QueueEvidence['review_refund']['path'];
/** What only our rules send there. */
type OurPath = 'no_playtime' | 'unclear_playtime';

/**
 * Why nobody gets it just for asking. A part that went back before was a person's decision, and no
 * rule knows what the rest is worth.
 */
export type WhyNot = Extract<RefundEligibility, { answer: 'decline' }>['reason'] | 'part_refunded';

export type RefundAnswer =
  /** All of it goes back once they confirm. */
  | {
      answer: 'refund';
      reason: 'withdrawal' | 'never_activated' | 'little_played';
      cents: bigint;
      /** They have the game all the same: a creator's copy, for instance. */
      keepsGame: boolean;
    }
  /** They open the game online first: on these devices, or on any when there are none. */
  | { answer: 'sync'; devices: string[]; reviewAt: Date }
  /** By the window and the limit that the order has. */
  | { answer: 'decline'; why: WhyNot; windowDays: number; maxPlayMinutes: number }
  /** A person has it. */
  | { answer: 'in_review'; path: ReviewPath }
  /** The money is back, or on its way. */
  | { answer: 'refunded' }
  /**
   * The buyer's bank could not accept it, and a founder looks for another way (9.6). `emailed` when we
   * asked the buyer for one: not when a card network had called the card stolen.
   */
  | { answer: 'sent_back'; emailed: boolean }
  /** The bank has the money, and decides (Refund Policy 14.3). */
  | { answer: 'disputed' }
  /** No order of theirs that they paid for. */
  | { answer: 'no_order' };

/** What our rules say to somebody whom they do not turn down. */
type Outlook = Exclude<RefundEligibility['answer'], 'decline'>;

/** Where a refund of an order stands, as the library says it (design 7.2 Library item). */
export type RefundStanding =
  /** They can withdraw by law, whatever else is true. */
  | { stands: 'withdraw' }
  /**
   * They can have it for asking until then, if they have not played for too long. `answer` is what our
   * rules would say to it now.
   */
  | { stands: 'open'; until: Date; maxPlayMinutes: number; answer: Outlook }
  /**
   * They have asked, and it waits for them until then. `waits` when that request is open: after a
   * founder's no none is, and only the day they asked on gives it to them, once they ask again.
   */
  | { stands: 'with_buyer'; askedAt: Date; until: Date; answer: Outlook; waits: boolean }
  /** They have asked, and a person has it. */
  | { stands: 'with_us'; askedAt: Date; path: ReviewPath }
  /** It was approved, and their bank sent the money back to us. `emailed` as in `RefundAnswer`. */
  | { stands: 'sent_back'; emailed: boolean }
  /** Not just for asking any more. They can still tell us what is wrong. */
  | { stands: 'over'; why: WhyNot; windowDays: number; maxPlayMinutes: number };

interface Request {
  id: string;
  path: 'self_serve' | 'review';
  askedAt: Date;
}

/** A request that a founder declined. */
interface Declined {
  askedAt: Date;
  at: Date;
  /** What the buyer read as the reason. */
  why: string;
}

/** What was asked for an order, as far as it matters now. */
interface Asked {
  /** The request that waits, if there is one. */
  request: Request | null;
  /** The last one that a founder declined, if any was. */
  declined: Declined | null;
  /** When each of those was asked for that a founder declined, the first one first. */
  before: Date[];
}

interface OrderAsked extends Asked {
  id: string;
  status: OrderStatus;
  game: string;
  paidAt: Date;
  snapshot: ReturnType<typeof readOrderSnapshot>;
  licenceId: string | null;
  paymentIntentId: string | null;
  /** A card network called the card stolen. */
  warned: boolean;
}

async function askedFor(sql: Sql, orderId: string): Promise<Asked> {
  const [request] = await sql<Request[]>`
    SELECT id, path, created_at AS "askedAt" FROM refunds
    WHERE order_id = ${orderId} AND second_payment_id IS NULL AND status = 'requested'
  `;
  const declined = await sql<Declined[]>`
    SELECT created_at AS "askedAt", updated_at AS at, coalesce(reason, '') AS why FROM refunds
    WHERE order_id = ${orderId} AND second_payment_id IS NULL AND status = 'declined'
    ORDER BY updated_at, id
  `;
  const before = declined.map(({ askedAt }) => askedAt).sort((a, b) => +a - +b);
  return { request: request ?? null, declined: declined.at(-1) ?? null, before };
}

/** An order that this buyer paid for, with the request for it that waits. `hold` it to change it. */
async function orderOf(
  sql: Sql,
  { orderId, userId }: Pick<Asking, 'orderId' | 'userId'>,
  { hold }: { hold: boolean },
): Promise<OrderAsked | null> {
  if (!isUuid(orderId)) return null;
  const [order] = await sql<(Omit<OrderAsked, 'snapshot' | keyof Asked> & { snapshot: unknown })[]>`
    SELECT o.id, o.status, g.title AS game, o.paid_at AS "paidAt", o.snapshot,
           (SELECT e.id FROM entitlements e WHERE e.order_id = o.id) AS "licenceId",
           o.stripe_payment_intent_id AS "paymentIntentId",
           o.fraud_warned_at IS NOT NULL AS warned
    FROM orders o JOIN games g ON g.id = o.game_id
    WHERE o.id = ${orderId} AND o.buyer_user_id = ${userId} AND o.paid_at IS NOT NULL
      AND o.total_cents > 0
    ${hold ? sql`FOR NO KEY UPDATE OF o` : sql``}
  `;
  if (!order) return null;
  const asked = await askedFor(sql, orderId);
  return { ...order, ...asked, snapshot: readOrderSnapshot(order.snapshot) };
}

/**
 * The order, held, for a buyer who asks for something now. Null once their account is deleted, which can
 * happen while they ask: what the game had told us went with it, so no rule knows any more how long it
 * was played. They write to us then, and a person decides (Buyer Terms 21.4).
 */
async function heldOrder(
  tx: postgres.TransactionSql,
  asking: Pick<Asking, 'orderId' | 'userId'>,
): Promise<OrderAsked | null> {
  const order = await orderOf(tx, asking, { hold: true });
  if (!order) return null;
  // Read once the order is held. A deletion holds it too: one that had it before is done by now, and
  // one that waits for it finds what they ask for, and keeps what it is judged by (`forget_player`).
  const [open] = await tx`
    SELECT 1 FROM users WHERE id = ${asking.userId} AND deleted_at IS NULL
  `;
  return open ? order : null;
}

type Settled = Extract<
  RefundAnswer,
  { answer: 'no_order' | 'disputed' | 'refunded' | 'sent_back' | 'in_review' }
>;

/** What settles the matter before any rule is asked; null when nothing does. */
async function settled(sql: Sql, order: OrderAsked | null): Promise<Settled | null> {
  if (!order) return { answer: 'no_order' };
  if (order.status === 'disputed') return { answer: 'disputed' };
  if ((await leftOfSale(sql, order.id)).cents <= 0n) return { answer: 'refunded' };
  const [sentBack] = await sql<{ emailed: boolean }[]>`
    SELECT ${refundCause(sql)} <> 'fraud_warning' AS emailed
    FROM refunds r JOIN founder_queue_items q ON q.subject = 'refund:' || r.id::text
    WHERE r.order_id = ${order.id} AND r.second_payment_id IS NULL AND r.status = 'failed'
      AND q.kind = 'failed_refund' AND q.status = 'open'
  `;
  if (sentBack) return { answer: 'sent_back', emailed: sentBack.emailed };
  if (order.request?.path !== 'review') return null;
  // What a person has to decide is as the item in the queue says.
  const [item] = await sql<{ path: ReviewPath }[]>`
    SELECT evidence->>'path' AS path FROM founder_queue_items
    WHERE kind = 'review_refund' AND subject = ${`refund:${order.request.id}`}
  `;
  return { answer: 'in_review', path: item?.path ?? 'not_working' };
}

const no = ({ snapshot }: OrderAsked, why: WhyNot) => ({
  why,
  windowDays: snapshot.refundWindowDays,
  maxPlayMinutes: snapshot.refundMaxPlayMinutes,
});

interface Judged {
  facts: RefundOrder | null;
  /** Null when no rule knows the order: a part of it went back before. */
  says: RefundEligibility | null;
  /**
   * The request whose day they speak of, and which still counts: the one that waits, or one that a
   * founder declined. Null when they speak of today.
   */
  goesOn: 'waiting' | 'declined' | null;
}

/**
 * What the rules say about an order. They also say when it was asked for: another moment than that of
 * the request we have means that this one had waited too long, or that its buyer had played on.
 *
 * Somebody whom a founder turned down asks anew. Where that is too late, or they have played on
 * meanwhile, the day of a request before it counts: the no was about what they had told us, and not
 * about their change of mind (Refund Policy 3.4, 4.7). That is the first of them which still holds.
 */
async function judge(
  sql: Sql,
  { id, request, before }: Pick<OrderAsked, 'id' | 'request' | 'before'>,
  timeZone: string | null,
  now: Date,
): Promise<Judged> {
  const by = async (askedAt: Date | null, whose: Judged['goesOn']): Promise<Judged> => {
    const facts = await refundOrder(sql, id, { askedAt, timeZone, now });
    const says = facts && refundEligibility(facts, now);
    const holds = says && says.answer !== 'decline' && +says.askedAt === (askedAt && +askedAt);
    return { facts, says, goesOn: holds ? whose : null };
  };
  const judged = await by(request?.askedAt ?? null, 'waiting');
  if (judged.says?.answer !== 'decline') return judged;
  const lately = now.getTime() - REFUND_RULES.openDays * 24 * 3_600_000;
  for (const askedAt of before.filter((day) => day.getTime() > lately)) {
    const earlier = await by(askedAt, 'declined');
    if (earlier.goesOn) return earlier;
  }
  return judged;
}

/**
 * What our rules say of an order, for a founder: by the very day that counts in its buyer's library.
 * Without the buyer's own time zone this goes by the last hour that the last day can have.
 */
export async function refundRules(
  sql: Sql,
  orderId: string,
  now: Date,
): Promise<{
  facts: RefundOrder | null;
  says: RefundEligibility | null;
  /** When they asked: the day that counts, or else that of the request that waits. */
  askedAt: Date | null;
  /** When a founder last said no. */
  declinedAt: Date | null;
}> {
  const asked = await askedFor(sql, orderId);
  const { facts, says, goesOn } = await judge(sql, { id: orderId, ...asked }, null, now);
  const askedAt = goesOn && says ? says.askedAt : (asked.request?.askedAt ?? null);
  return { facts, says, askedAt, declinedAt: asked.declined?.at ?? null };
}

/** Ends the request that waits, unless it is the one that goes on. */
async function letGo(
  tx: postgres.TransactionSql,
  { request }: OrderAsked,
  { goesOn }: Judged,
  now: Date,
): Promise<void> {
  if (!request || goesOn === 'waiting') return;
  await tx`UPDATE refunds SET status = 'canceled', updated_at = ${now} WHERE id = ${request.id}`;
}

/** The request that goes on, by its ID: the one that waits, or one in its place with the day that counts. */
const goingOn = async (
  tx: postgres.TransactionSql,
  { id, request }: OrderAsked,
  { goesOn }: Judged,
  { askedAt }: RefundEligibility,
  now: Date,
): Promise<string> =>
  goesOn === 'waiting' && request ? request.id : addRequest(tx, id, 'self_serve', askedAt, now);

/** Asks the rules for the buyer, whose request is kept: the one that waits, or a new one. */
async function askRules(
  tx: postgres.TransactionSql,
  order: OrderAsked,
  timeZone: string | null,
  now: Date,
): Promise<{ says: RefundEligibility; requestId: string | null } | null> {
  const judged = await judge(tx, order, timeZone, now);
  await letGo(tx, order, judged, now);
  const { says } = judged;
  if (!says) return null;
  if (says.answer === 'decline') return { says, requestId: null };
  return { says, requestId: await goingOn(tx, order, judged, says, now) };
}

async function addRequest(
  tx: postgres.TransactionSql,
  orderId: string,
  path: Request['path'],
  askedAt: Date,
  now: Date,
): Promise<string> {
  const { cents, taxCents } = await leftOfSale(tx, orderId);
  const [added] = await tx<{ id: string }[]>`
    INSERT INTO refunds (order_id, amount_cents, tax_cents, path, status, created_at, updated_at)
    VALUES (${orderId}, ${cents.toString()}, ${taxCents.toString()}, ${path}, 'requested',
            ${askedAt}, ${now})
    RETURNING id
  `;
  return added?.id ?? '';
}

/** Whether the buyer has a copy of the game that did not come with this order. */
async function hasAnother(tx: postgres.TransactionSql, { id }: OrderAsked): Promise<boolean> {
  const [another] = await tx`
    SELECT FROM entitlements e JOIN orders o ON o.game_id = e.game_id AND o.buyer_user_id = e.user_id
    WHERE o.id = ${id} AND e.status = 'active' AND e.order_id IS DISTINCT FROM o.id
  `;
  return another !== undefined;
}

/** What a buyer hears from the rules, and what follows from it that is not theirs to do. */
async function answerOf(
  tx: postgres.TransactionSql,
  order: OrderAsked,
  asked: Awaited<ReturnType<typeof askRules>>,
  now: Date,
): Promise<RefundAnswer> {
  if (!asked) return { answer: 'decline', ...no(order, 'part_refunded') };
  const { says, requestId } = asked;
  switch (says.answer) {
    case 'refund': {
      const { cents } = await leftOfSale(tx, order.id);
      const keepsGame = await hasAnother(tx, order);
      return { answer: 'refund', reason: says.reason, cents, keepsGame };
    }
    case 'sync': {
      const devices = await tx<{ name: string }[]>`
        SELECT device_name AS name FROM devices
        WHERE entitlement_id = ${order.licenceId} AND install_id = ANY (${says.installIds}::uuid[])
        ORDER BY last_seen DESC, id
      `;
      return { answer: 'sync', devices: devices.map(({ name }) => name), reviewAt: says.reviewAt };
    }
    case 'review': {
      if (!requestId) throw new Error('a review without its request');
      const path: OurPath = says.reason === 'unclear_playtime' ? 'unclear_playtime' : 'no_playtime';
      await toReview(tx, order, { requestId, path, message: null }, now);
      return { answer: 'in_review', path };
    }
    case 'decline':
      return { answer: 'decline', ...no(order, says.reason) };
  }
}

/**
 * Where a refund of an order stands, to be shown: nothing is asked for by looking. Null when there is
 * nothing to ask for, since the money is back, or with the bank, or none was paid.
 */
export async function refundStanding(
  sql: postgres.Sql,
  asking: Asking,
  now: Date = new Date(),
): Promise<RefundStanding | null> {
  const order = await orderOf(sql, asking, { hold: false });
  const over = await settled(sql, order);
  const { request } = order ?? {};
  if (over?.answer === 'sent_back') return { stands: 'sent_back', emailed: over.emailed };
  if (over?.answer === 'in_review' && request) {
    return { stands: 'with_us', askedAt: request.askedAt, path: over.path };
  }
  if (over || !order) return null;
  const { facts, says, goesOn } = await judge(sql, order, asking.timeZone, now);
  if (!facts || !says) return { stands: 'over', ...no(order, 'part_refunded') };
  if (says.answer === 'decline') return { stands: 'over', ...no(order, says.reason) };
  const { answer, askedAt } = says;
  if (goesOn) {
    const until = new Date(askedAt.getTime() + REFUND_RULES.openDays * 24 * 3_600_000);
    return { stands: 'with_buyer', askedAt, until, answer, waits: goesOn === 'waiting' };
  }
  if (says.answer === 'refund' && says.reason === 'withdrawal') return { stands: 'withdraw' };
  const { refundMaxPlayMinutes: maxPlayMinutes } = order.snapshot;
  return { stands: 'open', until: refundWindowEnds(facts), maxPlayMinutes, answer };
}

/**
 * Somebody pressed "Request refund" (Refund Policy 5.1, 6.1). That is the moment that counts, so the
 * request is kept from here on, also while it waits for them.
 */
export async function askForRefund(
  sql: postgres.Sql,
  asking: Asking,
  now: Date = new Date(),
): Promise<RefundAnswer> {
  return sql.begin(async (tx) => {
    const order = await heldOrder(tx, asking);
    const over = await settled(tx, order);
    if (over || !order) return over ?? { answer: 'no_order' };
    return answerOf(tx, order, await askRules(tx, order, asking.timeZone, now), now);
  });
}

/** The refund is theirs, and the copy they bought has ended. */
export interface ApprovedRefund {
  answer: 'approved';
  cents: bigint;
  /** As in the answer before it. */
  keepsGame: boolean;
  /** What `syncPayment` is asked with, to send the money now. */
  paymentIntentId: string | null;
}

/** They confirm it. The rules are asked again, since they may have played in the meantime. */
export async function confirmRefund(
  sql: postgres.Sql,
  asking: Asking,
  now: Date = new Date(),
): Promise<RefundAnswer | ApprovedRefund> {
  return sql.begin(async (tx) => {
    const order = await heldOrder(tx, asking);
    const over = await settled(tx, order);
    if (over || !order) return over ?? { answer: 'no_order' };
    const asked = await askRules(tx, order, asking.timeZone, now);
    if (asked?.says.answer !== 'refund' || !asked.requestId) {
      return answerOf(tx, order, asked, now);
    }
    const { cents } = await approveRequest(tx, asked.requestId, {
      path: 'self_serve',
      reason: asked.says.reason,
      now,
    });
    const keepsGame = await hasAnother(tx, order);
    return { answer: 'approved', cents, keepsGame, paymentIntentId: order.paymentIntentId };
  });
}

/** "The game doesn't work" or "Legal rights", which are open at any time (Refund Policy 7). */
export async function requestReview(
  sql: postgres.Sql,
  asking: Pick<Asking, 'userId' | 'orderId'> & {
    path: Exclude<ReviewPath, OurPath>;
    /** What they wrote. */
    message: string;
    /** They let us look at the crash logs and system details that the game has sent us. */
    withDetails: boolean;
  },
  now: Date = new Date(),
): Promise<RefundAnswer> {
  const { path, message, withDetails } = asking;
  return sql.begin(async (tx) => {
    const order = await heldOrder(tx, asking);
    // Sent twice, or once more with other words: a person has the first one already.
    const over = await settled(tx, order);
    if (over || !order) return over ?? { answer: 'no_order' };
    const requestId = order.request?.id ?? (await addRequest(tx, order.id, 'review', now, now));
    await toReview(tx, order, { requestId, path, message, withDetails }, now);
    return { answer: 'in_review', path };
  });
}

/** Hands a request to a person, with everything they need to decide. */
async function toReview(
  tx: postgres.TransactionSql,
  order: OrderAsked,
  {
    requestId,
    path,
    message,
    withDetails = false,
  }: { requestId: string; path: ReviewPath; message: string | null; withDetails?: boolean },
  now: Date,
): Promise<void> {
  await tx`UPDATE refunds SET path = 'review', updated_at = ${now} WHERE id = ${requestId}`;
  const [about] = await tx<{ earlier: number; flagged: boolean; cents: string }[]>`
    SELECT r.amount_cents AS cents,
      (SELECT count(*)::int FROM refunds other JOIN orders theirs ON theirs.id = other.order_id
       WHERE theirs.buyer_user_id = o.buyer_user_id AND other.id <> r.id
         -- A payment that was one too many went back without their asking.
         AND other.second_payment_id IS NULL AND other.reason IS DISTINCT FROM 'paid_twice'
         AND other.status IN ('pending', 'succeeded')) AS earlier,
      o.attribution IS NOT DISTINCT FROM 'fraud' OR EXISTS (
        SELECT FROM founder_queue_items q
        WHERE q.kind = 'fraud_flag' AND q.subject = 'order:' || o.id::text
          AND (q.status = 'open' OR q.resolution = 'confirm')
      ) AS flagged
    FROM refunds r JOIN orders o ON o.id = r.order_id WHERE r.id = ${requestId}
  `;
  if (!about) throw new Error('a request without its order');
  const { declined } = order;
  const { facts, says } = await judge(tx, order, null, now);
  const minutes = order.licenceId ? await playedMinutes(tx, order.licenceId) : 0;
  await openQueueItem(tx, {
    kind: 'review_refund',
    subject: `refund:${requestId}`,
    evidence: {
      order_id: order.id,
      game: order.game,
      amount_cents: Number(about.cents),
      paid_at: order.paidAt.toISOString(),
      path,
      // None may also mean that no device ever told us.
      minutes_played: minutes > 0 || facts?.played ? minutes : null,
      ...(facts?.refusedMinutes ? { refused_minutes: facts.refusedMinutes } : {}),
      ...(says ? { rules: { asked_at: says.askedAt.toISOString(), say: ruleSays(says) } } : {}),
      ...(declined ? { declined: { at: declined.at.toISOString(), why: declined.why } } : {}),
      earlier_refunds: about.earlier,
      flagged: about.flagged || order.warned,
      message,
      with_details: withDetails,
      // What the game told us is read as a founder opens the item, not copied.
      attached: [],
    },
    now,
  });
}

/** A request that waits for its buyer, and is two days old or has lost them. */
interface Due {
  id: string;
  /** When it was asked for, to the microsecond: a `Date` would lose those. */
  at: string;
  orderId: string;
  userId: string;
  /** Its buyer has deleted their account. */
  gone: boolean;
}

/**
 * What follows by itself: 48 hours after it was first asked for, a request that still lacks playtime
 * goes to a person (Refund Policy 6.3), and after a week a request that waited for its buyer has
 * ended (3.4). Whoever deleted their account after they had asked cannot confirm it any more, so they
 * get it as soon as our rules say yes (Buyer Terms 21.4). Safe to run at any time, and twice at once.
 * One that fails holds up no other, and neither do those that wait: `limit` is only how many are read
 * at once.
 */
export async function followRequests(
  sql: postgres.Sql,
  now: Date = new Date(),
  limit = 100,
): Promise<{ reviewed: number; approved: number; ended: number; failures: unknown[] }> {
  const hoursAgo = (hours: number) => new Date(now.getTime() - hours * 3_600_000);
  const ended = await sql`
    UPDATE refunds SET status = 'canceled', updated_at = ${now}
    WHERE path = 'self_serve' AND status = 'requested'
      AND created_at <= ${hoursAgo(REFUND_RULES.openDays * 24)}
  `;
  const dueAfter = (last?: Due) => sql<Due[]>`
    SELECT r.id, r.created_at::text AS at, r.order_id AS "orderId", u.id AS "userId",
           u.deleted_at IS NOT NULL AS gone
    FROM refunds r JOIN orders o ON o.id = r.order_id JOIN users u ON u.id = o.buyer_user_id
    WHERE r.path = 'self_serve' AND r.status = 'requested'
      AND (r.created_at <= ${hoursAgo(REFUND_RULES.reviewAfterHours)} OR u.deleted_at IS NOT NULL)
      ${last ? sql`AND (r.created_at, r.id) > (${last.at}::text::timestamptz, ${last.id})` : sql``}
    ORDER BY r.created_at, r.id LIMIT ${limit}
  `;
  const done = { reviewed: 0, approved: 0 };
  const failures: unknown[] = [];
  /** What came of it; null when it goes on waiting, or has ended. */
  const follow = (whose: Due) =>
    sql.begin(async (tx): Promise<keyof typeof done | null> => {
      const order = await orderOf(tx, whose, { hold: true });
      const over = await settled(tx, order);
      if (over || order?.request?.path !== 'self_serve') return null;
      // Without the buyer nobody knows where their days begin: the last hour that can be counts.
      const judged = await judge(tx, order, null, now);
      await letGo(tx, order, judged, now);
      const { says, goesOn } = judged;
      if (!goesOn || !says) return null;
      const requestId = await goingOn(tx, order, judged, says, now);
      if (says.answer === 'review') {
        await answerOf(tx, order, { says, requestId }, now);
        return 'reviewed';
      }
      // One that could be approved by now waits for its buyer to say so, if they still can.
      if (says.answer !== 'refund' || !whose.gone) return null;
      await approveRequest(tx, requestId, { path: 'self_serve', reason: says.reason, now });
      return 'approved';
    }) as Promise<keyof typeof done | null>;
  let page: readonly Due[] = await dueAfter();
  while (page.length > 0) {
    for (const whose of page) {
      try {
        const came = await follow(whose);
        if (came) done[came] += 1;
      } catch (error) {
        failures.push(error);
      }
    }
    page = page.length < limit ? [] : await dueAfter(page.at(-1));
  }
  return { ...done, ended: ended.count, failures };
}

/** The template of the email that says no. Its message's key is `refund_declined:<the refund's ID>`. */
export const REFUND_DECLINED_TEMPLATE = 'refund-declined';

/** How many days back `mailDeclined` looks for one without its email. */
const DECLINED_LATELY_DAYS = 7;

/**
 * Queues the email about every request that a founder declined, once each: the decision and why
 * (Refund Policy 8.7). It answers with how many there were.
 */
export async function mailDeclined(
  sql: postgres.Sql,
  queue: TransactionalQueue,
  { requestId, now = new Date(), limit = 100 }: { requestId: string; now?: Date; limit?: number },
): Promise<number> {
  const lately = new Date(now.getTime() - DECLINED_LATELY_DAYS * 24 * 3_600_000);
  const due = await sql<{ id: string; orderId: string; email: string }[]>`
    SELECT r.id, r.order_id AS "orderId", u.email
    FROM refunds r JOIN orders o ON o.id = r.order_id JOIN users u ON u.id = o.buyer_user_id
    WHERE r.status = 'declined' AND r.updated_at > ${lately}
      AND u.email IS NOT NULL AND NOT EXISTS (
        SELECT FROM messages m WHERE m.idempotency_key = 'refund_declined:' || r.id::text
      )
    ORDER BY r.updated_at, r.id LIMIT ${limit}
  `;
  for (const { id, orderId, email } of due) {
    await sql.begin((tx) =>
      queueMessage(tx, queue, {
        ...{ kind: 'receipt', recipient: email, templateId: REFUND_DECLINED_TEMPLATE },
        ...{ idempotencyKey: `refund_declined:${id}`, orderId, requestId, now },
      }),
    );
  }
  return due.length;
}
