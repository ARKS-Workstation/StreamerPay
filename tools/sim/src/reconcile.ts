import { balances, runMoneyChecks, type FounderQueueKind } from '@sp/db';
import type postgres from 'postgres';

import { readStripeBalance } from '../../../apps/worker/src/stripe-balance';
import type { World } from './world';

/**
 * Whether the books say what Stripe says, worked out anew (plan 5.2 to 5.7). This reads the stand-in's
 * payments, refunds, disputes and movements on the one side and our rows on the other, and does its own
 * sums with the rules of the plan: it calls neither `allocate()` nor anything else that the jobs use, so
 * it cannot repeat a mistake of theirs. Whatever does not match becomes a sentence, and a month is in
 * order when there is none.
 */
export interface Reconciliation {
  unmatched: string[];
  /** How many there were to compare. */
  compared: {
    payments: number;
    refunds: number;
    disputes: number;
    movements: number;
    postings: number;
    streamers: number;
  };
  /** From what our books say to what is on the balance at Stripe, in cents; the last one is 0. */
  cash: { label: string; cents: bigint }[];
}

/**
 * What the platform checks about its own books by itself: this is where each such check is asked, after
 * the sums of this file. A new one is one more line here.
 */
const OWN_CHECKS: readonly ((world: World) => Promise<string[]>)[] = [
  movementsAsWeRead,
  moneyAsWeCheck,
];

/** The daily reading of Stripe's balance (M2.33): all month long it had nothing for a founder. */
async function movementsAsWeRead({ sql, payments, log }: World): Promise<string[]> {
  await readStripeBalance(payments, { requestId: 'reconcile', log });
  return waiting(sql, 'reconciliation');
}

/** The nightly checks of the money, over everything there is (M2.34). */
async function moneyAsWeCheck({ sql, worker, clock }: World): Promise<string[]> {
  const { failed } = await runMoneyChecks(worker, { run: 'all', clock });
  return [
    ...(await waiting(sql, 'invariant')),
    ...failed.map(({ check, error }) => `our check "${check}" broke: ${String(error)}`),
  ];
}

/** What came to the founders of a kind that nothing in a month may bring. */
async function waiting(sql: postgres.Sql, kind: FounderQueueKind): Promise<string[]> {
  const items = await sql<{ subject: string; summary: string }[]>`
    SELECT subject, evidence->>'summary' AS summary FROM founder_queue_items
    WHERE kind = ${kind} ORDER BY created_at, id
  `;
  return items.map(({ subject, summary }) => `in the founder queue, ${subject}: ${summary}`);
}

/** Rounded half up, on the size of the amount (T19). */
const share = (n: bigint, bps: bigint): bigint => (n * bps * 2n + 10_000n) / 20_000n;

interface OrderRow {
  id: string;
  status: string;
  page: string | null;
  charge: string | null;
  movement: string | null;
  list: string;
  price: string;
  total: string | null;
  tax: string | null;
  fee: string | null;
  n: string | null;
  attribution: string | null;
  streamer: string | null;
  inviter: string | null;
  publisher: string;
  rates: Record<'creator_bps' | 'platform_bps' | 'referral_bps', number>;
  boosted: boolean;
  duplicate: boolean;
  licence: string | null;
  /** The buyer has the game with another order now. */
  elsewhere: boolean;
}

interface LineRow {
  group: string;
  kind: string;
  key: string;
  order: string;
  line: string;
  account: string;
  cents: string;
}

const COST_LINES = new Set(['unreturned_fee', 'dispute_fee', 'dispute_fee_returned']);
const sum = (amounts: Iterable<bigint>): bigint => {
  let total = 0n;
  for (const amount of amounts) total += amount;
  return total;
};
const dollars = (cents: bigint): string => {
  const size = cents < 0n ? -cents : cents;
  return `${cents < 0n ? '-' : ''}$${size / 100n}.${String(size % 100n).padStart(2, '0')}`;
};

