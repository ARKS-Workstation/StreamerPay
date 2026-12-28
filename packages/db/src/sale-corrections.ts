import { isUuid, type NoticeText } from '@sp/domain';
import type postgres from 'postgres';

import { AccountChangeError, founderActor, type AccountChange } from './account-change';
import { writeAudit } from './audit';
import { ofItsOwner } from './codes';
import { CorrectionRefused, refusable } from './corrections';
import { openQueueItem, settleQueueItems } from './founder-queue';
import { orderIsHeldFor, placeHold, releaseHold } from './holds';
import type { TransactionalQueue } from './messages';
import { tellCreator } from './notices';
import { saleMoney } from './refunds';
import { shareAnew } from './reversals';
import type { FRAUD_KINDS } from './schema/commerce';
import type { HoldReason } from './schema/ledger';
import { followWarning } from './settlement';

/**
 * What a founder puts right about the sales with a streamer's code (Creator Terms 8.4, 8.6, 27.2,
 * 28.4): one that we took for the streamer's own purchase counts after all, one that was made with a
 * stolen card, by software or by somebody who was paid for it does not, and those that a founder still
 * looks into are held meanwhile.
 *
 * A decision is a row of its own (`correct_attribution`, migration 0121) with the ledger's correction
 * in the same transaction, and the streamer reads of it. No check changes it afterwards.
 */

/** What a founder can find an order to be that they take from its streamer. */
export type FraudKind = (typeof FRAUD_KINDS)[number];

/** Why a sale earns its streamer nothing after all. */
export type NoSale = FraudKind | 'own_purchase';

/** A sale that a notice is about: nothing of its buyer. */
export interface SaleNamed {
  game: string;
  paidAt: Date;
  /** Its money went back (`moneyWentBack`), so nobody earns anything on it now. */
  back: boolean;
}

/** How many sales a founder changes at once. One notice tells of all of them. */
export const SALES_AT_ONCE = 100;

/** Sales with a streamer's code that a founder chose. */
type SalesChange = AccountChange & { reason: string; orderIds: readonly string[] };

interface HeldSale extends Omit<SaleNamed, 'back'> {
  id: string;
  attribution: string | null;
}

/** Whether all the money of a sale is with its buyer again, or on its way there (plan 5.5). */
export const moneyWentBack = async (
  sql: postgres.Sql | postgres.TransactionSql,
  orderId: string,
): Promise<boolean> => ['back', 'leaving'].includes((await saleMoney(sql, orderId)).state);

/**
 * Holds these orders until the transaction ends. Each has to have a code of this streamer's, paid while it
 * was theirs, and to be what the founder saw: somebody else may have decided about one meanwhile.
 */
async function holdSalesOf(
  tx: postgres.TransactionSql,
  { creatorId, orderIds }: SalesChange,
  expected: readonly string[],
): Promise<HeldSale[]> {
  if (!isUuid(creatorId)) throw new AccountChangeError('not_found');
  const ids = [...new Set(orderIds)];
  if (ids.length === 0 || ids.length > SALES_AT_ONCE || !ids.every(isUuid)) {
    throw new AccountChangeError('changed');
  }
  const sales = await tx<HeldSale[]>`
    SELECT o.id, g.title AS game, o.paid_at AS "paidAt", o.attribution
    FROM orders o
    JOIN creator_codes k ON k.id = o.creator_code_id AND k.creator_id = ${creatorId}
    JOIN games g ON g.id = o.game_id
    WHERE o.id = ANY (${ids}::uuid[]) AND o.paid_at IS NOT NULL AND ${ofItsOwner(tx)}
    ORDER BY o.id FOR NO KEY UPDATE OF o
  `;
  const right = ({ attribution }: HeldSale) => expected.includes(attribution ?? '');
  if (sales.length < ids.length || !sales.every(right)) throw new AccountChangeError('changed');
  return sales;
}

/**
 * Which holds a founder's decision answers. A sale that is taken back was looked into, and fraud says all
 * there is to say about its card. Crediting a sale says whose it is and no more: while a founder looks into
 * its streamer, or its card was probably stolen, it goes on waiting for that.
 */
const ANSWERED = {
  credited: [],
  self_purchase: ['fraud_review'],
  fraud: ['fraud_review', 'stolen_card'],
} as const satisfies Record<string, readonly HoldReason[]>;

/** Writes a founder's decision down, moves the money and tells the streamer. */
function correct(
  sql: postgres.Sql,
  queue: TransactionalQueue,
  change: SalesChange & { notice: (sales: SaleNamed[]) => NoticeText },
  {
    from,
    to,
    signs,
  }: { from: readonly string[]; to: keyof typeof ANSWERED; signs: readonly string[] | null },
): Promise<void> {
  const { creatorId, founderId, reason, requestId, notice, now } = change;
  const by = { actor: founderActor(founderId), now };
  return sql.begin(async (tx) => {
    const sales = await holdSalesOf(tx, change, from);
    // The flag about a stolen card asks a founder for just this (`settlement.ts`), so it is decided too:
    // before the holds, as whoever decides about it in the queue takes them.
    if (to === 'fraud') {
      const subjects = sales.map(({ id }) => `order:${id}`);
      const confirmed = { kind: 'fraud_flag', subjects, decision: 'confirm' } as const;
      await settleQueueItems(tx, { ...confirmed, founderId, now });
    }
    // Whoever decides about the streamer in the queue takes the holds first, and then the streamer.
    for (const { id } of sales) {
      for (const held of ANSWERED[to]) {
        await releaseHold(tx, { orderId: id }, { ...by, reason: held });
      }
    }
    await tx`SELECT FROM creators WHERE id = ${creatorId} FOR NO KEY UPDATE`;
    for (const { id } of sales) {
      await refusable(tx`
        SELECT correct_attribution(${id}, ${to}, ${signs ? [...signs] : null}::text[], ${reason},
          ${founderId})
      `);
      await shareAnew(tx, id, now);
      if (to === 'credited') await followWarning(tx, id, (await saleMoney(tx, id)).state, now);
    }
    const told: SaleNamed[] = [];
    for (const { id, game, paidAt } of sales) {
      told.push({ game, paidAt, back: await moneyWentBack(tx, id) });
    }
    await tellCreator(tx, queue, {
      ...{ creatorId, notice: notice(told), requestId, now },
      key: `sales:${sales[0]?.id ?? ''}:${now.getTime()}`,
    });
  });
}

