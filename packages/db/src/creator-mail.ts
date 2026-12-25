import { pauseEnd, type PreferenceCategory } from '@sp/domain';
import type postgres from 'postgres';

import { AccountChangeError, changeAccount, type AccountChange } from './account-change';
import { PAUSED_KINDS, recordReaction } from './reactions';
import {
  recipientState,
  saveEmailPreferences,
  type EmailPreferences,
  type SuppressionReason,
} from './suppressions';

/** What a creator's Settings show about our emails to them (plan 9.4, T32; design 7.3). */
export interface CreatorMail {
  email: string;
  suppression: SuppressionReason | null;
  preferences: EmailPreferences;
  /** When the pause they asked for ends; null without one, or when it is over. */
  pausedUntil: Date | null;
}

export async function creatorMail(
  sql: postgres.Sql | postgres.TransactionSql,
  creatorId: string,
  now: Date,
): Promise<CreatorMail> {
  const [row] = await sql<{ email: string; pausedUntil: Date | null }[]>`
    SELECT u.email, c.paused_until AS "pausedUntil"
    FROM creators c JOIN users u ON u.id = c.user_id
    WHERE c.id = ${creatorId}
  `;
  if (!row) throw new Error('no such creator');
  const { suppression, preferences } = await recipientState(sql, row.email, now);
  const pausedUntil = row.pausedUntil && row.pausedUntil > now ? row.pausedUntil : null;
  return { email: row.email, suppression, preferences, pausedUntil };
}

/**
 * Turns one kind of email to a creator on or off, as the page behind the unsubscribe link does;
 * the other kinds stay as they are.
 */
export async function saveCreatorMailChoice(
  sql: postgres.Sql,
  creatorId: string,
  category: PreferenceCategory,
  on: boolean,
  now: Date,
): Promise<void> {
  const [creator] = await sql<{ email: string }[]>`
    SELECT u.email FROM creators c JOIN users u ON u.id = c.user_id WHERE c.id = ${creatorId}
  `;
  if (!creator) throw new Error('no such creator');
  await saveEmailPreferences(sql, creator.email, { [category]: on }, now);
}

/** Says that a pause of a creator's emails began, and whether they or a founder began it. */
const pauseBegan = (
  tx: postgres.TransactionSql,
  creatorId: string,
  source: 'dashboard' | 'console',
  now: Date,
) => tx`
  INSERT INTO funnel_events (subject_id, event, occurred_at, source)
  VALUES (${creatorId}, 'creator.paused', ${now}, ${source})
`;

/**
 * Pauses our emails to a creator for 30 days from `now` (T32), or ends their pause. What is
 * queued meanwhile is cancelled when its turn comes (`sendPolicy`). A pause that begins is an
 * event of its own, `creator.paused`, and counts against the variant that led to it (11.6).
 */
export async function pauseCreatorMail(
  sql: postgres.Sql,
  creatorId: string,
  paused: boolean,
  now: Date,
): Promise<void> {
  await sql.begin(async (tx) => {
    const [before] = await tx<{ paused: boolean }[]>`
      SELECT coalesce(paused_until > ${now}, false) AS paused
      FROM creators WHERE id = ${creatorId} FOR UPDATE
    `;
    if (!before) throw new Error('no such creator');
    await tx`
      UPDATE creators SET paused_until = ${paused ? pauseEnd(now) : null} WHERE id = ${creatorId}
    `;
    if (paused && !before.paused) {
      await pauseBegan(tx, creatorId, 'dashboard', now);
      await recordReaction(tx, { creatorId }, 'paused', { at: now, kinds: PAUSED_KINDS });
    }
  });
}

/**
 * The same for a founder whom a streamer asked for it (plan 14.2), with its line in the log. It is
 * nothing that their last email led to, so no variant answers for it; what they wrote back does.
 * A second press changes nothing, and never makes a pause longer. Returns when it ends.
 */
export function pauseForCreator(
  sql: postgres.Sql,
  change: Omit<AccountChange, 'requestId'> & { paused: boolean },
): Promise<Date | null> {
  const { creatorId, paused, now } = change;
  const action = paused ? 'creator.mail_pause' : 'creator.mail_resume';
  return changeAccount(sql, change, action, async (tx, status) => {
    if (status === 'closed') throw new AccountChangeError('closed');
    const [row] = await tx<{ until: Date | null }[]>`
      SELECT paused_until AS until FROM creators WHERE id = ${creatorId}
    `;
    const before = row?.until && row.until > now ? row.until : null;
    if (paused === (before !== null)) {
      return { before: null, after: null, result: before, unchanged: true };
    }
    const until = paused ? pauseEnd(now) : null;
    await tx`UPDATE creators SET paused_until = ${until} WHERE id = ${creatorId}`;
    if (paused) await pauseBegan(tx, creatorId, 'console', now);
    const said = (end: Date | null) => ({ pausedUntil: end?.toISOString() ?? null });
    return { before: said(before), after: said(until), result: until };
  });
}