export async function reconcile(world: World): Promise<Reconciliation> {
  const { sql, standIn } = world;
  const unmatched: string[] = [];
  /** Says it when the two are not the same. */
  const same = (what: string, ours: unknown, theirs: unknown): void => {
    if (ours !== theirs) unmatched.push(`${what}: we say ${String(ours)}, not ${String(theirs)}`);
  };

  const orders = await readOrders(sql);
  const seconds = await sql<
    {
      intent: string;
      order: string;
      charge: string;
      total: string;
      tax: string;
      fee: string | null;
    }[]
  >`
    SELECT payment_intent_id AS intent, order_id AS "order", charge_id AS charge,
      total_cents AS total, tax_cents AS tax, fee_cents AS fee FROM second_payments
  `;
  const refunds = await sql<
    {
      id: string;
      order: string;
      second: string | null;
      stripe: string | null;
      cents: string;
      status: string;
    }[]
  >`
    SELECT id, order_id AS "order", second_payment_id AS second, stripe_refund_id AS stripe,
      amount_cents AS cents, status FROM refunds
  `;
  const disputes = await sql<
    {
      order: string;
      second: string | null;
      stripe: string;
      status: string;
      taken: string;
      fee: string;
      back: string;
    }[]
  >`
    SELECT order_id AS "order", second_payment_id AS second, stripe_dispute_id AS stripe, status,
      taken_cents AS taken, coalesce(fee_cents, 0) AS fee, fee_returned_cents AS back FROM disputes
  `;
  const lines = await sql<LineRow[]>`
    SELECT g.id AS "group", g.kind, g.idempotency_key AS key, e.order_id AS "order", e.line,
      coalesce(e.account_id::text, e.account_type) AS account, e.amount_cents AS cents
    FROM ledger_entries e JOIN ledger_entry_groups g ON g.id = e.entry_group_id
    ORDER BY g.id, e.position
  `;

  // Stripe's side: each payment with what it brought, and all that went back of it.
  const pageOf = new Map(
    [...standIn.sessions.values()].map((one) => [String(one.payment_intent), one]),
  );
  const orderOf = new Map(orders.flatMap((one) => (one.charge ? [[one.charge, one]] : [])));
  const secondOf = new Map(seconds.map((one) => [one.charge, one]));
  const refundOf = new Map(refunds.map((one) => [one.stripe ?? one.id, one]));
  const disputeOf = new Map(disputes.map((one) => [one.stripe, one]));
  const movements = [...standIn.transactions.values()];
  /** What moved for each payment, refund and dispute, all in all. */
  const moved = new Map<string, bigint>();
  let otherFees = 0n;
  for (const { id, type, source, amount } of movements) {
    if (type === 'payout' || type === 'stripe_fee') continue;
    const about = String(source);
    moved.set(about, (moved.get(about) ?? 0n) + BigInt(amount));
    const known =
      type === 'charge'
        ? orderOf.has(about) || secondOf.has(about)
        : type === 'adjustment'
          ? disputeOf.has(about)
          : refundOf.has(about);
    if (!known) unmatched.push(`${type} ${id} at Stripe, about ${about}, has nothing on our side`);
  }

  let payments = 0;
  for (const charge of standIn.charges.values()) {
    if (charge.status !== 'succeeded') continue;
    payments += 1;
    // The order of a second payment may name the same charge: what it cost is with the payment.
    const ours = secondOf.get(charge.id) ?? orderOf.get(charge.id);
    // Said above: its movement has nothing on our side either.
    if (!ours) continue;
    const page = pageOf.get(String(charge.payment_intent));
    const movement = standIn.transactions.get(String(charge.balance_transaction));
    const card = (movement?.fee_details ?? []).filter(
      ({ type, description }) => type === 'stripe_fee' && !/conversion/i.test(description ?? ''),
    );
    const fee = card.reduce((total, one) => total + one.amount, 0);
    otherFees += BigInt((movement?.fee ?? 0) - fee);
    const what = `payment ${charge.id}`;
    same(`${what}, charged`, ours.total, String(charge.amount));
    same(`${what}, tax`, ours.tax, String(page?.total_details?.amount_tax));
    same(`${what}, card fee`, ours.fee, movement ? String(fee) : null);
    if ('n' in ours) {
      same(`${what}, balance transaction`, ours.movement, movement?.id ?? null);
      same(`${what}, page`, ours.page, page?.id);
      same(`${what}, price`, ours.price, String(page?.amount_subtotal));
      same(`${what}, order`, ours.id, page?.metadata?.order_id);
    }
  }
  for (const refund of standIn.refunds.values()) {
    const ours = refundOf.get(refund.id);
    if (!ours) unmatched.push(`refund ${refund.id} at Stripe has no row of ours`);
    else {
      same(
        `refund ${refund.id}`,
        `${ours.cents} ${ours.status}`,
        `${refund.amount} ${refund.status}`,
      );
    }
  }
  for (const dispute of standIn.disputes.values()) {
    const ours = disputeOf.get(dispute.id);
    if (!ours) {
      unmatched.push(`dispute ${dispute.id} at Stripe has no row of ours`);
      continue;
    }
    const took = dispute.balance_transactions;
    const fees = (sign: number) =>
      took.reduce((total, { fee }) => total + (Math.sign(fee) === sign ? Math.abs(fee) : 0), 0);
    same(
      `dispute ${dispute.id}`,
      [ours.status, ours.taken, ours.fee, ours.back].join(' '),
      [dispute.status, -took.reduce((all, one) => all + one.amount, 0), fees(1), fees(-1)].join(
        ' ',
      ),
    );
  }

  // Ours, against what moved on the balance: nothing for what Stripe does not know.
  const onBalance = (id: string): string => String(moved.get(id) ?? 0n);
  for (const { id, charge, total } of orders) {
    if (charge) same(`the money of order ${id}`, total, onBalance(charge));
  }
  for (const { charge, total } of seconds) {
    same(`the money of second payment ${charge}`, total, onBalance(charge));
  }
  for (const { stripe, cents, status } of refunds) {
    if (!stripe) continue;
    const went = status === 'succeeded' ? -BigInt(cents) : 0n;
    same(`the money of refund ${stripe}`, String(went), onBalance(stripe));
  }
  for (const { stripe, taken } of disputes) {
    same(`the money of dispute ${stripe}`, String(-BigInt(taken)), onBalance(stripe));
  }

  // Our books: what each order has to come to, for everybody.
  const linesOf = groupBy(lines, ({ order }) => order);
  const refundsOf = groupBy(refunds, ({ order }) => order);
  const disputesOf = groupBy(disputes, ({ order }) => order);
  const secondsOf = groupBy(seconds, ({ order }) => order);
  const earned = new Map<string, bigint>();
  const cash = { books: 0n, tax: 0n, second: 0n, parts: 0n, byHand: 0n };
  for (const order of orders) {
    const { id } = order;
    const list = BigInt(order.list);
    // A code takes 10% off (T9).
    const price = order.streamer ? list - share(list, 1_000n) : list;
    same(`the price of order ${id}`, order.price, String(price));
    if (order.total === null) {
      if (linesOf.has(id)) unmatched.push(`order ${id} was never paid, and is in the ledger`);
      if (!['expired', 'failed'].includes(order.status))
        unmatched.push(`order ${id} is still open`);
      continue;
    }
    const [charged, tax] = [BigInt(order.total), BigInt(order.tax ?? 0)];
    const sale = !order.duplicate;
    const [fee, n] = [BigInt(order.fee ?? 0), BigInt(order.n ?? 0)];
    if (sale) same(`order ${id}, N`, order.n, String(charged - tax - fee));

    const back = (refundsOf.get(id) ?? []).filter((one) => one.status === 'succeeded');
    const ofSale = back.filter(({ second }) => second === null);
    const inDispute = (disputesOf.get(id) ?? []).filter(({ second }) => second === null);
    const gone =
      sum(ofSale.map(({ cents }) => BigInt(cents))) +
      sum(inDispute.map(({ taken }) => BigInt(taken)));
    const stands = sale && gone < charged;
    const part = stands && gone > 0n;

    // Who gets what of it, by the plan's own words (5.2, 5.3, 5.5).
    const expected = new Map<string, bigint>();
    const gets = (who: string, cents: bigint) =>
      expected.set(who, (expected.get(who) ?? 0n) + cents);
    if (stands) {
      const credited = order.attribution === 'credited';
      const rate = (name: keyof OrderRow['rates']) => BigInt(order.rates[name]);
      const streamer = credited ? share(n, rate('creator_bps')) : 0n;
      const inviter = credited && order.inviter ? share(n, rate('referral_bps')) : 0n;
      const platform = credited && order.inviter ? 0n : share(n, rate('platform_bps'));
      const boost = credited && order.boosted ? share(n, 5_000n) - streamer : 0n;
      if (credited) gets(String(order.streamer), streamer + boost);
      if (credited && order.inviter) gets(order.inviter, inviter);
      gets('platform', platform);
      gets(order.publisher, n - streamer - inviter - platform - boost);
      cash.tax += tax;
      cash.parts += gone;
    } else if (sale) gets('company_cost', -fee);
    // What the bank's disputes cost, which waits while only a part of the money is gone (P4).
    const costs = sum(inDispute.map((one) => BigInt(one.back) - BigInt(one.fee)));
    if (sale && part) cash.parts -= costs;
    else if (sale) gets('company_cost', costs);
    for (const second of secondsOf.get(id) ?? []) {
      gets('company_cost', -BigInt(second.fee ?? 0));
      const returned = sum(
        back.filter((one) => one.second === second.intent).map(({ cents }) => BigInt(cents)),
      );
      cash.second += BigInt(second.total) - returned;
    }
    cash.byHand += sum(back.filter(({ stripe }) => !stripe).map(({ cents }) => BigInt(cents)));

    const posted = new Map<string, bigint>();
    for (const { account, cents } of linesOf.get(id) ?? []) {
      posted.set(account, (posted.get(account) ?? 0n) + BigInt(cents));
    }
    for (const who of new Set([...expected.keys(), ...posted.keys()])) {
      const [ours, right] = [posted.get(who) ?? 0n, expected.get(who) ?? 0n];
      same(`order ${id}, ${who}`, dollars(ours), dollars(right));
      cash.books += ours;
      earned.set(who, (earned.get(who) ?? 0n) + right);
    }

    if (sale && !order.elsewhere) {
      const lost = inDispute.some(({ status }) => status === 'lost');
      const refunded = sum(ofSale.map(({ cents }) => BigInt(cents))) >= charged;
      const status = refunded
        ? 'refunded'
        : lost
          ? 'dispute_lost'
          : ofSale.length > 0
            ? 'partially_refunded'
            : 'paid';
      same(`order ${id}`, order.status, status);
      same(`the licence of order ${id}`, order.licence, refunded || lost ? 'revoked' : 'active');
    }
  }

  // Every posting by itself.
  const nOf = new Map(orders.map(({ id, n }) => [id, BigInt(n ?? 0)]));
  const postings = groupBy(lines, ({ group }) => group);
  for (const [group, posted] of postings) {
    const { kind = '', key = '', order = '' } = posted[0] ?? {};
    const shares = sum(
      posted.filter(({ line }) => !COST_LINES.has(line)).map(({ cents }) => BigInt(cents)),
    );
    const n = nOf.get(order) ?? 0n;
    const comesTo: Readonly<Record<string, bigint>> = {
      ...{ sale: n, refund: -n, refund_failed: n, dispute_withdrawn: -n, dispute_reinstated: n },
      ...{ boost: 0n, void: 0n, reattribution: 0n, correction: 0n, cost: 0n },
    };
    const right = comesTo[kind];
    if (right === undefined) unmatched.push(`posting ${group} is of the unknown kind ${kind}`);
    else same(`posting ${key}`, dollars(shares), dollars(right));
  }

  unmatched.push(...(await wrongBoosts(sql)));
  unmatched.push(...(await leftOpen(world)));
  for (const check of OWN_CHECKS) unmatched.push(...(await check(world)));

  // What each streamer reads on their dashboard, against the sum of their shares above.
  const all = await sql<{ id: string; handle: string }[]>`SELECT id, handle FROM creators`;
  for (const { id, handle } of all) {
    const has = await balances(sql, id, world.time.now);
    const total =
      has.pendingCents +
      has.clearedCents +
      has.heldCents +
      has.reservedCents +
      has.inPayoutCents +
      has.paidCents;
    same(`the balance of @${handle}`, dollars(total), dollars(earned.get(id) ?? 0n));
  }

  const balance = sum(
    movements.filter(({ type }) => type !== 'payout').map(({ net }) => BigInt(net)),
  );
  const rows = [
    { label: 'All shares and costs in our ledger', cents: cash.books },
    { label: 'Sales tax that we hold', cents: cash.tax },
    { label: 'Second payments that have not gone back', cents: cash.second },
    { label: 'Paid back outside Stripe, by hand', cents: cash.byHand },
    { label: 'Parts that went back, which nothing is posted for yet (P4)', cents: -cash.parts },
    { label: 'What Stripe takes besides the card fee (P2)', cents: -otherFees },
  ];
  const expected = sum(rows.map(({ cents }) => cents));
  same('the balance at Stripe', dollars(expected), dollars(balance));
  return {
    unmatched,
    compared: {
      ...{ payments, refunds: standIn.refunds.size, disputes: standIn.disputes.size },
      ...{ movements: movements.length, postings: postings.size, streamers: all.length },
    },
    cash: [
      ...rows,
      { label: 'On the balance at Stripe', cents: balance },
      { label: 'Difference', cents: expected - balance },
    ],
  };
}

