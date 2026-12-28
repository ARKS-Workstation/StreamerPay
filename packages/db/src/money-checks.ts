import { BOOST_PROMISED_BPS, WHOLE_DISPUTE_PERCENT } from '@sp/config';
import { isUuid } from '@sp/domain';
import type postgres from 'postgres';

import type { EvidenceRow, EvidenceSection, EvidenceValue } from './queue-kinds';

/**
 * The checks of the money (plan 5.7, 3.8; docs/db.md "Checks of the money"). Each is one statement that
 * finds what is wrong among the orders, streamers or payouts it is given, with the amounts that show it.
 * None of them changes anything: `money-check-runs.ts` brings what they find to the founders.
 *
 * The database refuses most of this as it is written (0003, 0004, 0102). The checks are there for what
 * that cannot see: a rule that somebody switched off, a restored backup, and our rows about payments,
 * refunds and disputes, with which the ledger has to agree. So they work every amount out by themselves,
 * and never ask the code that posted it. Only what is left of a line and who invited whom has one
 * definition for all, in the database (`ledger_order_originals`, `sale_referrer`).
 */

type Sql = postgres.Sql | postgres.TransactionSql;

/** What a check looks at, one by one. */
export type Checked = 'order' | 'streamer' | 'payout';

/** How the item in the queue shows a column of what a check found: its label, and what it is. */
type Shown = readonly [label: string, as: 'cents' | 'code' | 'text'];

interface Scope {
  ids: readonly string[];
  now: Date;
}

interface Check {
  of: Checked;
  /** What is wrong, in one line for the queue and the alert. */
  title: string;
  /** What it means and where to look, for the founder who opens it. */
  help: string;
  /** The columns beside `id`, in the order they are shown. */
  shows: Readonly<Record<string, Shown>>;
  /** Whatever is wrong among `ids`, as rows with an `id`. */
  wrong: (sql: Sql, scope: Scope) => postgres.PendingQuery<postgres.Row[]>;
}

/** After this, whoever moves a voided share to the platform every hour has failed to (`followReferrals`). */
const MOVED_WITHIN = '3 hours';

/** As many as `creator_boosts` has slots for one streamer (T18). */
const MOST_BOOSTS = 5;

const among = (sql: Sql, ids: readonly string[]) => sql`ANY (${[...ids]}::uuid[])`;

/** Of `orders o`: somebody paid for it, and the ledger has all that we know of its money. */
const settled = (sql: Sql) => sql`o.paid_at IS NOT NULL AND o.unsettled_since IS NULL`;

/** Of `orders o`, whose N is above zero: a share of it by a rate of its snapshot, rounded half-up. */
const share = (sql: Sql, bps: postgres.PendingQuery<postgres.Row[]>) =>
  sql`((o.n_cents * ${bps} + 5000) / 10000)`;
const rate = (sql: Sql, name: string) => sql`(o.snapshot ->> ${name}::text)::bigint`;
/** A boosted sale pays half, whatever the terms were lowered to since (Creator Terms 10). */
const boostRate = (sql: Sql) =>
  sql`greatest(${rate(sql, 'boost_creator_bps')}, ${BOOST_PROMISED_BPS.toString()}::bigint)`;

/**
 * A bank can take less or more than was paid, by its own rate: from this part on it is all of it (P4),
 * and up to as much above it is no more than that.
 */
const WHOLE_PERCENT = WHOLE_DISPUTE_PERCENT;

/**
 * Of `orders o`: whether these refunds, and what the bank took (`gone.taken`), are all of the sale's
 * money. A dispute is about all that was left if it takes most of that.
 */
const isAll = (sql: Sql, refunds: 'arrived' | 'decided') => sql`(
  gone.${sql(refunds)} + gone.taken >= o.total_cents OR (gone.taken > 0
    AND gone.taken * 100 >= (o.total_cents - gone.${sql(refunds)}) * ${WHOLE_PERCENT})
)`;

/**
 * Of `orders o`: whether its buyer has all of the sale's money again (`back`), by refunds that arrived
 * and by what the bank took, or whether only a part of it goes there (`part`). As `saleMoney` has it.
 */
const whereItsMoneyIs = (sql: Sql) => sql`
  CROSS JOIN LATERAL (
    SELECT o.total_cents > 0 AND ${isAll(sql, 'arrived')} AS back,
      gone.decided + gone.taken > 0 AND NOT ${isAll(sql, 'decided')} AS part
    FROM (
      SELECT (
          SELECT coalesce(sum(d.taken_cents), 0) FROM disputes d
          WHERE d.order_id = o.id AND d.second_payment_id IS NULL
        ) AS taken,
        coalesce(sum(r.amount_cents) FILTER (WHERE r.status = 'succeeded'), 0) AS arrived,
        coalesce(sum(r.amount_cents), 0) AS decided
      FROM refunds r
      WHERE r.order_id = o.id AND r.second_payment_id IS NULL
        AND r.status IN ('pending', 'succeeded')
    ) gone
  ) money
`;

