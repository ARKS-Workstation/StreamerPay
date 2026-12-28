import { DISPUTE_HOLD, OWN_PURCHASES_AGAIN } from '@sp/config';
import { isUuid } from '@sp/domain';
import type postgres from 'postgres';

import { ofItsOwner } from './codes';
import { raiseTier } from './creator-tiers';
import { DecisionRefused } from './decision-refused';
import { disputeRate } from './dispute-rate';
import { payoutHolds, placeHold, releaseHold } from './holds';
import type { EvidenceRow, EvidenceSection } from './queue-kinds';
import { codeRefunds } from './refund-rate';

/**
 * What a founder sees of a sign of fraud as they open it in the queue, and what their decision does
 * (plan 13, 14.2; Creator Terms 27.2 to 27.13). Who raises one is in `fraud-flags.ts`,
 * `follow-dispute-rates.ts`, `referral-checks.ts` and `sale-corrections.ts`.
 */

type Sql = postgres.Sql | postgres.TransactionSql;

const DAY_MS = 86_400_000;

/** The streamer whom a flag is about, by its subject: themselves, a code of theirs, or an order. */
async function flaggedCreator(sql: Sql, subjectId: string): Promise<string | null> {
  if (!isUuid(subjectId)) return null;
  const [row] = await sql<{ id: string }[]>`
    SELECT id FROM creators WHERE id = ${subjectId}
    UNION ALL SELECT creator_id FROM creator_codes WHERE id = ${subjectId}
    UNION ALL SELECT k.creator_id FROM orders o JOIN creator_codes k ON k.id = o.creator_code_id
      WHERE o.id = ${subjectId} AND ${ofItsOwner(sql)}
    LIMIT 1
  `;
  return row?.id ?? null;
}

interface HeldSale {
  id: string;
  /** A founder holds it to look into its streamer (`holdSales`): the flag about them ends that. */
  review: boolean;
  /** It earns its streamer something. One that does not has nothing to wait for, whatever hold is left on it. */
  credited: boolean;
}

/**
 * The sales of a streamer that wait for a founder: those that one put on hold, and those whose card was
 * probably stolen, which have a flag of their own (`settlement.ts`). One can wait for both.
 */
const heldSales = (sql: Sql, creatorId: string) => sql<HeldSale[]>`
  SELECT id, bool_or(reason = 'fraud_review') AS review, credited FROM (
    SELECT DISTINCT ON (h.order_id, h.reason) h.order_id AS id, h.reason, h.action,
      o.attribution = 'credited' AS credited
    FROM hold_events h
    JOIN orders o ON o.id = h.order_id
    JOIN creator_codes k ON k.id = o.creator_code_id AND k.creator_id = ${creatorId}
    WHERE h.reason IN ('fraud_review', 'stolen_card') AND h.creator_id IS NULL
    ORDER BY h.order_id, h.reason, h.created_at DESC, h.id DESC
  ) last WHERE action = 'place' GROUP BY id, credited ORDER BY id
`;

const HOLD_WORDS: Readonly<Record<string, string>> = {
  dispute_rate: 'Payouts held for disputes since',
  fraud_review: 'Payouts held for a review since',
};

/** How the streamer of a flag stands as a founder opens it. */
export async function flagDetail(
  sql: Sql,
  subjectId: string,
  now: Date,
): Promise<EvidenceSection[]> {
  const creatorId = await flaggedCreator(sql, subjectId);
  if (!creatorId) return [];
  const [who] = await sql<{ handle: string; tier: string; own: number }[]>`
    SELECT handle, tier, (
      SELECT count(*)::int FROM orders o JOIN creator_codes k ON k.id = o.creator_code_id
      WHERE k.creator_id = c.id AND o.attribution = 'self_purchase' AND ${ofItsOwner(sql)}
        AND o.paid_at > ${new Date(now.getTime() - OWN_PURCHASES_AGAIN.days * DAY_MS)}
    ) AS own
    FROM creators c WHERE id = ${creatorId}
  `;
  if (!who) return [];
  const rate = await disputeRate(sql, { creatorId, now });
  const held = (await heldSales(sql, creatorId)).filter(({ credited }) => credited);
  const text = (label: string, value: string): EvidenceRow => ({ label, value: { text: value } });
  return [
    {
      heading: 'The streamer at the moment',
      rows: [
        { label: 'Streamer', value: { creator: creatorId, text: `@${who.handle}` } },
        text('Tier', who.tier === 'full' ? 'Full' : 'Limited'),
        text(
          `Sales in ${DISPUTE_HOLD.days} days`,
          `${rate.sales}, ${rate.disputed} of them disputed`,
        ),
        ...(who.own > 0
          ? [text(`Own purchases in ${OWN_PURCHASES_AGAIN.days} days`, String(who.own))]
          : []),
        ...(await codeRefunds(sql, creatorId, now)).map(({ code, orders, refunded, alertsOff }) =>
          text(
            `Orders with ${code}`,
            `${refunded} of the last ${orders} refunded${alertsOff ? ', so alerts are off' : ''}`,
          ),
        ),
        ...(held.length > 0 ? [text('Sales on hold', String(held.length))] : []),
        ...(await payoutHolds(sql, creatorId)).map(({ reason, since }) => ({
          label: HOLD_WORDS[reason] ?? 'Payouts held for something else since',
          value: { at: since.toISOString() },
        })),
      ],
    },
  ];
}

