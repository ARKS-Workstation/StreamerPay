import type postgres from 'postgres';

import { blockAddress } from './provider-events';
import {
  savePreferencesWithin,
  unsubscribeWithin,
  type EmailPreferences,
  type SuppressionReason,
} from './suppressions';

/**
 * Who asked us to stop, or cannot be written to, for the list that the worker keeps beside the
 * backups, and stopping our emails to them again in a database that was restored from a time before
 * that (policy 20.3, 20.5).
 */
export interface StopOnRecord {
  /**
   * Of the entry: the number of the row and its reason, or a hash of the address and the switches.
   * Never the address.
   */
  name: string;
  at: Date;
  /** The simplified address, as the do-not-email list has it. */
  address: string;
  /** Why nothing, or nothing but what they ask for, goes there; null for the switches alone. */
  reason: SuppressionReason | null;
  /** Which kinds of email they turned off, or on, when they last chose. */
  choices: EmailPreferences | null;
}

/**
 * The stops and choices from `since` on, each as it stands, and the numbers of the blocks that were
 * lifted since then: the name of an entry about one begins with it.
 */
export async function stopsOnRecord(
  sql: postgres.Sql,
  since: Date,
): Promise<{ stops: StopOnRecord[]; lifted: string[] }> {
  const blocks = await sql<
    { name: string; at: Date; address: string; reason: SuppressionReason }[]
  >`
    SELECT id || '-' || reason AS name, created_at AS at, email_normalized AS address, reason
    FROM suppressions WHERE created_at >= ${since} ORDER BY created_at, id
  `;
  const chosen = await sql<({ name: string; at: Date; address: string } & EmailPreferences)[]>`
    SELECT left(encode(sha256(convert_to(email_normalized, 'UTF8')), 'hex'), 32) || '-' ||
             concat_ws('', coalesce(lead_mail::int::text, 'x'), coalesce(nudges::int::text, 'x'),
                       coalesce(recaps::int::text, 'x')) AS name,
           updated_at AS at, email_normalized AS address, lead_mail, nudges, recaps
    FROM email_preferences WHERE updated_at >= ${since} ORDER BY updated_at, email_normalized
  `;
  const lifted = await sql<{ id: string }[]>`
    SELECT split_part(entity, ':', 2) AS id FROM audit_log
    WHERE action = 'email.unblock' AND entity LIKE 'suppression:%' AND at >= ${since}
  `;
  return {
    stops: [
      ...blocks.map((block) => ({ ...block, choices: null })),
      ...chosen.map(({ name, at, address, ...choices }) => ({
        ...{ name, at, address, reason: null, choices },
      })),
    ],
    lifted: lifted.map(({ id }) => id),
  };
}

/**
 * Puts these back where the database does not know them, the oldest first, and says how many that
 * were. A block that it has already is never weakened, and a choice that it has from later stays.
 */
export async function stopAgain(
  sql: postgres.Sql,
  stops: readonly StopOnRecord[],
): Promise<number> {
  let changed = 0;
  for (const stop of [...stops].sort((a, b) => a.at.getTime() - b.at.getTime())) {
    if (await sql.begin((tx) => putBack(tx, stop))) changed += 1;
  }
  return changed;
}

async function putBack(
  tx: postgres.TransactionSql,
  { address, at, reason, choices }: StopOnRecord,
): Promise<boolean> {
  if (reason !== null) {
    if (reason !== 'unsubscribe') {
      return blockAddress(tx, { address, reason, source: 'restored', now: at });
    }
    const known = await tx`SELECT FROM suppressions WHERE email_normalized = ${address}`;
    if (known.count > 0) return false;
    return unsubscribeWithin(tx, address, { source: 'restored', now: at, askedAt: null });
  }
  const [known] = await tx<{ at: Date }[]>`
    SELECT updated_at AS at FROM email_preferences WHERE email_normalized = ${address} FOR UPDATE
  `;
  if (known && known.at >= at) return false;
  const { lead_mail, nudges, recaps } = choices ?? {};
  await savePreferencesWithin(
    ...([tx, address] as const),
    {
      ...(typeof lead_mail === 'boolean' ? { lead_mail } : {}),
      ...(typeof nudges === 'boolean' ? { nudges } : {}),
      ...(typeof recaps === 'boolean' ? { recaps } : {}),
    },
    at,
  );
  return true;
}