/** Every payment of these orders: the one that the sale is of, and those made for it once more. */
const payments = (sql: Sql, ids: readonly string[]) => sql`(
  SELECT o.id AS of, o.stripe_payment_intent_id AS payment, o.stripe_charge_id AS charge,
    o.total_cents AS total, o.tax_cents AS tax, o.fee_cents AS fee, NULL AS second
  FROM orders o
  WHERE o.id = ${among(sql, ids)} AND o.paid_at IS NOT NULL AND o.stripe_charge_id IS NOT NULL
  UNION ALL
  SELECT s.order_id, s.payment_intent_id, s.charge_id, s.total_cents, s.tax_cents, s.fee_cents,
    s.payment_intent_id
  FROM second_payments s WHERE s.order_id = ${among(sql, ids)}
)`;

/** Of a payment `p`: its movement `t` on our balance at Stripe. */
const itsMovement = (sql: Sql) => sql`
  JOIN stripe_balance_transactions t ON t.source_id = p.charge AND t.subject = 'payment'
`;

/** Of a payment `p`: Stripe's message `e` that it was made, for the 90 days that we keep it. */
const itsMessage = (sql: Sql) => sql`
  JOIN stripe_events e ON e.type = 'checkout.session.completed'
    AND e.payload #>> '{data,object,payment_intent}' = p.payment
`;

/** By how much a movement `t` can miss the dollars that it was made from, when Stripe changed them. */
const rounding = (sql: Sql) => sql`
  CASE t.currency WHEN 'usd' THEN 0 ELSE ceil(0.5 / t.exchange_rate) END
`;