const readOrders = (sql: postgres.Sql) => sql<OrderRow[]>`
  SELECT o.id, o.status, o.stripe_checkout_session_id AS page, o.stripe_charge_id AS charge,
    o.stripe_balance_transaction_id AS movement, o.list_price_cents AS list,
    o.price_cents AS price, o.total_cents AS total,
    o.tax_cents AS tax, o.fee_cents AS fee, o.n_cents AS n, o.attribution,
    k.creator_id AS streamer, g.publisher_id AS publisher, o.snapshot AS rates,
    CASE WHEN v.referred_creator_id IS NULL THEN r.referrer_creator_id END AS inviter,
    b.order_id IS NOT NULL AS boosted, o.duplicate_of IS NOT NULL AS duplicate, e.status AS licence,
    EXISTS (
      SELECT FROM orders other WHERE other.buyer_user_id = o.buyer_user_id
        AND other.game_id = o.game_id AND other.id <> o.id AND other.paid_at IS NOT NULL
    ) AS elsewhere
  FROM orders o JOIN games g ON g.id = o.game_id
  LEFT JOIN creator_codes k ON k.id = o.creator_code_id
  LEFT JOIN referrals r ON r.referred_creator_id = k.creator_id
  LEFT JOIN referral_voids v ON v.referred_creator_id = k.creator_id
  LEFT JOIN creator_boosts b ON b.order_id = o.id
  LEFT JOIN entitlements e ON e.order_id = o.id
  ORDER BY o.id
`;