interface FlagDecision {
  /** 'creator:<id>', 'code:<id>' or 'order:<id>'. */
  subject: string;
  subjectId: string;
  founderId: string | null;
  now: Date;
}

const actorOf = ({ founderId }: FlagDecision) =>
  founderId ? `founder:${founderId}` : 'system:founder_queue';

/**
 * Nothing was wrong: whatever was held for it is let go, and the streamer may move to the full tier,
 * which they may have deserved meanwhile. Their channel is asked about anew, too.
 *
 * Each flag ends its own holds and no others: one about an order says that its card was not stolen, and one
 * about a streamer says that nothing was wrong about them, or about the sales that a founder held for it. A
 * sale that waits for both goes free with the second.
 */
export async function releaseFlag(
  tx: postgres.TransactionSql,
  decision: FlagDecision,
): Promise<{ released: number }> {
  const { subject, subjectId, now } = decision;
  const review = { reason: 'fraud_review', actor: actorOf(decision), now } as const;
  if (subject.startsWith('order:')) {
    const card = { ...review, reason: 'stolen_card' } as const;
    return { released: Number(await releaseHold(tx, { orderId: subjectId }, card)) };
  }
  const creatorId = await flaggedCreator(tx, subjectId);
  if (!creatorId) return { released: 0 };
  let released = 0;
  if (subject.startsWith('creator:')) {
    for (const { id } of await heldSales(tx, creatorId)) {
      released += Number(await releaseHold(tx, { orderId: id }, review));
    }
    released += Number(await releaseHold(tx, { creatorId }, review));
    released += Number(await releaseHold(tx, { creatorId }, { ...review, reason: 'dispute_rate' }));
  }
  await tx`SELECT FROM creators WHERE id = ${creatorId} FOR NO KEY UPDATE`;
  if (!(await raiseTier(tx, creatorId))) {
    await tx`
      UPDATE channels ch SET tier_due_at = ${now} FROM creators c
      WHERE ch.creator_id = ${creatorId} AND c.id = ch.creator_id AND c.tier = 'limited'
        AND c.status <> 'closed' AND ch.tier_due_at IS NULL
    `;
  }
  return { released };
}

/**
 * It was fraud. A streamer loses the full tier for it, of which they hear (`followFlags`). What a founder
 * held on single sales is decided one by one first, since each is either taken back or let go (27.13).
 * An order that was taken back already earns nobody anything, so there is nothing to hold, and what is left
 * of a hold for this flag ends with it.
 */
export async function confirmFlag(
  tx: postgres.TransactionSql,
  decision: FlagDecision,
): Promise<undefined> {
  const { subject, subjectId, now } = decision;
  const review = { reason: 'fraud_review', actor: actorOf(decision), now } as const;
  if (subject.startsWith('order:')) {
    const [sale] = await tx`
      SELECT 1 FROM orders WHERE id = ${subjectId} AND attribution = 'credited'
    `;
    if (sale) await placeHold(tx, { orderId: subjectId }, { ...review, reason: 'stolen_card' });
    return;
  }
  const creatorId = subject.startsWith('creator:') ? await flaggedCreator(tx, subjectId) : null;
  if (!creatorId) return;
  const held = (await heldSales(tx, creatorId)).filter((sale) => sale.review);
  const earning = held.filter(({ credited }) => credited).length;
  if (earning > 0) {
    throw new DecisionRefused(
      `${earning === 1 ? 'One of their sales is' : `${earning} of their sales are`} on hold for this. On their page, take back what was fraud and release the rest, and then confirm this.`,
    );
  }
  for (const { id } of held) await releaseHold(tx, { orderId: id }, review);
}