const CHECKS = {
  charged: {
    of: 'order',
    title: 'What Stripe charged is not what our books say',
    help: 'Open the payment in Stripe. What everybody earns was worked out from the figure in our books, so if Stripe has the right one, they got too much or too little.',
    shows: {
      payment: ['Payment', 'code'],
      ours: ['In our books', 'cents'],
      theirs: ['At Stripe', 'cents'],
    },
    wrong: (sql, { ids }) => sql`
      SELECT p.of AS id, p.payment, p.total AS ours, t.cents AS theirs
      FROM ${payments(sql, ids)} p ${itsMovement(sql)}
      WHERE abs(t.cents - p.total) > ${rounding(sql)}
      UNION
      SELECT p.of, p.payment, p.total, (e.payload #>> '{data,object,amount_total}')::bigint
      FROM ${payments(sql, ids)} p ${itsMessage(sql)}
      WHERE (e.payload #>> '{data,object,amount_total}')::bigint <> p.total
    `,
  },

  tax: {
    of: 'order',
    title: 'The sales tax of an order is not what Stripe says',
    help: 'Open the payment in Stripe. We owe the tax that Stripe worked out, and N was worked out from the figure in our books.',
    shows: {
      payment: ['Payment', 'code'],
      ours: ['In our books', 'cents'],
      theirs: ['At Stripe', 'cents'],
    },
    wrong: (sql, { ids }) => sql`
      SELECT p.of AS id, p.payment, p.tax AS ours,
        (e.payload #>> '{data,object,total_details,amount_tax}')::bigint AS theirs
      FROM ${payments(sql, ids)} p ${itsMessage(sql)}
      WHERE (e.payload #>> '{data,object,total_details,amount_tax}')::bigint <> p.tax
    `,
  },

  price: {
    of: 'order',
    title: 'A buyer was not charged the price of the order',
    help: 'The buyer agreed to the price. If they paid more, pay the difference back in Stripe; that holds what the order pays until partial refunds are built.',
    shows: {
      price: ['Price', 'cents'],
      tax: ['Sales tax', 'cents'],
      total: ['Charged', 'cents'],
    },
    // Tax comes on top of the price, or is a part of it, by where the buyer lives (5.2 step 3).
    wrong: (sql, { ids }) => sql`
      SELECT o.id, o.price_cents AS price, o.tax_cents AS tax, o.total_cents AS total FROM orders o
      WHERE o.id = ${among(sql, ids)} AND o.total_cents <> o.price_cents + o.tax_cents
        AND o.total_cents <> o.price_cents
    `,
  },

  card_fee: {
    of: 'order',
    title: 'The card fee of an order is not what Stripe took',
    help: 'Open the payment in Stripe and look at its fees. N is what is left after the fee, so a wrong one pays everybody a wrong share.',
    shows: {
      payment: ['Payment', 'code'],
      ours: ['In our books', 'cents'],
      theirs: ['At Stripe', 'cents'],
    },
    wrong: (sql, { ids }) => sql`
      SELECT p.of AS id, p.payment, p.fee AS ours, t.card_fee_cents AS theirs
      FROM ${payments(sql, ids)} p ${itsMovement(sql)} WHERE t.card_fee_cents <> p.fee
    `,
  },

  net: {
    of: 'order',
    title: 'What an order leaves to share does not follow from its amounts',
    help: 'N is what was charged, less the sales tax, less the card fee. Everybody’s share is a part of it.',
    shows: {
      total: ['Charged', 'cents'],
      tax: ['Sales tax', 'cents'],
      fee: ['Card fee', 'cents'],
      n: ['N in our books', 'cents'],
    },
    wrong: (sql, { ids }) => sql`
      SELECT o.id, o.total_cents AS total, o.tax_cents AS tax, o.fee_cents AS fee, o.n_cents AS n
      FROM orders o
      WHERE o.id = ${among(sql, ids)} AND ${settled(sql)}
        AND (o.n_cents = o.total_cents - o.tax_cents - o.fee_cents) IS NOT TRUE
    `,
  },

  one_sale: {
    of: 'order',
    title: 'An order does not have exactly one sale in the ledger',
    help: 'Every order that somebody paid for has one, unless tax and card fee took all of it. An order that nobody paid for, or that was paid twice, has none.',
    shows: {
      status: ['The order is', 'text'],
      n: ['N', 'cents'],
      sales: ['Sales in the ledger', 'text'],
    },
    wrong: (sql, { ids }) => sql`
      SELECT o.id, o.status, o.n_cents AS n, count(g.id) AS sales
      FROM orders o LEFT JOIN ledger_entry_groups g ON g.order_id = o.id AND g.kind = 'sale'
      WHERE o.id = ${among(sql, ids)} AND o.unsettled_since IS NULL
      GROUP BY o.id
      HAVING count(g.id) <> CASE WHEN o.paid_at IS NOT NULL AND o.n_cents > 0 THEN 1 ELSE 0 END
    `,
  },

  posting_sum: {
    of: 'order',
    title: 'A posting for an order does not add up',
    help: 'The lines of a sale come to N, and those of whatever only moves money from one account to another come to nothing.',
    shows: {
      posting: ['Posting', 'code'],
      should: ['Should come to', 'cents'],
      comes: ['Comes to', 'cents'],
    },
    wrong: (sql, { ids }) => sql`
      SELECT g.order_id AS id, g.idempotency_key AS posting, lines.should, lines.comes
      FROM ledger_entry_groups g JOIN orders o ON o.id = g.order_id
      CROSS JOIN LATERAL (
        SELECT CASE g.kind WHEN 'sale' THEN o.n_cents ELSE 0 END AS should,
          coalesce(sum(e.amount_cents), 0) AS comes
        FROM ledger_entries e WHERE e.entry_group_id = g.id AND NOT ledger_is_fee(e.line)
      ) lines
      WHERE g.order_id = ${among(sql, ids)}
        AND g.kind IN ('sale', 'boost', 'void', 'reattribution', 'correction')
        AND lines.comes IS DISTINCT FROM lines.should
    `,
  },

  shares: {
    of: 'order',
    title: 'A share of a sale is not what its rate gives',
    help: 'Each share is its part of N by the terms that the order was placed under, rounded half-up. The publisher of the game gets what is left.',
    shows: {
      line: ['Line', 'text'],
      should: ['Should be', 'cents'],
      posted: ['In the ledger', 'cents'],
      stranger: ['On the account of', 'text'],
    },
    wrong: (sql, { ids }) => sql`
      SELECT o.id, e.line, by_rate.should, e.amount_cents AS posted, whose.stranger
      FROM ledger_entry_groups g JOIN orders o ON o.id = g.order_id
      JOIN ledger_entries e ON e.entry_group_id = g.id AND e.reverses_entry_id IS NULL
      CROSS JOIN LATERAL (
        SELECT coalesce(bool_or(x.line = 'referral'), false) AS shared,
          coalesce(sum(x.amount_cents) FILTER (WHERE x.reverses_entry_id IS NULL AND x.id <> e.id), 0) AS others,
          -- A share that the inviter was paid before, and has already: the company gets back what it bore.
          coalesce(sum(x.amount_cents) FILTER (WHERE x.line = 'referrer_absorbed' AND x.amount_cents > 0), 0) AS kept
        FROM ledger_entries x WHERE x.entry_group_id = g.id
      ) posting
      CROSS JOIN LATERAL (
        SELECT CASE e.line
          WHEN 'commission' THEN ${share(sql, rate(sql, 'creator_bps'))}
          WHEN 'boost' THEN ${share(sql, boostRate(sql))} - ${share(sql, rate(sql, 'creator_bps'))}
          WHEN 'referral' THEN ${share(sql, rate(sql, 'referral_bps'))}
          -- The inviter's share is the platform's (5.2 step 8).
          WHEN 'platform_share' THEN CASE WHEN posting.shared OR posting.kept > 0 THEN 0
            ELSE ${share(sql, rate(sql, 'platform_bps'))} END
          -- That a sale or a boost adds up says 'posting_sum'; a correction takes back lines as well.
          WHEN 'publisher_share' THEN CASE g.kind WHEN 'correction'
            THEN o.n_cents - posting.others - posting.kept END
        END AS should
      ) by_rate
      CROSS JOIN LATERAL (
        SELECT CASE WHEN e.line = 'publisher_share'
            AND e.account_id IS DISTINCT FROM (SELECT publisher_id FROM games WHERE id = o.game_id)
          THEN coalesce((SELECT name FROM publishers WHERE id = e.account_id), 'nobody we know') END AS stranger
      ) whose
      WHERE g.order_id = ${among(sql, ids)}
        AND g.kind IN ('sale', 'boost', 'correction', 'reattribution') AND o.n_cents > 0
        AND (whose.stranger IS NOT NULL OR (g.kind <> 'reattribution' AND e.amount_cents <> by_rate.should))
    `,
  },

  standing: {
    of: 'order',
    title: 'What stands of a sale does not go with where its money is',
    help: 'As long as the money is with us, or only a part of it went back, all of N stands. Once the buyer has all of it again, nothing does.',
    shows: {
      money: ['The money', 'text'],
      should: ['Should stand', 'cents'],
      stands: ['Stands', 'cents'],
      lines: ['Lines not at zero', 'text'],
    },
    wrong: (sql, { ids }) => sql`
      SELECT o.id, CASE WHEN money.back THEN 'Is with the buyer again' ELSE 'Is with us' END AS money,
        CASE WHEN money.back THEN 0 ELSE o.n_cents END AS should, stands.cents AS stands,
        CASE WHEN left_over.lines > 0 THEN left_over.lines END AS lines
      FROM orders o ${whereItsMoneyIs(sql)}
      CROSS JOIN LATERAL (
        SELECT coalesce(sum(e.amount_cents), 0) AS cents
        FROM ledger_entries e WHERE e.order_id = o.id AND NOT ledger_is_fee(e.line)
      ) stands
      CROSS JOIN LATERAL (
        SELECT CASE WHEN money.back THEN (
          SELECT count(*) FROM ledger_order_originals(o.id) x WHERE x.remaining <> 0
        ) ELSE 0 END AS lines
      ) left_over
      WHERE o.id = ${among(sql, ids)} AND ${settled(sql)} AND o.n_cents > 0
        AND (stands.cents <> CASE WHEN money.back THEN 0 ELSE o.n_cents END OR left_over.lines > 0)
    `,
  },

  cause: {
    of: 'order',
    title: 'A sale was taken back for a refund or a dispute that we do not know',
    help: 'The name of the posting has Stripe’s number of the refund or the dispute, and we have none with that number for this order.',
    shows: { posting: ['Posting', 'code'] },
    wrong: (sql, { ids }) => sql`
      SELECT g.order_id AS id, g.idempotency_key AS posting FROM ledger_entry_groups g
      WHERE g.order_id = ${among(sql, ids)}
        AND g.kind IN ('refund', 'refund_failed', 'dispute_withdrawn', 'dispute_reinstated')
        AND NOT EXISTS (
          SELECT 'refund:' || coalesce(r.stripe_refund_id, r.id::text) AS cause FROM refunds r
          WHERE r.order_id = g.order_id
            AND starts_with(g.idempotency_key || ':', 'refund:' || coalesce(r.stripe_refund_id, r.id::text) || ':')
          UNION ALL
          SELECT 'dispute:' || d.stripe_dispute_id FROM disputes d
          WHERE d.order_id = g.order_id
            AND starts_with(g.idempotency_key, 'dispute:' || d.stripe_dispute_id || ':')
        )
    `,
  },

  commission: {
    of: 'order',
    title: 'A streamer does not have what they earned on a sale',
    help: 'A sale with a streamer’s code, whose money is with us, pays them the share of the terms it was placed under: half of N with the launch boost.',
    shows: {
      should: ['They earn', 'cents'],
      has: ['They have', 'cents'],
      others: ['On other accounts', 'cents'],
    },
    wrong: (sql, { ids }) => sql`
      SELECT o.id, earns.should, has.theirs AS has, has.others
      FROM orders o JOIN creator_codes k ON k.id = o.creator_code_id ${whereItsMoneyIs(sql)}
      CROSS JOIN LATERAL (
        SELECT CASE WHEN EXISTS (
          SELECT FROM creator_boosts b WHERE b.order_id = o.id AND b.creator_id = k.creator_id
        ) THEN ${share(sql, boostRate(sql))}
        ELSE ${share(sql, rate(sql, 'creator_bps'))} END AS should
      ) earns
      CROSS JOIN LATERAL (
        SELECT coalesce(sum(x.remaining) FILTER (WHERE e.account_id = k.creator_id), 0) AS theirs,
          coalesce(sum(abs(x.remaining)) FILTER (WHERE e.account_id <> k.creator_id), 0) AS others
        FROM ledger_order_originals(o.id) x JOIN ledger_entries e ON e.id = x.entry_id
        WHERE x.line IN ('commission', 'boost')
      ) has
      WHERE o.id = ${among(sql, ids)} AND ${settled(sql)} AND o.n_cents > 0
        AND o.attribution = 'credited' AND NOT money.back
        AND (has.theirs <> earns.should OR has.others <> 0)
    `,
  },

  not_credited: {
    of: 'order',
    title: 'A streamer earns on an order that is nobody’s sale',
    help: 'Nobody earns a commission, a referral share or a boost on their own purchase, on an order without a code or on a free copy.',
    shows: {
      counts: ['The order counts as', 'text'],
      cents: ['Stands on streamers’ accounts', 'cents'],
    },
    wrong: (sql, { ids }) => sql`
      SELECT o.id, replace(coalesce(o.attribution, 'not decided'), '_', ' ') AS counts,
        sum(x.remaining) AS cents
      FROM orders o CROSS JOIN LATERAL ledger_order_originals(o.id) x
      WHERE o.id = ${among(sql, ids)} AND o.attribution IS DISTINCT FROM 'credited'
        AND EXISTS (
          SELECT FROM ledger_entries e WHERE e.order_id = o.id AND e.account_type = 'creator'
        )
        AND x.line IN ('commission', 'referral', 'boost') AND x.remaining <> 0
      GROUP BY o.id
    `,
  },

  referral: {
    of: 'order',
    title: 'The 5% for an invitation is not with whom it belongs to',
    help: 'Whoever invited the streamer has it, as long as the invitation counts. After a founder voided one, it goes to the platform within the hour, except what was paid out before.',
    shows: {
      inviter: ['Invited by', 'code'],
      should: ['They should have', 'cents'],
      has: ['They have', 'cents'],
      others: ['Others have', 'cents'],
      astray: ['Not from the commission', 'text'],
    },
    wrong: (sql, { ids, now }) => sql`
      SELECT o.id, invited.by AS inviter, invited.should, has.theirs AS has, has.others,
        CASE WHEN has.astray > 0 THEN has.astray || ' lines' END AS astray
      FROM orders o JOIN creator_codes k ON k.id = o.creator_code_id ${whereItsMoneyIs(sql)}
      CROSS JOIN LATERAL (
        SELECT who.id AS by,
          CASE WHEN who.id IS NULL THEN 0 ELSE ${share(sql, rate(sql, 'referral_bps'))} END AS should
        FROM (SELECT sale_referrer(k.creator_id, o.created_at) AS id) who
      ) invited
      LEFT JOIN LATERAL (
        SELECT r.referrer_creator_id AS inviter, v.at
        FROM referral_voids v JOIN referrals r USING (referred_creator_id)
        WHERE v.referred_creator_id = k.creator_id
      ) voided ON true
      CROSS JOIN LATERAL (
        SELECT coalesce(sum(x.remaining) FILTER (WHERE e.account_id = invited.by), 0) AS theirs,
          coalesce(sum(x.remaining) FILTER (
            WHERE e.account_id IS DISTINCT FROM invited.by AND NOT coalesce(
              e.account_id = voided.inviter AND (
                voided.at > ${now}::timestamptz - ${MOVED_WITHIN}::interval
                -- Paid out, or on its way there. One that came back is moved within the hour too.
                OR EXISTS (
                  SELECT FROM payout_items i JOIN payouts p ON p.id = i.payout_id
                  WHERE i.ledger_entry_id = e.id AND (
                    (i.released_at IS NULL AND p.status IN ('exported', 'paid'))
                    OR i.released_at > ${now}::timestamptz - ${MOVED_WITHIN}::interval
                  )
                )
              ), false)
          ), 0) AS others,
          count(*) FILTER (
            WHERE (source.order_id = o.id AND source.line = 'commission'
                   AND source.account_id = k.creator_id) IS NOT TRUE
          ) AS astray
        FROM ledger_order_originals(o.id) x JOIN ledger_entries e ON e.id = x.entry_id
        LEFT JOIN ledger_entries source ON source.id = e.source_entry_id
        WHERE x.line = 'referral'
      ) has
      WHERE o.id = ${among(sql, ids)} AND ${settled(sql)} AND o.n_cents > 0
        AND o.attribution = 'credited' AND NOT money.back
        AND (has.theirs <> invited.should OR has.others <> 0 OR has.astray > 0)
    `,
  },

  boosts: {
    of: 'streamer',
    title: 'A streamer has more launch boosts than they can have',
    help: 'Only the first five sales of a streamer pay half, and each takes one of five places that are never given back.',
    shows: { boosted: ['Boosted sales', 'text'], places: ['Places taken', 'text'] },
    wrong: (sql, { ids }) => sql`
      SELECT s.id, s.boosted, s.places FROM (
        SELECT e.account_id AS id, count(DISTINCT e.order_id) AS boosted, (
          SELECT count(*) FROM creator_boosts b WHERE b.creator_id = e.account_id
        ) AS places
        FROM ledger_entries e WHERE e.line = 'boost' AND e.account_id = ${among(sql, ids)}
        GROUP BY e.account_id
      ) s
      WHERE s.boosted > ${MOST_BOOSTS} OR s.boosted <> s.places
    `,
  },

  card_cost: {
    of: 'order',
    title: 'The company does not bear the card fees that Stripe kept',
    help: 'Once a buyer has their money back, the card fee is the company’s, and so is that of a payment that was made twice. It never touches a streamer.',
    shows: { should: ['Stripe kept', 'cents'], bears: ['The company bears', 'cents'] },
    wrong: (sql, { ids }) => sql`
      SELECT o.id, kept.cents AS should, bears.cents AS bears
      FROM orders o ${whereItsMoneyIs(sql)}
      CROSS JOIN LATERAL (
        SELECT CASE WHEN o.paid_at IS NOT NULL AND money.back THEN coalesce(o.fee_cents, 0) ELSE 0 END
          + (SELECT coalesce(sum(s.fee_cents), 0) FROM second_payments s WHERE s.order_id = o.id) AS cents
      ) kept
      CROSS JOIN LATERAL (
        SELECT -coalesce(sum(e.amount_cents), 0) AS cents
        FROM ledger_entries e WHERE e.order_id = o.id AND e.line = 'unreturned_fee'
      ) bears
      WHERE o.id = ${among(sql, ids)} AND o.unsettled_since IS NULL AND bears.cents <> kept.cents
    `,
  },

  dispute_fee: {
    of: 'order',
    title: 'The company does not bear what a dispute cost',
    help: 'What Stripe took for a dispute, less what it gave back, is the company’s. It never touches a streamer.',
    shows: {
      dispute: ['Dispute', 'code'],
      should: ['It cost', 'cents'],
      bears: ['The company bears', 'cents'],
    },
    wrong: (sql, { ids }) => sql`
      SELECT o.id, d.stripe_dispute_id AS dispute,
        coalesce(d.fee_cents, 0) - d.fee_returned_cents AS should, posted.cents AS bears
      FROM disputes d JOIN orders o ON o.id = d.order_id ${whereItsMoneyIs(sql)}
      CROSS JOIN LATERAL (
        SELECT -coalesce(sum(e.amount_cents), 0) AS cents
        FROM ledger_entry_groups g JOIN ledger_entries e ON e.entry_group_id = g.id
        WHERE g.order_id = d.order_id AND e.line IN ('dispute_fee', 'dispute_fee_returned')
          AND starts_with(g.idempotency_key, 'dispute:' || d.stripe_dispute_id || ':')
      ) posted
      WHERE d.order_id = ${among(sql, ids)} AND o.unsettled_since IS NULL
        AND posted.cents <> coalesce(d.fee_cents, 0) - d.fee_returned_cents
        -- While a part of the money is out, nothing is posted for the sale (P4).
        AND (d.second_payment_id IS NOT NULL OR NOT money.part)
    `,
  },

  moved_back: {
    of: 'order',
    title: 'What Stripe moved for a refund or a dispute is not what our books say',
    help: 'Open it in Stripe by its number. Below zero is money that left us.',
    shows: {
      number: ['Stripe’s number', 'code'],
      ours: ['In our books', 'cents'],
      theirs: ['At Stripe', 'cents'],
    },
    // Only what had not changed for a day when Stripe was last read: until then either may be behind.
    wrong: (sql, { ids }) => sql`
      SELECT ours.of AS id, ours.number, ours.cents AS ours, theirs.cents AS theirs
      FROM (
        SELECT r.order_id AS of, r.stripe_refund_id AS number, r.updated_at,
          CASE r.status WHEN 'succeeded' THEN -r.amount_cents ELSE 0 END AS cents
        FROM refunds r
        WHERE r.order_id = ${among(sql, ids)} AND r.stripe_refund_id IS NOT NULL
          AND r.status IN ('succeeded', 'failed')
        UNION ALL
        SELECT d.order_id, d.stripe_dispute_id, d.updated_at, -d.taken_cents
        FROM disputes d WHERE d.order_id = ${among(sql, ids)}
      ) ours
      JOIN stripe_balance_reads was ON ours.updated_at < was.read_to - interval '1 day'
      CROSS JOIN LATERAL (
        SELECT sum(t.cents) AS cents, sum(${rounding(sql)}) AS off,
          count(*) FILTER (WHERE t.cents IS NULL) AS unknown
        FROM stripe_balance_transactions t
        WHERE t.source_id = ours.number AND t.subject IN ('refund', 'dispute')
      ) theirs
      WHERE theirs.unknown = 0 AND abs(theirs.cents - ours.cents) > theirs.off
    `,
  },

  taken_twice: {
    of: 'order',
    title: 'More of a payment went back than was paid',
    help: 'As when a bank takes the money of a payment that we had refunded already. Answer the dispute in Stripe with the refund as the proof. The sale was taken back once, which is right, and the rest is the company’s loss.',
    shows: {
      payment: ['Payment', 'code'],
      paid: ['Paid', 'cents'],
      refunded: ['Refunded', 'cents'],
      taken: ['Taken by the bank', 'cents'],
    },
    wrong: (sql, { ids }) => sql`
      SELECT p.of AS id, p.payment, p.total AS paid, refunded.cents AS refunded, taken.cents AS taken
      FROM ${payments(sql, ids)} p
      CROSS JOIN LATERAL (
        SELECT coalesce(sum(r.amount_cents), 0) AS cents FROM refunds r
        WHERE r.order_id = p.of AND r.second_payment_id IS NOT DISTINCT FROM p.second
          AND r.status = 'succeeded'
      ) refunded
      CROSS JOIN LATERAL (
        SELECT coalesce(sum(d.taken_cents), 0) AS cents FROM disputes d
        WHERE d.order_id = p.of AND d.second_payment_id IS NOT DISTINCT FROM p.second
      ) taken
      -- What the bank took can be more than was left by as much as it can be less, and is still the same.
      WHERE refunded.cents > p.total OR (taken.cents > 0
        AND taken.cents * 100 > greatest(p.total - refunded.cents, 0) * ${200 - WHOLE_PERCENT})
    `,
  },

  payout: {
    of: 'payout',
    title: 'A payout is not the sum of what it pays',
    help: 'A payout pays lines of one streamer, and gives them all back if it fails. Do not send one that does not add up.',
    shows: {
      pays: ['Pays', 'cents'],
      comes: ['Its lines come to', 'cents'],
      strangers: ['Lines of others', 'text'],
      loose: ['Lines not where they should be', 'text'],
    },
    wrong: (sql, { ids }) => sql`
      SELECT p.id, p.amount_cents AS pays, lines.comes,
        nullif(lines.strangers, 0) AS strangers, nullif(lines.loose, 0) AS loose
      FROM payouts p CROSS JOIN LATERAL (
        SELECT coalesce(sum(e.amount_cents), 0) AS comes,
          count(*) FILTER (
            WHERE (e.account_type = 'creator' AND e.account_id = p.creator_id) IS NOT TRUE
          ) AS strangers,
          count(*) FILTER (WHERE (i.released_at IS NOT NULL) <> (p.status = 'failed')) AS loose
        FROM payout_items i JOIN ledger_entries e ON e.id = i.ledger_entry_id
        WHERE i.payout_id = p.id
      ) lines
      WHERE p.id = ${among(sql, ids)}
        AND (lines.comes <> p.amount_cents OR lines.strangers > 0 OR lines.loose > 0)
    `,
  },
} satisfies Record<string, Check>;