/**
 * Credits sales that earned the streamer nothing, since we took them for their own purchase or for
 * fraud, and were wrong (8.4, 28.4). They get what they would have earned, and so does whoever invited
 * them; it counts from now on, or from when the sale would have cleared. One whose money is with its
 * buyer pays nothing until that comes back, and the notice says so.
 */
export const creditSales = (
  sql: postgres.Sql,
  queue: TransactionalQueue,
  change: SalesChange & { notice: (sales: SaleNamed[]) => NoticeText },
): Promise<void> =>
  correct(sql, queue, change, { from: ['self_purchase', 'fraud'], to: 'credited', signs: null });

/**
 * Takes the commission on sales back, as on the streamer's own purchases (8.3, 8.6): it goes to the
 * publisher, the inviter's share to the platform, and a boost back where it came from. What was paid
 * out already comes off the streamer's next payout; what the inviter was paid, the company bears. The
 * buyer's game and money stay as they are.
 */
export const takeSalesBack = (
  sql: postgres.Sql,
  queue: TransactionalQueue,
  { why, ...change }: SalesChange & { why: NoSale; notice: (sales: SaleNamed[]) => NoticeText },
): Promise<void> =>
  correct(sql, queue, change, {
    from: ['credited'],
    ...(why === 'own_purchase'
      ? { to: 'self_purchase', signs: ['founder'] }
      : { to: 'fraud', signs: [why] }),
  });

/**
 * Holds what everybody earns on these sales while a founder looks into them (27.2), and leaves a flag
 * on the streamer in the queue, so that the review ends (27.12). The streamer sees the hold and why on
 * their dashboard; there is no email, since their payouts go on (27.3).
 */
export function holdSales(sql: postgres.Sql, change: SalesChange): Promise<void> {
  const { creatorId, founderId, reason, now } = change;
  const actor = founderActor(founderId);
  return sql.begin(async (tx) => {
    const sales = await holdSalesOf(tx, change, ['credited']);
    // The flag before the holds, as whoever decides about it takes them.
    await openQueueItem(tx, {
      ...{ kind: 'fraud_flag', subject: `creator:${creatorId}`, now },
      evidence: {
        summary: 'A founder holds sales of this streamer to look into them',
        facts: [{ label: 'Why', value: { text: reason } }],
      },
    });
    for (const { id } of sales) {
      await placeHold(tx, { orderId: id }, { reason: 'fraud_review', actor, now });
    }
    await writeAudit(tx, changed(change, 'sale.hold', sales), now);
  });
}

/**
 * Lets go of sales that a founder held: nothing was wrong with them (27.4). One whose card was probably
 * stolen waits for that all the same, until a founder decides the flag about it. If they had confirmed that
 * one, and were wrong, they say so here: it goes on record as a flag that was released.
 */
export function releaseSales(sql: postgres.Sql, change: SalesChange): Promise<void> {
  const { founderId, now } = change;
  const hold = { reason: 'fraud_review', actor: founderActor(founderId), now } as const;
  return sql.begin(async (tx) => {
    const sales = await holdSalesOf(tx, change, ['credited']);
    for (const { id } of sales) {
      if (await releaseHold(tx, { orderId: id }, hold)) continue;
      const [card] = await tx`
        SELECT 1 FROM orders o WHERE o.id = ${id} AND ${orderIsHeldFor(tx, 'stolen_card')}
      `;
      if (!card) throw new AccountChangeError('changed');
      const flag = { kind: 'fraud_flag', subject: `order:${id}` } as const;
      const evidence = { summary: 'What we had confirmed about its card was wrong', facts: [] };
      const { opened } = await openQueueItem(tx, { ...flag, evidence, now });
      if (!opened) {
        throw new CorrectionRefused(
          `${sales.length === 1 ? 'This sale' : 'One of these sales'} has a flag of its own in the queue, since its card was reported stolen. Release it there${sales.length === 1 ? '' : ', and the others here'}.`,
        );
      }
      const release = { kind: flag.kind, subjects: [flag.subject], decision: 'release' } as const;
      await settleQueueItems(tx, { ...release, founderId, now });
    }
    await writeAudit(tx, changed(change, 'sale.release', sales), now);
  });
}

const changed = (
  { creatorId, founderId, reason }: SalesChange,
  action: string,
  sales: readonly HeldSale[],
) => ({
  ...{ actor: founderActor(founderId), action, entity: `creator:${creatorId}`, reason },
  after: { orders: sales.map(({ id }) => id) },
});
