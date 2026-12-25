import { normalizeEmail } from '@sp/domain';
import type postgres from 'postgres';

import { writeAudit } from './audit';
import { openQueueItem } from './founder-queue';
import type { FounderChange } from './free-copies';
import { readAddress } from './stop-emails';
import { unsubscribeWithin, type SuppressionReason } from './suppressions';

/**
 * Mail to an address that was stopped starts again (Creator Terms 26.6, Buyer Terms 4.9, Privacy
 * Policy 17.5): it bounced, or an email of ours was marked as spam there, and the person has
 * written to us since. A reply from the address itself, with its sender verified, shows that mail
 * reaches it and whose it is, so nobody has to look. From any other address a founder finds out
 * first. The database lifts nothing that the audit log does not name (migration 0067).
 */

/**
 * Who lets the mail through: the email that proves the address, with when it reached us, or a founder
 * who says why.
 */
export type UnblockedBy =
  | { replyId: string; wroteAt: Date }
  | { supportMessageId: string; wroteAt: Date }
  | { founderId: string; reason: string };

export interface LiftedBlock {
  /** Why the mail was stopped. */
  because: Exclude<SuppressionReason, 'unsubscribe'>;
  /** They get what they ask for, receipts and notices, and no more until they turn it on. */
  unsubscribed: boolean;
}

/**
 * Lets mail to an address through again, in the caller's transaction. Null when nothing stops it
 * but an unsubscribe, which is theirs to change by the switches, for a founder's block that no founder
 * lifts, and for an email that they had written before the block, however late we stored it. After a
 * complaint they count as unsubscribed, and so does whoever had unsubscribed before the block.
 */
export async function liftBlock(
  tx: postgres.TransactionSql,
  { email, by, now }: { email: string; by: UnblockedBy; now: Date },
): Promise<LiftedBlock | null> {
  let address: string;
  try {
    address = normalizeEmail(email);
  } catch {
    // Not an address that we could ever write to.
    return null;
  }
  // A block that took the place of an unsubscribe keeps its day, so what told us of it says when.
  const [block] = await tx<{ id: string; reason: SuppressionReason; at: Date; since: Date }[]>`
    SELECT s.id, s.reason, s.created_at AS at, greatest(s.created_at, (
      SELECT e.received_at FROM provider_events e
      WHERE e.provider = 'resend' AND s.source = 'resend:' || e.event_id
    )) AS since
    FROM suppressions s WHERE s.email_normalized = ${address} FOR UPDATE OF s
  `;
  if (!block || block.reason === 'unsubscribe') return null;
  if ('wroteAt' in by && by.wroteAt <= block.since) return null;
  const because = block.reason;
  const founder = 'founderId' in by ? by : null;
  const wrote =
    'replyId' in by
      ? { subject: 'inbound_reply', id: by.replyId, logged: { reply: by.replyId } }
      : 'supportMessageId' in by
        ? {
            subject: 'support_message',
            id: by.supportMessageId,
            logged: { support_message: by.supportMessageId },
          }
        : null;
  if (because === 'manual' && !founder) return null;

  // An unsubscribe turns every switch off; what stopped the mail later took its place.
  const [off] = await tx<{ at: Date }[]>`
    SELECT updated_at AS at FROM email_preferences
    WHERE email_normalized = ${address} AND NOT (lead_mail OR nudges OR recaps)
  `;
  const unsubscribed = because === 'complaint' || off !== undefined;
  // Before the block goes, because the database looks for it then.
  await writeAudit(
    tx,
    {
      actor: founder ? `founder:${founder.founderId}` : 'system:replies',
      action: 'email.unblock',
      entity: `suppression:${block.id}`,
      before: { stopped: because },
      after: {
        stopped: unsubscribed ? 'unsubscribe' : null,
        ...wrote?.logged,
      },
      reason: founder?.reason ?? 'They wrote to us from the address itself',
    },
    now,
  );
  await tx`DELETE FROM suppressions WHERE id = ${block.id}`;
  await tx`
    UPDATE leads SET status = ${unsubscribed ? 'unsubscribed' : 'engaged'}
    WHERE email_normalized = ${address} AND status IN ('bounced', 'complained')
  `;
  // As of then and not of now: what they have just written still gets its answer.
  if (because === 'complaint') {
    const as = { source: 'unblocked', now: off?.at ?? block.at, askedAt: null };
    await unsubscribeWithin(tx, address, as);
  } else if (off) {
    // The switches are off already, and a launch list that they joined since is theirs to leave.
    await tx`
      INSERT INTO suppressions (email_normalized, reason, source, created_at)
      VALUES (${address}, 'unsubscribe', 'unblocked', ${off.at})
    `;
  }
  if (wrote && because !== 'manual') {
    await openQueueItem(tx, {
      kind: 'email_unblock',
      subject: `${wrote.subject}:${wrote.id}`,
      evidence: { because },
      now,
    });
  }
  return { because, unsubscribed };
}

/**
 * Lets mail to an address through again for somebody who wrote to us from another one, once a
 * founder knows that it is theirs (Privacy Policy 17.5). Null when nothing of ours stops it:
 * no block, or an unsubscribe, which only they can change. What a founder typed is refused as it
 * is in `stopEmails`.
 */
export async function unblockAddress(
  sql: postgres.Sql,
  address: string,
  { founderId, reason, now }: FounderChange,
): Promise<{ email: string; lifted: LiftedBlock | null }> {
  const email = readAddress(address, reason);
  const by = { founderId, reason };
  return { email, lifted: await sql.begin((tx) => liftBlock(tx, { email, by, now })) };
}
