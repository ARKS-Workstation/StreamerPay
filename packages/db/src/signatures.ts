import type postgres from 'postgres';

/** The first name that a founder last signed an email with, or approved one under; else empty. */
export async function lastSignature(
  sql: postgres.Sql | postgres.TransactionSql,
  founderId: string,
): Promise<string> {
  const [row] = await sql<{ signature: string }[]>`
    SELECT signature FROM (
      SELECT signature, created_at AS at FROM reply_answers WHERE sent_by = ${founderId}
      UNION ALL
      SELECT signature, created_at FROM support_messages WHERE sent_by = ${founderId}
      UNION ALL
      SELECT signature, approved_at FROM message_variants
      WHERE approved_by = ${founderId} AND signature IS NOT NULL
    ) signed ORDER BY at DESC LIMIT 1
  `;
  return row?.signature ?? '';
}