export type MoneyCheck = keyof typeof CHECKS;

/** Every check, in the order they are run. */
export const MONEY_CHECKS = Object.keys(CHECKS) as readonly MoneyCheck[];

/** What a check looks at, and how it is said that it failed. */
export const moneyCheck = (name: MoneyCheck): Pick<Check, 'of' | 'title' | 'help'> => CHECKS[name];

/** Something that is wrong, and the amounts that show it: nothing about a buyer. */
export interface Fault {
  /** Of the order, the streamer or the payout. */
  id: string;
  facts: EvidenceRow[];
}

const NAMED: Readonly<Record<Checked, string>> = {
  order: 'Order',
  streamer: 'Streamer',
  payout: 'Payout',
};

/** One order may have several of a kind; the item in the queue has room for these. */
const SHOWN_AT_ONCE = 5;

const valueOf = (as: Shown[1], value: unknown): EvidenceValue =>
  as === 'cents'
    ? { cents: Number(value) }
    : as === 'code'
      ? { code: String(value) }
      : { text: String(value) };

/** What a check finds wrong among these orders, streamers or payouts, by its ID. */
export async function findFaults(
  sql: Sql,
  name: MoneyCheck,
  { ids, now }: Scope,
): Promise<Fault[]> {
  if (ids.length === 0) return [];
  const { of, shows, wrong }: Check = CHECKS[name];
  // Always in the same order, so that the same fault reads the same (`isAccepted`).
  const rows = await sql<({ id: string } & Record<string, unknown>)[]>`
    SELECT wrong.* FROM (${wrong(sql, { ids, now })}) wrong ORDER BY wrong.id, wrong::text
  `;
  const faults = new Map<string, Fault & { rows: number }>();
  for (const { id, ...row } of rows) {
    const fault = faults.get(id) ?? {
      ...{ id, rows: 0 },
      facts: [{ label: NAMED[of], value: { code: id } }],
    };
    faults.set(id, fault);
    fault.rows += 1;
    if (fault.rows > SHOWN_AT_ONCE) continue;
    for (const [column, [label, as]] of Object.entries(shows)) {
      const value = row[column];
      if (value !== null && value !== undefined)
        fault.facts.push({ label, value: valueOf(as, value) });
    }
  }
  return [...faults.values()].map(({ id, facts }) => ({ id, facts }));
}

