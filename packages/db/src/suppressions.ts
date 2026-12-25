import { normalizeEmail, PREFERENCE_CATEGORIES, type PreferenceCategory } from '@sp/domain';
import type postgres from 'postgres';

import { accountKeys } from './accounts';
import { kindsUnder, recordReaction } from './reactions';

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
  /**
   * What a message is about: the notify-me sign-up, and `onLaunchList` then asks about this one
   * only, or the streamer it is for, whose account may have been closed since it was queued.
   */
  about: { signupId?: string | null; creatorId?: string | null } = {},
): Promise<{
  suppression: SuppressionReason | null;
  preferences: EmailPreferences;
  /**
   * The address is a creator's whose pause (`creators.paused_until`, T32) is not over. A closed
   * account counts as paused for good: nothing goes to it that we start ourselves.
   */
  paused: boolean;
  /**
   * When they last unsubscribed. The suppression keeps the first time; every one after it turns
   * the switches off again.
   */
  unsubscribedAt: Date | null;
  /** The address has a notify-me sign-up that is confirmed and not unsubscribed (9.5). */
  onLaunchList: boolean;
}> {
  let keys: [written: string, simplified: string];
  try {
    keys = accountKeys(email);
  } catch {
    return {
      suppression: 'manual',
      preferences: NO_CHOICES,
      paused: false,
      unsubscribedAt: null,
      onLaunchList: false,
    };
  }
  const [row] = await sql<
    {
      reason: SuppressionReason | null;
      lead_mail: boolean | null;
      nudges: boolean | null;
      recaps: boolean | null;
      paused: boolean;
      unsubscribed_at: Date | null;
      onLaunchList: boolean;
    }[]
  >`
    SELECT s.reason, p.lead_mail, p.nudges, p.recaps,
           CASE WHEN s.reason = 'unsubscribe' THEN greatest(
             s.created_at,
             CASE WHEN NOT (p.lead_mail OR p.nudges OR p.recaps) THEN p.updated_at END
           ) END AS unsubscribed_at,
           EXISTS (
             SELECT 1 FROM users u JOIN creators c ON c.user_id = u.id
             WHERE u.email_normalized = ANY (${keys}) AND u.deleted_at IS NULL
               AND c.paused_until > ${now}
           ) OR EXISTS (
             SELECT 1 FROM creators c
             WHERE c.id = ${about.creatorId ?? null}::uuid AND c.status = 'closed'
           ) AS paused,
           EXISTS (
             SELECT 1 FROM notify_signups n
             WHERE n.email_normalized = a.email_normalized AND n.confirmed_at IS NOT NULL
               AND n.unsubscribed_at IS NULL AND n.id = coalesce(${about.signupId ?? null}::uuid, n.id)
           ) AS "onLaunchList"
    FROM (SELECT ${keys[1]}::text AS email_normalized) a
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
    unsubscribedAt: row?.unsubscribed_at ?? null,
    onLaunchList: row?.onLaunchList ?? false,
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
 * Takes an address off every notify-me list it is on, or puts it back: the lists' one record of
 * who still wants the launch email (9.5). Confirming a sign-up later puts it back on that list.
 */
async function markNotifySignups(
  tx: postgres.TransactionSql,
  normalized: string,
  wanted: boolean,
  now: Date,
): Promise<{ count: number }> {
  if (wanted) {
    return tx`
      UPDATE notify_signups SET unsubscribed_at = NULL
      WHERE email_normalized = ${normalized} AND unsubscribed_at IS NOT NULL
    `;
  }
  return tx`
    UPDATE notify_signups SET unsubscribed_at = ${now}
    WHERE email_normalized = ${normalized} AND confirmed_at IS NOT NULL AND unsubscribed_at IS NULL
  `;
}

/**
 * Unsubscribes an address from every kind of mail with a switch (plan 3.7, 11.2, AT-42), in one
 * transaction: a suppression (`unsubscribe`, kept if a stricter one is there), every switch off,
 * the lead's sequence stopped, and off the notify-me lists. Receipts and payout notices still go
 * (`sendPolicy`). Doing it twice changes nothing more.
 */
export async function unsubscribeAddress(
  sql: postgres.Sql,
  email: string,
  input: { source: string; now: Date },
): Promise<void> {
  await sql.begin((tx) => unsubscribeWithin(tx, email, input));
}

/** An unsubscribe, and who or what it came through. */
export interface Unsubscribe {
  source: string;
  now: Date;
  /**
   * When they asked for it, if that was not now: it counts against the last email that they had
   * had by then (11.6). Null when no email of ours made them ask.
   */
  askedAt?: Date | null;
}

/**
 * `unsubscribeAddress` as part of the caller's transaction. False when all of it was off already,
 * also if somebody else turned it off a moment ago.
 */
export async function unsubscribeWithin(
  tx: postgres.TransactionSql,
  email: string,
  input: Unsubscribe,
): Promise<boolean> {
  const normalized = normalizeEmail(email);
  const changes = [
    await tx`
      INSERT INTO suppressions (email_normalized, reason, source, created_at)
      VALUES (${normalized}, 'unsubscribe', ${input.source}, ${input.now})
      ON CONFLICT (email_normalized) DO NOTHING
    `,
    await tx`
      INSERT INTO email_preferences AS p (email_normalized, lead_mail, nudges, recaps, updated_at)
      VALUES (${normalized}, false, false, false, ${input.now})
      ON CONFLICT (email_normalized) DO UPDATE
      SET lead_mail = false, nudges = false, recaps = false, updated_at = excluded.updated_at
      WHERE (p.lead_mail, p.nudges, p.recaps) IS DISTINCT FROM (false, false, false)
    `,
    await tx`
      UPDATE leads SET status = 'unsubscribed'
      WHERE email_normalized = ${normalized} AND status IN ('imported', 'in_sequence', 'engaged')
    `,
    await markNotifySignups(tx, normalized, false, input.now),
  ];
  // Asked again, it says the same but later: the time of a choice is the last time they made it.
  await tx`
    UPDATE email_preferences SET updated_at = ${input.now} WHERE email_normalized = ${normalized}
  `;
  const { now, askedAt = now } = input;
  if (askedAt) {
    // A mail server's clock may be ahead of ours.
    const at = askedAt < now ? askedAt : now;
    await recordReaction(tx, { email }, 'unsubscribed', { at });
  }
  return changes.some(({ count }) => count > 0);
}

/**
 * Saves the switches somebody changed, on the preferences page or in their dashboard; true turns a
 * kind back on, and the switches not named stay as they are. "News and invitations" takes the
 * address off its notify-me lists or puts it back; the other switches leave those alone. Turning a
 * kind off counts against the last email of that kind (11.6).
 */
export async function saveEmailPreferences(
  sql: postgres.Sql,
  email: string,
  changed: Partial<Record<PreferenceCategory, boolean>>,
  now: Date,
): Promise<void> {
  await sql.begin(async (tx) => {
    await savePreferencesWithin(tx, email, changed, now);
    for (const category of PREFERENCE_CATEGORIES) {
      if (changed[category] !== false) continue;
      const kinds = kindsUnder(category);
      await recordReaction(tx, { email }, 'unsubscribed', { at: now, kinds });
    }
  });
}

/** The switches alone, as part of the caller's transaction. */
export async function savePreferencesWithin(
  tx: postgres.TransactionSql,
  email: string,
  changed: Partial<Record<PreferenceCategory, boolean>>,
  now: Date,
): Promise<void> {
  const normalized = normalizeEmail(email);
  const columns = { ...changed, updated_at: now };
  await tx`
    INSERT INTO email_preferences ${tx({ email_normalized: normalized, ...columns })}
    ON CONFLICT (email_normalized) DO UPDATE SET ${tx(columns)}
  `;
  if (changed.lead_mail !== undefined) {
    await markNotifySignups(tx, normalized, changed.lead_mail, now);
  }
}