interface ClearedSale {
  order: string;
  streamer: string;
  buyer: string;
  card: string;
  device: string | null;
  /** Nothing of it had been refunded by then. */
  whole: boolean;
  /** It was its streamer's by then, whatever a founder said later. */
  credited: boolean;
  boosted: boolean;
}

/**
 * The launch boost (T18, P3): a streamer's first five sales to clear, each to somebody else. Each
 * sale that cleared is looked at again in its order, by the accounts and cards of its buyers.
 */
async function wrongBoosts(sql: postgres.Sql): Promise<string[]> {
  const cleared = await sql<ClearedSale[]>`
    SELECT o.id AS "order", k.creator_id AS streamer, o.buyer_user_id AS buyer,
      o.card_fingerprint AS card, o.device_id AS device, b.order_id IS NOT NULL AS boosted,
      NOT EXISTS (
        SELECT FROM refunds r WHERE r.order_id = o.id AND r.second_payment_id IS NULL
          AND r.status = 'succeeded' AND r.updated_at <= o.cleared_at
      ) AS whole,
      -- A founder corrects an order once here, so before that it was the other way round.
      (o.attribution = 'credited') <> coalesce((
        SELECT min(l.available_at) > o.cleared_at FROM ledger_entries l
        JOIN ledger_entry_groups g ON g.id = l.entry_group_id
        WHERE l.order_id = o.id AND g.kind = 'correction'
      ), false) AS credited
    FROM orders o JOIN creator_codes k ON k.id = o.creator_code_id
    JOIN ledger_entries s ON s.order_id = o.id AND s.line = 'commission'
    LEFT JOIN creator_boosts b ON b.order_id = o.id
    WHERE o.cleared_at IS NOT NULL
    ORDER BY o.cleared_at, greatest(s.available_at, (
      SELECT max(h.created_at) FROM hold_events h WHERE h.order_id = o.id AND h.action = 'release'
        AND h.created_at <= o.cleared_at
    )), o.id
  `;
  const wrong: string[] = [];
  const had = new Map<string, ClearedSale[]>();
  for (const sale of cleared) {
    const boosts = had.get(sale.streamer) ?? [];
    const known = boosts.some(
      ({ buyer, card, device }) =>
        buyer === sale.buyer || card === sale.card || (device !== null && device === sale.device),
    );
    const due = sale.whole && sale.credited && !known && boosts.length < 5;
    if (due !== sale.boosted) {
      wrong.push(`order ${sale.order} ${sale.boosted ? 'has a boost' : 'lacks its boost'}`);
    }
    if (sale.boosted) had.set(sale.streamer, [...boosts, sale]);
  }
  return wrong;
}

