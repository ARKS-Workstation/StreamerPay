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

/** An address's choices (0024): null is the default, on. */
export interface EmailPreferences {
  lead_mail: boolean | null;
  nudges: boolean | null;
  recaps: boolean | null;
}

const NO_CHOICES: EmailPreferences = { lead_mail: null, nudges: null, recaps: null };

/** What the send policy needs about an address (`sendPolicy` in @sp/domain). */
export async function recipientState(
  sql: postgres.Sql | postgres.TransactionSql,
  email: string,
  now: Date = new Date(),
): Promise<{
  suppression: SuppressionReason | null;
  preferences: EmailPreferences;
  /** The address is a creator's whose pause (`creators.paused_until`, T32) is not over. */
  paused: boolean;
}> {
  let normalized: string;
  try {
    normalized = normalizeEmail(email);
  } catch {
    return { suppression: 'manual', preferences: NO_CHOICES, paused: false };
  }
  const [row] = await sql<
    {
      reason: SuppressionReason | null;
      lead_mail: boolean | null;
      nudges: boolean | null;
      recaps: boolean | null;
      paused: boolean;
    }[]
  >`
    SELECT s.reason, p.lead_mail, p.nudges, p.recaps,
           EXISTS (
             SELECT 1 FROM users u JOIN creators c ON c.user_id = u.id
             WHERE u.email_normalized = a.email_normalized AND u.deleted_at IS NULL
               AND c.paused_until > ${now}
           ) AS paused
    FROM (SELECT ${normalized}::text AS email_normalized) a
    LEFT JOIN suppressions s USING (email_normalized)
    LEFT JOIN email_preferences p USING (email_normalized)
  `;
  return {
    suppression: row?.reason ?? null,
    preferences: {
      lead_mail: row?.lead_mail ?? null,
      nudges: row?.nudges ?? null,
      recaps: row?.recaps ?? null,
    },
    paused: row?.paused ?? false,
  };
}

/** An address's stored choices, or the defaults. */
export async function emailPreferences(
  sql: postgres.Sql,
  email: string,
): Promise<EmailPreferences> {
  return (await recipientState(sql, email)).preferences;
}

/**
 * Unsubscribes an address from every kind of mail with a switch (plan 3.7, 11.2, AT-42), in one
 * transaction: a suppression (`unsubscribe`, kept if a stricter one is there), every switch off,
 * and the lead's sequence stopped. Receipts and payout notices still go (`sendPolicy`). Doing it
 * twice changes nothing more.
 */
export async function unsubscribeAddress(
  sql: postgres.Sql,
  email: string,
  input: { source: string; now: Date },
): Promise<void> {
  await sql.begin((tx) => unsubscribeWithin(tx, email, input));
}

/** `unsubscribeAddress` as part of the caller's transaction. */
export async function unsubscribeWithin(
  tx: postgres.TransactionSql,
  email: string,
  input: { source: string; now: Date },
): Promise<void> {
  const normalized = normalizeEmail(email);
  await tx`
    INSERT INTO suppressions (email_normalized, reason, source, created_at)
    VALUES (${normalized}, 'unsubscribe', ${input.source}, ${input.now})
    ON CONFLICT (email_normalized) DO NOTHING
  `;
  await tx`
    INSERT INTO email_preferences (email_normalized, lead_mail, nudges, recaps, updated_at)
    VALUES (${normalized}, false, false, false, ${input.now})
    ON CONFLICT (email_normalized) DO UPDATE
    SET lead_mail = false, nudges = false, recaps = false, updated_at = excluded.updated_at
  `;
  await tx`
    UPDATE leads SET status = 'unsubscribed'
    WHERE email_normalized = ${normalized} AND status IN ('imported', 'in_sequence', 'engaged')
  `;
}

/** Saves an address's switches from the preferences page; true turns a kind back on. */
export async function saveEmailPreferences(
  sql: postgres.Sql,
  email: string,
  choices: { lead_mail: boolean; nudges: boolean; recaps: boolean },
  now: Date,
): Promise<void> {
  const normalized = normalizeEmail(email);
  await sql`
    INSERT INTO email_preferences (email_normalized, lead_mail, nudges, recaps, updated_at)
    VALUES (${normalized}, ${choices.lead_mail}, ${choices.nudges}, ${choices.recaps}, ${now})
    ON CONFLICT (email_normalized) DO UPDATE
    SET lead_mail = excluded.lead_mail, nudges = excluded.nudges, recaps = excluded.recaps,
        updated_at = excluded.updated_at
  `;
}
