import type { PayoutProgress } from '@sp/domain';
import type postgres from 'postgres';

import { isShare, lineStates } from './balances';
import { payoutProgress } from './payout-progress';
import { shownBalances } from './shown-money';

/**
 * What we tell a streamer of their money by email (plan 11.4, 12.7): that their first sale has
 * cleared, and that we need their bank details once there is money and nowhere to send it. Each is
 * told once, by the money that their dashboard shows them at that moment.
 */

type Sql = postgres.Sql | postgres.TransactionSql;

const DAY = 86_400_000;

/** The emails, by `messages.template_id`. */
export const FIRST_SALE_CLEARED_TEMPLATE_ID = 'money.first_sale_cleared';
export const BANK_DETAILS_TEMPLATE_ID = 'money.bank_details';

/** One of each for every streamer, ever. */
export const firstSaleClearedKey = (creatorId: string): string => `first_sale_cleared:${creatorId}`;
export const bankDetailsKey = (creatorId: string): string => `bank_details:${creatorId}`;

/** After so many days it is no news any more, as when nothing went out for a while. */
const NEWS_DAYS = 3;

/** A streamer who may have to be told something, and since when. */
export interface ToTell {
  creatorId: string;
  since: Date;
}

/** Whose first sale has cleared lately, and who has not been told. */
export async function untoldFirstSales(sql: Sql, now: Date): Promise<ToTell[]> {
  const rows = await sql<ToTell[]>`
    SELECT c.id AS "creatorId", f.occurred_at AS since
    FROM funnel_events f JOIN creators c ON c.id = f.subject_id
    WHERE f.event = 'creator.first_sale_cleared' AND f.occurred_at <= ${now}
      AND f.occurred_at > ${new Date(now.getTime() - NEWS_DAYS * DAY)}
      AND c.status IN ('active', 'paused') AND NOT EXISTS (
        SELECT FROM messages m WHERE m.idempotency_key = ${firstSaleClearedKey('')} || c.id
      )
    ORDER BY f.occurred_at, c.id
  `;
  return [...rows];
}

/**
 * Who has been credited with something, never told us where to send it, and was not asked yet. Not all
 * of them can see it already: before anybody is asked, `moneyToNowhere` says whether they do.
 */
export async function withoutBankDetails(sql: Sql): Promise<ToTell[]> {
  const rows = await sql<ToTell[]>`
    SELECT c.id AS "creatorId", min(e.created_at) AS since
    FROM creators c
    JOIN ledger_entries e ON e.account_type = 'creator' AND e.account_id = c.id
    WHERE c.status IN ('active', 'paused')
      AND NOT EXISTS (SELECT FROM payout_profiles p WHERE p.creator_id = c.id)
      AND NOT EXISTS (
        SELECT FROM messages m WHERE m.idempotency_key = ${bankDetailsKey('')} || c.id
      )
    GROUP BY c.id ORDER BY since, c.id
  `;
  return [...rows];
}

/** The first sale of a streamer's that is theirs for good, line by line. */
export interface FirstClearedSale {
  /** What its game is called. */
  game: string;
  commissionCents: bigint;
  /** What the launch boost added; nothing without one. */
  boostCents: bigint;
  /** Both together, as the ledger has it. */
  cents: bigint;
}

/**
 * The first sale of theirs that has cleared and brings them something: one that was taken back since
 * leaves its place to the next. Null when there is none, and while nothing but a held one is left.
 */
export async function firstClearedSale(
  sql: Sql,
  { creatorId, now }: { creatorId: string; now: Date },
): Promise<FirstClearedSale | null> {
  const { lines } = await lineStates(sql, creatorId, now);
  const [sale] = await sql<{ game: string; commission: string; boost: string; cents: string }[]>`
    WITH ${lines}
    SELECT g.title AS game,
      coalesce(sum(l.amount_cents) FILTER (WHERE l.line = 'commission'), 0)::text AS commission,
      coalesce(sum(l.amount_cents) FILTER (WHERE l.line = 'boost'), 0)::text AS boost,
      sum(l.amount_cents)::text AS cents
    FROM line_states l JOIN orders o ON o.id = l.order_id JOIN games g ON g.id = o.game_id
    WHERE o.cleared_at <= ${now} AND NOT ${isShare(sql, 'l')}
    GROUP BY o.id, g.id
    HAVING sum(l.amount_cents) > 0 AND bool_and(l.state NOT IN ('held', 'pending'))
    ORDER BY o.cleared_at, o.id LIMIT 1
  `;
  return sale
    ? {
        game: sale.game,
        commissionCents: BigInt(sale.commission),
        boostCents: BigInt(sale.boost),
        cents: BigInt(sale.cents),
      }
    : null;
}

/**
 * How far a streamer is to a payout that we could not send them; null once we have bank details of
 * theirs, and while they can see no money. A share that they do not see yet (Creator Terms 36.18)
 * must not show by this email either.
 */
export async function moneyToNowhere(
  sql: Sql,
  { creatorId, now }: { creatorId: string; now: Date },
): Promise<PayoutProgress | null> {
  const shown = await shownBalances(sql, creatorId, now);
  const progress = await payoutProgress(sql, { creatorId, now, shown });
  if (progress.payTo !== 'nowhere') return null;
  return progress.clearedCents + progress.pendingCents > 0n ? progress : null;
}