/** What should be over by now, and what gave up on the way. */
async function leftOpen({ sql, jobs }: World): Promise<string[]> {
  const [open] = await sql<Record<string, number>[]>`
    SELECT
      (SELECT count(*)::int FROM stripe_events WHERE processed_at IS NULL)
        AS "events from Stripe that nobody handled",
      (SELECT count(*)::int FROM orders WHERE unsettled_since IS NOT NULL)
        AS "orders that the ledger lacks something of",
      (SELECT count(*)::int FROM refunds WHERE status IN ('requested', 'pending'))
        AS "refunds under way",
      (SELECT count(*)::int FROM disputes WHERE outcome IS NULL AND status NOT LIKE 'warning%')
        AS "disputes without an end",
      (SELECT count(*)::int FROM founder_queue_items WHERE status = 'open')
        AS "founder-queue items that wait",
      (SELECT count(*)::int FROM messages WHERE sent_at IS NULL AND (cancelled_at IS NULL
          OR cancel_reason IN ('refused', 'refused_maybe_sent', 'send_failed')))
        AS "emails that did not go out",
      (SELECT count(*)::int FROM (
        SELECT FROM entitlements WHERE status <> 'revoked' GROUP BY user_id, game_id HAVING count(*) > 1
      ) AS twice) AS "buyers with two licences for a game"
  `;
  return [
    ...Object.entries(open ?? {}).flatMap(([what, count]) =>
      count > 0 ? [`${count} ${what}`] : [],
    ),
    ...jobs.givenUp.map(
      ({ job, at, error }) => `the job ${job} gave up at ${at.toISOString()}: ${String(error)}`,
    ),
  ];
}

function groupBy<T>(rows: readonly T[], by: (row: T) => string): Map<string, T[]> {
  const groups = new Map<string, T[]>();
  for (const row of rows) {
    const group = groups.get(by(row));
    if (group) group.push(row);
    else groups.set(by(row), [row]);
  }
  return groups;
}
