import {
  canonicalEmail,
  isEmailSyntaxOk,
  normalizeEmail,
  PREFERENCE_CATEGORIES,
  sendPolicy,
  switchIsOn,
} from '@sp/domain';
import type postgres from 'postgres';

import { writeAudit } from './audit';
import type { FounderChange } from './free-copies';
import { stopWriting } from './reply-record';
import { recipientState, type SuppressionReason } from './suppressions';

/** What is wrong with what a founder typed: the address, or the reason. */
export class StopEmailsError extends Error {
  constructor(
    readonly code: 'email' | 'reason',
    message: string,
  ) {
    super(message);
    this.name = 'StopEmailsError';
  }
}

/** What became of an address when a founder stopped the emails to it. */
export interface StoppedEmails {
  email: string;
  /** How we know the address; null when we do not, as when it is mistyped. */
  who: 'creator' | 'lead' | 'user' | 'notify_signup' | null;
  /** Why it is stopped. After anything but an unsubscribe nothing goes at all, not even receipts. */
  because: SuppressionReason;
  /** False when all of it had been stopped before. */
  changed: boolean;
  /** How many other addresses of the same person had to be stopped with it. */
  others: number;
}

/** How we know an address: what says most about the person comes first. */
async function whose(
  tx: postgres.TransactionSql,
  normalized: string,
): Promise<{ who: NonNullable<StoppedEmails['who']>; id: string } | null> {
  const [row] = await tx<{ who: NonNullable<StoppedEmails['who']>; id: string }[]>`
    SELECT who, id FROM (
      SELECT 1 AS place, 'creator' AS who, c.id
      FROM creators c JOIN users u ON u.id = c.user_id
      WHERE u.email_normalized = ${normalized} AND u.deleted_at IS NULL
      UNION ALL
      SELECT 2, 'lead', id FROM leads WHERE email_normalized = ${normalized}
      UNION ALL
      SELECT 3, 'user', id FROM users
      WHERE email_normalized = ${normalized} AND deleted_at IS NULL
      UNION ALL
      SELECT 4, 'notify_signup', id FROM notify_signups WHERE email_normalized = ${normalized}
    ) known
    ORDER BY place, id LIMIT 1
  `;
  return row ?? null;
}

/**
 * What a founder typed about somebody's emails: the address as we write to it, once both it and the
 * reason can be used. The audit log is kept for good, so it says who by their ID and never by
 * their address.
 */
export function readAddress(address: string, reason: string): string {
  if (!isEmailSyntaxOk(address.trim())) {
    throw new StopEmailsError('email', 'That is not an email address.');
  }
  if (/\S@\S+\.\S/.test(reason)) {
    throw new StopEmailsError(
      'reason',
      'Leave the address out of the reason: the audit log is kept for good.',
    );
  }
  return canonicalEmail(address);
}

/**
 * Stops emails to an address for somebody who asked a founder instead of pressing Unsubscribe
 * (plan 3.7, 11.1). It does what an unsubscribe does, and like a reply that says "stop" it covers
 * the person's other addresses with us (`stopWriting`). It works for an address nobody here has,
 * too. Once more changes nothing, and is not logged.
 */
export async function stopEmails(
  sql: postgres.Sql,
  address: string,
  { founderId, reason, now }: FounderChange,
): Promise<StoppedEmails> {
  const email = readAddress(address, reason);
  const normalized = normalizeEmail(email);
  const actor = `founder:${founderId}`;
  return sql.begin(async (tx) => {
    const mail = async () => {
      const state = await recipientState(tx, email, now);
      const on: string[] = PREFERENCE_CATEGORIES.filter((name) => switchIsOn(name, state));
      // The launch email goes by its own list, whatever the switches say.
      if (sendPolicy('launch', state).send) on.push('launch');
      return { stopped: state.suppression, on };
    };
    const before = await mail();
    const stopped = await stopWriting(tx, [email], { source: actor, now });
    const after = await mail();
    const known = await whose(tx, normalized);
    const others = stopped.filter((one) => one !== normalized).length;
    const changed = stopped.length > 0;
    if (changed) {
      const entity = known ? `${known.who}:${known.id}` : 'address:unknown';
      const entry = { actor, action: 'email.stop', entity, before, after: { ...after, others } };
      await writeAudit(tx, { ...entry, reason }, now);
    }
    return {
      email,
      who: known?.who ?? null,
      because: after.stopped ?? 'unsubscribe',
      changed,
      others,
    };
  });
}
