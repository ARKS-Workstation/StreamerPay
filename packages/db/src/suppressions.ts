import { normalizeEmail } from '@sp/domain';
import type postgres from 'postgres';

/** Why an address gets no mail (0010): set by bounces, complaints, unsubscribes and founders. */
export type SuppressionReason = 'unsubscribe' | 'bounce' | 'complaint' | 'manual';

/**
 * Why an address is suppressed, or null. Matches on the normalized address, so a plus-tag or
 * Gmail dots do not get around a suppression. An address that is not an address is reported as
 * suppressed ('manual'), so nothing is ever sent to it.
 */
export async function suppressionReason(
  sql: postgres.Sql | postgres.TransactionSql,
  email: string,
): Promise<SuppressionReason | null> {
  let normalized: string;
  try {
    normalized = normalizeEmail(email);
  } catch {
    return 'manual';
  }
  const [row] = await sql<{ reason: SuppressionReason }[]>`
    SELECT reason FROM suppressions WHERE email_normalized = ${normalized}
  `;
  return row?.reason ?? null;
}
