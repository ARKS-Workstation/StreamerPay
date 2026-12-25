import type postgres from 'postgres';

/**
 * What a streamer last saw of their money on the dashboard (design 6.2): a figure that has risen
 * since then counts up. It is kept with their account and not in their browser (Cookie Notice 4.1,
 * 4.2; decision R5), in `dashboard_settings` (0250), which goes when they close it. No amount is ever
 * worked out from it: what they have is in `shown-money.ts`.
 */

type Sql = postgres.Sql | postgres.TransactionSql;

/** Null for each part that they have not seen. */
export interface SeenMoney {
  clearedCents: bigint | null;
  pendingCents: bigint | null;
  reservedCents: bigint | null;
  /** The payout bar, in whole percents of what a payout takes: cleared, and that with pending. */
  bar: { cleared: number; total: number } | null;
}

export async function seenMoney(sql: Sql, creatorId: string): Promise<SeenMoney> {
  const [row] = await sql<
    {
      cleared: string | null;
      pending: string | null;
      reserved: string | null;
      bar: SeenMoney['bar'];
    }[]
  >`
    SELECT seen_cleared_cents::text AS cleared, seen_pending_cents::text AS pending,
           seen_reserved_cents::text AS reserved,
           CASE WHEN seen_bar_total IS NOT NULL THEN
             jsonb_build_object('cleared', seen_bar_cleared, 'total', seen_bar_total)
           END AS bar
    FROM dashboard_settings WHERE creator_id = ${creatorId}
  `;
  const cents = (digits: string | null = null) => (digits === null ? null : BigInt(digits));
  return {
    clearedCents: cents(row?.cleared),
    pendingCents: cents(row?.pending),
    reservedCents: cents(row?.reserved),
    bar: row?.bar ?? null,
  };
}

/** Puts down what was on their screen. A part that was not stays as they saw it before. */
export async function saveSeenMoney(
  sql: Sql,
  creatorId: string,
  { clearedCents, pendingCents, reservedCents, bar }: SeenMoney,
): Promise<void> {
  const digits = (cents: bigint | null) => cents?.toString() ?? null;
  await sql`
    INSERT INTO dashboard_settings AS s (creator_id, seen_cleared_cents, seen_pending_cents,
                                         seen_reserved_cents, seen_bar_cleared, seen_bar_total)
    VALUES (${creatorId}, ${digits(clearedCents)}, ${digits(pendingCents)},
            ${digits(reservedCents)}, ${bar?.cleared ?? null}, ${bar?.total ?? null})
    ON CONFLICT (creator_id) DO UPDATE SET
      seen_cleared_cents = coalesce(excluded.seen_cleared_cents, s.seen_cleared_cents),
      seen_pending_cents = coalesce(excluded.seen_pending_cents, s.seen_pending_cents),
      seen_reserved_cents = coalesce(excluded.seen_reserved_cents, s.seen_reserved_cents),
      seen_bar_cleared = coalesce(excluded.seen_bar_cleared, s.seen_bar_cleared),
      seen_bar_total = coalesce(excluded.seen_bar_total, s.seen_bar_total)
  `;
}