/** The subject of the item about a fault, and what it says after `invariant:`. */
export const faultSubject = (check: MoneyCheck, id: string) => `invariant:${check}:${id}`;

/** Which check an item is about, and of what; null for one that no check here opened. */
export function readFaultSubject(subjectId: string): { check: MoneyCheck; id: string } | null {
  const [check = '', id = ''] = subjectId.split(':');
  return Object.hasOwn(CHECKS, check) && isUuid(id) ? { check: check as MoneyCheck, id } : null;
}

/** The streamer that a fault is about, for a link to their page. */
async function whoseItIs(sql: Sql, of: Checked, id: string): Promise<EvidenceRow[]> {
  const [creator] = await sql<{ id: string; handle: string }[]>`
    SELECT c.id, c.handle FROM creators c WHERE c.id = ${
      of === 'streamer'
        ? sql`${id}`
        : of === 'payout'
          ? sql`(SELECT p.creator_id FROM payouts p WHERE p.id = ${id})`
          : sql`(SELECT k.creator_id FROM orders o JOIN creator_codes k ON k.id = o.creator_code_id
                 WHERE o.id = ${id})`
    }
  `;
  return creator
    ? [{ label: 'Streamer', value: { creator: creator.id, text: `@${creator.handle}` } }]
    : [];
}

/** How something that a check found stands at this moment, as a founder opens the item about it. */
export async function faultNow(sql: Sql, subjectId: string): Promise<EvidenceSection[]> {
  const about = readFaultSubject(subjectId);
  if (!about) return [];
  const { of, help } = CHECKS[about.check];
  const [[fault], whose] = await Promise.all([
    findFaults(sql, about.check, { ids: [about.id], now: new Date() }),
    whoseItIs(sql, of, about.id),
  ]);
  if (!fault) {
    return [
      {
        heading: 'By now',
        text: 'This is right again, and nobody has to do anything. The item closes by itself within the hour.',
        rows: whose,
      },
    ];
  }
  return [
    { heading: 'What it means', text: help },
    { heading: 'As it stands now', rows: [...fault.facts, ...whose] },
  ];
}
